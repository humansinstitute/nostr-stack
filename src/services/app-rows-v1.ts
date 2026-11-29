import { createHash } from 'crypto';
import { nip19 } from 'nostr-tools';
import { getDb } from '../db';
import { AppDbError } from './app-db';
import { authorizeFlightDeckPgOperation } from './flightdeck-pg-authorization';
import type { AppRowsV1Context, AppRowsV1Request } from '../types';
type Db = ReturnType<typeof getDb>;
const fail = (code: string, status = 400): never => {
  throw new AppDbError(code, status, code);
};
const uuid = (s: unknown) => {
  if (
    typeof s !== 'string' ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s)
  )
    fail('bad_uuid');
  return s as string;
};
const npub = (s: unknown) => {
  try {
    if (
      typeof s !== 'string' ||
      nip19.decode(s).type !== 'npub' ||
      nip19.npubEncode(nip19.decode(s).data as any) !== s
    )
      fail('bad_npub');
    return s as string;
  } catch {
    return fail('bad_npub');
  }
};
const rowId = (s: unknown) => {
  if (
    typeof s !== 'string' ||
    !s ||
    s.length > 256 ||
    s.includes('/') ||
    /[\u0000-\u001f]/.test(s)
  )
    fail('bad_row_id');
  return s as string;
};
const revision = (s: unknown) => {
  if (
    typeof s !== 'string' ||
    !/^(0|[1-9][0-9]{0,18})$/.test(s) ||
    BigInt(s) > 9223372036854775806n
  )
    fail('bad_revision');
  return s as string;
};
function digest(v: unknown): string {
  const sorted = (x: any): any =>
    Array.isArray(x)
      ? x.map(sorted)
      : x && typeof x === 'object'
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, sorted(x[k])]),
          )
        : x;
  return createHash('sha256')
    .update(JSON.stringify(sorted(v)))
    .digest('hex');
}
function serializeRow(r: any) {
  return {
    row_id: r.row_id,
    owner_npub: r.owner_npub,
    data: r.data,
    metadata: r.metadata,
    revision: String(r.row_version),
    deleted: r.row_deleted,
    created_by_npub: r.created_by_npub,
    updated_by_npub: r.updated_by_npub,
  };
}
function serializeGrant(g: any) {
  return {
    owner_npub: g.owner_npub,
    grantee_npub: g.grantee_npub,
    can_read: g.can_read,
    can_write: g.can_write,
    revision: String(g.revision),
  };
}
function requireObject(v: any) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail('bad_object');
  return v;
}
function requireKnownFields(body: any, allowed: string[]) {
  if (Object.keys(body).some((k) => !allowed.includes(k)))
    fail('unknown_field');
}
async function requireMembershipAndRegistration(
  sql: Db,
  ctx: AppRowsV1Context,
) {
  const [w] = await sql`SELECT w.workspace_owner_npub, w.app_npub
      FROM flightdeck_pg_workspaces w
      JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id
      JOIN flightdeck_pg_actors a ON a.id=m.actor_id
      WHERE w.id=${uuid(ctx.workspace)} AND a.npub=${ctx.actor}`;
  if (!w) fail('workspace_forbidden', 403);
  if (ctx.routingApp && ctx.routingApp !== w.app_npub)
    fail('workspace_app_identity_mismatch', 403);
  const [app] =
    await sql`SELECT enabled FROM workspace_apps WHERE workspace_owner_npub=${w.workspace_owner_npub} AND app_npub=${npub(ctx.app)}`;
  if (!app) fail('app_not_found', 404);
  if (!app.enabled) fail('workspace_app_disabled', 409);
  return w;
}
async function requireRowPermission(
  sql: Db,
  p: any,
  actor: string,
  owner: string,
  write = false,
) {
  if (actor === owner) return;
  const [g] =
    await sql`SELECT can_read,can_write FROM workspace_app_row_grants WHERE policy_id=${p.id} AND owner_npub=${owner} AND grantee_npub=${actor}`;
  if (!g?.can_read || (write && !g.can_write)) fail('permission_denied', 403);
}
/** All checks and mutations share one policy lock; revocation/membership cannot race receipt replay. */
export async function appRowsV1(
  ctx: AppRowsV1Context,
  action: string,
  input: AppRowsV1Request,
) {
  const body = requireObject(input);
  if (body.version !== 1) fail('bad_version');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(ctx.collection))
    fail('bad_collection');
  if (Buffer.byteLength(JSON.stringify(body)) > 1_000_000)
    fail('body_too_large', 413);
  return getDb().begin(async (tx) => {
    const sql = tx as unknown as Db;
    await sql.unsafe(
      'LOCK TABLE flightdeck_pg_workspaces,flightdeck_pg_actors,flightdeck_pg_workspace_memberships,flightdeck_pg_permission_grants,flightdeck_pg_group_memberships,flightdeck_pg_group_edges,workspace_apps IN SHARE MODE',
    );
    const w = await requireMembershipAndRegistration(sql, ctx);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${w.workspace_owner_npub + ':' + ctx.app + ':' + ctx.collection},1))`;
    let [p] =
      await sql`SELECT * FROM workspace_app_row_policies WHERE workspace_owner_npub=${w.workspace_owner_npub} AND app_npub=${ctx.app} AND collection=${ctx.collection}`;
    if (action === 'policy') {
      requireKnownFields(body, ['version', 'append_only']);
      if (typeof body.append_only !== 'boolean') fail('bad_policy');
      const access = await authorizeFlightDeckPgOperation(
        {
          actorNpub: ctx.actor,
          appNpub: w.app_npub,
          workspaceId: ctx.workspace,
          permission: 'workspace.manage',
          resource: { type: 'workspace' },
        },
        sql,
      );
      if (!access.allowed) fail('permission_denied', 403);
      if (
        p &&
        (p.workspace_id !== ctx.workspace || p.append_only !== body.append_only)
      )
        fail('policy_conflict', 409);
      if (!p) {
        await sql.unsafe(
          'LOCK TABLE workspace_app_rows IN SHARE ROW EXCLUSIVE MODE',
        );
        const [old] =
          await sql`SELECT 1 FROM workspace_app_rows WHERE workspace_owner_npub=${w.workspace_owner_npub} AND app_npub=${ctx.app} AND collection=${ctx.collection} LIMIT 1`;
        if (old) fail('collection_migration_required', 409);
        [p] =
          await sql`INSERT INTO workspace_app_row_policies(workspace_id,workspace_owner_npub,app_npub,collection,append_only,created_by_npub) VALUES(${ctx.workspace},${w.workspace_owner_npub},${ctx.app},${ctx.collection},${body.append_only},${ctx.actor}) RETURNING *`;
      }
      return { version: 1, available: true, append_only: p.append_only };
    }
    if (!p) fail('policy_not_found', 404);
    if (p.workspace_id !== ctx.workspace)
      fail('workspace_binding_mismatch', 403);
    if (action === 'status') {
      requireKnownFields(body, ['version']);
      return { version: 1, available: true, append_only: p.append_only };
    }
    if (action === 'grant') {
      requireKnownFields(body, [
        'version',
        'grantee_npub',
        'can_read',
        'can_write',
        'expected_revision',
      ]);
      const grantee = npub(body.grantee_npub);
      if (grantee === ctx.actor) fail('self_grant');
      if (
        typeof body.can_read !== 'boolean' ||
        typeof body.can_write !== 'boolean' ||
        (body.can_write && !body.can_read)
      )
        fail('bad_grant');
      const expected = revision(body.expected_revision);
      const [g] =
        await sql`SELECT * FROM workspace_app_row_grants WHERE policy_id=${p.id} AND owner_npub=${ctx.actor} AND grantee_npub=${grantee}`;
      if (String(g?.revision ?? 0) !== expected) fail('revision_conflict', 409);
      if (!g) {
        const [count] =
          await sql`SELECT count(*)::integer AS total FROM workspace_app_row_grants WHERE policy_id=${p.id} AND owner_npub=${ctx.actor}`;
        if (count.total >= 1000) fail('grant_limit', 409);
      }
      const [updated] =
        await sql`INSERT INTO workspace_app_row_grants(policy_id,owner_npub,grantee_npub,can_read,can_write,revision) VALUES(${p.id},${ctx.actor},${grantee},${body.can_read},${body.can_write},1) ON CONFLICT(policy_id,owner_npub,grantee_npub) DO UPDATE SET can_read=EXCLUDED.can_read,can_write=EXCLUDED.can_write,revision=workspace_app_row_grants.revision+1 RETURNING *`;
      return { version: 1, grant: serializeGrant(updated) };
    }
    if (action === 'grants') {
      requireKnownFields(body, ['version', 'after', 'limit']);
      const after = body.after === undefined ? null : npub(body.after),
        limit = body.limit ?? 200;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        fail('bad_limit');
      const gs =
        await sql`SELECT * FROM workspace_app_row_grants WHERE policy_id=${p.id} AND owner_npub=${ctx.actor} AND (${after}::text IS NULL OR grantee_npub COLLATE "C">${after}) ORDER BY grantee_npub COLLATE "C" LIMIT ${limit + 1}`;
      const out = gs.slice(0, limit).map(serializeGrant),
        has_more = gs.length > limit;
      return {
        version: 1,
        grants: out,
        has_more,
        next_after: has_more ? out.at(-1)!.grantee_npub : null,
      };
    }
    if (action === 'query') {
      requireKnownFields(body, ['version', 'owner_npub', 'limit', 'after']);
      const owner = npub(body.owner_npub);
      await requireRowPermission(sql, p, ctx.actor, owner);
      const limit = body.limit ?? 100;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        fail('bad_limit');
      const after = body.after === undefined ? null : rowId(body.after);
      const rows =
        await sql`SELECT * FROM workspace_app_rows WHERE workspace_owner_npub=${w.workspace_owner_npub} AND app_npub=${ctx.app} AND collection=${ctx.collection} AND owner_npub=${owner} AND row_deleted=false AND (${after}::text IS NULL OR row_id COLLATE "C">${after}) ORDER BY row_id COLLATE "C" LIMIT ${limit + 1}`;
      const has_more = rows.length > limit;
      const out = rows.slice(0, limit).map(serializeRow);
      if (Buffer.byteLength(JSON.stringify(out)) > 4_000_000)
        fail('query_too_large', 413);
      return {
        version: 1,
        rows: out,
        has_more,
        next_after: has_more ? out.at(-1)!.row_id : null,
      };
    }
    if (action === 'read') {
      requireKnownFields(body, ['version', 'row_id']);
      const id = rowId(body.row_id);
      const [r] =
        await sql`SELECT * FROM workspace_app_rows WHERE workspace_owner_npub=${w.workspace_owner_npub} AND app_npub=${ctx.app} AND collection=${ctx.collection} AND row_id=${id}`;
      if (!r) fail('row_not_found', 404);
      await requireRowPermission(sql, p, ctx.actor, r.owner_npub);
      return { version: 1, row: serializeRow(r) };
    }
    if (action !== 'mutate') fail('unknown_operation', 404);
    requireKnownFields(body, [
      'version',
      'operation_id',
      'owner_npub',
      'operations',
    ]);
    const owner = npub(body.owner_npub);
    await requireRowPermission(sql, p, ctx.actor, owner, true);
    const id = uuid(body.operation_id);
    const hash = digest(body);
    const [receipt] =
      await sql`SELECT * FROM workspace_app_row_receipts WHERE policy_id=${p.id} AND operation_id=${id}`;
    if (receipt) {
      if (
        receipt.actor_npub !== ctx.actor ||
        receipt.owner_npub !== owner ||
        receipt.body_digest !== hash
      )
        fail('operation_conflict', 409);
      return receipt.result;
    }
    const ops = body.operations;
    if (!Array.isArray(ops) || ops.length < 1 || ops.length > 100)
      fail('bad_operations');
    const seen = new Set<string>(),
      results = [];
    await sql`SELECT set_config('app.rows_v1_policy',${p.id},true)`;
    for (const op of ops) {
      requireObject(op);
      requireKnownFields(op, [
        'kind',
        'row_id',
        'expected_revision',
        'data',
        'metadata',
      ]);
      const key = rowId(op.row_id);
      const ownerPrefix = (nip19.decode(owner).data as string) + '.';
      if (!key.startsWith(ownerPrefix) || key.length === ownerPrefix.length)
        fail('row_owner_prefix_required', 403);
      if (seen.has(key)) fail('duplicate_row');
      seen.add(key);
      const expected = revision(op.expected_revision);
      if (op.kind !== 'put' && op.kind !== 'delete') fail('bad_operation');
      if (
        op.kind === 'delete' &&
        (op.data !== undefined || op.metadata !== undefined)
      )
        fail('bad_delete');
      const [current] =
        await sql`SELECT * FROM workspace_app_rows WHERE workspace_owner_npub=${w.workspace_owner_npub} AND app_npub=${ctx.app} AND collection=${ctx.collection} AND row_id=${key}`;
      if (current && current.owner_npub !== owner)
        fail('row_owner_conflict', 409);
      if (String(current?.row_version ?? 0) !== expected)
        fail('revision_conflict', 409);
      if (p.append_only && (current || op.kind === 'delete'))
        fail('append_only', 409);
      if (op.kind === 'delete' && !current) fail('row_not_found', 404);
      const data = op.data === undefined ? (current?.data ?? {}) : op.data;
      const metadata =
        op.metadata === undefined
          ? (current?.metadata ?? {})
          : requireObject(op.metadata);
      let result;
      if (current) {
        [result] =
          await sql`UPDATE workspace_app_rows SET data=${sql.json(data)},metadata=${sql.json(metadata)},row_version=row_version+1,row_deleted=${op.kind === 'delete'},updated_at=NOW(),updated_by_npub=${ctx.actor} WHERE id=${current.id} RETURNING *`;
      } else {
        [result] =
          await sql`INSERT INTO workspace_app_rows(workspace_owner_npub,app_npub,collection,row_id,owner_npub,visibility,data,metadata,row_version,row_deleted,created_by_npub,updated_by_npub) VALUES(${w.workspace_owner_npub},${ctx.app},${ctx.collection},${key},${owner},'private',${sql.json(data)},${sql.json(metadata)},1,false,${ctx.actor},${ctx.actor}) RETURNING *`;
      }
      results.push(serializeRow(result));
    }
    const result = { version: 1, operation_id: id, results };
    if (Buffer.byteLength(JSON.stringify(result)) > 4_000_000)
      fail('result_too_large', 413);
    await sql`INSERT INTO workspace_app_row_receipts(policy_id,operation_id,actor_npub,owner_npub,body_digest,result) VALUES(${p.id},${id},${ctx.actor},${owner},${hash},${sql.json(result)})`;
    return result;
  });
}
