import type postgres from 'postgres';
import { readFile } from 'node:fs/promises';
import { descriptorDigest, reject, type CompiledProvider } from './descriptor';

export type Sql = ReturnType<typeof postgres>;
const q = (v: string) => `"${v}"`; // Only fields from a validated compiled descriptor.
export const triggerName = (p: CompiledProvider, suffix: string) => `ns_${p.checksum.slice(0, 24)}_${suffix}`;

/** Catalogue-derived, content-free schema identity. Ordinal/type/nullability,
 * defaults, keys and all preexisting trigger definitions are pinned. Engine
 * retention triggers are verified independently, since installation adds them.
 */
export async function inspectSource(sql: Sql, p: CompiledProvider) {
  const names = [p.descriptor.parent.relation, p.descriptor.child.relation];
  const installedTriggers = await sql`SELECT 1 FROM pg_trigger WHERE tgname=ANY(${[triggerName(p,'child'),triggerName(p,'child_truncate'),triggerName(p,'parent'),triggerName(p,'parent_truncate')]}::text[]) LIMIT 1`;
  if (installedTriggers.length) await verifyInstallation(sql,p);
  const relations = await sql`SELECT c.relname,c.relkind,c.relrowsecurity,c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY(${names}::text[]) ORDER BY c.relname`;
  if (relations.length !== 2 || relations.some(r => r.relkind !== 'r' || r.relrowsecurity || r.relforcerowsecurity)) reject('source_schema_unsupported');
  const columns = await sql`SELECT c.relname,a.attname,a.attnum,a.atttypid::regtype::text AS type,a.attnotnull,
    pg_get_expr(d.adbin,d.adrelid) AS default_expr
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE n.nspname='public' AND c.relname=ANY(${names}::text[]) AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY c.relname,a.attnum`;
  const constraints = await sql`SELECT c.relname,k.conname,k.contype,k.convalidated,pg_get_constraintdef(k.oid) AS definition,
    ARRAY(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY x(num,ord) JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=x.num ORDER BY x.ord) AS columns,
    k.confrelid::regclass::text AS target,
    ARRAY(SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY x(num,ord) JOIN pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=x.num ORDER BY x.ord) AS target_columns
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY(${names}::text[]) ORDER BY c.relname,k.conname`;
  const triggers = await sql`SELECT c.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition,pg_get_functiondef(t.tgfoid) AS function_definition
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY(${names}::text[]) AND NOT t.tgisinternal
    AND NOT(t.tgname=ANY(${[triggerName(p,'child'),triggerName(p,'child_truncate'),triggerName(p,'parent'),triggerName(p,'parent_truncate')]}::text[])) ORDER BY c.relname,t.tgname`;
  for (const relation of [p.descriptor.parent, p.descriptor.child]) {
    const required = Object.entries(relation).filter(([k]) => k !== 'relation');
    for (const [key, column] of required) {
      const actual = columns.find(c => c.relname === relation.relation && c.attname === column);
      const types = key === 'revision' ? ['integer','bigint'] : ['deleted','archived'].includes(key) ? ['timestamp with time zone'] : ['uuid'];
      if (!actual || !types.includes(actual.type) || !['deleted','archived'].includes(key) && !actual.attnotnull) reject('source_schema_unsupported');
    }
  }
  const parent = p.descriptor.parent, child = p.descriptor.child;
  for (const relation of [parent,child]) {
    if (!constraints.some(k => k.relname === relation.relation && ['p','u'].includes(k.contype) && k.convalidated && JSON.stringify(k.columns) === JSON.stringify([relation.id]))) reject('source_key_unsupported');
  }
  const parentReference=(target:string,mapping:Record<string,string>)=>constraints.some(k=>k.relname===parent.relation&&k.contype==='f'&&k.convalidated&&k.target===target&&
    Object.entries(mapping).every(([from,to])=>k.columns.indexOf(from)>=0&&k.target_columns[k.columns.indexOf(from)]===to));
  if(!parentReference('flightdeck_pg_channels',{[parent.workspace]:'workspace_id',[parent.scope]:'scope_id',[parent.channel]:'id'}) ||
    !parentReference('flightdeck_pg_scopes',{[parent.workspace]:'workspace_id',[parent.scope]:'id'})) reject('source_acl_schema_unsupported');
  if (!constraints.some(k => {
    if(k.relname!==child.relation || k.contype!=='f' || !k.convalidated || k.target!==parent.relation) return false;
    return k.columns.indexOf(child.workspace)>=0 && k.columns.indexOf(child.parent)>=0 &&
      k.target_columns[k.columns.indexOf(child.workspace)]===parent.workspace && k.target_columns[k.columns.indexOf(child.parent)]===parent.id;
  })) reject('source_parent_unsupported');
  const indexes = await sql`SELECT i.indisvalid,i.indisready,i.indpred IS NULL AS full_index,i.indexprs IS NULL AS simple,
    ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(attnum,ord)
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum ORDER BY k.ord) AS columns
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=${child.relation}`;
  const retainedParentIndex = indexes.some(i => i.indisvalid && i.indisready && i.full_index && i.simple &&
    JSON.stringify(i.columns.slice(0, 3)) === JSON.stringify([child.workspace, child.parent, child.id]));
  return { fingerprint: descriptorDigest({ relations: [...relations], columns: [...columns], constraints: [...constraints], triggers: [...triggers] }), retainedParentIndex };
}

