// Browser egress boundary for run-owned profiles, in two layers:
//  1. context.route / context.routeWebSocket: page, worker and service-worker HTTP(S) plus page WebSockets to
//     anything but an exact allowed run origin are aborted/closed before connecting (counted by origin).
//  2. A per-profile deny proxy (Chrome --proxy-server, exact allowed 127.0.0.1:port entries bypass it, and
//     Playwright adds <-loopback>): everything the route layer cannot see (dedicated-worker WebSockets, browser
//     background traffic, other loopback ports, hostnames, so no local DNS) reaches only this proxy, which reads the
//     request line, counts host:port and answers 403. It never forwards. WebRTC is limited to proxied UDP (none).
// Only scheme and host:port are ever recorded; no path, query, header or body. Allowed traffic is untouched. Exception (Harness 49): an optional
// in-memory WebSocket open log keeps the full socket URL so M1.10 can judge it; evidence writes it redacted (no query values).
import { createServer, type Socket } from 'node:net';
import type { BrowserContext } from 'playwright';

export type EgressAudit = { allowed: number; blocked: Record<string, number> };
/** Harness 49: every WebSocket open the route layer sees (full URL in memory only; evidence is written redacted). */
export type SocketOpen = { at: string; url: string; allowed: boolean };

/** Loopback IPv4 with an explicit port is the only accepted allowlist form (no names, so no DNS/alias widening). */
export function egressAllowlist(origins: readonly string[], hostedOrigins: readonly string[] = []): ReadonlySet<string> {
  const set = new Set<string>();
  for (const value of origins) {
    const url = new URL(value);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) throw new Error(`egress allowlist: unsupported scheme in ${url.protocol}//${url.host}`);
    if (url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) throw new Error(`egress allowlist: ${url.protocol}//${url.host} is not an explicit-port 127.0.0.1 origin`);
    set.add(httpOrigin(url));
  }
  for (const value of hostedOrigins) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value || !/^[a-z0-9.-]+$/.test(url.hostname) ||
        !url.hostname.endsWith('.runwingman.com')) throw new Error('Expected an exact hosted pilot HTTPS origin');
    set.add(httpOrigin(url));
  }
  return set;
}

/** ws:/wss: compare as http:/https: of the same host and port. */
function httpOrigin(url: URL): string {
  const scheme = url.protocol === 'ws:' ? 'http:' : url.protocol === 'wss:' ? 'https:' : url.protocol;
  return `${scheme}//${url.host}`;
}

/** The counted label for a blocked target: scheme and host:port only. */
export function egressLabel(target: string): string {
  try { const url = new URL(target); return `${url.protocol}//${url.host}`; } catch { return 'unparseable'; }
}

/**
 * A CONNECT target is accepted only as a whole, well-formed authority (hostname/IPv4 or [IPv6], then :port 1-65535);
 * anything else (credentials, path, query, spaces, extra text) is labelled 'unparseable' so no raw text is kept.
 */
export function connectLabel(target: string): string {
  const match = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(target);
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1 || port > 65535) return 'tunnel://unparseable';
  try {
    const url = new URL(`http://${match[1]}:${port}/`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return 'tunnel://unparseable';
    return `tunnel://${url.hostname}:${port}`;
  } catch { return 'tunnel://unparseable'; }
}

export function isEgressAllowed(target: string, allow: ReadonlySet<string>): boolean {
  let url: URL;
  try { url = new URL(target); } catch { return false; }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return false;
  if (url.username || url.password) return false;
  return allow.has(httpOrigin(url));
}

/**
 * Installs the boundary on a context. Must run before the first navigation of any page in the context
 * (openProfile/openClients call it straight after launch, while the only page is about:blank).
 */
export async function installEgressBoundary(context: BrowserContext, origins: readonly string[], audit: EgressAudit = { allowed: 0, blocked: {} }, socketOpens?: SocketOpen[], hostedOrigins?: readonly string[]): Promise<EgressAudit> {
  const allow = egressAllowlist(origins, hostedOrigins);
  const block = (target: string) => { const label = egressLabel(target); audit.blocked[label] = (audit.blocked[label] ?? 0) + 1; };
  await context.route(() => true, async (route) => {
    const target = route.request().url();
    if (isEgressAllowed(target, allow)) { audit.allowed += 1; return route.fallback(); }
    block(target);
    return route.abort('blockedbyclient');
  });
  await context.routeWebSocket(() => true, (ws) => {
    const allowedSocket = isEgressAllowed(ws.url(), allow);
    socketOpens?.push({ at: new Date().toISOString(), url: ws.url(), allowed: allowedSocket });
    if (allowedSocket) { audit.allowed += 1; ws.connectToServer(); return; }
    block(ws.url());
    ws.close({ code: 1008, reason: 'egress denied' });
  });
  return audit;
}

export type DenyProxy = { url: string; close: () => Promise<void> };

/** Owned 403 proxy on an ephemeral 127.0.0.1 port; counts `proxy:<scheme or tunnel>://host:port` only. */
export async function startDenyProxy(audit: EgressAudit): Promise<DenyProxy> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(5_000, () => socket.destroy());
    socket.once('data', (chunk) => {
      const [method = '', target = ''] = Buffer.from(chunk).subarray(0, 2048).toString('latin1').split('\r\n', 1)[0].split(' ');
      const label = method === 'CONNECT' ? `proxy:${connectLabel(target)}` : `proxy:${egressLabel(target)}`;
      audit.blocked[label] = (audit.blocked[label] ?? 0) + 1;
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  server.unref();
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('deny proxy has no TCP address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}

/** Launch options for a context behind the deny proxy: only the exact allowed origins bypass it. */
export function egressLaunchOptions(origins: readonly string[], proxy: DenyProxy, hostedOrigins?: readonly string[]) {
  // Chrome applies the LAST matching bypass rule: put <-loopback> (proxy every loopback target) first, then the exact
  // allowed host:port entries, so only those go direct. Supplying it ourselves stops Playwright appending it last.
  const bypass = ['<-loopback>', ...[...egressAllowlist(origins, hostedOrigins)].map((origin) => {
    const url = new URL(origin);
    return url.port ? url.host : `https://${url.hostname}:443`;
  })].join(',');
  return { proxy: { server: proxy.url, bypass }, args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] };
}
