import {canonicalFipsOrigin} from '../fips-endpoint';
import {readFipsIngressConfig} from '../fips-ingress';
import { inboxApiEnabled } from './notification-core';
import { agentNotificationApiEnabled } from './agent-notifications';
import { config } from '../config';
import { getTowerBuildInfo } from '../build-info';
import type { NstackServiceAvailability, NstackServiceDescriptor, NstackServiceDiscoveryV1 } from '../types';

const DESCRIPTOR_SCHEMA = 'org.wingman.nstack.services' as const;
const HEALTH_TIMEOUT_MS = 1_500;

type DiscoveryConfig = typeof config;
type FetchLike = typeof fetch;
type HealthCacheEntry = { expiresAt: number; value: { status: NstackServiceAvailability; checked_at: string } };
const healthCache = new Map<string, HealthCacheEntry>();

function configuredPublicOrigin(value: string, kind: 'https' | 'wss'): string | null {
  try {
    if (!value) return null;
    const url = new URL(value);
    const fips=canonicalFipsOrigin(value,kind==='wss');
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const allowed = kind === 'https'
      ? (url.protocol === 'https:' || ((local||fips) && url.protocol === 'http:'))
      : (url.protocol === 'wss:' || ((local||fips) && url.protocol === 'ws:'));
    if (!allowed || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The generic App Data runtime is advertised only where an operator configured its runtime connection. */
function appDataRuntimeConfigured(env: Record<string, string | undefined>): boolean {
  return Boolean(String(env.NSTACK_APP_DATA_RUNTIME_URL || '').trim());
}

export function configuredGraspOrigin(value: string): string | null { return configuredPublicOrigin(value,'https'); }

function configuredHealthUrl(value: string): string | null {
  try {
    if (!value) return null;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return null;
    return url.toString();
  } catch {
    return null;
  }
}

async function availability(
  cacheKey: string,
  healthUrl: string,
  ttlSeconds: number,
  fetchImpl: FetchLike,
  now: () => Date,
): Promise<{ status: NstackServiceAvailability; checked_at: string | null }> {
  const url = configuredHealthUrl(healthUrl);
  if (!url) return { status: 'unknown', checked_at: null };
  const nowMs = now().getTime();
  const cached = healthCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) return cached.value;
  const checked_at = new Date(nowMs).toISOString();
  let status: NstackServiceAvailability = 'unavailable';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: ['relay', 'grasp'].includes(cacheKey) ? 'application/nostr+json' : 'application/json, text/html;q=0.5' },
      signal: controller.signal,
    });
    status = response.ok ? 'available' : 'unavailable';
  } catch {
    status = 'unavailable';
  } finally {
    clearTimeout(timer);
  }
  const value = { status, checked_at };
  healthCache.set(cacheKey, { value, expiresAt: nowMs + ttlSeconds * 1_000 });
  return value;
}

export function resetNstackHealthCacheForTest() {
  healthCache.clear();
}

