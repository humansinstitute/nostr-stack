import { nip19 } from 'nostr-tools';

// Settings for scripts/nstack-smoke.ts, validated before any network or signing.
// Problems name the setting but never echo its value (origins may carry credentials).
export type SmokeSettings = {
  towerOrigin: string;
  relayOrigin: string;
  blossomOrigin: string;
  expectedTowerEndpoint: string;
  expectedRelayEndpoint: string;
  expectedBlossomEndpoint: string;
  secret: Uint8Array;
};

type Env = Record<string, string | undefined>;
const HTTP = ['http:', 'https:'];
const WS = ['ws:', 'wss:'];

function origin(env: Env, name: string, protocols: string[], purpose: string, problems: string[]): string {
  const value = String(env[name] || '').trim();
  const expected = `root ${protocols.join(' or ')} origin`;
  if (!value) { problems.push(`${name} is not set: ${purpose} (${expected})`); return ''; }
  let url: URL;
  try { url = new URL(value); } catch { problems.push(`${name} is not a valid URL: expected a ${expected}`); return ''; }
  if (!protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    problems.push(`${name} must be a ${expected} without credentials, path, query or fragment`);
    return '';
  }
  return url.origin;
}

function optionalOrigin(env: Env, name: string, protocols: string[], fallback: string, problems: string[]): string {
  if (!String(env[name] || '').trim()) return fallback;
  return origin(env, name, protocols, '', problems);
}

export function readSmokeSettings(env: Env): { ok: true; settings: SmokeSettings } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const towerOrigin = origin(env, 'NSTACK_SMOKE_TOWER_ORIGIN', HTTP, 'NStack origin to test, e.g. http://127.0.0.1:3100', problems);
  const relayOrigin = origin(env, 'NSTACK_SMOKE_RELAY_ORIGIN', WS, 'relay sidecar origin, e.g. ws://127.0.0.1:7777', problems);
  const blossomOrigin = origin(env, 'NSTACK_SMOKE_BLOSSOM_ORIGIN', HTTP, 'Blossom sidecar origin, e.g. http://127.0.0.1:3002', problems);
  const expectedTowerEndpoint = optionalOrigin(env, 'NSTACK_SMOKE_EXPECTED_TOWER_ENDPOINT', HTTP, towerOrigin, problems);
  const expectedRelayEndpoint = optionalOrigin(env, 'NSTACK_SMOKE_EXPECTED_RELAY_ENDPOINT', WS, relayOrigin, problems);
  const expectedBlossomEndpoint = optionalOrigin(env, 'NSTACK_SMOKE_EXPECTED_BLOSSOM_ENDPOINT', HTTP, blossomOrigin, problems);
  let secret: Uint8Array | null = null;
  const nsec = String(env.NSTACK_SMOKE_NSEC || '').trim();
  if (!nsec) {
    problems.push('NSTACK_SMOKE_NSEC is not set: a disposable nsec supplied outside tracked files');
  } else {
    try {
      const decoded = nip19.decode(nsec);
      if (decoded.type === 'nsec') secret = decoded.data;
    } catch { /* reported below without the value */ }
    if (!secret) problems.push('NSTACK_SMOKE_NSEC is not a valid nsec');
  }
  if (problems.length || !secret) return { ok: false, problems };
  return { ok: true, settings: { towerOrigin, relayOrigin, blossomOrigin, expectedTowerEndpoint, expectedRelayEndpoint, expectedBlossomEndpoint, secret } };
}

export function formatSmokeProblems(problems: string[]): string {
  return [
    'nstack:smoke cannot start; fix these settings (nothing was contacted or signed):',
    ...problems.map((problem) => `  - ${problem}`),
    'This smoke covers NStack plus its relay and Blossom sidecars (see docs/nstack-services.md).',
    'For an NStack-only setup without sidecars, check GET <origin>/health instead.',
  ].join('\n');
}
