import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import postgres from 'postgres';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { createApp } from '../src/server';
// Legacy fixture without the runtime schema and without agent classifications: explicit, test-only ceiling provider.
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';
import { authorizeFlightDeckPgOperation, resolveOrCreateFlightDeckPgActor } from '../src/services/flightdeck-pg-authorization';
import { createFlightDeckPgWorkspaceMember, listVisibleFlightDeckPgChannels, listVisibleFlightDeckPgScopes } from '../src/services/flightdeck-pg-api';
import { expandFlightDeckPgAccessLevel, setupFlightDeckPgDevWorkspace } from '../src/services/flightdeck-pg-setup';

const TEST_DB = process.env.TEST_DB_NAME || 'coworker_v4_test_flightdeck_pg_setup';

let sql: ReturnType<typeof postgres>;
let app: ReturnType<typeof createApp>;
const adminSecret = new Uint8Array(32).fill(41);
const ADMIN_NPUB = nip19.npubEncode(getPublicKey(adminSecret));
const originalAdminNpub = config.adminNpub;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function testNpub(label: string): string {
  return nip19.npubEncode(sha256Hex(label));
}

function authHeader(path: string, method: string, secret: Uint8Array, body?: unknown) {
  const tags = [
    ['u', `http://localhost${path}`],
    ['method', method.toUpperCase()],
  ];
  if (body !== undefined) {
    tags.push(['payload', sha256Hex(JSON.stringify(body))]);
  }
  const event = finalizeEvent({
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
  }, secret);
  return `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`;
}

async function requestJson(path: string, method: 'POST', body: unknown) {
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: authHeader(path, method, adminSecret, body),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { res, json };
}

function splitSqlStatements(migration: string): string[] {
  const statements: string[] = [];
  let current = '';
  let dollarQuote: string | null = null;
  let singleQuoted = false;
  let doubleQuoted = false;
  let lineComment = false;

  for (let i = 0; i < migration.length; i += 1) {
    const char = migration[i];
    const next = migration[i + 1];

    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
        current += char;
      }
      continue;
    }

    if (!singleQuoted && !doubleQuoted && !dollarQuote && char === '-' && next === '-') {
      lineComment = true;
      i += 1;
      continue;
    }

    if (!singleQuoted && !doubleQuoted && char === '$') {
      const match = migration.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (match) {
        const tag = match[0];
        if (dollarQuote === tag) {
          dollarQuote = null;
        } else if (!dollarQuote) {
          dollarQuote = tag;
        }
        current += tag;
        i += tag.length - 1;
        continue;
      }
    }

    current += char;

    if (dollarQuote) continue;

    if (!doubleQuoted && char === "'" && migration[i - 1] !== '\\') {
      singleQuoted = !singleQuoted;
      continue;
    }
    if (!singleQuoted && char === '"') {
      doubleQuoted = !doubleQuoted;
      continue;
    }
    if (!singleQuoted && !doubleQuoted && char === ';') {
      const statement = current.slice(0, -1).trim();
      if (statement) statements.push(statement);
      current = '';
    }
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

async function runMigrations() {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const migration = readFileSync(join(__dirname, '../src/schema/001_init.sql'), 'utf-8');
  const statements = splitSqlStatements(migration);
  for (const stmt of statements) {
    await sql.unsafe(stmt);
  }
}

beforeAll(async () => {
  const adminOpts: Parameters<typeof postgres>[0] = {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: 'postgres',
  };
  if (process.env.DB_USER) adminOpts.username = process.env.DB_USER;
  if (process.env.DB_PASSWORD) adminOpts.password = process.env.DB_PASSWORD;

  const admin = postgres(adminOpts);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.unsafe(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }

  const testOpts: Parameters<typeof postgres>[0] = {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: TEST_DB,
  };
  if (process.env.DB_USER) testOpts.username = process.env.DB_USER;
  if (process.env.DB_PASSWORD) testOpts.password = process.env.DB_PASSWORD;

  sql = postgres(testOpts);
  setDb(sql);
  await runMigrations();
  config.adminNpub = ADMIN_NPUB;
  app = createApp({ agentCeiling: unclassifiedFixtureCeiling });
});

afterAll(async () => {
  config.adminNpub = originalAdminNpub;
  await closeDb();
});

