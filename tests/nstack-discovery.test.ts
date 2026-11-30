import { afterEach, describe, expect, test } from 'bun:test';
import { nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { buildOpenApiDocument } from '../src/openapi';
import { createApp } from '../src/server';
import { buildNstackServiceDiscovery, resetNstackHealthCacheForTest } from '../src/services/nstack-discovery';

const original = structuredClone(config.nstack);

afterEach(() => {
  Object.assign(config.nstack, structuredClone(original));
  resetNstackHealthCacheForTest();
});

function fixtureCredentialUrl(origin: string): string {
  const url = new URL(origin);
  url.username = 'fixture';
  url.password = 'fixture';
  return url.toString();
}

function runtimeConfig() {
  const runtime = structuredClone(config);
  runtime.directHttpsUrl = 'https://tower.example.test';
  runtime.service.npub = 'npub1publicserviceidentity';
  runtime.tower.name = 'Example Nstack';
  runtime.nstack.descriptorCacheTtlSeconds = 30;
  return runtime;
}

describe('Nstack service discovery v1', () => {
  test('reports only explicitly configured services and truthful enabled features', async () => {
    const runtime = runtimeConfig();
    runtime.nstack.relay = { enabled: true, publicOrigin: 'wss://relay.example.test', healthUrl: 'http://relay:8080/', version: '0.10.0' };
    runtime.nstack.blossom = {
      enabled: true, publicOrigin: 'https://blossom.example.test', healthUrl: 'http://blossom:3000/', version: '6.4.1',
      mediaEnabled: false, listEnabled: true, mirrorEnabled: true, reportEnabled: false,
    };
    const requested: string[] = [];
    const descriptor = await buildNstackServiceDiscovery({
      config: runtime,
      now: () => new Date('2026-10-19T00:00:00.000Z'),
      fetchImpl: (async (url: string | URL | Request) => { requested.push(String(url)); return new Response('ok'); }) as typeof fetch,
    });

    expect(descriptor.schema).toBe('org.wingman.nstack.services');
    expect(descriptor.schema_version).toBe(1);
    expect(descriptor.services.map((service) => service.id)).toEqual(['tower', 'relay', 'blossom']);
    expect(requested).toEqual(['http://relay:8080/', 'http://blossom:3000/']);
    const blossom = descriptor.services.find((service) => service.id === 'blossom')!;
    expect(blossom.features.buds).toEqual([1, 2, 4, 6, 8, 11, 12]);
    expect(blossom.capabilities).toContain('blob.list');
    expect(blossom.capabilities).not.toContain('blob.media');
    expect(blossom.capabilities).not.toContain('blob.report');
    expect(blossom.availability.status).toBe('available');
  });

  test('advertises the generic App Data runtime only where an operator configured its connection', async () => {
    const tower = async (env: Record<string, string>) => (await buildNstackServiceDiscovery({
      config: runtimeConfig(), env, now: () => new Date('2026-10-19T00:00:00.000Z'), fetchImpl: (async () => new Response('ok')) as typeof fetch,
    })).services.find((service) => service.id === 'tower')!;
    expect((await tower({})).capabilities).not.toContain('app-data.v5');
    expect((await tower({ NSTACK_APP_DATA_RUNTIME_URL: '  ' })).capabilities).not.toContain('app-data.v5');
    expect((await tower({ NSTACK_APP_DATA_RUNTIME_URL: 'postgres://runtime@db/app' })).capabilities).toContain('app-data.v5');
  });

  test('advertises only an explicit safe Autopilot HTTPS origin without claiming health', async () => {
    const runtime = runtimeConfig();
    runtime.nstack.autopilotPublicOrigin = 'https://autopilot.example.test';
    const descriptor = await buildNstackServiceDiscovery({ config: runtime });
    expect(descriptor.services.find(service => service.kind === 'autopilot')).toMatchObject({
      id: 'autopilot', endpoint: 'https://autopilot.example.test', protocols: ['https', 'nip-98'],
      availability: { status: 'unknown', checked_at: null },
    });
    for (const origin of ['', 'http://autopilot.example.test', fixtureCredentialUrl('https://autopilot.example.test'), 'https://autopilot.example.test/private']) {
      runtime.nstack.autopilotPublicOrigin = origin;
      expect((await buildNstackServiceDiscovery({ config: runtime })).services.some(service => service.kind === 'autopilot')).toBe(false);
    }
  });

  test('omits disabled, malformed, credentialed and non-root public origins', async () => {
    const runtime = runtimeConfig();
    runtime.nstack.relay = { enabled: true, publicOrigin: 'https://not-a-websocket.example.test', healthUrl: '', version: '0.10.0' };
    runtime.nstack.blossom = {
      enabled: true, publicOrigin: fixtureCredentialUrl('https://blossom.example.test/private'), healthUrl: '', version: '6.4.1',
      mediaEnabled: true, listEnabled: true, mirrorEnabled: true, reportEnabled: true,
    };
    const descriptor = await buildNstackServiceDiscovery({ config: runtime });
    expect(descriptor.services.map((service) => service.id)).toEqual(['tower']);

    runtime.nstack.relay.enabled = false;
    runtime.nstack.relay.publicOrigin = 'wss://relay.example.test';
    runtime.nstack.blossom.enabled = false;
    runtime.nstack.blossom.publicOrigin = 'https://blossom.example.test';
    expect((await buildNstackServiceDiscovery({ config: runtime })).services.map((service) => service.id)).toEqual(['tower']);
  });

  test('uses deterministic partial availability without exposing health topology', async () => {
    const runtime = runtimeConfig();
    runtime.nstack.relay = { enabled: true, publicOrigin: 'wss://relay.example.test', healthUrl: 'http://relay:8080/operator/health', version: '0.10.0' };
    runtime.nstack.blossom.enabled = false;
    const descriptor = await buildNstackServiceDiscovery({
      config: runtime,
      now: () => new Date('2026-10-19T00:00:00.000Z'),
      fetchImpl: (async () => { throw new Error('offline'); }) as typeof fetch,
    });
    const encoded = JSON.stringify(descriptor);
    expect(descriptor.services.find((service) => service.id === 'relay')?.availability).toEqual({
      status: 'unavailable', checked_at: '2026-10-19T00:00:00.000Z',
    });
    expect(encoded).not.toContain('http://relay:8080');
    expect(encoded).not.toContain('token');
    expect(encoded).not.toContain('secret');
    expect(encoded).not.toContain('signed_event');
  });

  test('route ignores hostile forwarding headers and publishes cache semantics', async () => {
    config.nstack.relay.enabled = true;
    config.nstack.relay.publicOrigin = 'wss://relay.example.test';
    config.nstack.relay.healthUrl = '';
    config.nstack.blossom.enabled = true;
    config.nstack.blossom.publicOrigin = 'https://blossom.example.test';
    config.nstack.blossom.healthUrl = '';
    const response = await createApp().request('http://localhost/.well-known/nstack.json', {
      headers: { Host: 'evil.example', 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'http' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=30, stale-if-error=60');
    const body = await response.json();
    expect(body.services.find((service: any) => service.id === 'relay').endpoint).toBe('wss://relay.example.test');
    expect(body.services.find((service: any) => service.id === 'blossom').endpoint).toBe('https://blossom.example.test');
    expect(JSON.stringify(body)).not.toContain('evil.example');
    expect(body).not.toHaveProperty('workspaces');
    expect(body).not.toHaveProperty('users');
  });

  test('OpenAPI publishes the canonical unauthenticated contract', () => {
    const api = buildOpenApiDocument('https://tower.example.test');
    expect(api.paths['/.well-known/nstack.json'].get.security).toEqual([]);
    expect(api.components.schemas.NstackServiceDiscoveryV1.properties.schema_version.const).toBe(1);
  });
});

test('private GRasp discovery pins FIPS and exposes no repository or membership inventory',async()=>{
 const runtime=runtimeConfig();
 const endpoint='http://'+nip19.npubEncode('b'.repeat(64))+'.fips:41007';
 runtime.nstack.grasp={enabled:true,publicOrigin:endpoint,healthUrl:'http://grasp:7334/',version:'3.0.1-b990d218'};
 const descriptor=await buildNstackServiceDiscovery({config:runtime,fetchImpl:(async()=>new Response('{}')) as typeof fetch});
 expect(descriptor.services.find(s=>s.id==='grasp')).toMatchObject({endpoint,kind:'grasp',features:{private:true,grasps:[1,2,8]},availability:{status:'available'}});
 expect(JSON.stringify(descriptor)).not.toContain('http://grasp:7334');
 for(const unsafe of ['http://public.example','http://npub1invalid.fips:41007',endpoint+'/repository',endpoint+'?token=secret']){
  runtime.nstack.grasp.publicOrigin=unsafe;
  expect((await buildNstackServiceDiscovery({config:runtime})).services.some(s=>s.id==='grasp')).toBe(false);
 }
});

test('FIPS-only discovery includes Tower and enabled public modules with explicit peer pins',async()=>{
 const peer=nip19.npubEncode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
 const runtime=runtimeConfig();runtime.directHttpsUrl='';
 runtime.nstack.relay={...runtime.nstack.relay,enabled:true,publicOrigin:`ws://${peer}.fips:43112`,healthUrl:''};
 runtime.nstack.blossom={...runtime.nstack.blossom,enabled:true,publicOrigin:`http://${peer}.fips:43113`,healthUrl:''};
 runtime.nstack.grasp={...runtime.nstack.grasp,enabled:true,publicOrigin:`http://${peer}.fips:43114`,healthUrl:''};
 const env={TOWER_FIPS_ENABLED:'true',TOWER_FIPS_NODE_NPUB:peer,TOWER_FIPS_MESH_ADDRESS:'fd13:2f39:a98c:31ba:addb:a652:5f5d:43f2',TOWER_FIPS_PORT:'43110'};
 const discovery=await buildNstackServiceDiscovery({config:runtime,env});
 expect(discovery.services.map(s=>s.id)).toEqual(['tower','grasp','relay','blossom']);
 for(const service of discovery.services){expect(service.transport?.peer_npub).toBe(peer);expect(service.protocols).toContain('fips');}
 runtime.nstack.relay.publicOrigin='ws://npub1bad.fips:43112';
 expect((await buildNstackServiceDiscovery({config:runtime,env})).services.some(s=>s.id==='relay')).toBe(false);
});
