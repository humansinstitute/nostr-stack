// Browser profiles for the workflow runner. Each profile is a fresh run-owned persistent Chrome
// profile (never the operator's), bound to one origin and one synthetic identity. The NIP-07 signer is
// an injected test provider running in this process: the page gets signatures and NIP-44 results only.
// Evidence labels it as an injected provider, not a qualified wallet extension.
//
// The runner drives the normal UI. page.evaluate is used only for read-only inspection (storage scans
// for canaries and key material); it never writes application state.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page, type Request, type Response } from 'playwright';
import { attachSigner, secretOf } from '../web-contexts';
import { egressLaunchOptions, installEgressBoundary, startDenyProxy, type EgressAudit, type SocketOpen } from './egress';
import type { Identity } from '../lib';
import { SENSITIVE_SELECTORS, redactSocketUrl } from './contract';
import type { CanaryHit, CanaryScanner } from './canaries';

export const SIGNER_KIND = 'injected-test-nip07-provider (not a qualified wallet extension)';

export type CapturedRequest = { at: string; method: string; url: string; body: string | null; bodyBase64: string | null };
export type CapturedFrame = { at: string; url: string; direction: 'sent' | 'received'; payload: string };
export type CapturedStateBody = { at: string; url: string; body: string };
/** `code`: Harness 56, the public error code of a refused encrypted write (lowercase enum only; nothing else of the body is kept). */
export type CapturedResponse = { at: string; method: string; url: string; status: number; code?: string };
export type Profile = {
  name: string;
  origin: string;
  npub: string;
  context: BrowserContext;
  page: Page;
  requests: CapturedRequest[];
  responses: CapturedResponse[];
  frames: CapturedFrame[];
  /** Harness 49: every WebSocket open seen by the route layer from before the first navigation (allowed and denied). */
  socketOpens: SocketOpen[];
  /** Bodies of encryption-state responses (policy generation / epoch evidence). */
  stateBodies: CapturedStateBody[];
  /** Models a user switching accounts inside the same signer provider. */
  switchIdentity: (identity: Identity) => void;
  signerCalls: { op: string; kind?: number; allowed: boolean }[];
  /** Browser egress boundary counts (allowed total; blocked by scheme://host:port only). */
  egress: EgressAudit;
};

export async function openProfile(input: {
  name: string; origin: string; identity: Identity; profileDir: string; towerOrigin: string; headed?: boolean;
  /** Further exact run-owned origins the browser may reach (e.g. the isolated relay); everything else is denied. */
  extraAllowed?: readonly string[];
  /** Exact pilot ingress explicitly verified by the runtime owner. */
  hostedOrigins?: readonly string[];
}): Promise<Profile> {
  mkdirSync(input.profileDir, { recursive: true });
  // Egress boundary before any navigation: deny proxy at launch, then the route layer while only about:blank exists.
  const egress: EgressAudit = { allowed: 0, blocked: {} };
  const allowed = [input.origin, input.towerOrigin, ...(input.extraAllowed ?? [])]
    .filter((origin) => !input.hostedOrigins?.includes(origin));
  const proxy = await startDenyProxy(egress);
  const context = await chromium.launchPersistentContext(input.profileDir, {
    channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: !input.headed, viewport: { width: 1280, height: 860 },
    ...egressLaunchOptions(allowed, proxy, input.hostedOrigins),
  }).catch(async (error) => { await proxy.close(); throw error; });
  context.on('close', () => void proxy.close());
  const socketOpens: SocketOpen[] = [];
  await installEgressBoundary(context, allowed, egress, socketOpens, input.hostedOrigins);
  let current = input.identity;
  const profile: Profile = {
    name: input.name, origin: input.origin, npub: current.npub, context, page: null as unknown as Page, requests: [], responses: [], frames: [], socketOpens, stateBodies: [], signerCalls: [], egress,
    switchIdentity: (identity) => { current = identity; profile.npub = identity.npub; },
  };
  await attachSigner(context, () => secretOf(current.nsec), input.origin, (entry) => profile.signerCalls.push(entry));
  // Capture every request to the app origin's /api proxy or the Tower, and every non-GET request anywhere.
  const isServer = (url: string) => url.startsWith(`${input.origin}/api`) || url.startsWith(input.towerOrigin);
  context.on('request', (request: Request) => {
    if (!isServer(request.url()) && request.method() === 'GET') return;
    const bytes = request.postDataBuffer();
    profile.requests.push({ at: new Date().toISOString(), method: request.method(), url: request.url(), body: bytes ? bytes.toString('utf8') : null, bodyBase64: bytes ? bytes.toString('base64') : null });
  });
  context.on('response', (response: Response) => {
    if (!isServer(response.url())) return;
    const at = new Date().toISOString();
    const entry: CapturedResponse = { at, method: response.request().method(), url: response.url(), status: response.status() };
    profile.responses.push(entry);
    if (entry.status === 409 && entry.method === 'POST' && /\/(channels\/[0-9a-f-]{36}\/messages|encryption\/instructions)$/.test(new URL(entry.url).pathname)) {
      response.json().then((body: unknown) => {
        const code = (body as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && /^[a-z_]{1,40}$/.test(code)) entry.code = code;
      }).catch(() => {});
    }
    if (/\/encryption\/state(\?|$)/.test(new URL(response.url()).pathname + new URL(response.url()).search) && response.ok()) {
      response.text().then((body) => profile.stateBodies.push({ at, url: response.url(), body })).catch(() => {});
    }
  });
  const watchSockets = (page: Page) => page.on('websocket', (socket) => {
    const push = (direction: 'sent' | 'received') => (frame: { payload: string | Buffer }) => profile.frames.push({
      at: new Date().toISOString(), url: socket.url(), direction, payload: typeof frame.payload === 'string' ? frame.payload : frame.payload.toString('base64'),
    });
    socket.on('framesent', push('sent'));
    socket.on('framereceived', push('received'));
  });
  context.on('page', watchSockets);
  for (const page of context.pages()) watchSockets(page);
  profile.page = context.pages()[0] ?? await context.newPage();
  await profile.page.goto(input.origin, { waitUntil: 'domcontentloaded' });
  return profile;
}

