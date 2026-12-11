// Browser egress boundary: real loopback listeners only (no external requests). One "allowed" listener serves the
// page, a worker, a service worker, an HTTP endpoint and a WebSocket echo; one "denied" listener counts every hit.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { newIdentity } from './lib';
import { openProfile, writeProfileEvidence } from './workflow/browser';
import { connectLabel, egressAllowlist, egressLabel, egressLaunchOptions, installEgressBoundary, isEgressAllowed, startDenyProxy, type DenyProxy, type EgressAudit } from './workflow/egress';

type Listener = { port: number; hits: number; hosts: string[]; stop: () => void };
const CORS = { 'access-control-allow-origin': '*' };
const PAGE = `<!doctype html><title>egress</title><script>
  window.tryFetch = (u) => fetch(u, { cache: 'no-store' }).then((r) => 'ok:' + r.status, () => 'err');
  window.tryWs = (u) => new Promise((done) => {
    let s; try { s = new WebSocket(u); } catch { return done('throw'); }
    const t = setTimeout(() => done('timeout'), 3000);
    s.onopen = () => s.send('ping');
    s.onmessage = (e) => { clearTimeout(t); s.close(); done('echo:' + e.data); };
    s.onerror = () => { clearTimeout(t); done('error'); };
    s.onclose = () => { clearTimeout(t); done('closed'); };
  });
  window.inWorker = (f, w) => new Promise((done) => { const k = new Worker('/worker.js'); k.onmessage = (e) => { k.terminate(); done(e.data); }; k.postMessage({ f, w }); });
</script>`;
const WORKER = `onmessage = async (e) => {
  const f = await fetch(e.data.f, { cache: 'no-store' }).then((r) => 'ok:' + r.status, () => 'err');
  const w = await new Promise((done) => { let s; try { s = new WebSocket(e.data.w); } catch { return done('throw'); }
    const t = setTimeout(() => done('timeout'), 3000);
    s.onopen = () => s.send('ping'); s.onmessage = (m) => { clearTimeout(t); s.close(); done('echo:' + m.data); };
    s.onerror = () => { clearTimeout(t); done('error'); }; s.onclose = () => { clearTimeout(t); done('closed'); }; });
  postMessage({ f, w });
};`;
const SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('message', async (e) => {
  const f = await fetch(e.data.f, { cache: 'no-store' }).then((r) => 'ok:' + r.status, () => 'err');
  e.source.postMessage({ f });
});`;

function listen(kind: 'allowed' | 'denied'): Listener {
  const state = { hits: 0, hosts: [] as string[] };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, srv) {
      state.hits += 1; state.hosts.push(req.headers.get('host') ?? '');
      const path = new URL(req.url).pathname;
      if (path === '/ws' && srv.upgrade(req)) return undefined;
      if (kind === 'allowed' && path === '/') return new Response(PAGE, { headers: { 'content-type': 'text/html' } });
      if (kind === 'allowed' && path === '/worker.js') return new Response(WORKER, { headers: { 'content-type': 'text/javascript' } });
      if (kind === 'allowed' && path === '/sw.js') return new Response(SW, { headers: { 'content-type': 'text/javascript' } });
      return new Response('pong', { headers: CORS });
    },
    websocket: { message(ws, msg) { ws.send(String(msg)); } },
  });
  return { port: server.port, get hits() { return state.hits; }, get hosts() { return state.hosts; }, stop: () => server.stop(true) } as Listener;
}

let A: Listener; let D: Listener; const dirs: string[] = [];
beforeAll(() => { A = listen('allowed'); D = listen('denied'); });
afterAll(() => { A?.stop(); D?.stop(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Same launch shape as openProfile: persistent Chrome context; 'route' = layer 1 only, 'full' = route + deny proxy. */
async function open(mode: 'none' | 'route' | 'full'): Promise<{ context: BrowserContext; page: Page; audit: EgressAudit; sent: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'egress-')); dirs.push(dir);
  const audit: EgressAudit = { allowed: 0, blocked: {} };
  const origins = [`http://127.0.0.1:${A.port}`];
  let proxy: DenyProxy | null = null;
  if (mode === 'full') proxy = await startDenyProxy(audit);
  const context = await chromium.launchPersistentContext(dir, { channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true, ...(proxy ? egressLaunchOptions(origins, proxy) : {}) });
  if (proxy) context.on('close', () => void proxy!.close());
  if (mode !== 'none') await installEgressBoundary(context, origins, audit);
  const page = context.pages()[0] ?? await context.newPage();
  const sent: string[] = [];
  page.on('websocket', (socket) => socket.on('framesent', (f) => sent.push(`${new URL(socket.url()).port}:${String(f.payload)}`)));
  await page.goto(`http://127.0.0.1:${A.port}/`, { waitUntil: 'domcontentloaded' });
  return { context, page, audit, sent };
}
const a = (path = '') => `http://127.0.0.1:${A?.port}${path}`;
const d = (path = '') => `http://127.0.0.1:${D?.port}${path}`;
const ws = (port: number, host = '127.0.0.1') => `ws://${host}:${port}/ws`;