/** Explicit privileged installation. Caller owns the disposable target and must
 * supply an already compiled, operator-approved descriptor. Never called on
 * startup, by an app, or by the source read connection. No uninstall/reset path.
 * Failure rolls back schema, index, witnesses and triggers together.
 */
export async function installProvider(sql: Sql, p: CompiledProvider) {
  if (p.descriptor.retention.mode !== 'retained_at_install') reject('retention_unsupported');
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  return sql.begin(async tx => {
    const db = tx as unknown as Sql;
    await db`SET LOCAL lock_timeout='2s'`;
    await db`SET LOCAL statement_timeout='10s'`;
    await db`SELECT pg_advisory_xact_lock(hashtextextended('nstack_source_install',0))`;
    const { parent, child } = p.descriptor;
    // This lock prevents source writes/purges until both baseline and triggers
    // commit. It is intentionally bounded, not a live concurrent index build.
    await db.unsafe(`LOCK TABLE public.${q(parent.relation)}, public.${q(child.relation)} IN SHARE ROW EXCLUSIVE MODE`);
    const before = await inspectSource(db, p);
    if (before.fingerprint !== p.descriptor.schema_fingerprint) reject('schema_changed');
    const [existingSchema] = await db`SELECT to_regnamespace('nstack_source') IS NOT NULL AS installed`;
    if (existingSchema.installed) await verifyWitnessFunctions(db); else await db.unsafe(schema);
    const [identity] = await db`SELECT checksum FROM nstack_source.installations WHERE provider_id=${p.descriptor.id} AND provider_version=${p.descriptor.version}`;
    if(identity && identity.checksum!==p.checksum) reject('provider_version_reused');
    const [existing] = await db`SELECT * FROM nstack_source.installations WHERE checksum=${p.checksum}`;
    if (existing) {
      if (descriptorDigest(existing.descriptor) !== p.checksum) reject('installation_changed');
      await verifyInstallation(db, p);
      return { epoch: existing.epoch, installed: false };
    }
    if (!before.retainedParentIndex) {
      // Cap actual input before allowing an installation-owned index build.
      const count = await db.unsafe(`SELECT 1 FROM public.${q(child.relation)} LIMIT 100001`);
      if (count.length > 100000) reject('installation_bound');
      await db.unsafe(`CREATE INDEX ${q(triggerName(p, 'parent_idx'))} ON public.${q(child.relation)} (${q(child.workspace)},${q(child.parent)},${q(child.id)})`);
    }
    const [installed] = await db`INSERT INTO nstack_source.installations(provider_id,provider_version,checksum,descriptor,baseline)
      VALUES(${p.descriptor.id},${p.descriptor.version},${p.checksum},${db.json(p.descriptor as any)},'retained_at_install') RETURNING epoch`;
    for (const [relation, suffix, workspace, parentColumn, identity] of [
      [child.relation,'child',child.workspace,child.parent,child.id],
      [parent.relation,'parent',parent.workspace,parent.id,parent.id],
    ]) {
      // All arguments are compiler-validated identifiers/hex; no request text.
      await db.unsafe(`CREATE TRIGGER ${q(triggerName(p, suffix))} AFTER DELETE OR UPDATE ON public.${q(relation)} FOR EACH ROW EXECUTE FUNCTION nstack_source.invalidate_retention('${p.checksum}','${workspace}','${parentColumn}','${identity}')`);
      await db.unsafe(`CREATE TRIGGER ${q(triggerName(p, suffix + '_truncate'))} BEFORE TRUNCATE ON public.${q(relation)} FOR EACH STATEMENT EXECUTE FUNCTION nstack_source.deny_truncate()`);
    }
    await verifyInstallation(db, p);
    return { epoch: installed.epoch, installed: true };
  });
}

