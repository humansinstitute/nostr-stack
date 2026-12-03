// Two independent browser clients for the isolated stack: separate origins (webA/webB ports) and
// separate persistent Chromium profiles, each with a NIP-07 window.nostr signer for one synthetic
// user. Keys stay in this harness process; the page only receives signatures and NIP-44 results.
//
//   bun scripts/encryption-isolation/web-contexts.ts <run> [--headed] [--hold]
// Library use: import { openClients } from './web-contexts'.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { finalizeEvent, getPublicKey, nip19, nip44, type EventTemplate } from 'nostr-tools';
import type { RunConfig, RunSecrets } from './lib';
import { egressLaunchOptions, installEgressBoundary, startDenyProxy, type EgressAudit } from './workflow/egress';

const TOWER_ROOT = resolve(import.meta.dir, '../..');

export type Client = { label: 'A' | 'B'; npub: string; origin: string; context: BrowserContext; page: Page };

export function secretOf(nsec: string): Uint8Array {
  const decoded = nip19.decode(nsec);
  if (decoded.type !== 'nsec') throw new Error('invalid synthetic identity');
  return decoded.data;
}

const SIGNER_SHIM = `(() => {
  const call = (op, ...args) => window.__encIsoSigner(op, ...args);
  window.nostr = {
    getPublicKey: () => call('getPublicKey'),
    signEvent: (event) => call('signEvent', event),
    nip44: { encrypt: (peer, text) => call('nip44.encrypt', peer, text), decrypt: (peer, text) => call('nip44.decrypt', peer, text) },
  };
})();`;

export type SignerAudit = (entry: { op: string; kind?: number; allowed: boolean }) => void;

// `secret` may be a getter so a test can model an account switch inside the same signer provider.
export async function attachSigner(context: BrowserContext, secretSource: Uint8Array | (() => Uint8Array), origin: string, audit: SignerAudit = () => {}) {
  await context.exposeBinding('__encIsoSigner', async ({ frame }, op: string, ...args: unknown[]) => {
    const secret = typeof secretSource === 'function' ? secretSource() : secretSource;
    const pubkey = getPublicKey(secret);
    // Only the run's own client origin may use this identity.
    const allowed = new URL(frame.url()).origin === origin;
    audit({ op, kind: op === 'signEvent' ? Number((args[0] as EventTemplate | undefined)?.kind) : undefined, allowed });
    if (!allowed) throw new Error('signer denied for foreign origin');
    if (op === 'getPublicKey') return pubkey;
    if (op === 'signEvent') return finalizeEvent(args[0] as EventTemplate, secret);
    if (op === 'nip44.encrypt') return nip44.encrypt(String(args[1]), nip44.getConversationKey(secret, String(args[0])));
    if (op === 'nip44.decrypt') return nip44.decrypt(String(args[1]), nip44.getConversationKey(secret, String(args[0])));
    throw new Error(`unsupported signer operation ${op}`);
  });
  await context.addInitScript(SIGNER_SHIM);
}

export async function openClients(runId: string, options: { headed?: boolean } = {}): Promise<Client[]> {
  const dir = join(TOWER_ROOT, 'tmp/encryption-isolation', runId);
  const config = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunConfig;
  const secrets = JSON.parse(readFileSync(join(dir, 'private/secrets.json'), 'utf8')) as RunSecrets;
  const clients: Client[] = [];
  for (const [label, role, identity] of [['A', 'webA', secrets.identities.userA], ['B', 'webB', secrets.identities.userB]] as const) {
    const origin = config.urls[role];
    const profile = join(dir, 'browsers', role);
    mkdirSync(profile, { recursive: true });
    // Installed Google Chrome by default (no browser download); each client gets its own run-owned
    // profile, so the operator's normal Chrome profile is never opened. Override with ENC_ISO_BROWSER_CHANNEL.
    // Same egress boundary as the workflow profiles, before the first navigation.
    const allowed = [origin, config.urls.tower, config.urls.relay];
    const egress: EgressAudit = { allowed: 0, blocked: {} };
    const proxy = await startDenyProxy(egress);
    const context = await chromium.launchPersistentContext(profile, {
      channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: !options.headed, viewport: { width: 1280, height: 860 },
      ...egressLaunchOptions(allowed, proxy),
    }).catch(async (error) => { await proxy.close(); throw error; });
    context.on('close', () => void proxy.close());
    await installEgressBoundary(context, allowed, egress);
    await attachSigner(context, secretOf(identity.nsec), origin);
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    clients.push({ label, npub: identity.npub, origin, context, page });
  }
  return clients;
}

if (import.meta.main) {
  const [runId, ...flags] = Bun.argv.slice(2);
  if (!runId) throw new Error('usage: web-contexts.ts <run> [--headed] [--hold]');
  const clients = await openClients(runId, { headed: flags.includes('--headed') });
  const evidence = join(TOWER_ROOT, 'tmp/encryption-isolation', runId, 'evidence');
  mkdirSync(evidence, { recursive: true });
  for (const client of clients) {
    const signerNpub = await client.page.evaluate(async () => (window as unknown as { nostr: { getPublicKey(): Promise<string> } }).nostr.getPublicKey());
    const storage = await client.page.evaluate(() => ({ origin: location.origin, idb: typeof indexedDB !== 'undefined' }));
    await client.page.screenshot({ path: join(evidence, `web-${client.label}.png`) });
    console.log(JSON.stringify({ client: client.label, origin: storage.origin, user: client.npub, signerPubkeyHex: signerNpub, title: await client.page.title() }));
  }
  if (!flags.includes('--hold')) for (const client of clients) await client.context.close();
  else console.log('[enc-iso] holding browser contexts open; Ctrl-C to exit');
}