/** Credential-bearing negative fixture built at runtime with the URL API (no literal userinfo in tracked source). */
function withCredentials(base: string): string {
  const url = new URL(base);
  url.username = 'user';
  url.password = 'pass';
  return url.href;
}

/** CONNECT authority with userinfo, assembled at runtime (no literal credential or address-shaped text in tracked source). */
function withConnectUserinfo(authority: string): string {
  const [user, pass] = ['u', 'p'];
  return `${user}:${pass}@${authority}`;
}

describe('egress allowlist (pure)', () => {
  test('hosted pilot HTTPS is explicit and exact', () => {
    const pilot = 'https://pilot.test.runwingman.com';
    expect(() => egressAllowlist([pilot])).toThrow();
    const allowed = egressAllowlist([], [pilot]);
    expect(isEgressAllowed(`${pilot}/health`, allowed)).toBe(true);
    expect(isEgressAllowed('https://other.test.runwingman.com/health', allowed)).toBe(false);
    expect(isEgressAllowed('http://pilot.test.runwingman.com/health', allowed)).toBe(false);
    expect(() => egressAllowlist([], [`${pilot}/health`])).toThrow();
    expect(egressLaunchOptions([], { url: 'http://127.0.0.1:1', close: async () => {} }, [pilot]).proxy.bypass)
      .toBe('<-loopback>,https://pilot.test.runwingman.com:443');
  });
  test('credential fixtures really carry userinfo', () => {
    for (const u of [withCredentials('http://127.0.0.1:47920/'), withCredentials('http://127.0.0.1:1')]) expect([new URL(u).username, new URL(u).password]).toEqual(['user', 'pass']);
  });
  const allow = () => egressAllowlist(['http://127.0.0.1:47920', 'http://127.0.0.1:47918', 'ws://127.0.0.1:47917']);
  test('exact run origins pass, ws/http of the same owned port pass', () => {
    for (const u of ['http://127.0.0.1:47920/src/app.js', 'ws://127.0.0.1:47920/?token=x', 'http://127.0.0.1:47918/api/v4/x', 'ws://127.0.0.1:47917/', 'http://127.0.0.1:47917/',
      'http://2130706433:47920/' /* WHATWG-normalised to 127.0.0.1:47920 itself: the same allowed socket, not an alias */]) expect([u, isEgressAllowed(u, allow())]).toEqual([u, true]);
  });
  test('public relays, other loopback ports, live 3100, aliases, credentials, other schemes are denied', () => {
    for (const u of ['wss://relay.primal.net/', 'wss://proxy.nostr-relay.app/8c57', 'wss://purplepag.es', 'https://relay.damus.io', 'http://127.0.0.1:3100/health', 'http://127.0.0.1:4173/',
      'http://127.0.0.1:47916/', 'http://127.0.0.1:47919/', 'http://localhost:47920/', 'http://[::1]:47920/', 'http://127.0.0.2:47920/', 'http://0.0.0.0:47920/', 'http://2130706434:47920/',
      withCredentials('http://127.0.0.1:47920/'), 'https://127.0.0.1:47920/', 'wss://127.0.0.1:47920/', 'http://127.0.0.1/', 'ftp://127.0.0.1:47920/', 'not a url']) expect([u, isEgressAllowed(u, allow())]).toEqual([u, false]);
  });
  test('allowlist accepts only explicit-port 127.0.0.1 origins', () => {
    for (const bad of ['http://localhost:47920', 'http://127.0.0.1', 'https://relay.primal.net', withCredentials('http://127.0.0.1:1'), 'file:///tmp']) expect(() => egressAllowlist([bad])).toThrow();
  });
  test('blocked label keeps scheme and host:port only', () => {
    expect(egressLabel('wss://relay.primal.net/path?token=secret#frag')).toBe('wss://relay.primal.net');
  });
});