/** Masks invitation links, backups and passphrases; refuses if a sensitive element cannot be located for masking. */
export async function safeScreenshot(page: Page, path: string): Promise<void> {
  const mask = SENSITIVE_SELECTORS.map((selector) => page.locator(selector));
  for (const locator of mask) {
    const count = await locator.count();
    for (let i = 0; i < count; i += 1) {
      const item = locator.nth(i);
      if (await item.isVisible() && !(await item.boundingBox())) throw new Error('sensitive element visible without a maskable box; screenshot refused');
    }
  }
  await page.screenshot({ path, mask, maskColor: '#000000' });
}

/** Read-only dump of what the profile persisted locally: origin storage (see below) plus cookies. */
export async function dumpProfileLocal(profile: Profile): Promise<string> {
  const cookies = await profile.context.cookies().catch(() => []);
  return `${await dumpOriginStorage(profile.page)}\n${JSON.stringify({ cookies })}`;
}

/** Read-only dump of localStorage, sessionStorage, every IndexedDB store, CacheStorage and OPFS (bounded). */
export async function dumpOriginStorage(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const LIMIT = 5 * 1024 * 1024;
    const out: Record<string, unknown> = { localStorage: { ...localStorage }, sessionStorage: { ...sessionStorage }, indexedDB: {}, cacheStorage: {}, opfs: {} };
    if (typeof caches !== 'undefined') {
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        const entries: Record<string, string> = {};
        for (const request of await cache.keys()) {
          const response = await cache.match(request);
          const text = response ? await response.text() : '';
          entries[request.url] = text.slice(0, LIMIT);
        }
        (out.cacheStorage as Record<string, unknown>)[name] = entries;
      }
    }
    const walk = async (dir: FileSystemDirectoryHandle, prefix: string) => {
      for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
        if (handle.kind === 'directory') await walk(handle as FileSystemDirectoryHandle, `${prefix}${name}/`);
        else {
          const file = await (handle as FileSystemFileHandle).getFile();
          (out.opfs as Record<string, string>)[`${prefix}${name}`] = file.size <= LIMIT ? await file.text() : `<${file.size} bytes, not read>`;
        }
      }
    };
    try { await walk(await navigator.storage.getDirectory(), ''); } catch { (out.opfs as Record<string, string>)['<unavailable>'] = ''; }
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const info of dbs) {
      if (!info.name) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(info.name!);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const stores: Record<string, unknown[]> = {};
      for (const storeName of Array.from(db.objectStoreNames)) {
        stores[storeName] = await new Promise<unknown[]>((resolve) => {
          const req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve([`<unreadable: ${req.error?.name}>`]);
        });
      }
      db.close();
      (out.indexedDB as Record<string, unknown>)[info.name] = stores;
    }
    // Typed arrays and CryptoKeys serialise lossy; record their presence so key material is still visible.
    const hex = (bytes: Uint8Array) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    return JSON.stringify(out, (_k, v) => {
      if (v instanceof ArrayBuffer) return { bytesHex: hex(new Uint8Array(v)) };
      if (ArrayBuffer.isView(v)) return { bytesHex: hex(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
      if (v instanceof CryptoKey) return { cryptoKey: v.type, extractable: v.extractable };
      return v;
    });
  });
}