describe('Flight Deck PG setup workspace bootstrap', () => {
  test('bootstrap cannot resurrect a retired member or restore their old access', async () => {
    const input = {
      towerServiceNpub: testNpub('retired-setup-tower'),
      workspaceServiceNpub: testNpub('retired-setup-workspace'),
      workspaceOwnerNpub: testNpub('retired-setup-owner'),
      appNpub: testNpub('retired-setup-app'),
      creatorNpub: testNpub('retired-setup-creator'),
      workspaceName: 'Retired setup member',
      secondActorNpub: testNpub('retired-setup-second'),
      secondActorDisplayName: 'Retired member',
    };
    const result = await setupFlightDeckPgDevWorkspace(input, sql);
    const [actor] = await sql`SELECT id FROM flightdeck_pg_actors WHERE npub=${input.secondActorNpub}`;
    const [creator] = await sql`SELECT id FROM flightdeck_pg_actors WHERE npub=${input.creatorNpub}`;
    const { prepareStorageObjectForAuthorizedOwner, canAccessStorageObject, writeStorageObject, completeStorageObject } = await import('../src/services/storage');
    const storage = await prepareStorageObjectForAuthorizedOwner({
      owner_npub: input.workspaceOwnerNpub, content_type: 'text/plain',
    }, input.secondActorNpub, { workspaceId: result.workspace_id });
    expect((await canAccessStorageObject(storage.id, input.secondActorNpub))?.id).toBe(storage.id);
    await sql`INSERT INTO flightdeck_pg_workspace_member_removals (workspace_id,actor_id,removed_by_actor_id)
      VALUES (${result.workspace_id},${actor.id},${creator.id})`;
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${result.workspace_id} AND actor_id=${actor.id}`;
    expect(await canAccessStorageObject(storage.id, input.secondActorNpub)).toBeNull();
    expect(await writeStorageObject(storage.id, new Uint8Array([1]), input.secondActorNpub)).toBeNull();
    expect(await completeStorageObject(storage.id, {}, input.secondActorNpub)).toBeNull();
    await expect(setupFlightDeckPgDevWorkspace(input, sql)).rejects.toThrow('workspace_member_removed');
    const membership = await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${result.workspace_id} AND actor_id=${actor.id}`;
    expect(membership).toHaveLength(0);
    const groups = await sql`SELECT 1 FROM flightdeck_pg_group_memberships WHERE workspace_id=${result.workspace_id} AND actor_id=${actor.id}`;
    expect(groups).toHaveLength(0);
  });

  test('reads exact app registration for PG-only members without granting legacy owner authority', async () => {
    const memberSecret = new Uint8Array(32).fill(67);
    const memberNpub = nip19.npubEncode(getPublicKey(memberSecret));
    const setup = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: testNpub('registration-tower'), workspaceServiceNpub: testNpub('registration-workspace'),
      workspaceOwnerNpub: testNpub('registration-owner'), appNpub: testNpub('registration-app'),
      creatorNpub: ADMIN_NPUB, workspaceName: 'Registration fixture', towerBaseUrl: 'http://localhost',
    }, sql);
    await createFlightDeckPgWorkspaceMember({ workspaceId: setup.workspace_id, actorNpub: memberNpub,
      role: 'member', kind: 'human', createdByActorId: setup.actors.creator.actor_id }, sql);
    const path = `/api/v4/flightdeck-pg/workspaces/${setup.workspace_id}/app-registration`;
    const read = async (secret: Uint8Array, appNpub = setup.app_npub) => app.request(path, {
      headers: { authorization: authHeader(path, 'GET', secret), 'x-flightdeck-pg-app-npub': appNpub },
    });
    let response = await read(memberSecret);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ identity: { workspace_id: setup.workspace_id,
      workspace_owner_npub: setup.descriptor.identity.workspace_owner_npub, app_npub: setup.app_npub },
      registration: { installed: false, enabled: false, app_npub: setup.app_npub } });
    await sql`INSERT INTO workspace_apps (workspace_owner_npub, app_npub, app_name, enabled, capabilities, created_by_npub)
      VALUES (${setup.descriptor.identity.workspace_owner_npub}, ${setup.app_npub}, 'User registered app', true, '{}', ${ADMIN_NPUB})`;
    response = await read(memberSecret);
    expect(response.status).toBe(200);
    expect((await response.json()).registration).toMatchObject({ installed: true, enabled: true, app_npub: setup.app_npub });
    expect((await read(memberSecret, testNpub('wrong-registration-app'))).status).toBe(403);
    const outsider = new Uint8Array(32).fill(68);
    expect((await read(outsider)).status).toBe(403);
    const spoof = path + '?owner_npub=' + testNpub('spoof-owner') + '&app_npub=' + testNpub('spoof-app');
    const spoofResponse = await app.request(spoof, { headers: { authorization: authHeader(spoof, 'GET', memberSecret), 'x-flightdeck-pg-app-npub': setup.app_npub } });
    // Existing app query/header validation rejects a different app before exposing registration.
    expect(spoofResponse.status).toBe(403);
  });

  test('is idempotent for default group bootstrap and prints descriptor-compatible fields', async () => {
    const input = {
      towerServiceNpub: testNpub('fdpg-setup-tower'),
      workspaceServiceNpub: testNpub('fdpg-setup-workspace'),
      workspaceOwnerNpub: testNpub('fdpg-setup-owner'),
      appNpub: testNpub('fdpg-setup-app'),
      creatorNpub: testNpub('fdpg-setup-creator'),
      workspaceName: 'Flight Deck PG Setup Test',
      towerBaseUrl: 'http://localhost:3100',
    };

    const first = await setupFlightDeckPgDevWorkspace(input, sql);
    const second = await setupFlightDeckPgDevWorkspace(input, sql);

    expect(second.workspace_id).toBe(first.workspace_id);
    expect(second.descriptor_route).toBe(`/api/v4/flightdeck-pg/workspaces/${first.workspace_id}/descriptor`);
    expect(second.descriptor.identity.workspace_id).toBe(first.workspace_id);
    expect(second.descriptor.identity.tower_service_npub).toBe(input.towerServiceNpub);
    expect(second.descriptor.identity.workspace_service_npub).toBe(input.workspaceServiceNpub);
    expect(second.descriptor.identity.app_npub).toBe(input.appNpub);
    expect(second.groups.Admins).toBe(first.groups.Admins);
    expect(second.groups.Agents).toBe(first.groups.Agents);
    expect(second.groups.People).toBe(first.groups.People);
    expect(second.groups.Workspace).toBe(first.groups.Workspace);
    expect(second.smoke.scope_id).toBeNull();
    expect(second.smoke.channel_id).toBeNull();
    expect(second.channels).toEqual({});

    const [groups] = await sql<{ count: string }[]>`
      SELECT COUNT(*)::text AS count
      FROM flightdeck_pg_groups
      WHERE workspace_id = ${first.workspace_id}
        AND name IN ('Admins', 'Agents', 'People', 'Workspace')
    `;
    expect(Number(groups.count)).toBe(4);

    const [creatorWorkspaceMembership] = await sql<{ count: string }[]>`
      SELECT COUNT(*)::text AS count
      FROM flightdeck_pg_group_memberships
      WHERE workspace_id = ${first.workspace_id}
        AND group_id = ${first.groups.Workspace}
        AND actor_id = ${first.actors.creator.actor_id}
    `;
    expect(Number(creatorWorkspaceMembership.count)).toBe(1);

    const payload = JSON.stringify(second).toLowerCase();
    expect(payload).not.toContain('bearer');
    expect(payload).not.toContain('token');
    expect(payload).not.toContain('password');
    expect(payload).not.toContain('credential');
    expect(payload).not.toContain('nsec');
    expect(payload).not.toContain('private_key');
  });

  test('bootstrap and runtime repair restore only DMs navigation, preserving other explicit revocations', async () => {
    const input={towerServiceNpub:testNpub('revoked-tower'),workspaceServiceNpub:testNpub('revoked-workspace'),workspaceOwnerNpub:testNpub('revoked-owner'),appNpub:testNpub('revoked-app'),creatorNpub:testNpub('revoked-owner'),workspaceName:'Explicit revocation'};
    const setup=await setupFlightDeckPgDevWorkspace(input,sql);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${setup.workspace_id} AND principal_group_id=${setup.groups.Workspace} AND resource_type='scope'`;
    const [privateScope] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind) VALUES(${setup.workspace_id},'Restricted','project') RETURNING id`;
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_group_id,resource_type,resource_scope_id,permission,revoked_at)
      VALUES(${setup.workspace_id},'group',${setup.groups.Workspace},'scope',${privateScope.id},'scope.read',now())`;
    await setupFlightDeckPgDevWorkspace(input,sql);
    const {ensureRuntimeSchema}=await import('../src/schema/ensure-runtime-schema');
    await ensureRuntimeSchema(sql);
    const active=await sql`SELECT s.kind,s.name FROM flightdeck_pg_permission_grants g JOIN flightdeck_pg_scopes s ON s.id=g.resource_scope_id
      WHERE g.workspace_id=${setup.workspace_id} AND g.principal_group_id=${setup.groups.Workspace} AND g.resource_type='scope' AND g.revoked_at IS NULL`;
    expect(active.map(row=>[row.kind,row.name])).toEqual([['dm','DMs']]);

  });

  test('Workspace members retain login while unshared scopes remain inaccessible', async () => {
    const setup = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: testNpub('fdpg-setup-tower-2'),
      workspaceServiceNpub: testNpub('fdpg-setup-workspace-2'),
      workspaceOwnerNpub: testNpub('fdpg-setup-owner-2'),
      appNpub: testNpub('fdpg-setup-app-2'),
      creatorNpub: testNpub('fdpg-setup-creator-2'),
      workspaceName: 'Flight Deck PG Setup Access Test',
      smokeScopeName: 'Smoke Access',
      smokeChannelName: 'Smoke Channel',
    }, sql);
    const { actor: workspaceOnly } = await createFlightDeckPgWorkspaceMember({
      workspaceId: setup.workspace_id,
      actorNpub: testNpub('fdpg-setup-workspace-only'),
      role: 'member',
      kind: 'human',
      createdByActorId: setup.actors.creator.actor_id,
    }, sql);

    const [workspaceGroupMembership] = await sql<{ count: string }[]>`
      SELECT COUNT(*)::text AS count
      FROM flightdeck_pg_group_memberships
      WHERE workspace_id = ${setup.workspace_id}
        AND group_id = ${setup.groups.Workspace}
        AND actor_id = ${workspaceOnly.id}
    `;
    expect(Number(workspaceGroupMembership.count)).toBe(1);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${setup.workspace_id} AND principal_group_id IN (${setup.groups.Workspace},${setup.groups.People}) AND resource_type IN ('scope','channel')`;

    const channels = await listVisibleFlightDeckPgChannels({
      workspaceId: setup.workspace_id,
      scopeId: setup.smoke.scope_id,
      actorId: workspaceOnly.id,
      groupIds: [setup.groups.Workspace, setup.groups.People],
      limit: 20,
    }, sql);
    expect(channels).toEqual([]);

    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: workspaceOnly.npub,
      appNpub: setup.app_npub,
      workspaceId: setup.workspace_id,
      permission: 'channel.read',
      resource: { type: 'channel', channelId: setup.smoke.channel_id },
    }, sql);
    expect(decision.allowed).toBe(false);
    expect((await authorizeFlightDeckPgOperation({ actorNpub: workspaceOnly.npub, appNpub: setup.app_npub, workspaceId: setup.workspace_id, permission: 'workspace.read', resource: { type: 'workspace' } }, sql)).allowed).toBe(true);
  });

  test('access levels expand to canonical channel permission bundles', () => {
    expect(expandFlightDeckPgAccessLevel('view')).toEqual([
      'channel.read',
      'task.read',
      'doc.read',
      'file.read',
      'audio_note.read',
    ]);
    expect(expandFlightDeckPgAccessLevel('contribute')).toEqual([
      'channel.read',
      'task.read',
      'doc.read',
      'file.read',
      'audio_note.read',
      'channel.write',
      'task.create',
      'task.update',
      'task.comment',
      'comment.create',
      'doc.write',
      'file.write',
      'audio_note.write',
    ]);
    expect(expandFlightDeckPgAccessLevel('manage')).toEqual([
      'channel.read',
      'task.read',
      'doc.read',
      'file.read',
      'audio_note.read',
      'channel.write',
      'task.create',
      'task.update',
      'task.comment',
      'comment.create',
      'doc.write',
      'file.write',
      'audio_note.write',
      'channel.manage',
      'channel.grants.read',
      'channel.grants.manage',
    ]);
  });

  test('optional second actor receives access only through the smoke channel grant', async () => {
    const setup = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: testNpub('fdpg-setup-tower-3'),
      workspaceServiceNpub: testNpub('fdpg-setup-workspace-3'),
      workspaceOwnerNpub: testNpub('fdpg-setup-owner-3'),
      appNpub: testNpub('fdpg-setup-app-3'),
      creatorNpub: testNpub('fdpg-setup-creator-3'),
      secondActorNpub: testNpub('fdpg-setup-second-3'),
      secondActorDisplayName: 'Second Test Actor',
      workspaceName: 'Flight Deck PG Setup Second Actor Test',
      smokeScopeName: 'Smoke Second Actor',
      smokeChannelName: 'Smoke Channel',
    }, sql);
    expect(setup.actors.second_actor?.smoke_channel_id).toBe(setup.smoke.channel_id);
    expect(setup.actors.second_actor?.group_name).toBe('Workspace');

    const [sibling] = await sql<{ id: string }[]>`
      INSERT INTO flightdeck_pg_channels (workspace_id, scope_id, name, kind, created_by_actor_id)
      VALUES (${setup.workspace_id}, ${setup.smoke.scope_id}, 'sibling', 'channel', ${setup.actors.creator.actor_id})
      RETURNING id
    `;

    const channels = await listVisibleFlightDeckPgChannels({
      workspaceId: setup.workspace_id,
      scopeId: setup.smoke.scope_id,
      actorId: setup.actors.second_actor!.actor_id,
      groupIds: [setup.groups.Workspace],
      limit: 20,
    }, sql);
    const ids = channels.map((channel) => channel.id);
    expect(ids).toContain(setup.smoke.channel_id);
    expect(ids).not.toContain(sibling.id);
  });

  test('workspace bootstrap seeds the suite scope, three channels, and an AI agent', async () => {
    const creatorNpub = 'npub1rwzv24nmzfjypx2a8m264ws9vht3uxp5vpypnluuzl67n4waq78suk0wul';
    const agentNpub = 'npub1f49ke5fkzqev4x7j46uajq92f4zan6kcpty5yvm5c3g6wf2dqanqn7qsy2';
    const setup = await setupFlightDeckPgDevWorkspace({
      towerServiceNpub: testNpub('fdpg-wingmen-bootstrap-tower'),
      workspaceOwnerNpub: creatorNpub,
      appNpub: config.flightDeck.appNpub,
      creatorNpub,
      creatorDisplayName: 'Workspace Owner',
      workspaceName: 'Wingmen',
      workspaceDescription: 'Wingmen Community PG dogfood workspace',
      smokeScopeName: 'Wingman Suite',
      smokeChannelName: 'Flight Deck PG',
      channelNames: ['Flight Deck PG', 'Tower PG', 'Implementation'],
      secondActorNpub: agentNpub,
      secondActorDisplayName: 'Test Agent',
      secondActorKind: 'agent',
      secondActorRole: 'agent',
      secondActorGroupName: 'Agents',
      towerBaseUrl: 'http://localhost:3100',
    }, sql);

    expect(setup.workspace_owner_npub).toBe(creatorNpub);
    expect(setup.actors.creator.membership_role).toBe('owner');
    expect(setup.actors.second_actor?.npub).toBe(agentNpub);
    expect(setup.actors.second_actor?.membership_role).toBe('agent');
    expect(setup.actors.second_actor?.group_name).toBe('Agents');
    expect(Object.keys(setup.channels).sort()).toEqual(['Flight Deck PG', 'Implementation', 'Tower PG']);
    expect(setup.smoke.channel_id).toBe(setup.channels['Flight Deck PG']);
    expect(setup.descriptor.label).toBe('Wingmen');
    expect(setup.descriptor.identity.workspace_owner_npub).toBe(creatorNpub);

    const [scope] = await sql<{ name: string }[]>`
      SELECT name FROM flightdeck_pg_scopes WHERE id = ${setup.smoke.scope_id}
    `;
    expect(scope.name).toBe('Wingman Suite');

    const agentChannels = await listVisibleFlightDeckPgChannels({
      workspaceId: setup.workspace_id,
      scopeId: setup.smoke.scope_id,
      actorId: setup.actors.second_actor!.actor_id,
      groupIds: [setup.groups.Agents],
      limit: 20,
    }, sql);
    expect(agentChannels.map((channel) => channel.name).sort()).toEqual(['Flight Deck PG', 'Implementation', 'Tower PG']);

    const agentScopes = await listVisibleFlightDeckPgScopes({
      workspaceId: setup.workspace_id,
      actorId: setup.actors.second_actor!.actor_id,
      groupIds: [setup.groups.Workspace, setup.groups.Agents],
      limit: 20,
    }, sql);
    expect(agentScopes.some((visibleScope) => visibleScope.name === 'DMs' && visibleScope.kind === 'dm')).toBe(true);

    const canCreateTask = await authorizeFlightDeckPgOperation({
      actorNpub: agentNpub,
      appNpub: setup.app_npub,
      workspaceId: setup.workspace_id,
      permission: 'task.create',
      resource: { type: 'channel', channelId: setup.channels.Implementation },
    }, sql);
    expect(canCreateTask.allowed).toBe(true);

    const aiCanCreateScope = await authorizeFlightDeckPgOperation({
      actorNpub: agentNpub,
      appNpub: setup.app_npub,
      workspaceId: setup.workspace_id,
      permission: 'scope.create',
      resource: { type: 'workspace' },
    }, sql);
    expect(aiCanCreateScope.allowed).toBe(false);

    const aiCanCreateChannel = await authorizeFlightDeckPgOperation({
      actorNpub: agentNpub,
      appNpub: setup.app_npub,
      workspaceId: setup.workspace_id,
      permission: 'channel.create',
      resource: { type: 'scope', scopeId: setup.smoke.scope_id },
    }, sql);
    expect(aiCanCreateChannel.allowed).toBe(false);

    const canWriteDoc = await authorizeFlightDeckPgOperation({
      actorNpub: creatorNpub,
      appNpub: setup.app_npub,
      workspaceId: setup.workspace_id,
      permission: 'doc.write',
      resource: { type: 'channel', channelId: setup.channels['Tower PG'] },
    }, sql);
    expect(canWriteDoc.allowed).toBe(true);
  });

  test('admin setup API creates an idempotent credential-free workspace descriptor without starter content by default', async () => {
    const path = '/api/v4/admin/flightdeck-pg/workspaces';
    const body = {
      workspace_name: 'Tower Admin Setup Workspace',
      workspace_description: 'Created from table viewer setup',
      creator_npub: ADMIN_NPUB,
    };

    const first = await requestJson(path, 'POST', body);
    const second = await requestJson(path, 'POST', body);

    expect(first.res.status).toBe(200);
    expect(second.res.status).toBe(200);
    expect(second.json.workspace_id).toBe(first.json.workspace_id);
    expect(second.json.viewer).toBe(ADMIN_NPUB);
    const [billing] = await sql`SELECT a.* FROM hosting_workspace_accounts l JOIN hosting_accounts a ON a.id=l.account_id WHERE l.workspace_id=${first.json.workspace_id}`;
    expect(billing!.promo_units).toBe('720000000000');
    expect((await sql`SELECT * FROM hosting_ledger WHERE account_id=${billing!.id} AND kind='welcome'`).length).toBe(1);
    expect(second.json.descriptor_route).toBe(`/api/v4/flightdeck-pg/workspaces/${first.json.workspace_id}/descriptor`);
    expect(second.json.descriptor.type).toBe('wingman_workspace_locator');
    expect(second.json.descriptor.identity.workspace_id).toBe(first.json.workspace_id);
    expect(second.json.descriptor.identity.workspace_owner_npub).toBe(ADMIN_NPUB);
    expect(second.json.descriptor.identity.app_npub).toBe(config.flightDeck.appNpub);
    expect(second.json.descriptor.tower_base_url).toBe('http://localhost');
    expect(second.json.groups.Admins).toBeDefined();
    expect(second.json.groups.Agents).toBeDefined();
    expect(second.json.groups.People).toBeDefined();
    expect(second.json.groups.Workspace).toBeDefined();
    expect(second.json.smoke.scope_id).toBeNull();
    expect(second.json.smoke.channel_id).toBeNull();
    expect(second.json.channels).toEqual({});

    const [starterRows] = await sql<{ count: string }[]>`
      SELECT COUNT(*)::text AS count
      FROM flightdeck_pg_scopes s
      LEFT JOIN flightdeck_pg_channels c ON c.scope_id = s.id
      WHERE s.workspace_id = ${second.json.workspace_id}
        AND (s.name = 'Marketing' OR c.name = 'Website')
    `;
    expect(Number(starterRows.count)).toBe(0);

    const payload = JSON.stringify(second.json.descriptor).toLowerCase();
    expect(payload).not.toContain('bearer');
    expect(payload).not.toContain('token');
    expect(payload).not.toContain('password');
    expect(payload).not.toContain('credential');
    expect(payload).not.toContain('nsec');
    expect(payload).not.toContain('private_key');
    expect(payload).not.toContain('encrypted');
  });

  test('admin setup API creates explicit smoke records when requested', async () => {
    const path = '/api/v4/admin/flightdeck-pg/workspaces';
    const body = {
      workspace_name: 'Tower Admin Smoke Setup Workspace',
      workspace_description: 'Created from table viewer setup',
      creator_npub: ADMIN_NPUB,
      smoke_scope_name: 'Marketing',
      smoke_channel_name: 'Website',
    };

    const first = await requestJson(path, 'POST', body);
    const second = await requestJson(path, 'POST', body);

    expect(first.res.status).toBe(200);
    expect(second.res.status).toBe(200);
    expect(second.json.workspace_id).toBe(first.json.workspace_id);

    const [scope] = await sql<{ name: string }[]>`
      SELECT name FROM flightdeck_pg_scopes WHERE id = ${second.json.smoke.scope_id}
    `;
    const [channel] = await sql<{ name: string }[]>`
      SELECT name FROM flightdeck_pg_channels WHERE id = ${second.json.smoke.channel_id}
    `;
    expect(scope.name).toBe('Marketing');
    expect(channel.name).toBe('Website');

    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: ADMIN_NPUB,
      appNpub: config.flightDeck.appNpub,
      workspaceId: second.json.workspace_id,
      permission: 'task.create',
      resource: { type: 'channel', channelId: second.json.smoke.channel_id },
    }, sql);
    expect(decision.allowed).toBe(true);
  });
});

