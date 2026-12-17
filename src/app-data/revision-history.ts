import type { Db } from './connections';
import { fail, fields } from './manifest';
import type { CoreAuthorityContext } from './core-authority';

export interface RevisionHistoryInput { after_version?: string; limit?: number }
const decimal = /^(0|[1-9][0-9]{0,18})$/;
export function validateRevisionHistoryInput(input: unknown): Required<RevisionHistoryInput> {
  fields(input, ['after_version', 'limit']);
  const value = input as RevisionHistoryInput;
  const after = value.after_version ?? '0', limit = value.limit ?? 50;
  if (typeof after !== 'string' || !decimal.test(after) || BigInt(after) > 9223372036854775807n) fail('bad_history_cursor');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('bad_history_limit');
  return { after_version: after, limit };
}
/** Call only after active binding verification and current physical row ACL checks
 * (including a retained tombstone), in the same locked authority transaction.
 * Project snapshots with the caller's selected read profile before returning them.
 * This helper neither grants historical authority nor performs a fallback read. */
export async function readRevisionHistory(sql: Db, ctx: CoreAuthorityContext, table: string, key: string,
  ownerActorId: string | undefined, input: unknown, container?:string) {
  const options = validateRevisionHistoryInput(input);
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(table) || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) fail('bad_history_key');
  if (ownerActorId !== undefined && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ownerActorId)) fail('bad_history_key');
  const canonical = ownerActorId === undefined ? key : ownerActorId.toLowerCase() + '/' + key;
  const rows = await sql`SELECT row_version::text,manifest_version,capture_kind,actor_id,saved_at,row
    FROM nstack_app.row_revisions WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app}
      AND (${container??null}::uuid IS NULL OR row->>'container_id'=${container??null}) AND logical_table=${table} AND canonical_key=${canonical} AND row_version>${options.after_version}::bigint
    ORDER BY row_version LIMIT ${options.limit + 1}`;
  const page = rows.slice(0, options.limit);
  return { revisions: page, has_more: rows.length > options.limit,
    next_after_version: rows.length > options.limit ? page[page.length - 1]!.row_version : null };
}
/** Refuse feature negotiation when runtime code was updated without its matching
 * engine migration. Function names alone do not prove capture is installed. */
export async function verifyRevisionHistoryEngine(sql: Db) {
  const [installed] = await sql`SELECT to_regclass('nstack_app.row_revisions')::text AS history,
    to_regprocedure('nstack_app.capture_revision(uuid,text,text,jsonb,jsonb)')::text AS helper,
    to_regprocedure('nstack_app.capture()')::text AS capture`;
  if (!installed?.history || !installed.helper || !installed.capture) fail('revision_history_unavailable', 503);
  const [engine] = await sql`SELECT pg_get_functiondef('nstack_app.capture()'::regprocedure) AS definition,
    (SELECT p.prosecdef AND r.rolname='nstack_app_owner' FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
      WHERE p.oid='nstack_app.capture_revision(uuid,text,text,jsonb,jsonb)'::regprocedure) AS trusted,
    (SELECT r.rolname='nstack_app_owner' FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner
      WHERE c.oid='nstack_app.row_revisions'::regclass) AS history_owner`;
  const triggers = await sql`SELECT tgname,tgenabled,tgfoid='nstack_app.revision_history_immutable()'::regprocedure AS immutable
    FROM pg_trigger WHERE tgrelid='nstack_app.row_revisions'::regclass AND NOT tgisinternal`;
  if (!engine?.trusted || !engine.history_owner || !engine.definition.includes('nstack_app.capture_revision(')
    || !triggers.some(t => t.tgname === 'app_data_revision_history_immutable' && t.immutable && t.tgenabled === 'A')
    || triggers.some(t => t.tgenabled !== 'D' && !t.immutable)) fail('revision_history_unavailable', 503);
  const [role] = await sql`SELECT current_user AS name,
    has_table_privilege(current_user,'nstack_app.row_revisions','INSERT,UPDATE,DELETE,TRUNCATE') AS writer,
    has_function_privilege(current_user,'nstack_app.capture_revision(uuid,text,text,jsonb,jsonb)','EXECUTE') AS forger`;
  if (role.name === 'nstack_app_runtime' && (role.writer || role.forger)) fail('revision_history_unavailable', 503);
}
