import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { getPublicKey, nip19, finalizeEvent } from 'nostr-tools';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { compileCatalogue, descriptorDigest, type CompiledProvider } from '../src/source-snapshots/descriptor';
import { installProvider, inspectSource, grantSourceReader, verifyInstallation } from '../src/source-snapshots/install';
import { PostgresSourceReader, evaluatorFingerprint, verifySourceRole } from '../src/source-snapshots/postgres';
import { SourceSnapshotEngine } from '../src/source-snapshots/engine';
import { resolveOrCreateFlightDeckPgActor } from '../src/services/flightdeck-pg-authorization';
import { authorizeFlightDeckPgStorageRead } from '../src/services/flightdeck-pg-storage-access';
import { createFlightDeckPgFile, createFlightDeckPgDocComment, deleteFlightDeckPgDocComment } from '../src/services/flightdeck-pg-api';
import { createFlightDeckPgFileComment, deleteFlightDeckPgFileComment } from '../src/services/flightdeck-pg-file-comments';

import { setDb } from '../src/db';
import { createApp } from '../src/server';
import { registration, stage, approve } from '../src/app-data/service';
import { closeAppData } from '../src/app-data/connections';
import { closeSourceSnapshots } from '../src/source-snapshots/runtime';

// This suite resets ONLY the explicitly named dedicated supervisor-owned DB.
const url = process.env.SOURCE_SNAPSHOT_FIXTURE_URL;
if (url && (!['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname !== '/app_data_fixture_source_snapshot')) throw new Error('Dedicated source snapshot fixture DB required');
describe.skipIf(!url)('source snapshot actual Postgres/legacy sources', () => {
  const sql = postgres(url ?? 'postgres://localhost:1/app_data_fixture_source_snapshot',{max:6,onnotice:()=>{}});
  let sourceSql: ReturnType<typeof postgres>, aclHash: string, workspace: any, scope: any, channel: any, actor: any;
  let providers: Record<string,CompiledProvider> = {}, sources: Record<string,any> = {};
  const key = (label:string) => new Uint8Array(createHash('sha256').update('source-snapshot-disposable:'+label).digest());
  const npub = (label: string) => nip19.npubEncode(getPublicKey(key(label)));
  const scratch=mkdtempSync(join(tmpdir(),'source-snapshot-fixture-'));
  const app=createApp();
  const reader = () => ({actor:npub('viewer'),app:npub('independent-app'),workspace:workspace.id,readVersion:2});
  const selection = (p:CompiledProvider) => ({provider_id:p.descriptor.id,provider_version:p.descriptor.version,checksum:p.checksum});
  beforeAll(async () => {
    await sql.unsafe('DROP SCHEMA IF EXISTS nstack_source CASCADE; DROP SCHEMA IF EXISTS nstack_app CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC');
    for (const statement of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql',import.meta.url),'utf8'))) await sql.unsafe(statement);
    await ensureRuntimeSchema(sql);
    setDb(sql);
    const installed=Bun.spawnSync(['bun','scripts/app-data-install.ts'],{env:{...process.env,NSTACK_APP_DATA_INSTALL_URL:url},stdout:'pipe',stderr:'pipe'});
    if(installed.exitCode!==0) throw new Error(installed.stderr.toString());
    await sql.unsafe("ALTER ROLE nstack_app_owner LOGIN PASSWORD 'source_fixture_owner'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD 'source_fixture_runtime'");
    for(const [name,role,password] of [['NSTACK_APP_DATA_PROVISIONER_URL','nstack_app_owner','source_fixture_owner'],['NSTACK_APP_DATA_RUNTIME_URL','nstack_app_runtime','source_fixture_runtime']]) {
      const dbUrl=new URL(url!);dbUrl.username=role;dbUrl.password=password;process.env[name]=dbUrl.toString();
    }
    await sql.unsafe("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='nstack_source_reader') THEN CREATE ROLE nstack_source_reader LOGIN PASSWORD 'source_fixture_only'; END IF; END $$");
    // PUBLIC TEMP is inherited by every role; revoke ONLY in this disposable DB.
    await sql.unsafe('REVOKE TEMP,CREATE ON DATABASE app_data_fixture_source_snapshot FROM PUBLIC');
    actor = await resolveOrCreateFlightDeckPgActor(npub('viewer'),'human',{sql});
    [workspace] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES(${npub('tower')},${npub('workspace-service')},${npub('viewer')},${npub('routing')},'Disposable source proof',${actor.id}) RETURNING *`;
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id) VALUES(${workspace.id},${actor.id},'member',${actor.id})`;
    [scope] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id) VALUES(${workspace.id},'Proof','project',${actor.id}) RETURNING *`;
    [channel] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${workspace.id},${scope.id},'Proof','channel',${actor.id}) RETURNING *`;
    await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('viewer')},${npub('independent-app')},'Proof',${npub('viewer')})`;
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id) VALUES(${workspace.id},'actor',${actor.id},'workspace','workspace.manage',${actor.id})`;
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
      VALUES(${workspace.id},'actor',${actor.id},'channel',${channel.id},'channel.read',${actor.id})`;
    aclHash = await evaluatorFingerprint();
    for (const kind of ['file','doc']) {
      const [storage] = await sql`INSERT INTO v4_storage_objects(owner_npub,created_by_npub,file_name,content_type,storage_path)
        VALUES(${npub('viewer')},${npub('viewer')},'fixture','text/plain',${randomUUID()}) RETURNING id`;
      if(kind==='file') sources[kind] = await createFlightDeckPgFile({workspaceId:workspace.id,channel,storageObjectId:storage!.id,displayName:'Fixture',actorId:actor.id},sql);
      else [sources[kind]] = await sql`INSERT INTO flightdeck_pg_docs(workspace_id,scope_id,channel_id,storage_object_id,title,created_by_actor_id,updated_by_actor_id)
        VALUES(${workspace.id},${scope.id},${channel.id},${storage!.id},'Fixture',${actor.id},${actor.id}) RETURNING *`;
      const d = { id:`${kind}-discussion`,version:1,schema_fingerprint:'a'.repeat(64),acl:{evaluator:'storage-read-v1',fingerprint:aclHash,entity:kind},
        parent:{relation:`flightdeck_pg_${kind==='doc'?'docs':'files'}`,id:'id',workspace:'workspace_id',channel:'channel_id',scope:'scope_id',revision:'row_version',deleted:'deleted_at',archived:'archived_at'},
        child:{relation:`flightdeck_pg_${kind}_comments`,id:'id',workspace:'workspace_id',parent:`${kind}_id`,revision:'row_version',deleted:'deleted_at'},retention:{mode:'retained_at_install'}};
      const compile=()=>compileCatalogue([{descriptor:d,checksum:descriptorDigest(d)}],{'storage-read-v1':{fingerprint:aclHash,entities:['file','doc']}}).values().next().value!;
      d.schema_fingerprint=(await inspectSource(sql,compile())).fingerprint;
      const p=compile(); providers[kind]=p;
      expect((await installProvider(sql,p)).installed).toBe(true);
      expect((await installProvider(sql,p)).installed).toBe(false);
    }
    await grantSourceReader(sql,Object.values(providers));
    const sourceUrl=new URL(url!); sourceUrl.username='nstack_source_reader'; sourceUrl.password='source_fixture_only';
    sourceSql=postgres(sourceUrl.toString(),{max:4,onnotice:()=>{}});
    process.env.NSTACK_SOURCE_READER_URL=sourceUrl.toString();
    process.env.NSTACK_SOURCE_CATALOGUE_PATH=join(scratch,'catalogue.json');
    writeFileSync(process.env.NSTACK_SOURCE_CATALOGUE_PATH,JSON.stringify(Object.values(providers).map(p=>({descriptor:p.descriptor,checksum:p.checksum}))));
    await registration({workspace:workspace.id,actor:reader().actor,app:reader().app});
    const manifest={version:1,app_slug:'proof',verbs:{},tables:{notes:{profile:'MR',columns:{id:{type:'text',max_len:128}},indexes:[],policy:{mode:'owner_only'}}}};
    await stage({workspace:workspace.id,actor:reader().actor,app:reader().app},{expected_manifest_version:0,manifest});
    await approve({workspace:workspace.id,actor:reader().actor,app:reader().app},{manifest_version:1});
    await stage({workspace:workspace.id,actor:reader().actor,app:reader().app},{expected_manifest_version:1,manifest:{...manifest,version:2,legacy_read_version:1,source_providers:Object.fromEntries(Object.entries(providers).map(([k,p])=>[k,selection(p)]))}});
    await approve({workspace:workspace.id,actor:reader().actor,app:reader().app},{manifest_version:2});
  },90000);
  afterAll(async()=>{await closeSourceSnapshots();await closeAppData();await sourceSql?.end();await sql.end();rmSync(scratch,{recursive:true,force:true});});
  test('read-only package preparation reproduces installed descriptor identities',async()=>{
    const path=join(scratch,'templates.json');writeFileSync(path,JSON.stringify(Object.fromEntries(Object.entries(providers).map(([kind,p])=>[kind,p.descriptor]))));
    const before=await sql`SELECT count(*)::int AS count FROM nstack_source.installations`;
    const result=Bun.spawnSync(['bun','scripts/source-snapshot-package.ts',path],{env:{...process.env,NSTACK_SOURCE_INSPECT_URL:url},stdout:'pipe',stderr:'pipe'});
    expect(result.exitCode,result.stderr.toString()).toBe(0);
    const prepared=JSON.parse(result.stdout.toString());
    expect(prepared.source_providers.file.checksum).toBe(providers.file!.checksum);
    expect(prepared.source_providers.doc.checksum).toBe(providers.doc!.checksum);
    expect((await sql`SELECT count(*)::int AS count FROM nstack_source.installations`)[0]!.count).toBe(before[0]!.count);
  });
  test('source login denies source/witness writes, DDL, role escalation, and content reads',async()=>{
    await verifySourceRole(sourceSql);
    await sql.unsafe("CREATE FUNCTION public.source_fixture_write() RETURNS void LANGUAGE sql AS $$ UPDATE public.flightdeck_pg_files SET row_version=row_version+1 $$");
    for(const statement of [
      'UPDATE flightdeck_pg_files SET row_version=row_version+1',
      'DELETE FROM flightdeck_pg_doc_comments',
      'UPDATE nstack_source.installations SET epoch=gen_random_uuid()',
      'DELETE FROM nstack_source.invalidations',
      'CREATE TABLE public.source_escape(id int)',
      'CREATE TEMP TABLE source_escape(id int)',
      'SET ROLE postgres',
      'SELECT body FROM flightdeck_pg_doc_comments',
      'SELECT public.source_fixture_write()',
    ]) await expect(sourceSql.unsafe(statement)).rejects.toThrow();
  });
  async function http(suffix:string,body:any,version?:number,appLabel='independent-app',who='viewer',method='POST') {
    const path=`/api/v5/workspaces/${workspace.id}/apps/${npub(appLabel)}/${suffix}`;
    const raw=JSON.stringify(body),tags=[['u',`http://localhost${path}`],['method',method],['payload',createHash('sha256').update(raw).digest('hex')]];
    const signed=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:'',tags},key(who));
    const response=await app.request(path,{method,headers:{Authorization:`Nostr ${Buffer.from(JSON.stringify(signed)).toString('base64')}`,'content-type':'application/json',...(version===undefined?{}:{'x-nstack-app-data-manifest-version':String(version)})},body:raw});
    return {status:response.status,body:await response.json() as any};
  }
  test('authenticated endpoint uses real immutable approved manifests and independent app evolution',async()=>{
    const parent=sources.file;
    await createFlightDeckPgFileComment({workspaceId:workspace.id,file:parent,body:'endpoint fixture',actorId:actor.id},sql);
    const request={parent_id:parent.id,limit:1};
    const [old]=await sql`SELECT checksum FROM nstack_app.manifests WHERE workspace_id=${workspace.id} AND app_npub=${reader().app} AND version=1`;
    expect((await http('sources/file/snapshot',request)).status).toBe(404);
    expect((await http('sources/file/snapshot',request,1)).status).toBe(404);
    expect((await http('sources/file/snapshot',request,999)).status).toBe(409);
    expect((await http('sources/file/snapshot',request,2,'independent-app','outsider')).status).toBe(404);
    const first=await http('sources/file/snapshot',request,2);
    expect(first.status,JSON.stringify(first.body)).toBe(200);
    expect(first.body.recovery).toBe('full_recapture');expect(first.body.after).toBeString();
    const next=await http('sources/file/snapshot',{...request,after:first.body.after},2);
    expect(next.status,JSON.stringify(next.body)).toBe(200);expect(next.body.head).toBe(first.body.head);
    expect(next.body.rows[0].source_role).toBe('child');
    await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${npub('viewer')},${npub('second-app')},'Second independent proof',${npub('viewer')})`;
    expect((await http('registration',{},undefined,'second-app')).status).toBe(200);
    const m={version:1,app_slug:'second',verbs:{},tables:{items:{profile:'MR',columns:{id:{type:'text',max_len:128}},indexes:[],policy:{mode:'owner_only'}}}};
    expect((await http('manifest',{expected_manifest_version:0,manifest:m},undefined,'second-app','viewer','PUT')).status).toBe(200);
    expect((await http('manifest/approve',{manifest_version:1},undefined,'second-app')).status).toBe(200);
    const m2={...m,version:2,legacy_read_version:1,source_providers:{discussion:selection(providers.file!)}};
    expect((await http('manifest',{expected_manifest_version:1,manifest:m2},undefined,'second-app','viewer','PUT')).status).toBe(200);
    expect((await http('manifest/approve',{manifest_version:2},undefined,'second-app')).status).toBe(200);
    expect((await http('sources/discussion/snapshot',request,2,'second-app')).status).toBe(200);
    expect((await http('sources/discussion/snapshot',{...request,after:first.body.after},2,'second-app')).status).toBe(404);
    const m3={...m2,version:3,tables:{items:{...m2.tables.items,columns:{...m2.tables.items.columns,label:{type:'text',max_len:128,nullable:true}}}},source_providers:{...m2.source_providers,notes:selection(providers.doc!)}};
    expect((await http('manifest',{expected_manifest_version:2,manifest:m3},undefined,'second-app','viewer','PUT')).status).toBe(200);
    expect((await http('manifest/approve',{manifest_version:3},undefined,'second-app')).status).toBe(200);
    expect((await http('sources/notes/snapshot',{parent_id:sources.doc.id},3,'second-app')).status).toBe(200);
    expect((await http('sources/notes/snapshot',{parent_id:sources.doc.id},2,'second-app')).status).toBe(404);
    const [preserved]=await sql`SELECT checksum FROM nstack_app.manifests WHERE workspace_id=${workspace.id} AND app_npub=${reader().app} AND version=1`;
    expect(preserved!.checksum).toBe(old!.checksum);
  });
  test('immutable provider version reuse rejects and profile normalization binds headerless cursors',async()=>{
    const original=providers.file!;
    const changed=structuredClone(original.descriptor);changed.acl.entity='doc';
    const compile=()=>compileCatalogue([{descriptor:changed,checksum:descriptorDigest(changed)}],{'storage-read-v1':{fingerprint:aclHash,entities:['file','doc']}}).values().next().value!;
    changed.schema_fingerprint=(await inspectSource(sql,compile())).fingerprint;
    await expect(installProvider(sql,compile())).rejects.toThrow('provider_version_reused');
    const [current]=await sql`SELECT manifest FROM nstack_app.manifests WHERE workspace_id=${workspace.id} AND app_npub=${reader().app} AND version=2`;
    const m3={...current!.manifest,version:3,legacy_read_version:2};
    expect((await http('manifest',{expected_manifest_version:2,manifest:m3},undefined,'independent-app','viewer','PUT')).status).toBe(200);
    expect((await http('manifest/approve',{manifest_version:3})).status).toBe(200);
    const request={parent_id:sources.file.id,limit:1};
    const first=await http('sources/file/snapshot',request);
    expect(first.status).toBe(200);
    expect((await http('sources/file/snapshot',{...request,after:first.body.after},2)).status).toBe(200);
    const m4={...m3,version:4,legacy_read_version:3};
    expect((await http('manifest',{expected_manifest_version:3,manifest:m4},undefined,'independent-app','viewer','PUT')).status).toBe(200);
    expect((await http('manifest/approve',{manifest_version:4})).status).toBe(200);
    expect((await http('sources/file/snapshot',{...request,after:first.body.after})).status).toBe(404);
    expect((await http('sources/file/snapshot',{...request,after:first.body.after},2)).status).toBe(200);
  });
  test('actual MVCC cut stays composite across committed parent and child edits',async()=>{
    const p=providers.file!,parent=sources.file;
    const original=new PostgresSourceReader(sourceSql,aclHash);
    const [before]=await sql`SELECT row_version::text AS version FROM flightdeck_pg_files WHERE id=${parent.id}`;
    let changed=false;
    const engine=new SourceSnapshotEngine({cut:fn=>original.cut(cut=>fn({...cut,parent:async(...args)=>{
      const found=await cut.parent(...args);
      if(!changed) {
        changed=true;
        await sql.begin(async tx=>{
          await tx`UPDATE flightdeck_pg_files SET row_version=row_version+1 WHERE id=${parent.id}`;
          await tx`UPDATE flightdeck_pg_file_comments SET row_version=row_version+1 WHERE file_id=${parent.id}`;
        });
      }
      return found;
    }}))});
    const captured=await engine.capture(reader(),p,parent.id);
    expect(captured.rows[0]!.revision).toBe(before!.version);
    expect(captured.rows[1]!.revision).toBe('1');
    const fresh=await engine.capture(reader(),p,parent.id);
    expect(BigInt(fresh.rows[0]!.revision)).toBeGreaterThan(BigInt(captured.rows[0]!.revision));
    expect(fresh.rows[1]!.revision).toBe('2');
  });
  for(const kind of ['file','doc']) test(`${kind}: real root/reply cascade, exact retained SQL token, source ACL and archive`,async()=>{
    const p=providers[kind]!,parent=sources[kind];
    let root:any,reply:any;
    if(kind==='file') {
      const r=await createFlightDeckPgFileComment({workspaceId:workspace.id,file:parent,body:'root',actorId:actor.id},sql);
      if(r.status!=='created') throw new Error(JSON.stringify(r)); root=r.comment;
      const r2=await createFlightDeckPgFileComment({workspaceId:workspace.id,file:parent,parentCommentId:root.id,body:'reply',actorId:actor.id},sql);
      if(r2.status!=='created') throw new Error(JSON.stringify(r2)); reply=r2.comment;
      const deleted=await deleteFlightDeckPgFileComment({workspaceId:workspace.id,fileId:parent.id,commentId:root.id,actorId:actor.id,rowVersion:root.row_version},sql);
      expect(deleted?.cascadedReplyCount).toBe(1); expect(deleted?.comment.deleted_at).not.toBeNull();
    } else {
      root=await createFlightDeckPgDocComment({workspaceId:workspace.id,doc:parent,body:'root',actorId:actor.id},sql);
      reply=await createFlightDeckPgDocComment({workspaceId:workspace.id,doc:parent,parentCommentId:root.id,body:'reply',actorId:actor.id},sql);
      expect((await deleteFlightDeckPgDocComment({workspaceId:workspace.id,docId:parent.id,commentId:root.id,actorId:actor.id},sql))?.deleted_at).not.toBeNull();
    }
    expect(root.id).not.toBe(reply.id);
    const engine=new SourceSnapshotEngine(new PostgresSourceReader(sourceSql,aclHash));
    const first=await engine.capture(reader(),p,parent.id,1);
    const next=await engine.read(reader(),p,parent.id,first.after!);
    const all=[...first.rows,...next.rows];
    expect(all.filter(r=>r.deleted)).toHaveLength(2);
    const [canonical]=await sql.unsafe(`SELECT p.row_version::bigint+coalesce((SELECT sum(c.row_version::bigint) FROM public."${p.descriptor.child.relation}" c WHERE c.workspace_id=p.workspace_id AND c."${p.descriptor.child.parent}"=p.id),0) AS token FROM public."${p.descriptor.parent.relation}" p WHERE p.id=$1`,[parent.id]);
    expect(all.reduce((sum,r)=>sum+BigInt(r.revision),0n).toString()).toBe(String(canonical!.token));
    const access=await authorizeFlightDeckPgStorageRead({actorNpub:reader().actor,appNpub:workspace.app_npub,workspaceId:workspace.id,entityType:kind as 'file'|'doc',channelId:channel.id},sql);
    expect(access.allowed).toBe(true);
    await sql`UPDATE flightdeck_pg_channels SET archived_at=now() WHERE id=${channel.id}`;
    await expect(engine.read(reader(),p,parent.id,first.after!)).rejects.toThrow('unavailable');
    await sql`UPDATE flightdeck_pg_channels SET archived_at=NULL WHERE id=${channel.id}`;
    await sql.unsafe(`UPDATE public."${p.descriptor.parent.relation}" SET archived_at=now() WHERE id=$1`,[parent.id]);
    await expect(engine.capture(reader(),p,parent.id)).rejects.toThrow('unavailable');
    await sql.unsafe(`UPDATE public."${p.descriptor.parent.relation}" SET archived_at=NULL WHERE id=$1`,[parent.id]);
    const revoked=await engine.capture(reader(),p,parent.id,1);
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=now() WHERE workspace_id=${workspace.id} AND permission='channel.read'`;
    await expect(engine.read(reader(),p,parent.id,revoked.after!)).rejects.toThrow('unavailable');
    await sql`UPDATE flightdeck_pg_permission_grants SET revoked_at=NULL WHERE workspace_id=${workspace.id} AND permission='channel.read'`;
    const fresh=await engine.capture(reader(),p,parent.id,1);
    const source=new PostgresSourceReader(sourceSql,aclHash);
    await source.cut(async cut=>{
      await cut.parent(p,reader(),parent.id);
      expect((await cut.evidence(p)).retention).toBe('complete');
      await sql.unsafe(`DELETE FROM public."${p.descriptor.child.relation}" WHERE id=$1`,[root.id]);
      expect((await cut.children(p,reader(),parent.id,100)).some(row=>row.source_id===root.id)).toBe(true);
      expect((await cut.evidence(p)).retention).toBe('complete');
    });
    await expect(engine.read(reader(),p,parent.id,fresh.after!)).rejects.toThrow('retention_incomplete');
    await expect(engine.capture(reader(),p,parent.id)).rejects.toThrow('retention_incomplete');
  });
  test('catalogue drift detects unrelated ns-prefixed triggers and missing parent foreign key',async()=>{
    const p=providers.file!;
    const before=await inspectSource(sql,p);
    await sql.unsafe('CREATE FUNCTION public.source_fixture_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER ns_unrelated AFTER UPDATE ON flightdeck_pg_files FOR EACH ROW EXECUTE FUNCTION public.source_fixture_noop()');
    expect((await inspectSource(sql,p)).fingerprint).not.toBe(before.fingerprint);
    await sql.unsafe('DROP TRIGGER ns_unrelated ON flightdeck_pg_files');
    await sql.begin(async tx=>{
      const db=tx as unknown as typeof sql;
      const [fk]=await db`SELECT conname FROM pg_constraint WHERE conrelid='flightdeck_pg_file_comments'::regclass AND confrelid='flightdeck_pg_files'::regclass`;
      await db.unsafe(`ALTER TABLE flightdeck_pg_file_comments DROP CONSTRAINT "${fk!.conname}"`);
      await expect(inspectSource(db,p)).rejects.toThrow('source_parent_unsupported');
      throw new Error('fixture rollback');
    }).catch(e=>{if(e.message!=='fixture rollback')throw e;});
  });
  test('modified trigger implementation fails verification',async()=>{
    await sql.unsafe("CREATE OR REPLACE FUNCTION nstack_source.deny_truncate() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN RETURN NULL; END $$");
    await expect(verifyInstallation(sql,providers.file!)).rejects.toThrow('retention_incomplete');
    await expect(installProvider(sql,providers.file!)).rejects.toThrow('retention_incomplete');
  });
});