describe('DM navigation default reconciliation', () => {
  test('repairs existing members and provisions concurrent joins without widening conversation access', async () => {
    const { reconcileFlightDeckPgDmDefaults } = await import('../src/services/flightdeck-pg-dm-defaults');
    const { ensureRuntimeSchema } = await import('../src/schema/ensure-runtime-schema');
    const { readFlightDeckRecordPage } = await import('../src/services/flightdeck-record-delta');
    const secrets = [81, 82, 83, 84].map(n => new Uint8Array(32).fill(n));
    const npubs = secrets.map(key => nip19.npubEncode(getPublicKey(key)));
    const input = { towerServiceNpub: testNpub('dm-default-tower'), workspaceServiceNpub: testNpub('dm-default-workspace'),
      workspaceOwnerNpub: npubs[0], appNpub: testNpub('dm-default-app'), creatorNpub: npubs[0], workspaceName: 'DM default regression' };
    const setup = await setupFlightDeckPgDevWorkspace(input, sql);
    const workspaceId = setup.workspace_id;
    const [scope] = await sql`SELECT id FROM flightdeck_pg_scopes WHERE workspace_id=${workspaceId} AND kind='dm' AND name='DMs'`;
    const members = [];
    for (const actorNpub of npubs.slice(1, 3)) members.push((await createFlightDeckPgWorkspaceMember({workspaceId, actorNpub, createdByActorId:setup.actors.creator.actor_id}, sql)).actor);
    // Reproduce the production shape: all current members are in Workspace,
    // but a historical revoked navigation default suppresses startup/setup repair.
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${workspaceId}
      AND principal_group_id=${setup.groups.Workspace} AND resource_scope_id=${scope.id} AND permission='scope.read'`;
    const authority = (actorNpub: string, permission: string, resource: any, w = workspaceId) => authorizeFlightDeckPgOperation({workspaceId:w,actorNpub,appNpub:setup.app_npub,permission,resource},sql);
    expect((await authority(npubs[1]!, 'scope.read', {type:'scope',scopeId:scope.id})).allowed).toBe(false);
    let before = await readFlightDeckRecordPage({workspaceId, actorId:members[0]!.id},sql);
    while (before.has_more) before = await readFlightDeckRecordPage({workspaceId,actorId:members[0]!.id,cursor:before.next_cursor},sql);
    await ensureRuntimeSchema(sql);
    for (const member of members) expect((await authority(member.npub,'scope.read',{type:'scope',scopeId:scope.id})).allowed).toBe(true);
    const delta = await readFlightDeckRecordPage({workspaceId,actorId:members[0]!.id,cursor:before.next_cursor},sql);
    expect(delta.access_changes?.some(change => change.resource_type==='scope' && change.resource_id===scope.id && change.status==='granted')).toBe(true);
    const count = async () => Number((await sql`SELECT count(*) AS n FROM flightdeck_pg_outbox_events WHERE workspace_id=${workspaceId} AND event_type='scope.access_updated'`)[0]!.n);
    const afterRepair = await count();
    await Promise.all([1,2,3].map(()=>reconcileFlightDeckPgDmDefaults(sql,workspaceId)));
    expect(await count()).toBe(afterRepair);
    expect((await sql`SELECT 1 FROM flightdeck_pg_permission_grants WHERE workspace_id=${workspaceId} AND principal_group_id=${setup.groups.Workspace}
      AND resource_scope_id=${scope.id} AND permission='scope.read' AND revoked_at IS NULL`)).toHaveLength(1);
    // A join also repairs a missing default without waiting for another restart.
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${workspaceId}
      AND principal_group_id=${setup.groups.Workspace} AND resource_scope_id=${scope.id} AND permission='scope.read' AND revoked_at IS NULL`;
    const joined = await Promise.all([npubs[3]!,testNpub('dm-concurrent-join')].map(actorNpub => createFlightDeckPgWorkspaceMember({workspaceId,actorNpub,createdByActorId:setup.actors.creator.actor_id},sql)));
    for (const {actor} of joined) expect((await authority(actor.npub,'scope.read',{type:'scope',scopeId:scope.id})).allowed).toBe(true);
    expect(await count()).toBe(afterRepair+1);
    const request = async (suffix: string, actor: number, method='GET', body?: any) => {
      const path=`/api/v4/flightdeck-pg/workspaces/${workspaceId}${suffix}`;
      const response = await app.request(path,{method,headers:{Authorization:authHeader(path,method,secrets[actor]!,body),'Content-Type':'application/json','x-flightdeck-pg-app-npub':setup.app_npub},...(body?{body:JSON.stringify(body)}:{})});
      return {status:response.status,body:await response.json() as any};
    };
    const navigation = await request('/scopes',1);
    expect(navigation.status).toBe(200);
    expect(navigation.body.scopes.some((row:any)=>row.id===scope.id && row.kind==='dm')).toBe(true);
    const dm = await request(`/scopes/${scope.id}/channels`,1,'POST',{name:'Private pair',kind:'dm',participant_npubs:[npubs[1],npubs[2]]});
    expect(dm.status).toBe(201);
    const channelId=dm.body.channel.id;
    expect((await request(`/channels/${channelId}`,2)).status).toBe(200);
    expect((await request(`/channels/${channelId}`,3)).status).toBe(403);
    expect((await request(`/channels/${channelId}/messages`,3)).status).toBe(403);
    expect((await authority(npubs[3]!,'channel.write',{type:'channel',channelId})).allowed).toBe(false);
    expect((await authority(npubs[3]!,'channel.manage',{type:'channel',channelId})).allowed).toBe(false);
    expect((await authority(npubs[3]!,'channel.create',{type:'scope',scopeId:scope.id})).allowed).toBe(false);
    const hidden = await request(`/scopes/${scope.id}/channels`,3);
    expect(hidden.status).toBe(200); expect(hidden.body.channels).toEqual([]);
    const text='Participant-only regression content', bodyHash=sha256Hex(text);
    const signature={version:1,signer_npub:npubs[1],body_sha256:bodyHash,nostr_event:finalizeEvent({kind:33358,created_at:Math.floor(Date.now()/1000),
      tags:[['protocol','flightdeck_pg_message_instruction'],['body_sha256',bodyHash],['workspace_id',workspaceId],['channel_id',channelId]],content:text},secrets[1]!)};
    const sent = await request(`/channels/${channelId}/messages`,1,'POST',{body:text,message_signature:signature});
    expect(sent.status).toBe(201);
    expect((await request(`/channels/${channelId}/messages`,2)).status).toBe(200);
    const outsiderRows=[];
    let outsiderPage=await readFlightDeckRecordPage({workspaceId,actorId:joined[0]!.actor.id},sql);
    outsiderRows.push(...outsiderPage.changes);
    while(outsiderPage.has_more){outsiderPage=await readFlightDeckRecordPage({workspaceId,actorId:joined[0]!.actor.id,cursor:outsiderPage.next_cursor},sql);outsiderRows.push(...outsiderPage.changes);}
    expect(outsiderRows.some(row=>row.id===channelId || row.row?.channel_id===channelId)).toBe(false);
    // Scope deletion already excludes dm; protect its canonical navigation name too.
    const {archiveFlightDeckPgScope,updateFlightDeckPgScope}=await import('../src/services/flightdeck-pg-api');
    expect(await archiveFlightDeckPgScope({workspaceId,scopeId:scope.id},sql)).toBeNull();
    expect(await updateFlightDeckPgScope({workspaceId,scopeId:scope.id,patch:{name:'Hidden DMs'}},sql)).toBeNull();
    // The atomic Groups & Members enrollment path does not call the ordinary
    // member helper; verify that it repairs the same navigation invariant.
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${workspaceId} AND principal_group_id=${setup.groups.Workspace}
      AND resource_scope_id=${scope.id} AND permission='scope.read' AND revoked_at IS NULL`;
    const {enrollFlightDeckPgGroupMember}=await import('../src/services/flightdeck-pg-enrollment');
    const enrolled=await sql.begin(async tx=>enrollFlightDeckPgGroupMember({workspaceId,groupId:setup.groups.People,memberNpub:testNpub('dm-group-enrollment'),kind:'human',createdByActorId:setup.actors.creator.actor_id},tx as unknown as typeof sql));
    expect((await authority(enrolled.actor.npub,'scope.read',{type:'scope',scopeId:scope.id})).allowed).toBe(true);
    // Repair is scoped; no other workspace acquires this grant. Existing
    // membership checks still deny removed participants, even with stale grants.
    const other = await setupFlightDeckPgDevWorkspace({...input,workspaceServiceNpub:testNpub('dm-other-workspace')},sql);
    expect((await authority(npubs[1]!,'scope.read',{type:'scope',scopeId:scope.id},other.workspace_id)).allowed).toBe(false);
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspaceId} AND actor_id=${members[1]!.id}`;
    await reconcileFlightDeckPgDmDefaults(sql,workspaceId);
    expect((await authority(npubs[2]!,'scope.read',{type:'scope',scopeId:scope.id})).allowed).toBe(false);
    expect((await request(`/channels/${channelId}/messages`,2)).status).toBe(403);
    expect(await sql`SELECT 1 FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspaceId} AND actor_id=${members[1]!.id}`).toHaveLength(0);
  });
});
