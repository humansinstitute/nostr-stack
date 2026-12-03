// Harness 53: the failure-scenario injections send the browser's exact request directly to an exact allowlisted run origin (node:http),
// never through Playwright route.fetch (which FAILURES-3 showed goes via the per-profile deny proxy). Local HTTP doubles only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { directAllowlist, sendDirect, upstreamErrorCode } from './workflow/direct-transport';

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer };
const listen = (server: Server | TcpServer) => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
const AUTH = 'Nostr eyJmYWtlIjoidW5zaWduZWQtdGVzdC1maXh0dXJlIn0=';

let allowedPort = 0, otherPort = 0, proxyPort = 0;
const seen: Seen[] = [];
let otherConnections = 0, proxyConnections = 0;
let mode: 'ok' | 'redirect' | 'forbidden' | 'plain403' | 'gzip' | 'hang' = 'ok';
const allowedServer = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
    if (mode === 'redirect') { res.writeHead(302, { location: `http://127.0.0.1:${otherPort}/stolen` }); return res.end(); }
    if (mode === 'forbidden') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 'permission-grant-required', message: 'secret detail' } })); }
    if (mode === 'plain403') { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('Forbidden by proxy'); }
    if (mode === 'gzip') { res.writeHead(200, { 'content-encoding': 'gzip' }); return res.end(Buffer.from([0x1f, 0x8b])); }
    if (mode === 'hang') return;
    res.writeHead(200, { 'content-type': 'application/json', 'x-double': 'allowed' });
    res.end(Buffer.from([0x7b, 0x22, 0x6f, 0x6b, 0x22, 0x3a, 0x31, 0x7d, 0x0a])); // {"ok":1}\n
  });
});
const otherServer = createServer((_req, res) => { res.end('other'); });
otherServer.on('connection', () => { otherConnections += 1; });
const proxyServer = createTcpServer((socket) => { proxyConnections += 1; socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n'); });
const saved: Record<string, string | undefined> = {};
const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy'];

beforeAll(async () => {
  allowedPort = await listen(allowedServer); otherPort = await listen(otherServer); proxyPort = await listen(proxyServer);
  // Any proxy inheritance would send traffic to this owned local deny proxy; it must see zero connections.
  for (const k of PROXY_VARS) saved[k] = process.env[k];
  for (const k of PROXY_VARS.slice(0, 6)) process.env[k] = `http://127.0.0.1:${proxyPort}`;
  delete process.env.NO_PROXY; delete process.env.no_proxy;
});
afterAll(() => {
  for (const k of PROXY_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  allowedServer.close(); otherServer.close(); proxyServer.close();
});
const allowed = () => directAllowlist([`http://127.0.0.1:${allowedPort}`]);
const url = (path = '/api/v4/x?thread_id=t&effective_transcript=true') => `http://127.0.0.1:${allowedPort}${path}`;

describe('H53 direct transport (local HTTP doubles; proxy env pointed at an owned deny proxy)', () => {
  test('allowed GET: exact method/path+query/headers incl. signed Authorization; raw body/status/headers back; no proxy contact', async () => {
    mode = 'ok'; seen.length = 0;
    const res = await sendDirect({ method: 'GET', url: url(), headers: { authorization: AUTH, 'x-flightdeck-pg-app-npub': 'npub1test', 'accept-encoding': 'gzip, br', host: 'evil.example' }, body: null }, allowed());
    expect(res.status).toBe(200);
    expect(res.headers['x-double']).toBe('allowed');
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.body.equals(Buffer.from('{"ok":1}\n'))).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('GET');
    expect(seen[0]!.url).toBe('/api/v4/x?thread_id=t&effective_transcript=true');
    expect(seen[0]!.headers.authorization).toBe(AUTH);
    expect(seen[0]!.headers['x-flightdeck-pg-app-npub']).toBe('npub1test');
    expect(seen[0]!.headers['accept-encoding']).toBe('identity');
    expect(seen[0]!.headers.host).toBe(`127.0.0.1:${allowedPort}`);
    expect(proxyConnections).toBe(0);
  });

  test('allowed POST: exact body bytes and content-length', async () => {
    mode = 'ok'; seen.length = 0;
    const body = Buffer.from([0, 1, 2, 250, 251, 252, 10]);
    const res = await sendDirect({ method: 'POST', url: url('/api/v4/x/messages'), headers: { authorization: AUTH, 'content-type': 'application/octet-stream', 'content-length': '999' }, body }, allowed());
    expect(res.status).toBe(200);
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.body.equals(body)).toBe(true);
    expect(seen[0]!.headers['content-length']).toBe(String(body.length));
    expect(proxyConnections).toBe(0);
  });

  test('disallowed origins, schemes, names and credentials are refused before any connection', async () => {
    const before = otherConnections;
    for (const target of [`http://127.0.0.1:${otherPort}/x`, `https://127.0.0.1:${allowedPort}/x`, `http://localhost:${allowedPort}/x`, 'http:' + `//u:p@127.0.0.1:${allowedPort}/x`, 'not a url']) {
      await expect(sendDirect({ method: 'GET', url: target, headers: { authorization: AUTH }, body: null }, allowed())).rejects.toThrow('direct transport');
    }
    expect(otherConnections).toBe(before);
    expect(proxyConnections).toBe(0);
  });

  test('a redirect is refused and NOT followed: the target never sees a connection (no Authorization leak)', async () => {
    mode = 'redirect'; const before = otherConnections;
    await expect(sendDirect({ method: 'GET', url: url(), headers: { authorization: AUTH }, body: null }, allowed())).rejects.toThrow('redirect 302 refused');
    expect(otherConnections).toBe(before);
  });

  test('non-2xx: status returned; error code sanitized to an identifier, never the body', async () => {
    mode = 'forbidden';
    const res = await sendDirect({ method: 'GET', url: url(), headers: {}, body: null }, allowed());
    expect(res.status).toBe(403);
    expect(upstreamErrorCode(res.body)).toBe('permission-grant-required');
    mode = 'plain403';
    expect(upstreamErrorCode((await sendDirect({ method: 'GET', url: url(), headers: {}, body: null }, allowed())).body)).toBe('non-json');
    expect(upstreamErrorCode(Buffer.from(JSON.stringify({ error: 'nip98 auth required' })))).toBe('non-identifier-code');
  });

  test('an encoded response is refused (no decompression assumption); a silent server times out within the bound', async () => {
    mode = 'gzip';
    await expect(sendDirect({ method: 'GET', url: url(), headers: {}, body: null }, allowed())).rejects.toThrow('encoded response');
    mode = 'hang';
    const t0 = Date.now();
    await expect(sendDirect({ method: 'GET', url: url(), headers: {}, body: null }, allowed(), 300)).rejects.toThrow('no response within 300 ms');
    expect(Date.now() - t0).toBeLessThan(3_000);
    mode = 'ok';
  });

  test('F.2 accepts the lost-response scenario only after a 2xx upstream (status 0 = transport refused/never sent must fail; 7e8 B1)', () => {
    const run = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
    const f2 = run.slice(run.indexOf("await session.step('F.2'"), run.indexOf("await session.step('F.3'"));
    expect(f2).toContain('if (first.status < 200 || first.status >= 300) throw');
    expect(f2).not.toMatch(/if \(first\.status >= 300\) throw/);
    const inject = readFileSync(join(import.meta.dir, 'workflow/inject.ts'), 'utf8');
    expect(inject).toContain('.then((upstream) => upstream.status, () => 0)');
  });

  test('the failure-suite injections no longer call route.fetch (inject.ts and run.ts code, comments excluded)', () => {
    for (const file of ['workflow/inject.ts', 'workflow/run.ts']) {
      const code = readFileSync(join(import.meta.dir, file), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');
      expect(code).not.toMatch(/route\.fetch\(/);
    }
  });
});
