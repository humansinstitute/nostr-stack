import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { Hono } from 'hono';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { closeAppData } from '../src/app-data/connections';
import { digest } from '../src/app-data/manifest';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { createCoreWorkspace } from '../src/services/core-workspaces';
import { createApp } from '../src/server';
import { unclassifiedFixtureCeiling } from '../src/services/agent-notifications';

const fixture = process.env.CORE_FIXTURE_DATABASE_URL;
const ambulandoSchemaPath = process.env.AMBULANDO_CORE_SCHEMA_PATH;
if (fixture && (!['localhost', '127.0.0.1'].includes(new URL(fixture).hostname) || !new URL(fixture).pathname.startsWith('/core_fixture'))) {
  throw Error('Only explicit disposable local core_fixture database allowed');
}

describe.skipIf(!fixture)('app-member-private-child.v1 and Personal Inbox real-actor PostgreSQL enforcement', () => {
  const name = 'core_fixture_private_child_' + randomUUID().replaceAll('-', '');
  const base = new URL(fixture ?? 'postgres://localhost:1/core_fixture');
  const database = new URL(base);
  database.pathname = '/' + name;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  const sql = postgres(database.toString(), { max: 8, onnotice: () => {} });
  const secret = (label: string) => new Uint8Array(createHash('sha256').update('private-child-fixture:' + label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(secret(label)));
  const workspace = randomUUID();
  const actorIds: Record<string, string> = {};
  const oldRuntime = process.env.NSTACK_APP_DATA_RUNTIME_URL;
  const oldProvisioner = process.env.NSTACK_APP_DATA_PROVISIONER_URL;
  const oldAdmin = config.adminNpub;
  const oldService = config.service.npub;
  let app: Hono;
  let ambulandoAppNpub = '';
  let ambulandoManifest: any;

  const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

  const request = async (
    suffix: string,
    body?: any,
    actor = 'owner',
    method = body === undefined ? 'GET' : 'POST',
    appIdentity = npub('journals'),
  ) => {
    const target = `http://localhost/api/v5/workspaces/${workspace}/apps/${appIdentity}/${suffix}`;
    const raw = body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body));
    const event = finalizeEvent(
      {
        kind: 27235,
        created_at: Math.floor(Date.now() / 1000),
        content: '',
        tags: [['u', target], ['method', method], ...(raw ? [['payload', sha256(raw)]] : [])],
      },
      secret(actor),
    );
    const response = await app.request(target, {
      method,
      headers: {
        authorization: 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'),
        'content-type': 'application/json',
      },
      body: raw as BodyInit,
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  const signMessage = (actor: string, appIdentity: string, recordId: string, channelId: string, threadId: string, body: string) =>
    finalizeEvent(
      {
        kind: 33358,
        created_at: Math.floor(Date.now() / 1000),
        content: body,
        tags: [
          ['protocol', 'flightdeck_pg_message_instruction'],
          ['workspace_id', workspace],
          ['app_npub', appIdentity],
          ['record_id', recordId],
          ['channel_id', channelId],
          ['thread_id', threadId],
          ['body_sha256', sha256(body)],
        ],
      },
      secret(actor),
    );

  const tx = async (ops: any[], actor = 'owner', appIdentity = npub('journals'), mutationId = randomUUID()) => {
    const g = await request('resources/graph', undefined, actor, 'GET', appIdentity);
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    return {
      mutationId,
      accessRevision: g.body.access_revision,
      res: await request(
        'resources/transaction',
        { client_mutation_id: mutationId, expected_access_revision: g.body.access_revision, ops },
        actor,
        'POST',
        appIdentity,
      ),
    };
  };

  const journalsManifest = () => ({
    version: 1,
    app_slug: 'journals',
    verbs: { 'journals.read': 'resource.read', 'journals.write': 'resource.write', 'journals.manage': 'resource.manage' },
    tables: {
      entries: {
        profile: 'MR',
        columns: { id: { type: 'uuid' }, body: { type: 'text', max_len: 1024 } },
        indexes: [['body']],
        policy: { mode: 'container', read: 'journals.read', insert: 'journals.write', update_own: 'journals.write', delete_own: 'journals.write' },
      },
    },
  });

  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    await ensureRuntimeSchema(sql);
    await sql.unsafe(readFileSync(new URL('../src/app-data/core-resource-transactions.sql', import.meta.url), 'utf8'));
    setDb(sql);
    config.adminNpub = npub('owner');
    config.service.npub = npub('service');
    await createCoreWorkspace(npub('owner'), npub('service'), { workspace_id: workspace, name: 'Inbox Acceptance' }, sql);

    for (const [label, kind, role] of [
      ['owner', 'human', 'owner'],
      ['alice', 'human', 'member'],
      ['bob', 'human', 'member'],
      ['rick', 'agent', 'member'],
      ['newcos', 'agent', 'member'],
      ['rogue', 'agent', 'member'],
    ] as const) {
      const [a] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${npub(label)},${kind}) ON CONFLICT(npub) DO UPDATE SET npub=EXCLUDED.npub RETURNING id`;
      actorIds[label] = a.id;
      await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${a.id},${role}) ON CONFLICT DO NOTHING`;
    }

    const install = Bun.spawnSync(['bun', 'scripts/app-data-install.ts'], {
      env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: database.toString() },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(install.exitCode, install.stderr.toString()).toBe(0);
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD 'app_data_fixture_owner';ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'app_data_fixture_runtime'`);
    const provisioner = new URL(database);
    provisioner.username = 'nstack_app_owner';
    provisioner.password = 'app_data_fixture_owner';
    const runtime = new URL(database);
    runtime.username = 'nstack_app_runtime';
    runtime.password = 'app_data_fixture_runtime';
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = provisioner.toString();
    process.env.NSTACK_APP_DATA_RUNTIME_URL = runtime.toString();
    app = createApp({ legacyDomainInstalled: false, agentCeiling: unclassifiedFixtureCeiling });

    // Install independent app 'journals'
    const jm = journalsManifest();
    const jInstall = await request('installation', { manifest: jm, manifest_sha256: digest(jm), expected_version: 0, expected_sha256: null }, 'owner', 'POST', npub('journals'));
    expect(jInstall.status, JSON.stringify(jInstall.body)).toBe(200);

    // Install real Ambulando schema bundle only when explicitly supplied via AMBULANDO_CORE_SCHEMA_PATH
    if (ambulandoSchemaPath) {
      const bundle = JSON.parse(readFileSync(ambulandoSchemaPath, 'utf8'));
      ambulandoAppNpub = bundle.app_npub;
      ambulandoManifest = bundle.manifest;
      const aInstall = await request(
        'installation',
        { manifest: ambulandoManifest, manifest_sha256: bundle.manifest_sha256, expected_version: 0, expected_sha256: null },
        'owner',
        'POST',
        ambulandoAppNpub,
      );
      expect(aInstall.status, JSON.stringify(aInstall.body)).toBe(200);
    }
  }, 45000);

  afterAll(async () => {
    await closeAppData();
    config.adminNpub = oldAdmin;
    config.service.npub = oldService;
    if (oldRuntime === undefined) delete process.env.NSTACK_APP_DATA_RUNTIME_URL;
    else process.env.NSTACK_APP_DATA_RUNTIME_URL = oldRuntime;
    if (oldProvisioner === undefined) delete process.env.NSTACK_APP_DATA_PROVISIONER_URL;
    else process.env.NSTACK_APP_DATA_PROVISIONER_URL = oldProvisioner;
    await closeDb();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  });

  test('independent app: ordinary members self-provision strictly private children under opt-in parent without parent manage or owner read', async () => {
    const sharedParent = randomUUID();
    const closedParent = randomUUID();
    const aliceChild = randomUUID();
    const bobChild = randomUUID();
    const aliceEntry = randomUUID();

    // Owner creates shared opt-in parent with workspace read only, and a closed parent without opt-in
    const setup = await tx([
      { kind: 'resource_create', resource_id: sharedParent, parent_resource_id: null, inherit_permissions: [], allow_member_private_children: true },
      { kind: 'resource_grants', resource_id: sharedParent, expected_revision: '1', grants: [{ principal_type: 'workspace', principal_id: workspace, read: true, write: false, manage: false }] },
      { kind: 'resource_create', resource_id: closedParent, parent_resource_id: null, inherit_permissions: [] },
      { kind: 'resource_grants', resource_id: closedParent, expected_revision: '1', grants: [{ principal_type: 'workspace', principal_id: workspace, read: true, write: false, manage: false }] },
    ]);
    expect(setup.res.status, JSON.stringify(setup.res.body)).toBe(200);
    expect(setup.res.body.results[0].resource.allow_member_private_children).toBe(true);

    // Ordinary member Alice CANNOT create child under closed parent
    const deniedClosed = await tx([{ kind: 'resource_create', resource_id: randomUUID(), parent_resource_id: closedParent, inherit_permissions: [] }], 'alice');
    expect(deniedClosed.res.status).toBe(404);

    // Ordinary member Alice CANNOT create inheriting child under opt-in parent
    const deniedInherit = await tx([{ kind: 'resource_create', resource_id: randomUUID(), parent_resource_id: sharedParent, inherit_permissions: ['read'] }], 'alice');
    expect(deniedInherit.res.status).toBe(404);

    // Ordinary member Alice CAN create strictly private child under opt-in parent and insert her private row
    const createdAlice = await tx(
      [
        { kind: 'resource_create', resource_id: aliceChild, parent_resource_id: sharedParent, inherit_permissions: [] },
        { kind: 'row_insert', table: 'entries', key: aliceEntry, container_id: aliceChild, expected_row_version: '0', data: { body: 'Alice private journal' } },
      ],
      'alice',
    );
    expect(createdAlice.res.status, JSON.stringify(createdAlice.res.body)).toBe(200);
    expect(createdAlice.res.body.results[0].resource.owner_actor_id).toBe(actorIds.alice);
    expect(createdAlice.res.body.results[0].resource.parent_resource_id).toBe(sharedParent);
    expect(createdAlice.res.body.results[0].resource.inherit_permissions).toEqual([]);

    // Alice still has NO manage rights on sharedParent
    const aliceGrantAttempt = await request('resources/' + sharedParent + '/grants', { expected_revision: '2', grants: [] }, 'alice');
    expect(aliceGrantAttempt.status).toBe(404);

    // Bob creates his own isolated child under the same parent
    const createdBob = await tx([{ kind: 'resource_create', resource_id: bobChild, parent_resource_id: sharedParent, inherit_permissions: [] }], 'bob');
    expect(createdBob.res.status).toBe(200);

    // Neither Bob nor Workspace Owner can read Alice's child resource or private entry!
    expect((await request('resources/' + aliceChild, undefined, 'bob')).status).toBe(404);
    expect((await request('resources/' + aliceChild, undefined, 'owner')).status).toBe(404);
    expect((await request('tables/entries/rows/' + aliceEntry, undefined, 'bob')).status).toBe(404);
    expect((await request('tables/entries/rows/' + aliceEntry, undefined, 'owner')).status).toBe(404);
  });

  test.skipIf(!ambulandoSchemaPath)('Personal Inbox: Inbox > npub isolation, contributor anti-forgery, CoS revocation, and atomic two-device/replay handoff', async () => {
    const inboxScope = randomUUID();
    const strategyScope = randomUUID();
    const strategyChannel = randomUUID();
    const aliceInbox = randomUUID();
    const bobInbox = randomUUID();
    const aliceBinding = randomUUID();
    const captureThread = randomUUID();
    const captureMsg = randomUUID();
    const captureSig = randomUUID();
    const captureMention = randomUUID();
    const captureItem = randomUUID();

    // 1. Owner provisions shared Inbox scope (allow_member_private_children=true, workspace read only) + Strategy channel
    const scopeSetup = await tx(
      [
        { kind: 'resource_create', resource_id: inboxScope, parent_resource_id: null, inherit_permissions: [], allow_member_private_children: true },
        { kind: 'row_insert', table: 'scopes', key: inboxScope, container_id: inboxScope, expected_row_version: '0', data: { name: 'Inbox', kind: 'custom', metadata_json: JSON.stringify({ system_key: 'ambulando.inbox.scope' }) } },
        { kind: 'resource_grants', resource_id: inboxScope, expected_revision: '1', grants: [{ principal_type: 'workspace', principal_id: workspace, read: true, write: false, manage: false }] },
        { kind: 'resource_create', resource_id: strategyScope, parent_resource_id: null, inherit_permissions: [] },
        { kind: 'row_insert', table: 'scopes', key: strategyScope, container_id: strategyScope, expected_row_version: '0', data: { name: 'Strategy', kind: 'project' } },
        { kind: 'resource_create', resource_id: strategyChannel, parent_resource_id: strategyScope, inherit_permissions: [] },
        { kind: 'row_insert', table: 'channels', key: strategyChannel, container_id: strategyChannel, expected_row_version: '0', data: { name: 'strategy', kind: 'channel' } },
        { kind: 'resource_grants', resource_id: strategyChannel, expected_revision: '1', grants: [{ principal_type: 'workspace', principal_id: workspace, read: true, write: true, manage: false }] },
      ],
      'owner',
      ambulandoAppNpub,
    );
    expect(scopeSetup.res.status, JSON.stringify(scopeSetup.res.body)).toBe(200);

    // 2. Ordinary member Alice self-provisions Inbox > aliceNpub under shared Inbox scope, grants CoS Rick read+write (NO manage), and captures a thought
    const captureBody = `@[Rick](mention:agent:${npub('rick')}) Draft Q3 partner comparison brief`;
    const captureEvent = signMessage('alice', ambulandoAppNpub, captureMsg, aliceInbox, captureThread, captureBody);
    const aliceSetup = await tx(
      [
        { kind: 'resource_create', resource_id: aliceInbox, parent_resource_id: inboxScope, inherit_permissions: [] },
        {
          kind: 'row_insert',
          table: 'channels',
          key: aliceInbox,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: { name: npub('alice'), kind: 'system', metadata_json: JSON.stringify({ system_key: 'ambulando.inbox.channel', owner_npub: npub('alice'), inbox_scope_id: inboxScope }) },
        },
        {
          kind: 'resource_grants',
          resource_id: aliceInbox,
          expected_revision: '1',
          grants: [{ principal_type: 'actor', principal_id: actorIds.rick, read: true, write: true, manage: false }],
        },
        {
          kind: 'row_insert',
          table: 'inbox_bindings',
          key: aliceBinding,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            owner_actor_id: actorIds.alice,
            owner_npub: npub('alice'),
            inbox_scope_id: inboxScope,
            assigned_cos_actor_id: actorIds.rick,
            assigned_cos_npub: npub('rick'),
            assigned_cos_display_name: 'Rick',
            assignment_revision: '1',
            runtime_kind: 'autopilot',
            contract_version: 1,
            skill_version: 'processing-inbox.v1',
            provisioning_state: 'active',
          },
        },
        { kind: 'row_insert', table: 'threads', key: captureThread, container_id: aliceInbox, expected_row_version: '0', data: { source_message_id: captureMsg } },
        {
          kind: 'row_insert',
          table: 'messages',
          key: captureMsg,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            thread_id: captureThread,
            thread_source_message_id: captureMsg,
            body: captureBody,
            instruction_event_json: JSON.stringify(captureEvent),
            client_request_id: 'alice-capture-1',
          },
        },
        {
          kind: 'row_insert',
          table: 'message_signatures',
          key: captureSig,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            message_id: captureMsg,
            message_row_version: '1',
            event_id: captureEvent.id,
            signer_pubkey: captureEvent.pubkey,
            signature_hex: captureEvent.sig,
            event_kind: 33358,
            signed_at_seconds: String(captureEvent.created_at),
            body_sha256: sha256(captureBody),
            signed_workspace_id: workspace,
            signed_channel_id: aliceInbox,
            signed_thread_id: captureThread,
          },
        },
        {
          kind: 'row_insert',
          table: 'message_mentions',
          key: captureMention,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            message_id: captureMsg,
            mentioned_actor_id: actorIds.rick,
            mentioned_npub: npub('rick'),
            mention_kind: 'agent',
            label: 'Rick',
            metadata_json: JSON.stringify({ source_event_id: captureEvent.id, source_row_version: '1', source_author_npub: npub('alice'), body_sha256: sha256(captureBody) }),
          },
        },
        {
          kind: 'row_insert',
          table: 'capture_items',
          key: captureItem,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            source_message_id: captureMsg,
            source_thread_id: captureThread,
            source_row_version: '1',
            captured_at: '2026-12-07T03:00:00Z',
            processing_generation: '1',
            disposition: 'active',
          },
        },
      ],
      'alice',
      ambulandoAppNpub,
    );
    expect(aliceSetup.res.status, JSON.stringify(aliceSetup.res.body)).toBe(200);

    // Bob self-provisions his separate Inbox > bobNpub channel
    const bobSetup = await tx(
      [
        { kind: 'resource_create', resource_id: bobInbox, parent_resource_id: inboxScope, inherit_permissions: [] },
        { kind: 'row_insert', table: 'channels', key: bobInbox, container_id: bobInbox, expected_row_version: '0', data: { name: npub('bob'), kind: 'system' } },
      ],
      'bob',
      ambulandoAppNpub,
    );
    expect(bobSetup.res.status).toBe(200);

    // 3. Isolation: Bob and Workspace Owner CANNOT read Alice's channel, message, capture_item, or sync rows
    for (const outsider of ['bob', 'owner']) {
      expect((await request('resources/' + aliceInbox, undefined, outsider, 'GET', ambulandoAppNpub)).status).toBe(404);
      expect((await request('tables/capture_items/rows/' + captureItem, undefined, outsider, 'GET', ambulandoAppNpub)).status).toBe(404);
      expect((await request('tables/messages/rows/' + captureMsg, undefined, outsider, 'GET', ambulandoAppNpub)).status).toBe(404);
      const sync = await request('sync', { cursor: null, limit: 200 }, outsider, 'POST', ambulandoAppNpub);
      expect(sync.status).toBe(200);
      expect(sync.body.rows.some((r: any) => r.row?.id === captureItem || r.row?.id === captureMsg || r.row?.id === aliceInbox)).toBe(false);
    }

    // 4. CoS Rick claims preparation and publishes immutable proposal + 2 options
    const prepId = randomUUID();
    const proposalId = randomUUID();
    const opt1Id = randomUUID();
    const opt2Id = randomUUID();
    const optChatId = randomUUID();
    const proposalDigest = sha256('fixture-proposal-v1');
    const rickPub = await tx(
      [
        {
          kind: 'row_insert',
          table: 'capture_preparations',
          key: prepId,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            capture_item_id: captureItem,
            processing_generation: '1',
            source_row_version: '1',
            assignment_revision: '1',
            assigned_producer_actor_id: actorIds.rick,
            assigned_producer_npub: npub('rick'),
            runtime_kind: 'autopilot',
            status: 'ready',
            attempt_operation_id: 'attempt-1',
            lease_expires_at: '2026-12-07T04:00:00Z',
            proposal_id: proposalId,
          },
        },
        {
          kind: 'row_insert',
          table: 'capture_proposals',
          key: proposalId,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            capture_item_id: captureItem,
            processing_generation: '1',
            source_message_id: captureMsg,
            source_row_version: '1',
            assignment_revision: '1',
            preparing_actor_npub: npub('rick'),
            contract_version: 1,
            skill_version: 'processing-inbox.v1',
            interpretation: 'Route partner brief request to #strategy.',
            content_sha256: proposalDigest,
          },
        },
        {
          kind: 'row_insert',
          table: 'proposal_options',
          key: opt1Id,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            proposal_id: proposalId,
            option_key: 'opt_1',
            presentation_order: 1,
            is_recommendation: true,
            is_chat_handoff: false,
            label: 'Ask Rick to draft brief in #strategy',
            action_kind: 'send_channel_message',
            payload_version: 1,
            destination_scope_id: strategyScope,
            destination_channel_id: strategyChannel,
            destination_label: 'Strategy / #strategy',
            prepared_body: `@[Rick](mention:agent:${npub('rick')}) Please draft the Q3 partner brief.`,
            prepared_mentions_json: JSON.stringify([{ type: 'agent', npub: npub('rick'), label: 'Rick' }]),
          },
        },
        {
          kind: 'row_insert',
          table: 'proposal_options',
          key: opt2Id,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            proposal_id: proposalId,
            option_key: 'opt_2',
            presentation_order: 2,
            is_recommendation: false,
            is_chat_handoff: false,
            label: 'Post short check-in in #strategy',
            action_kind: 'send_channel_message',
            payload_version: 1,
            destination_scope_id: strategyScope,
            destination_channel_id: strategyChannel,
            destination_label: 'Strategy / #strategy',
            prepared_body: 'Quick check-in on Q3 partner priorities.',
            prepared_mentions_json: '[]',
          },
        },
        {
          kind: 'row_insert',
          table: 'proposal_options',
          key: optChatId,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            proposal_id: proposalId,
            option_key: 'chat_cos_dm',
            presentation_order: 3,
            is_recommendation: false,
            is_chat_handoff: true,
            label: 'Talk it through with Rick',
            action_kind: 'send_cos_dm_thread',
            payload_version: 1,
            destination_label: 'Chief of Staff DM',
            prepared_body: `@[Rick](mention:agent:${npub('rick')}) Let's discuss the Q3 partner brief.`,
            prepared_mentions_json: JSON.stringify([{ type: 'agent', npub: npub('rick'), label: 'Rick' }]),
          },
        },
      ],
      'rick',
      ambulandoAppNpub,
    );
    expect(rickPub.res.status, JSON.stringify(rickPub.res.body)).toBe(200);

    // 5. NEGATIVE SECURITY PROOFS:
    // (a) Contributor Rick CANNOT forge a human capture_selection!
    const forgedSelection = await tx(
      [
        {
          kind: 'row_insert',
          table: 'capture_selections',
          key: randomUUID(),
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            capture_item_id: captureItem,
            processing_generation: '1',
            proposal_id: proposalId,
            proposal_content_sha256: proposalDigest,
            option_id: opt1Id,
            option_key: 'opt_1',
            selection_kind: 'proposal_option',
            operation_id: 'forged-op-1',
            selected_outgoing_body: 'Forged body',
            selected_at: '2026-12-07T03:05:00Z',
          },
        },
      ],
      'rick',
      ambulandoAppNpub,
    );
    expect(forgedSelection.res.status).toBe(404);

    // (b) Contributor Rick CANNOT mutate inbox_bindings or capture_items!
    const forgedBinding = await tx(
      [{ kind: 'row_update', table: 'inbox_bindings', key: aliceBinding, expected_row_version: '1', data: { assignment_revision: '2' } }],
      'rick',
      ambulandoAppNpub,
    );
    expect(forgedBinding.res.status).toBe(404);

    // (c) Immutable proposal CANNOT be updated or deleted even by Rick!
    const mutateProposal = await tx(
      [{ kind: 'row_update', table: 'capture_proposals', key: proposalId, expected_row_version: '1', data: { interpretation: 'Tampered' } }],
      'rick',
      ambulandoAppNpub,
    );
    expect([404, 409]).toContain(mutateProposal.res.status);

    // (d) Even if a rogue contributor is temporarily granted write on the channel, they CANNOT attach options to Rick's proposal (same_creator FK)!
    const grantRogue = await tx(
      [
        {
          kind: 'resource_grants',
          resource_id: aliceInbox,
          expected_revision: '2',
          grants: [
            { principal_type: 'actor', principal_id: actorIds.rick, read: true, write: true, manage: false },
            { principal_type: 'actor', principal_id: actorIds.rogue, read: true, write: true, manage: false },
          ],
        },
      ],
      'alice',
      ambulandoAppNpub,
    );
    expect(grantRogue.res.status).toBe(200);
    const rogueOptionOnRick = await tx(
      [
        {
          kind: 'row_insert',
          table: 'proposal_options',
          key: randomUUID(),
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            proposal_id: proposalId,
            option_key: 'rogue_opt',
            presentation_order: 4,
            label: 'Injected option',
            action_kind: 'archive_capture',
            payload_version: 1,
            destination_label: 'None',
            prepared_body: 'Injected',
          },
        },
      ],
      'rogue',
      ambulandoAppNpub,
    );
    expect(rogueOptionOnRick.res.status).toBe(404);

    // And a spoofed proposal by rogue carries server-stamped created_by_actor_id === actorIds.rogue !== binding.assigned_cos_actor_id!
    const rogueProposalId = randomUUID();
    const rogueProposal = await tx(
      [
        {
          kind: 'row_insert',
          table: 'capture_proposals',
          key: rogueProposalId,
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            capture_item_id: captureItem,
            processing_generation: '1',
            source_message_id: captureMsg,
            source_row_version: '1',
            assignment_revision: '1',
            preparing_actor_npub: npub('rick'), // spoofed label
            contract_version: 1,
            skill_version: 'processing-inbox.v1',
            interpretation: 'Spoofed',
            content_sha256: sha256('spoof'),
          },
        },
      ],
      'rogue',
      ambulandoAppNpub,
    );
    expect(rogueProposal.res.status).toBe(200);
    // Server stamps real creator; authoritative client/runtime verification MUST reject because created_by_actor_id !== binding.assigned_cos_actor_id
    expect(rogueProposal.res.body.results[0].row.created_by_actor_id).toBe(actorIds.rogue);
    expect(rogueProposal.res.body.results[0].row.created_by_actor_id).not.toBe(actorIds.rick);

    // 6. CoS Reassignment & Revocation: Alice revokes rogue + Rick, grants newcos, bumps assignment_revision to 2
    const reassign = await tx(
      [
        {
          kind: 'resource_grants',
          resource_id: aliceInbox,
          expected_revision: '3',
          grants: [{ principal_type: 'actor', principal_id: actorIds.newcos, read: true, write: true, manage: false }],
        },
        {
          kind: 'row_update',
          table: 'inbox_bindings',
          key: aliceBinding,
          expected_row_version: '1',
          data: { assigned_cos_actor_id: actorIds.newcos, assigned_cos_npub: npub('newcos'), assigned_cos_display_name: 'NewCoS', assignment_revision: '2' },
        },
      ],
      'alice',
      ambulandoAppNpub,
    );
    expect(reassign.res.status, JSON.stringify(reassign.res.body)).toBe(200);
    // Revoked Rick can no longer read capture_items or publish stale preparation/proposal!
    expect((await request('tables/capture_items/rows/' + captureItem, undefined, 'rick', 'GET', ambulandoAppNpub)).status).toBe(404);
    const staleRick = await tx(
      [
        {
          kind: 'row_insert',
          table: 'capture_proposals',
          key: randomUUID(),
          container_id: aliceInbox,
          expected_row_version: '0',
          data: {
            capture_item_id: captureItem,
            processing_generation: '1',
            source_message_id: captureMsg,
            source_row_version: '1',
            assignment_revision: '1',
            preparing_actor_npub: npub('rick'),
            contract_version: 1,
            skill_version: 'processing-inbox.v1',
            interpretation: 'Stale',
            content_sha256: sha256('stale'),
          },
        },
      ],
      'rick',
      ambulandoAppNpub,
    );
    expect(staleRick.res.status).toBe(404);

    // 7. ATOMIC TWO-DEVICE RACE & TIMEOUT REPLAY PROOF:
    // Alice's Device 1 chooses Option 1 and Device 2 chooses Option 2 concurrently against generation 1!
    const buildSelectionTx = (optionId: string, optionKey: string, outgoingBody: string, opId: string) => {
      const selId = randomUUID();
      const handoffId = randomUUID();
      const destThread = randomUUID();
      const destMsg = randomUUID();
      const destSig = randomUUID();
      const ev = signMessage('alice', ambulandoAppNpub, destMsg, strategyChannel, destThread, outgoingBody);
      return {
        mutationId: randomUUID(),
        destMsg,
        ops: [
          {
            kind: 'row_insert',
            table: 'capture_selections',
            key: selId,
            container_id: aliceInbox,
            expected_row_version: '0',
            data: {
              capture_item_id: captureItem,
              processing_generation: '1',
              proposal_id: proposalId,
              proposal_content_sha256: proposalDigest,
              option_id: optionId,
              option_key: optionKey,
              selection_kind: 'proposal_option',
              operation_id: opId,
              destination_channel_id: strategyChannel,
              destination_thread_id: destThread,
              destination_message_id: destMsg,
              selected_outgoing_body: outgoingBody,
              selected_mentions_json: '[]',
              signed_instruction_event_json: JSON.stringify(ev),
              outgoing_body_sha256: sha256(outgoingBody),
              signed_event_id: ev.id,
              selected_at: '2026-12-07T03:10:00Z',
            },
          },
          { kind: 'row_insert', table: 'threads', key: destThread, container_id: strategyChannel, expected_row_version: '0', data: { source_message_id: destMsg } },
          {
            kind: 'row_insert',
            table: 'messages',
            key: destMsg,
            container_id: strategyChannel,
            expected_row_version: '0',
            data: {
              thread_id: destThread,
              thread_source_message_id: destMsg,
              body: outgoingBody,
              instruction_event_json: JSON.stringify(ev),
              client_request_id: opId,
            },
          },
          {
            kind: 'row_insert',
            table: 'message_signatures',
            key: destSig,
            container_id: strategyChannel,
            expected_row_version: '0',
            data: {
              message_id: destMsg,
              message_row_version: '1',
              event_id: ev.id,
              signer_pubkey: ev.pubkey,
              signature_hex: ev.sig,
              event_kind: 33358,
              signed_at_seconds: String(ev.created_at),
              body_sha256: sha256(outgoingBody),
              signed_workspace_id: workspace,
              signed_channel_id: strategyChannel,
              signed_thread_id: destThread,
            },
          },
          {
            kind: 'row_insert',
            table: 'capture_handoffs',
            key: handoffId,
            container_id: aliceInbox,
            expected_row_version: '0',
            data: {
              capture_item_id: captureItem,
              selection_id: selId,
              operation_id: opId,
              action_kind: 'send_channel_message',
              status: 'confirmed',
              destination_scope_id: strategyScope,
              destination_channel_id: strategyChannel,
              destination_thread_id: destThread,
              destination_message_id: destMsg,
              destination_record_type: 'message',
              destination_record_id: destMsg,
              destination_label: 'Strategy / #strategy',
              signed_event_id: ev.id,
              completed_at: '2026-12-07T03:10:00Z',
            },
          },
          {
            kind: 'row_update',
            table: 'capture_items',
            key: captureItem,
            expected_row_version: '1',
            data: {
              disposition: 'processed',
              active_proposal_id: proposalId,
              active_selection_id: selId,
              active_handoff_id: handoffId,
              processed_at: '2026-12-07T03:10:00Z',
            },
          },
        ],
      };
    };

    const gBefore = (await request('resources/graph', undefined, 'alice', 'GET', ambulandoAppNpub)).body.access_revision;
    const dev1 = buildSelectionTx(opt1Id, 'opt_1', 'Device 1 chose Option 1: draft Q3 partner brief.', 'op-dev-1');
    const dev2 = buildSelectionTx(opt2Id, 'opt_2', 'Device 2 chose Option 2: quick check-in.', 'op-dev-2');
    const [r1, r2] = await Promise.all([
      request('resources/transaction', { client_mutation_id: dev1.mutationId, expected_access_revision: gBefore, ops: dev1.ops }, 'alice', 'POST', ambulandoAppNpub),
      request('resources/transaction', { client_mutation_id: dev2.mutationId, expected_access_revision: gBefore, ops: dev2.ops }, 'alice', 'POST', ambulandoAppNpub),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Destination #strategy channel MUST contain EXACTLY ONE message (the winner), ZERO duplicates!
    const destMessages = await request(
      'tables/messages/query',
      { where: [{ column: 'container_id', op: 'eq', value: strategyChannel }], order: [{ column: 'id', direction: 'asc' }], limit: 50 },
      'alice',
      'POST',
      ambulandoAppNpub,
    );
    expect(destMessages.status).toBe(200);
    expect(destMessages.body.rows).toHaveLength(1);
    const winner = r1.status === 200 ? dev1 : dev2;
    expect(destMessages.body.rows[0].id).toBe(winner.destMsg);

    // Timeout-after-success exact replay of winner's frozen client_mutation_id returns replayed=true and STILL 1 destination message!
    const replay = await request(
      'resources/transaction',
      { client_mutation_id: winner.mutationId, expected_access_revision: gBefore, ops: winner.ops },
      'alice',
      'POST',
      ambulandoAppNpub,
    );
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    const destAfterReplay = await request(
      'tables/messages/query',
      { where: [{ column: 'container_id', op: 'eq', value: strategyChannel }], order: [{ column: 'id', direction: 'asc' }], limit: 50 },
      'alice',
      'POST',
      ambulandoAppNpub,
    );
    expect(destAfterReplay.body.rows).toHaveLength(1);
  });
});
