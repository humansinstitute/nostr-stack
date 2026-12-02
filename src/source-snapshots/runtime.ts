import postgres from 'postgres';
import { readFile, stat } from 'node:fs/promises';
import { flightDeckPgStorageReadEntityTypes } from '../services/flightdeck-pg-storage-access';
import { verifyReadProfile, fields } from '../app-data/manifest';
import { compileCatalogue, reject, selectProvider, type Selection } from './descriptor';
import { evaluatorFingerprint, PostgresSourceReader, verifySourceRole } from './postgres';
import { SourceSnapshotEngine, type Reader } from './engine';

let connection: ReturnType<typeof postgres> | undefined, engine: SourceSnapshotEngine | undefined;
/** Installation-controlled package file; no default providers and no upload API.
 * Re-read so independent app declarations can evolve on one unchanged image.
 */
export async function loadSourceCatalogue() {
  const path = process.env.NSTACK_SOURCE_CATALOGUE_PATH;
  if (!path) reject('source_not_configured');
  if ((await stat(path)).size > 1_000_000) reject('descriptor_invalid');
  const entries = JSON.parse(await readFile(path,'utf8'));
  return compileCatalogue(entries, { 'storage-read-v1': { fingerprint: await evaluatorFingerprint(), entities: flightDeckPgStorageReadEntityTypes } });
}
export async function validateSourceProviders(selections?: Record<string,Selection>) {
  if (selections === undefined) return;
  const catalogue = await loadSourceCatalogue();
  for (const selection of Object.values(selections)) selectProvider(catalogue,selection);
}
export async function sourceSnapshot(reader: Reader, name: string, body: any) {
  fields(body,['parent_id','limit','after']);
  if (typeof body.parent_id !== 'string' || body.after !== undefined && (typeof body.after !== 'string' || body.after.length > 128)) reject('invalid_request');
  const url = process.env.NSTACK_SOURCE_READER_URL;
  if (!url) reject('source_not_configured');
  const catalogue = await loadSourceCatalogue();
  const fingerprint = await evaluatorFingerprint();
  connection ??= postgres(url,{max:4,onnotice:()=>{}});
  const selection = await connection.begin('isolation level repeatable read read only', async tx => {
    const sql = tx as unknown as ReturnType<typeof postgres>;
    await sql`SET LOCAL statement_timeout='5s'`;
    await sql`SET LOCAL search_path=pg_catalog,public,pg_temp`;
    await verifySourceRole(sql);
    const [allowed] = await sql`SELECT 1 FROM public.flightdeck_pg_workspaces w
      JOIN public.workspace_apps a ON a.workspace_owner_npub=w.workspace_owner_npub AND a.app_npub=${reader.app} AND a.enabled
      JOIN public.flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id
      JOIN public.flightdeck_pg_actors actor ON actor.id=m.actor_id AND actor.npub=${reader.actor} WHERE w.id=${reader.workspace}`;
    if (!allowed) reject('unavailable');
    const [latest] = await sql`SELECT manifest,version FROM nstack_app.manifests WHERE workspace_id=${reader.workspace} AND app_npub=${reader.app} AND approved ORDER BY version DESC LIMIT 1`;
    if (!latest) reject('unavailable');
    const version = reader.readVersion || latest.manifest.legacy_read_version || Number(latest.version);
    if (!Number.isSafeInteger(version) || version < 1 || version > Number(latest.version)) reject('unsupported_read_profile');
    const [profile] = await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${reader.workspace} AND app_npub=${reader.app} AND approved AND version=${version}`;
    if (!profile) reject('unsupported_read_profile');
    verifyReadProfile(profile.manifest,latest.manifest);
    const selection = profile.manifest.source_providers?.[name];
    if (!selection) reject('unavailable');
    return {selection,version};
  });
  const provider = selectProvider(catalogue,selection.selection);
  reader = {...reader,readVersion:selection.version};
  engine ??= new SourceSnapshotEngine(new PostgresSourceReader(connection,fingerprint));
  return body.after === undefined ? engine.capture(reader,provider,body.parent_id,body.limit) : engine.read(reader,provider,body.parent_id,body.after,body.limit);
}
export async function closeSourceSnapshots() { await connection?.end(); connection=undefined; engine=undefined; }