async function verifyWitnessFunctions(sql: Sql) {
  const schema = await readFile(new URL('./schema.sql', import.meta.url),'utf8');
  for (const name of ['invalidate_retention','deny_truncate']) {
    const body = schema.split(`FUNCTION nstack_source.${name}()`)[1]?.split('AS $$')[1]?.split('$$;')[0];
    const [fn] = await sql`SELECT p.prosrc,p.prosecdef,p.proconfig,p.proowner,p.prorettype='trigger'::regtype AS trigger_return,
      l.lanname,c.relowner AS witness_owner,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
      CROSS JOIN pg_class c WHERE n.nspname='nstack_source' AND p.proname=${name} AND p.pronargs=0 AND c.oid='nstack_source.installations'::regclass`;
    if (!fn || fn.prosrc!==body || fn.prosecdef!==(name==='invalidate_retention') || JSON.stringify(fn.proconfig)!==JSON.stringify(['search_path=pg_catalog']) || fn.proowner!==fn.witness_owner || !fn.trigger_return || fn.lanname!=='plpgsql' || fn.public_execute) reject('retention_incomplete');
  }
}

export async function verifyInstallation(sql: Sql, p: CompiledProvider) {
  await verifyWitnessFunctions(sql);
  const expected = [
    [p.descriptor.child.relation,'child'], [p.descriptor.parent.relation,'parent'],
  ];
  for (const [relation, suffix] of expected) {
    const rows = await sql`SELECT t.tgname,t.tgenabled,t.tgtype,t.tgargs,pr.proname,nf.nspname
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_proc pr ON pr.oid=t.tgfoid JOIN pg_namespace nf ON nf.oid=pr.pronamespace
      WHERE n.nspname='public' AND c.relname=${relation} AND t.tgname=ANY(${[triggerName(p,suffix),triggerName(p,suffix+'_truncate')]}::text[])`;
    const c = suffix === 'child' ? p.descriptor.child : p.descriptor.parent;
    const args = [p.checksum,c.workspace,'parent' in c ? c.parent : c.id,c.id].join('\0') + '\0';
    const row = rows.find(r => r.tgname === triggerName(p,suffix));
    const truncate = rows.find(r => r.tgname === triggerName(p,suffix+'_truncate'));
    if (!row || !truncate || row.tgenabled !== 'O' || truncate.tgenabled !== 'O' || row.nspname !== 'nstack_source' || truncate.nspname !== 'nstack_source' || row.proname !== 'invalidate_retention' || truncate.proname !== 'deny_truncate' || row.tgtype !== 25 || truncate.tgtype !== 34 || Buffer.from(row.tgargs).toString() !== args) reject('retention_incomplete');
  }
}

/** Explicit grant plan for a pre-provisioned, non-owning SELECT-only role.
 * This never creates credentials or revokes PUBLIC privileges from old clients.
 * An installation with unsafe inherited PUBLIC privileges fails reader checks;
 * operators must isolate/harden the target separately before activation.
 */
export async function grantSourceReader(sql: Sql, providers: readonly CompiledProvider[]) {
  await sql`GRANT USAGE ON SCHEMA public,nstack_source,nstack_app TO nstack_source_reader`;
  await sql`GRANT SELECT ON nstack_source.installations,nstack_source.invalidations,nstack_app.manifests TO nstack_source_reader`;
  const auth = ['flightdeck_pg_workspaces','flightdeck_pg_actors','flightdeck_pg_workspace_memberships',
    'flightdeck_pg_channels','flightdeck_pg_scopes','flightdeck_pg_permission_definitions','flightdeck_pg_permission_grants',
    'flightdeck_pg_group_memberships','flightdeck_pg_group_edges','workspace_apps'];
  for (const table of auth) await sql.unsafe(`GRANT SELECT ON public.${q(table)} TO nstack_source_reader`);
  for (const p of providers) for (const relation of [p.descriptor.parent,p.descriptor.child]) {
    const columns = [...new Set(Object.entries(relation).filter(([key]) => key !== 'relation').map(([,value]) => value))];
    await sql.unsafe(`GRANT SELECT (${columns.map(q).join(',')}) ON public.${q(relation.relation)} TO nstack_source_reader`);
  }
}
