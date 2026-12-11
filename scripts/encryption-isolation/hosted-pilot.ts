import { realpath } from 'node:fs/promises';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { nip19 } from 'nostr-tools';

const manifest = await Bun.file(new URL('./pilot.json', import.meta.url)).json();
const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Expected an assigned pilot app port');

const getOnly = new Set(['/health', '/version', '/.well-known/nstack.json', '/api/v4/service']);
const allowedApi = /^\/api\/v4\/(flightdeck-pg|user|workspaces|storage)(\/|$)/;

if (manifest.role === 'backend') {
  const upstream = new URL(manifest.upstream);
  const origin = new URL(manifest.origin);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.pathname !== '/' ||
      origin.protocol !== 'https:' || origin.pathname !== '/' || origin.username || origin.password) {
    throw new Error('Expected a loopback backend and a fixed HTTPS origin');
  }
  const signers = new Set<string>(manifest.signerPubkeys);
  if (!signers.size || [...signers].some((key) => !/^[a-f0-9]{64}$/.test(key))) throw new Error('Expected explicit pilot signers');
  const publishedWeb = new URL(manifest.webOrigin);
  if (publishedWeb.protocol !== 'https:' || publishedWeb.origin !== manifest.webOrigin) throw new Error('Expected a fixed web origin');
  const delegationFile = new URL('./delegated-signers.json', import.meta.url);
  const delegated = new Set<string>(existsSync(delegationFile) ? JSON.parse(readFileSync(delegationFile, 'utf8')) : []);
  const signerLimit = 32;
  if (delegated.size > signerLimit || [...delegated].some((key) => !/^[a-f0-9]{64}$/.test(key))) {
    throw new Error('Invalid pilot delegation registry');
  }
  Bun.serve({
    hostname: '127.0.0.1',
    port,
    maxRequestBodySize: 2 * 1024 * 1024,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const publicRead = getOnly.has(pathname);
      if (!publicRead && !allowedApi.test(pathname)) return new Response(null, { status: 404 });
      // The E1 web profile uses authenticated pulls. Avoid forwarding query-token streams.
      if (/\/stream\/?$/.test(pathname)) return new Response(null, { status: 404 });
      if (publicRead && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return new Response(null, { status: 405 });
      const webOrigin = request.headers.get('origin');
      if (webOrigin && webOrigin !== publishedWeb.origin) return new Response(null, { status: 403 });
      const forbidden = () => Response.json({ code: 'pilot_signer_not_allowed' }, {
        status: 403,
        headers: webOrigin ? { 'access-control-allow-origin': publishedWeb.origin, vary: 'Origin' } : {},
      });
      const authorization = request.headers.get('authorization');
      let signer = '';
      if (!publicRead && request.method !== 'OPTIONS') {
        // This allowlist only narrows exposure. NStack verifies the signature,
        // request binding and resource authorization on the original event.
        try {
          if (authorization?.startsWith('Nostr ')) signer = JSON.parse(Buffer.from(authorization.slice(6), 'base64').toString('utf8')).pubkey;
          if (!signers.has(signer) && !delegated.has(signer)) {
            return forbidden();
          }
        } catch {
          return forbidden();
        }
      }
      const headers = new Headers(request.headers);
      for (const name of ['host', 'connection', 'content-length', 'cookie', 'cf-visitor', 'forwarded']) headers.delete(name);
      headers.set('x-forwarded-host', origin.host);
      headers.set('x-forwarded-proto', 'https');
      const target = new URL(upstream);
      target.pathname = pathname;
      target.search = search;
      const response = await fetch(target, { method: request.method, headers, body: request.body, redirect: 'manual' })
        .catch(() => new Response(null, { status: 502 }));
      if (signers.has(signer) && pathname === '/api/v4/user/workspace-keys' && request.method === 'POST' && response.status === 201) {
        // Only retain public key mappings verified by the backend on its
        // root-signed registration route. NStack still enforces later revocation.
        const registered = await response.clone().json();
        const key = nip19.decode(registered.ws_key_npub);
        if (registered.active === true && registered.user_npub === nip19.npubEncode(signer) && key.type === 'npub' && !delegated.has(key.data)) {
          if (delegated.size >= signerLimit) return Response.json({ code: 'pilot_device_limit' }, {
            status: 429,
            headers: webOrigin ? { 'access-control-allow-origin': publishedWeb.origin, vary: 'Origin' } : {},
          });
          delegated.add(key.data);
          const pending = new URL('./delegated-signers.pending.json', import.meta.url);
          writeFileSync(pending, JSON.stringify([...delegated]), { mode: 0o600 });
          renameSync(pending, delegationFile);
        }
      }
      const responseHeaders = new Headers(response.headers);
      for (const name of ['content-encoding', 'content-length', 'set-cookie', 'connection']) responseHeaders.delete(name);
      responseHeaders.set('cache-control', 'no-store');
      if (webOrigin) {
        responseHeaders.set('access-control-allow-origin', publishedWeb.origin);
        responseHeaders.append('vary', 'Origin');
      }
      return new Response(response.body, { status: response.status, headers: responseHeaders });
    },
  });
} else if (manifest.role === 'web') {
  const dist = await realpath(manifest.dist);
  const index = Bun.file(resolve(dist, 'index.html'));
  if (!await index.exists()) throw new Error('Expected an Ambulando web build');
  Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      let path: string;
      try { path = decodeURIComponent(new URL(request.url).pathname); } catch { return new Response(null, { status: 400 }); }
      const filePath = await realpath(resolve(dist, `.${path}`)).catch(() => null);
      const file = filePath?.startsWith(dist + sep) ? Bun.file(filePath) : null;
      if (file && !filePath!.endsWith('.map') && await file.exists()) return new Response(request.method === 'HEAD' ? null : file, {
        headers: { 'content-type': file.type, 'cache-control': 'no-cache' },
      });
      if (path === '/' || (!path.startsWith('/api/') && request.headers.get('accept')?.includes('text/html'))) {
        return new Response(request.method === 'HEAD' ? null : index, {
          headers: { 'content-type': index.type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
} else {
  throw new Error('Expected a backend or web pilot manifest');
}