describe('egress boundary in a real browser context (loopback listeners only)', () => {
  test('RED baseline: without the boundary the page reaches the denied listener over fetch and WebSocket', async () => {
    const { context, page } = await open('none');
    try {
      const before = D.hits;
      expect(await page.evaluate((u) => (window as never as { tryFetch: (u: string) => Promise<string> }).tryFetch(u), d('/x'))).toBe('ok:200');
      expect(await page.evaluate((u) => (window as never as { tryWs: (u: string) => Promise<string> }).tryWs(u), ws(D.port))).toBe('echo:ping');
      expect(D.hits - before).toBeGreaterThanOrEqual(2);
    } finally { await context.close(); }
  }, 60_000);

  test('allowed origin works (fetch + WebSocket echo, frames still observable); denied listener never reached; only origin counted', async () => {
    const { context, page, audit, sent } = await open('full');
    try {
      const before = D.hits;
      const call = (fn: string, u: string) => page.evaluate(([f, x]) => (window as never as Record<string, (u: string) => Promise<string>>)[f](x), [fn, u] as const);
      expect(await call('tryFetch', a('/ping'))).toBe('ok:200');
      expect(await call('tryWs', ws(A.port))).toBe('echo:ping');
      expect(sent).toContain(`${A.port}:ping`);
      expect(await call('tryFetch', d('/x?secret=1'))).toBe('err');
      expect(['error', 'closed']).toContain(await call('tryWs', ws(D.port)));
      expect(D.hits - before).toBe(0);
      expect(audit.blocked[`http://127.0.0.1:${D.port}`]).toBeGreaterThanOrEqual(1);
      expect(audit.blocked[`ws://127.0.0.1:${D.port}`]).toBe(1);
      expect(JSON.stringify(audit)).not.toContain('secret');
    } finally { await context.close(); }
  }, 60_000);

  test('loopback aliases of the allowed port (localhost, [::1], 127.0.0.2) are blocked without reaching any listener', async () => {
    const { context, page, audit } = await open('full');
    try {
      const aHosts = A.hosts.length; const dBefore = D.hits;
      const call = (fn: string, u: string) => page.evaluate(([f, x]) => (window as never as Record<string, (u: string) => Promise<string>>)[f](x), [fn, u] as const);
      for (const host of ['localhost', '[::1]', '127.0.0.2']) {
        expect(await call('tryFetch', `http://${host}:${A.port}/ping`)).toBe('err');
        expect(['error', 'closed']).toContain(await call('tryWs', ws(A.port, host)));
      }
      expect(A.hosts.slice(aHosts).filter((h) => !h.startsWith('127.0.0.1:'))).toEqual([]);
      expect(D.hits - dBefore).toBe(0);
      expect(audit.blocked[`http://localhost:${A.port}`]).toBe(1);
      expect(audit.blocked[`ws://localhost:${A.port}`]).toBe(1);
    } finally { await context.close(); }
  }, 60_000);

  test('RED (layer 1 alone): context.routeWebSocket does not see dedicated-worker WebSockets, which reach the denied listener', async () => {
    const { context, page } = await open('route');
    try {
      const before = D.hits;
      const inWorker = (f: string, w: string) => page.evaluate(([x, y]) => (window as never as { inWorker: (f: string, w: string) => Promise<{ f: string; w: string }> }).inWorker(x, y), [f, w] as const);
      const denied = await inWorker(d('/x'), ws(D.port));
      expect(denied.f).toBe('err');
      expect(denied.w).toBe('echo:ping');
      expect(D.hits - before).toBe(1);
    } finally { await context.close(); }
  }, 60_000);

  test('dedicated worker (full boundary): allowed fetch/WebSocket work, denied ones never reach the listener; the proxy counts host:port only', async () => {
    const { context, page, audit } = await open('full');
    try {
      const before = D.hits;
      const inWorker = (f: string, w: string) => page.evaluate(([x, y]) => (window as never as { inWorker: (f: string, w: string) => Promise<{ f: string; w: string }> }).inWorker(x, y), [f, w] as const);
      expect(await inWorker(a('/ping'), ws(A.port))).toEqual({ f: 'ok:200', w: 'echo:ping' });
      const denied = await inWorker(d('/x'), ws(D.port));
      expect(denied.f).toBe('err');
      expect(['error', 'closed']).toContain(denied.w);
      expect(D.hits - before).toBe(0);
      expect(audit.blocked[`proxy:tunnel://127.0.0.1:${D.port}`]).toBe(1);
    } finally { await context.close(); }
  }, 60_000);

  test('service worker fetch to the denied listener is blocked', async () => {
    const { context, page, audit } = await open('full');
    try {
      const before = D.hits;
      const result = await page.evaluate(async (target) => {
        const reg = await navigator.serviceWorker.register('/sw.js');
        const sw = reg.active ?? reg.installing ?? reg.waiting;
        await new Promise<void>((done) => { if (reg.active) return done(); sw!.addEventListener('statechange', () => { if (sw!.state === 'activated') done(); }); });
        return new Promise<{ f: string }>((done) => { navigator.serviceWorker.addEventListener('message', (e) => done(e.data), { once: true }); reg.active!.postMessage({ f: target }); });
      }, d('/sw'));
      expect(result.f).toBe('err');
      expect(D.hits - before).toBe(0);
      expect(audit.blocked[`http://127.0.0.1:${D.port}`]).toBeGreaterThanOrEqual(1);
    } finally { await context.close(); }
  }, 60_000);

  test('top-level navigation to a denied origin is blocked', async () => {
    const { context, page } = await open('full');
    try {
      const before = D.hits;
      expect(await page.goto(d('/nav')).then(() => 'loaded', () => 'blocked')).toBe('blocked');
      expect(D.hits - before).toBe(0);
    } finally { await context.close(); }
  }, 60_000);
});