/** Rendered text plus serialised DOM: what a user or page script can see right now. */
export async function pageSurface(page: Page): Promise<string> {
  return `${await page.locator('body').innerText().catch(() => '')}\n${await page.content()}`;
}

/** Plaintext workspace key-bag markers; protected state in the browser must be encrypted, so these never appear. */
export const BROWSER_KEY_MARKERS: readonly string[] = ['nstack-key-bag', 'key_b64url'];

/** Key material checks: no synthetic private key (nsec or hex) and no plaintext key bag anywhere the page can reach. */
export function keyMaterialFindings(surface: string, identities: Identity[]): string[] {
  const findings: string[] = BROWSER_KEY_MARKERS.filter((marker) => surface.includes(marker)).map((marker) => `plaintext key-bag marker ${marker}`);
  for (const identity of identities) {
    const hex = Buffer.from(secretOf(identity.nsec)).toString('hex');
    if (surface.includes(identity.nsec)) findings.push(`nsec of ${identity.npub.slice(0, 16)}`);
    if (surface.toLowerCase().includes(hex)) findings.push(`hex secret of ${identity.npub.slice(0, 16)}`);
  }
  return findings;
}

export function scanProfileRequests(profile: Profile, scanner: CanaryScanner): CanaryHit[] {
  return [
    ...profile.requests.flatMap((request, index) => scanner.scan(`${profile.name}:request#${index} ${request.method} ${new URL(request.url).pathname}`,
      Buffer.concat([Buffer.from(`${request.url}\n`), request.bodyBase64 ? Buffer.from(request.bodyBase64, 'base64') : Buffer.alloc(0)]))),
    ...profile.frames.filter((frame) => frame.direction === 'sent').flatMap((frame, index) => scanner.scan(`${profile.name}:ws-sent#${index} ${new URL(frame.url).pathname}`, frame.payload)),
  ];
}

export function writeProfileEvidence(dir: string, profile: Profile) {
  mkdirSync(dir, { recursive: true });
  const counts: Record<string, number> = {};
  for (const call of profile.signerCalls) {
    const key = `${call.op}${call.kind === undefined ? '' : `:${call.kind}`}${call.allowed ? '' : ':DENIED'}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  writeFileSync(join(dir, `signer-${profile.name}.json`), JSON.stringify({ signer: SIGNER_KIND, npub: profile.npub, origin: profile.origin, counts }, null, 2) + '\n');
  // Request bodies are ciphertext when the client is correct; kept only in the ignored run evidence.
  writeFileSync(join(dir, `requests-${profile.name}.json`), JSON.stringify(profile.requests, null, 2) + '\n');
  writeFileSync(join(dir, `responses-${profile.name}.json`), JSON.stringify(profile.responses, null, 2) + '\n');
  writeFileSync(join(dir, `ws-frames-${profile.name}.json`), JSON.stringify(profile.frames.map((frame) => ({ ...frame, url: redactSocketUrl(frame.url) })), null, 2) + '\n');
  writeFileSync(join(dir, `ws-opens-${profile.name}.json`), JSON.stringify(profile.socketOpens.map((open) => ({ ...open, url: redactSocketUrl(open.url) })), null, 2) + '\n');
  writeFileSync(join(dir, `egress-${profile.name}.json`), JSON.stringify(profile.egress, null, 2) + '\n');
}