export async function buildNstackServiceDiscovery(
  input: {
    config?: DiscoveryConfig;
    fetchImpl?: FetchLike;
    now?: () => Date;
    env?: Record<string,string|undefined>;
    legacyDomainInstalled?: boolean;
  } = {},
): Promise<NstackServiceDiscoveryV1> {
  const runtime = input.config ?? config;
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? (() => new Date());
  const ttl = runtime.nstack.descriptorCacheTtlSeconds;
  const services: NstackServiceDescriptor[] = [];

  let fipsTower=null;try{fipsTower=readFipsIngressConfig(input.env??process.env);}catch{}
  const towerOrigin = configuredPublicOrigin(runtime.directHttpsUrl, 'https') || fipsTower?.origin;
  if (towerOrigin) {
    services.push({
      id: 'tower',
      kind: 'tower',
      endpoint: towerOrigin,
      version: getTowerBuildInfo().version || 'unknown',
      protocols: ['https', 'nip-98'],
      capabilities: ['workspace.authenticated_discovery', 'workspaces.core.v1', 'records.sync', 'storage.private', ...(input.legacyDomainInstalled === false ? [...(appDataRuntimeConfigured(input.env ?? process.env) ? ['app-data.v5','app-installation.v1','app-resources.v1'] : [])] : ['flightdeck.pg', ...(inboxApiEnabled() ? ['notifications.inbox.v1'] : []), ...(agentNotificationApiEnabled() ? ['agent_notifications.v1'] : []), ...(appDataRuntimeConfigured(input.env ?? process.env) ? ['app-data.v5'] : [])])],
      features: { nips: [98] },
      availability: { status: 'available', checked_at: now().toISOString() },
    });
  }

  // Public metadata only. Each consumer must still authenticate owner access.
  const autopilotOrigin = configuredPublicOrigin(runtime.nstack.autopilotPublicOrigin, 'https');
  if (autopilotOrigin) {
    services.push({
      id: 'autopilot', kind: 'autopilot', endpoint: autopilotOrigin, version: '1',
      protocols: ['https', 'nip-98'], capabilities: ['agents.read'],
      features: { nips: [98] }, availability: { status: 'unknown', checked_at: null },
    });
  }

  // Selected FIPS services never acquire a public fallback. This descriptor
  // contains service topology only, never private repository/member listings.
  const graspOrigin = runtime.nstack.grasp.enabled
    ? configuredGraspOrigin(runtime.nstack.grasp.publicOrigin) : null;
  if (graspOrigin) {
    services.push({
      id: 'grasp', kind: 'grasp', endpoint: graspOrigin,
      version: runtime.nstack.grasp.version,
      protocols: ['git-smart-http', 'nostr-relay', 'nip-42', 'nip-98'],
      capabilities: ['git.clone', 'git.fetch', 'git.push', 'repository.private', 'review.nip34'],
      features: { nips: [1, 11, 34, 42, 98], grasps: [1, 2, 8], private: true },
      availability: await availability('grasp', runtime.nstack.grasp.healthUrl, ttl, fetchImpl, now),
    });
  }

  const relayOrigin = runtime.nstack.relay.enabled
    ? configuredPublicOrigin(runtime.nstack.relay.publicOrigin, 'wss')
    : null;
  if (relayOrigin) {
    services.push({
      id: 'relay',
      kind: 'nostr_relay',
      endpoint: relayOrigin,
      version: runtime.nstack.relay.version,
      protocols: ['nostr-relay'],
      capabilities: ['events.publish', 'events.query', 'events.subscribe', 'events.persist'],
      features: { nips: [1, 2, 9, 11, 12, 15, 16, 20, 22, 33, 40, 42] },
      availability: await availability('relay', runtime.nstack.relay.healthUrl, ttl, fetchImpl, now),
    });
  }

  const blossomOrigin = runtime.nstack.blossom.enabled
    ? configuredPublicOrigin(runtime.nstack.blossom.publicOrigin, 'https')
    : null;
  if (blossomOrigin) {
    const buds = [1, 2, 6, 8, 11, 12];
    const capabilities = ['blob.get', 'blob.head', 'blob.upload', 'blob.delete'];
    if (runtime.nstack.blossom.listEnabled) capabilities.push('blob.list');
    if (runtime.nstack.blossom.mirrorEnabled) { buds.push(4); capabilities.push('blob.mirror'); }
    if (runtime.nstack.blossom.mediaEnabled) { buds.push(5); capabilities.push('blob.media'); }
    if (runtime.nstack.blossom.reportEnabled) { buds.push(9); capabilities.push('blob.report'); }
    buds.sort((a, b) => a - b);
    services.push({
      id: 'blossom',
      kind: 'blossom',
      endpoint: blossomOrigin,
      version: runtime.nstack.blossom.version,
      protocols: ['blossom'],
      capabilities,
      features: { buds },
      availability: await availability('blossom', runtime.nstack.blossom.healthUrl, ttl, fetchImpl, now),
    });
  }

  const transportEnv=input.env??process.env;
  for(const service of services){
    const fips=canonicalFipsOrigin(service.endpoint,service.id==='relay');
    if(fips){service.transport={kind:'fips',peer_npub:fips.peer_npub,port:fips.port};service.transports={fips:{endpoint:service.endpoint,peer_npub:fips.peer_npub,port:fips.port}};service.protocols=[...service.protocols.map(p=>p==='https'?'http':p),'fips'];}
    else if(['https:','wss:'].includes(new URL(service.endpoint).protocol)){
      service.transports={https:service.endpoint};
      if(fipsTower&&(service.id==='tower'||transportEnv.NSTACK_MODULE_FIPS_ROUTES==='true'&&['relay','blossom','grasp'].includes(service.id))){
        const port=service.id==='tower'?fipsTower.port:Number(transportEnv[service.id==='relay'?'NSTACK_RELAY_FIPS_PORT':service.id==='blossom'?'NSTACK_BLOSSOM_FIPS_PORT':'NSTACK_GRASP_FIPS_PORT']);
        if(Number.isInteger(port)&&port>=1&&port<=65535)service.transports.fips={endpoint:`${service.id==='relay'?'ws':'http'}://${fipsTower.nodeNpub}.fips:${port}`,peer_npub:fipsTower.nodeNpub,port};
      }
    }
  }
  return {
    schema: DESCRIPTOR_SCHEMA,
    schema_version: 1,
    generated_at: now().toISOString(),
    cache_ttl_seconds: ttl,
    stack: { tower_npub: runtime.service.npub || null, name: runtime.tower.name },
    services,
  };
}