describe('deny proxy (owned, loopback only)', () => {
  test('answers 403 to plain and CONNECT requests, never forwards, counts host:port only', async () => {
    const audit: EgressAudit = { allowed: 0, blocked: {} };
    const proxy = await startDenyProxy(audit);
    try {
      const { connect } = await import('node:net');
      const ask = (line: string) => new Promise<string>((done) => { const s = connect(Number(new URL(proxy.url).port), '127.0.0.1', () => s.write(line)); let b = ''; s.on('data', (c) => { b += c; }); s.on('close', () => done(b)); });
      const before = D.hits;
      expect(await ask(`GET http://127.0.0.1:${D.port}/x?secret=1 HTTP/1.1\r\nHost: 127.0.0.1:${D.port}\r\n\r\n`)).toStartWith('HTTP/1.1 403');
      expect(await ask(`CONNECT relay.primal.net:443 HTTP/1.1\r\n\r\n`)).toStartWith('HTTP/1.1 403');
      expect(D.hits - before).toBe(0);
      expect(audit.blocked).toEqual({ [`proxy:http://127.0.0.1:${D.port}`]: 1, 'proxy:tunnel://relay.primal.net:443': 1 });
      expect(new URL(proxy.url).hostname).toBe('127.0.0.1');
    } finally { await proxy.close(); }
  });
  test('launch options: <-loopback> first, then only the exact allowed host:port entries bypass the proxy', async () => {
    const audit: EgressAudit = { allowed: 0, blocked: {} };
    const proxy = await startDenyProxy(audit);
    try {
      const o = egressLaunchOptions(['http://127.0.0.1:47920', 'http://127.0.0.1:47918', 'ws://127.0.0.1:47917'], proxy);
      expect(o.proxy).toEqual({ server: proxy.url, bypass: '<-loopback>,127.0.0.1:47920,127.0.0.1:47918,127.0.0.1:47917' });
      expect(o.args).toEqual(['--force-webrtc-ip-handling-policy=disable_non_proxied_udp']);
    } finally { await proxy.close(); }
  });
});

