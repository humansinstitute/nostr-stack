import { beforeAll, afterAll, describe, test, expect } from 'bun:test';
import postgres from 'postgres';
import { readFileSync } from 'fs';
import { randomUUID, createHash } from 'crypto';
import { nip19, getPublicKey, finalizeEvent } from 'nostr-tools';
import { setDb } from '../src/db';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { createApp } from '../src/server';
import { appRowsV1 } from '../src/services/app-rows-v1';
import {
  createWorkspaceAppRow,
  getWorkspaceAppRow,
  listWorkspaceAppRows,
  updateWorkspaceAppRow,
} from '../src/services/app-db';
import { resolveOrCreateFlightDeckPgActor } from '../src/services/flightdeck-pg-authorization';
const url = process.env.ROWS_FIXTURE_DATABASE_URL;
if (
  url &&
  (!url.includes('rows_fixture') ||
    !['127.0.0.1', 'localhost'].includes(new URL(url).hostname))
)
  throw Error(
    'ROWS_FIXTURE_DATABASE_URL must be explicit isolated localhost rows_fixture database',
  );
describe.skipIf(!url)('actor-authorized versioned app rows', () => {
  const fixture = 'rows_fixture_' + process.pid,
    admin = postgres(
      url ?? 'postgres://postgres:rows_fixture@127.0.0.1:1/rows_fixture',
      { onnotice: () => {} },
    ),
    u = new URL(
      url ?? 'postgres://postgres:rows_fixture@127.0.0.1:1/rows_fixture',
    );
  u.pathname = '/' + fixture;
  const sql = postgres(u.toString(), { max: 8, onnotice: () => {} });
  const secret = (s: string) =>
      new Uint8Array(createHash('sha256').update(s).digest()),
    pub = (s: string) => nip19.npubEncode(getPublicKey(secret(s)));
  const owner = pub('owner'),
    agent = pub('agent'),
    friend = pub('friend'),
    other = pub('other'),
    dataApp = pub('dataapp'),
    routing = pub('routingapp'),
    secondApp = pub('otherdataapp');
  let workspace = '',
    otherworkspace = '',
    actors: any = {};
  const idFor = (ownerNpub: string, logical: string) =>
    (nip19.decode(ownerNpub).data as string) + '.' + logical;
  const ctx = (
    collection = 'programmes',
    actor = owner,
    app = dataApp,
    w = workspace,
  ) => ({ workspace: w, app, collection, actor, routingApp: routing });
  const call = (action: string, b: any, c = ctx()) =>
    appRowsV1(c, action, {
      version: 1,
      ...b,
      ...(action === 'read' && !/^[0-9a-f]{64}\./.test(b.row_id)
        ? { row_id: idFor(owner, b.row_id) }
        : {}),
    });
  const mutation = (
    owner_npub: string,
    row_id: string,
    expected_revision = '0',
    data: any = { title: 'v1' },
  ) => ({
    owner_npub,
    operation_id: randomUUID(),
    operations: [
      {
        kind: 'put',
        row_id: idFor(owner_npub, row_id),
        expected_revision,
        data,
      },
    ],
  });
  async function signed(
    action: string,
    b: any,
    label = 'owner',
    collection = 'programmes',
    app = dataApp,
    w = workspace,
    header = routing,
  ) {
    const path = `/api/v4/flightdeck-pg/workspaces/${w}/apps/${app}/rows-v1/${collection}/${action}`,
      body = JSON.stringify({
        version: 1,
        ...b,
        ...(action === 'read' && !/^[0-9a-f]{64}\./.test(b.row_id)
          ? { row_id: idFor(owner, b.row_id) }
          : {}),
      }),
      event = finalizeEvent(
        {
          kind: 27235,
          created_at: Math.floor(Date.now() / 1000),
          content: '',
          tags: [
            ['u', 'http://localhost' + path],
            ['method', 'POST'],
            ['payload', createHash('sha256').update(body).digest('hex')],
          ],
        },
        secret(label),
      );
    return createApp().request('http://localhost' + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-flightdeck-pg-app-npub': header,
        authorization:
          'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'),
      },
      body,
    });
  }
  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${fixture}"`);
    setDb(sql);
    for (const statement of splitSqlStatements(
      readFileSync(
        new URL('../src/schema/001_init.sql', import.meta.url),
        'utf8',
      ),
    ))
      await sql.unsafe(statement);
    await ensureRuntimeSchema(sql);
    for (const [name, kind] of [
      ['owner', 'human'],
      ['agent', 'agent'],
      ['friend', 'human'],
      ['other', 'human'],
    ])
      actors[name] = await resolveOrCreateFlightDeckPgActor(
        pub(name),
        kind as any,
        { sql },
      );
    for (let index = 0; index < 2; index++) {
      const [w] =
        await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id) VALUES(${pub('tower')},${pub('service' + index)},${owner},${routing},'Private Rows Fixture',${actors.owner.id}) RETURNING id`;
      if (index) otherworkspace = w.id;
      else workspace = w.id;
      for (const a of Object.values(actors) as any[])
        await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${w.id},${a.id},'guest',${actors.owner.id})`;
      await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id) VALUES(${w.id},'actor',${actors.owner.id},'workspace','workspace.manage',${actors.owner.id})`;
    }
    for (const app of [dataApp, secondApp])
      await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,capabilities,created_by_npub) VALUES(${owner},${app},'Independent consumer',${sql.json(['app_rows.private_only'])},${owner})`;
    for (const collection of [
      'programmes',
      'results',
      'immutable',
      'alexandria.enrichment',
    ])
      await call(
        'policy',
        { append_only: collection === 'immutable' },
        ctx(collection),
      );
    await call(
      'policy',
      { append_only: false },
      ctx('programmes', owner, secondApp),
    );
  }, 60000);
  afterAll(async () => {
    await sql.end();
    await admin.unsafe(`DROP DATABASE "${fixture}" WITH (FORCE)`);
    await admin.end();
  });
  test('published OpenAPI refers to the actual NIP-98 security scheme', async () => {
    const response = await createApp().request('http://localhost/openapi.json');
    const spec: any = await response.json();
    const path =
      '/api/v4/flightdeck-pg/workspaces/{workspaceId}/apps/{appNpub}/rows-v1/{collection}/mutate';
    expect(spec.paths[path].post.security).toEqual([{ nip98: [] }]);
    expect(spec.components.securitySchemes.nip98).toBeDefined();
  });
  test('independent app in existing workspace, policy discovery and exact signed URL/body', async () => {
    const r = await signed('status', {});
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      version: 1,
      available: true,
      append_only: false,
    });
    expect(
      (
        await signed(
          'status',
          {},
          'owner',
          'programmes',
          dataApp,
          workspace,
          secondApp,
        )
      ).status,
    ).toBe(403);
    expect(
      (await signed('policy', { append_only: false }, 'friend')).status,
    ).toBe(403);
  });
  test('owner authorizes programme writer, read-only follower; immutable owner attribution', async () => {
    await call('grant', {
      grantee_npub: agent,
      can_read: true,
      can_write: true,
      expected_revision: '0',
    });
    await call('grant', {
      grantee_npub: friend,
      can_read: true,
      can_write: false,
      expected_revision: '0',
    });
    const result: any = await call(
      'mutate',
      mutation(owner, 'shared'),
      ctx('programmes', agent),
    );
    expect(result.results[0]).toMatchObject({
      owner_npub: owner,
      created_by_npub: agent,
      revision: '1',
    });
    const read: any = await call(
      'read',
      { row_id: 'shared' },
      ctx('programmes', friend),
    );
    expect(read.row.data.title).toBe('v1');
    await expect(
      call('mutate', mutation(owner, 'shared', '1'), ctx('programmes', friend)),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(
      call(
        'grant',
        {
          owner_npub: owner,
          grantee_npub: other,
          can_read: true,
          can_write: true,
          expected_revision: '0',
        },
        ctx('programmes', agent),
      ),
    ).rejects.toMatchObject({ code: 'unknown_field' });
  });
  test('personal results private; optional agent read cannot write or follow into another participant', async () => {
    const personal = mutation(friend, 'friend-result');
    await call('mutate', personal, ctx('results', friend));
    await expect(
      call(
        'read',
        { row_id: idFor(friend, 'friend-result') },
        ctx('results', owner),
      ),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    await call(
      'grant',
      {
        grantee_npub: agent,
        can_read: true,
        can_write: false,
        expected_revision: '0',
      },
      ctx('results', friend),
    );
    expect(
      (
        (await call(
          'read',
          { row_id: idFor(friend, 'friend-result') },
          ctx('results', agent),
        )) as any
      ).row.owner_npub,
    ).toBe(friend);
    await expect(
      call(
        'mutate',
        mutation(friend, 'friend-result', '1'),
        ctx('results', agent),
      ),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(
      call('query', { owner_npub: other }, ctx('results', agent)),
    ).rejects.toMatchObject({ code: 'permission_denied' });
  });
  test('a participant cannot squat another owners public row-id namespace', async () => {
    const squat = mutation(friend, 'squat');
    squat.operations[0].row_id = idFor(owner, 'victim-head');
    await expect(
      call('mutate', squat, ctx('programmes', friend)),
    ).rejects.toMatchObject({ code: 'row_owner_prefix_required' });
    expect(
      ((await call('mutate', mutation(owner, 'victim-head'))) as any).results[0]
        .owner_npub,
    ).toBe(owner);
  });
  test('stale simultaneous CAS, atomic rollback and exact lost-response receipt retry', async () => {
    const original = mutation(owner, 'cas');
    const first: any = await call('mutate', original);
    expect(await call('mutate', original)).toEqual(first);
    const writes = await Promise.allSettled([
      call('mutate', mutation(owner, 'cas', '1', { n: 1 })),
      call('mutate', mutation(owner, 'cas', '1', { n: 2 })),
    ]);
    expect(writes.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(writes.filter((x) => x.status === 'rejected')).toHaveLength(1);
    await expect(
      call('mutate', {
        ...original,
        operations: [{ ...original.operations[0], data: { different: true } }],
      }),
    ).rejects.toMatchObject({ code: 'operation_conflict' });
    const bad = mutation(owner, 'rollback');
    bad.operations.push({
      kind: 'put',
      row_id: idFor(owner, 'cas'),
      expected_revision: '1',
      data: {},
    });
    await expect(call('mutate', bad)).rejects.toMatchObject({
      code: 'revision_conflict',
    });
    await expect(call('read', { row_id: 'rollback' })).rejects.toMatchObject({
      code: 'row_not_found',
    });
  });
  test('receipt replay rechecks revocation, membership and registration', async () => {
    const original = mutation(owner, 'agent-receipt');
    await call('mutate', original, ctx('programmes', agent));
    await call('grant', {
      grantee_npub: agent,
      can_read: false,
      can_write: false,
      expected_revision: '1',
    });
    await expect(
      call('mutate', original, ctx('programmes', agent)),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    const own = mutation(friend, 'member-receipt');
    await call('mutate', own, ctx('results', friend));
    await sql`DELETE FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${workspace} AND actor_id=${actors.friend.id}`;
    await expect(
      call('mutate', own, ctx('results', friend)),
    ).rejects.toMatchObject({ code: 'workspace_forbidden' });
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${workspace},${actors.friend.id},'guest',${actors.owner.id})`;
    await sql`UPDATE workspace_apps SET enabled=false WHERE workspace_owner_npub=${owner} AND app_npub=${dataApp}`;
    await expect(call('mutate', original)).rejects.toMatchObject({
      code: 'workspace_app_disabled',
    });
    await sql`UPDATE workspace_apps SET enabled=true WHERE workspace_owner_npub=${owner} AND app_npub=${dataApp}`;
  });
  test('cross-app/workspace denial; legacy read/write and direct legacy SQL bypass closed', async () => {
    await expect(
      call('read', { row_id: 'shared' }, ctx('programmes', friend, secondApp)),
    ).rejects.toMatchObject({ code: 'row_not_found' });
    await expect(
      call('status', {}, ctx('programmes', owner, dataApp, otherworkspace)),
    ).rejects.toMatchObject({ code: 'workspace_binding_mismatch' });
    const access: any = {
      authority: 'flightdeck_pg_membership',
      flightdeckPgWorkspaceId: workspace,
      actorId: actors.owner.id,
    };
    await expect(
      getWorkspaceAppRow(owner, dataApp, 'programmes', 'shared', owner, access),
    ).rejects.toMatchObject({ code: 'versioned_rows_required' });
    await expect(
      updateWorkspaceAppRow(
        owner,
        dataApp,
        'programmes',
        'shared',
        { data: { bad: true } },
        owner,
        access,
      ),
    ).rejects.toMatchObject({ code: 'versioned_rows_required' });
    await expect(
      sql`UPDATE workspace_app_rows SET data='{}'::jsonb WHERE workspace_owner_npub=${owner} AND app_npub=${dataApp} AND collection='programmes'`,
    ).rejects.toMatchObject({ code: '42501' });
  });
  test('append-only collections, tombstones, owner identity, bounded keyset query and malformed inputs', async () => {
    const first = mutation(owner, 'immutable-1');
    await call('mutate', first, ctx('immutable'));
    await expect(
      call('mutate', mutation(owner, 'immutable-1', '1'), ctx('immutable')),
    ).rejects.toMatchObject({ code: 'append_only' });
    await call('mutate', mutation(owner, 'tomb'));
    await call('mutate', {
      owner_npub: owner,
      operation_id: randomUUID(),
      operations: [
        {
          kind: 'delete',
          row_id: idFor(owner, 'tomb'),
          expected_revision: '1',
        },
      ],
    });
    expect(((await call('read', { row_id: 'tomb' })) as any).row).toMatchObject(
      { deleted: true, revision: '2' },
    );
    await expect(call('mutate', mutation(owner, 'tomb'))).rejects.toMatchObject(
      { code: 'revision_conflict' },
    );
    const page: any = await call('query', { owner_npub: owner, limit: 1 });
    expect(page.rows).toHaveLength(1);
    expect(page.has_more).toBe(true);
    const next: any = await call('query', {
      owner_npub: owner,
      limit: 1,
      after: page.next_after,
    });
    expect(next.rows[0].row_id).not.toBe(page.rows[0].row_id);
    await expect(
      call('mutate', mutation(owner, 'cas', 1 as any)),
    ).rejects.toMatchObject({ code: 'bad_revision' });
    await expect(
      call('grant', {
        grantee_npub: other,
        can_read: false,
        can_write: true,
        expected_revision: '0',
      }),
    ).rejects.toMatchObject({ code: 'bad_grant' });
  });
  test('legacy read snapshot cannot expose rows installed after its policy precheck', async () => {
    const access: any = {
      authority: 'flightdeck_pg_membership',
      flightdeckPgWorkspaceId: workspace,
      actorId: actors.owner.id,
    };
    for (const mode of ['read', 'list']) {
      const collection = 'race.' + mode;
      let intercepted = false;
      const wrapper = new Proxy(sql, {
        apply(target, thisArg, args: any[]) {
          const query = Reflect.apply(target, thisArg, args);
          const text = Array.isArray(args[0]) ? args[0].join('?') : '';
          if (
            !intercepted &&
            text.includes('SELECT 1 FROM workspace_app_row_policies')
          ) {
            intercepted = true;
            return Promise.resolve(query).then(async (prior) => {
              expect(prior).toHaveLength(0);
              await call('policy', { append_only: false }, ctx(collection));
              await call(
                'mutate',
                mutation(owner, 'late-row'),
                ctx(collection),
              );
              return prior;
            });
          }
          return query;
        },
      });
      setDb(wrapper);
      try {
        if (mode === 'read')
          expect(
            await getWorkspaceAppRow(
              owner,
              dataApp,
              collection,
              idFor(owner, 'late-row'),
              owner,
              access,
            ),
          ).toBeNull();
        else
          expect(
            await listWorkspaceAppRows(
              owner,
              dataApp,
              collection,
              owner,
              {},
              access,
            ),
          ).toEqual([]);
        expect(intercepted).toBe(true);
      } finally {
        setDb(sql);
      }
    }
  });
  test('legacy Alexandria private rows unchanged and second consumer uses same generic primitive', async () => {
    const access: any = {
      authority: 'flightdeck_pg_membership',
      flightdeckPgWorkspaceId: workspace,
      actorId: actors.owner.id,
    };
    const legacy = await createWorkspaceAppRow(
      owner,
      dataApp,
      'alexandria.private',
      { row_id: 'reading', data: { page: 12 }, visibility: 'private' },
      owner,
      access,
    );
    expect(legacy.data).toEqual({ page: 12 });
    expect(
      (
        await getWorkspaceAppRow(
          owner,
          dataApp,
          'alexandria.private',
          'reading',
          owner,
          access,
        )
      )?.data,
    ).toEqual({ page: 12 });
    await call(
      'grant',
      {
        grantee_npub: agent,
        can_read: true,
        can_write: true,
        expected_revision: '0',
      },
      ctx('alexandria.enrichment'),
    );
    expect(
      (
        (await call(
          'mutate',
          mutation(owner, 'book-note', '0', { note: 'source grounded' }),
          ctx('alexandria.enrichment', agent),
        )) as any
      ).results[0].data.note,
    ).toBe('source grounded');
    const grants: any = await call('grants', { limit: 1 });
    expect(grants.grants).toHaveLength(1);
    expect(grants.has_more).toBe(true);
  });
  test('read-only exhausted hosting keeps row queries available and still blocks mutations', async () => {
    const [account] =
      await sql`INSERT INTO hosting_accounts(owner_actor_id,paid_units,promo_units,depleted_at) VALUES(${actors.owner.id},0,0,now()) RETURNING id`;
    await sql`INSERT INTO hosting_workspace_wallets(workspace_id,account_id,owner_actor_id,enabled_at,paid_units,promo_units,depleted_at) VALUES(${workspace},${account.id},${actors.owner.id},now(),0,0,now())`;
    expect((await signed('status', {})).status).toBe(200);
    expect((await signed('read', { row_id: 'shared' })).status).toBe(200);
    expect((await signed('query', { owner_npub: owner })).status).toBe(200);
    expect((await signed('grants', {})).status).toBe(200);
    expect(
      (await signed('mutate', mutation(owner, 'billing-blocked'))).status,
    ).toBe(402);
  });
});
