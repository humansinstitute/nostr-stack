// Harness 53: exact allowed-run-origin transport for the failure-scenario injections. Playwright's route.fetch() is sent through the
// per-profile deny proxy (FAILURES-3: 403 from our own proxy, identical NIP-98 request; native Chrome goes direct per the launch bypass).
// This sends the browser's exact request directly with node:http, which never reads HTTP(S)_PROXY/ALL_PROXY and never follows
// redirects. Only plain http to an exact allowlisted 127.0.0.1:port origin (egressAllowlist form) is accepted; anything else is
// refused before any connection. No header, token or body value is ever logged.
import { request as httpRequest } from 'node:http';
import type { Route } from 'playwright';
import { egressAllowlist, isEgressAllowed } from './egress';

export type DirectRequest = { method: string; url: string; headers: Record<string, string>; body: Buffer | null };
export type DirectResponse = { status: number; headers: Record<string, string>; body: Buffer };

/** Request headers never forwarded (hop-by-hop, proxy, recomputed length; encoding is forced to identity). */
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding']);
/** Response headers not passed to route.fulfill (it frames the body itself). */
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length']);

/** The exact origins the direct transport may reach (same validation as the browser egress allowlist). */
export function directAllowlist(origins: readonly string[]): ReadonlySet<string> {
  return egressAllowlist(origins);
}

/** Sends one request directly to an allowlisted origin. Refuses (no connection) other origins/schemes/credentials; refuses redirects and encoded bodies. */
export function sendDirect(req: DirectRequest, allowed: ReadonlySet<string>, timeoutMs = 30_000): Promise<DirectResponse> {
  let url: URL;
  try { url = new URL(req.url); } catch { return Promise.reject(new Error('direct transport: unparseable URL refused')); }
  if (url.protocol !== 'http:') return Promise.reject(new Error(`direct transport: scheme ${url.protocol} refused`));
  if (url.username || url.password) return Promise.reject(new Error('direct transport: credentials in URL refused'));
  if (!isEgressAllowed(req.url, allowed)) return Promise.reject(new Error(`direct transport: ${url.protocol}//${url.host} is not an allowed run origin`));
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) if (!DROP_REQUEST.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
  headers['accept-encoding'] = 'identity';
  if (req.body) headers['content-length'] = String(req.body.length);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const outgoing = httpRequest({ host: url.hostname, port: Number(url.port), method: req.method, path: `${url.pathname}${url.search}`, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', (error) => finish(() => reject(error)));
      res.on('end', () => finish(() => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) return reject(new Error(`direct transport: redirect ${status} refused (not followed)`));
        const encoding = String(res.headers['content-encoding'] ?? 'identity').toLowerCase();
        if (encoding !== 'identity') return reject(new Error(`direct transport: encoded response (${encoding.slice(0, 20)}) refused`));
        const out: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined || DROP_RESPONSE.has(name) || name === 'content-encoding') continue;
          out[name] = Array.isArray(value) ? value.join(', ') : value;
        }
        resolve({ status, headers: out, body: Buffer.concat(chunks) });
      }));
    });
    const timer = setTimeout(() => finish(() => { outgoing.destroy(); reject(new Error(`direct transport: no response within ${timeoutMs} ms`)); }), timeoutMs);
    outgoing.on('error', (error) => finish(() => reject(new Error(`direct transport: ${error.message.slice(0, 120)}`))));
    if (req.body) outgoing.write(req.body);
    outgoing.end();
  });
}

/** The intercepted browser request, sent directly (exact method, URL, headers incl. the signed NIP-98 Authorization, body bytes). */
export async function fetchAllowedDirect(route: Route, allowed: ReadonlySet<string>, timeoutMs = 30_000): Promise<DirectResponse> {
  const request = route.request();
  return sendDirect({ method: request.method(), url: request.url(), headers: await request.allHeaders(), body: request.postDataBuffer() }, allowed, timeoutMs);
}

/** Sanitized error code of a non-2xx JSON body: an identifier (<=80 chars) or a fixed label; never the body. */
export function upstreamErrorCode(body: Buffer): string {
  try {
    const json = JSON.parse(body.toString('utf8'));
    const code = json?.error?.code ?? json?.code ?? (typeof json?.error === 'string' ? json.error : null);
    if (typeof code !== 'string') return 'no-code';
    return /^[A-Za-z0-9_.-]{1,80}$/.test(code) ? code : 'non-identifier-code';
  } catch { return 'non-json'; }
}