describe('openProfile wiring (the shared path for every M1/M2 profile)', () => {
  test('openProfile installs the boundary before its first navigation; denied traffic never reaches a listener; counts land in egress-<name>.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egress-profile-')); dirs.push(dir);
    const before = D.hits;
    const profile = await openProfile({ name: 'T', origin: a(''), identity: newIdentity(), profileDir: join(dir, 'p'), towerOrigin: a('') });
    try {
      const call = (fn: string, u: string) => profile.page.evaluate(([f, x]) => (window as never as Record<string, (u: string) => Promise<string>>)[f](x), [fn, u] as const);
      expect(await call('tryFetch', a('/ping'))).toBe('ok:200');
      expect(await call('tryFetch', d('/x'))).toBe('err');
      expect(['error', 'closed']).toContain(await call('tryWs', ws(D.port)));
      const inWorker = await profile.page.evaluate(([x, y]) => (window as never as { inWorker: (f: string, w: string) => Promise<{ f: string; w: string }> }).inWorker(x, y), [d('/x'), ws(D.port)] as const);
      expect(inWorker.f).toBe('err');
      expect(['error', 'closed']).toContain(inWorker.w);
      expect(D.hits - before).toBe(0);
      writeProfileEvidence(join(dir, 'ev'), profile);
      const written = JSON.parse(readFileSync(join(dir, 'ev', 'egress-T.json'), 'utf8'));
      expect(written.allowed).toBeGreaterThan(0);
      const labels = Object.keys(written.blocked);
      for (const own of [`http://127.0.0.1:${D.port}`, `proxy:tunnel://127.0.0.1:${D.port}`, `ws://127.0.0.1:${D.port}`]) expect(labels).toContain(own);
      // Anything else is browser background traffic, denied at the proxy before any connection (host:port only).
      expect(labels.filter((l) => !l.includes(`:${D.port}`) && !l.startsWith('proxy:'))).toEqual([]);
      expect(JSON.stringify(written)).not.toMatch(/[?#]|\/x\b/);
    } finally { await profile.context.close(); }
  }, 60_000);
});

describe('deny proxy CONNECT label: strict authority only', () => {
  test('well-formed authorities keep hostname:port; anything else is unparseable (no raw or sanitised text kept)', () => {
    expect(connectLabel('relay.primal.net:443')).toBe('tunnel://relay.primal.net:443');
    expect(connectLabel('127.0.0.1:47921')).toBe('tunnel://127.0.0.1:47921');
    expect(connectLabel('[::1]:443')).toBe('tunnel://[::1]:443');
    for (const bad of ['host:443?canarysecret', 'user:canarypw@host:443', 'host:443/canarypath', 'host:443#canaryfrag', 'host', 'host:0', 'host:99999', 'host:443:1', ':443', '', 'host :443', 'ho%73t:443', 'host:443\tcanary'])
      expect([bad, connectLabel(bad)]).toEqual([bad, 'tunnel://unparseable']);
  });
  test('the live proxy records only the strict label for malformed CONNECT targets', async () => {
    const audit: EgressAudit = { allowed: 0, blocked: {} };
    const proxy = await startDenyProxy(audit);
    try {
      const { connect } = await import('node:net');
      const ask = (line: string) => new Promise<string>((done) => { const s = connect(Number(new URL(proxy.url).port), '127.0.0.1', () => s.write(line)); let b = ''; s.on('data', (c) => { b += c; }); s.on('close', () => done(b)); });
      for (const t of ['relay.example.invalid:443?canarysecret', withConnectUserinfo('relay.example.invalid:443'), 'relay.example.invalid:443/canarypath']) expect(await ask(`CONNECT ${t} HTTP/1.1\r\n\r\n`)).toStartWith('HTTP/1.1 403');
      expect(audit.blocked).toEqual({ 'proxy:tunnel://unparseable': 3 });
      expect(JSON.stringify(audit)).not.toMatch(/canary|example/);
    } finally { await proxy.close(); }
  });
});
