import { requireMemberCreationEngine } from './member-authority';
import { publishResourceObject } from './resource-storage';
import { validateEditSessionProof } from './edit-sessions';
import { normalizeWorkspaceContext } from './workspace-context';
import { getDb } from '../db';
import type { Db } from './connections';
import { digest, fail, fields } from './manifest';
import {
  assertCoreResourceCapacity, requireCoreCreationParent, allowedCoreContainers, bumpCoreAccess, coreManage, corePermission, coreResourceContext,
  CORE_RESOURCE_LIMIT, CORE_RESOURCE_MAX_DEPTH, lockCoreAuthority,
  replaceCoreResourceGrantsInTransaction, serializeCoreResource,
} from './core-authority';
import { authorizeCoreAppRecord, assertCoreEditSession, applyCoreResourceRowOperation, readCoreResourceTransactionRow, type Context } from './service';

export const CORE_RESOURCE_TRANSACTION_LIMIT = 100;
export const CORE_RESOURCE_PREVIEW_PAIR_LIMIT = 10_000;
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const decimal = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775806n;
type Permission = 'read' | 'write' | 'manage';
interface Resource { id: string; owner_actor_id: string; parent_resource_id: string | null; inherit_permissions: Permission[]; revision: string; [key: string]: any }
interface Create { kind: 'resource_create'; resource_id: string; parent_resource_id: string | null; inherit_permissions: Permission[]; allow_member_private_children?: boolean }
interface Move { kind: 'resource_move'; resource_id: string; parent_resource_id: string | null; inherit_permissions: Permission[]; confirmation_sha256: string }
interface Grants { kind: 'resource_grants'; resource_id: string; expected_revision: string; grants: unknown[] }
interface Row { kind: 'row_insert' | 'row_update' | 'row_delete'; table: string; key: string; expected_row_version: string; data?: object; container_id?: string }
interface Assert {kind:'edit_session_assert';table:string;key:string;lease_id:string;lease_token:string;editor_session_id:string}
type Publish = import('../types').AppObjectPublishOperation;
type Op = Create | Move | Grants | Row | Assert | Publish;
interface Input { client_mutation_id: string; expected_access_revision: string; ops: Op[] }
function mask(value: unknown): asserts value is Permission[] {
  if (!Array.isArray(value) || value.length > 3 || new Set(value).size !== value.length || value.some(v => !['read','write','manage'].includes(v))) fail('bad_inheritance_mask');
}
function placement(input: any) {
  if (!uuid(input.resource_id) || input.parent_resource_id !== null && !uuid(input.parent_resource_id)) fail('bad_resource');
  mask(input.inherit_permissions);
  if (input.parent_resource_id === null && input.inherit_permissions.length) fail('root_inheritance_forbidden');
}
export function validateCoreResourceTransaction(input: unknown): Input {
  fields(input, ['client_mutation_id','expected_access_revision','ops']);
  const body = input as Input;
  if (!uuid(body.client_mutation_id) || !decimal(body.expected_access_revision) || !Array.isArray(body.ops) || !body.ops.length || body.ops.length > CORE_RESOURCE_TRANSACTION_LIMIT) fail('bad_resource_transaction');
  const rows = new Set<string>();
  for (const op of body.ops) {
    switch (op?.kind) {
      case 'resource_create':
        fields(op,['kind','resource_id','parent_resource_id','inherit_permissions','allow_member_private_children']);
        if (op.allow_member_private_children !== undefined && typeof op.allow_member_private_children !== 'boolean') fail('bad_resource');
        placement(op);
        break;
      case 'resource_move':
        fields(op,['kind','resource_id','parent_resource_id','inherit_permissions','confirmation_sha256']); placement(op);
        if (typeof op.confirmation_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(op.confirmation_sha256)) fail('bad_move_confirmation');
        break;
      case 'resource_grants':
        fields(op,['kind','resource_id','expected_revision','grants']);
        if (!uuid(op.resource_id) || !decimal(op.expected_revision) || op.expected_revision === '0' || !Array.isArray(op.grants)) fail('bad_resource_grants');
        break;
      case 'object_publish':
        fields(op,['kind','source_table','source_key','object_id','table','key']);
        if(!uuid(op.object_id)||[op.table,op.source_table].some(v=>typeof v!=='string'||!/^[a-z][a-z0-9_]{0,62}$/.test(v))||[op.key,op.source_key].some(v=>typeof v!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(v)))fail('bad_object_publication');
        break;
      case 'edit_session_assert':
        fields(op,['kind','table','key','lease_id','lease_token','editor_session_id']);
        validateEditSessionProof({lease_id:op.lease_id,lease_token:op.lease_token,editor_session_id:op.editor_session_id});
        if(typeof op.table!=='string'||!/^[a-z][a-z0-9_]{0,62}$/.test(op.table)||typeof op.key!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(op.key))fail('bad_edit_session');
        break;
      case 'row_insert': case 'row_update': case 'row_delete': {
        fields(op,['kind','table','key','expected_row_version','data','container_id']);
        if (typeof op.table !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(op.table) || typeof op.key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(op.key) || !decimal(op.expected_row_version)) fail('bad_batch');
        const key = op.table + '\0' + op.key; if (rows.has(key)) fail('duplicate_batch_key'); rows.add(key);
        break;
      }
      default: fail('bad_resource_operation');
    }
  }
  const moves = body.ops.filter(op => op.kind === 'resource_move');
  if (moves.length && (moves.length !== 1 || body.ops[0].kind !== 'resource_move' || body.ops.slice(1).some(op => !op.kind.startsWith('row_')&&op.kind!=='edit_session_assert'))) fail('move_must_precede_rows');
  return {...body,ops:body.ops.map(op=>op.kind.startsWith('row_')||op.kind==='edit_session_assert'||op.kind==='object_publish'?op:{...op,resource_id:(op as Create|Move|Grants).resource_id.toLowerCase(),...('parent_resource_id' in op?{parent_resource_id:op.parent_resource_id===null?null:op.parent_resource_id.toLowerCase()}: {})}) as Op[]};
}
async function accessRevision(sql: Db, ctx: Context) {
  const [row] = await sql`SELECT access_revision::text AS value FROM flightdeck_pg_record_clock WHERE workspace_id=${ctx.workspace}`;
  return row?.value ?? '0';
}
async function graph(sql: Db, ctx: Context): Promise<Map<string, Resource>> {
  const rows = await sql`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} ORDER BY id LIMIT ${CORE_RESOURCE_LIMIT + 1}`;
  if (rows.length > CORE_RESOURCE_LIMIT) fail('resource_limit',409);
  const result = new Map(rows.map(row => [row.id as string, { ...row, revision: String(row.revision) } as Resource]));
  verifyGraph(result);
  return result;
}
function verifyGraph(resources: Map<string, Resource>) {
  for (const row of resources.values()) {
    const seen = new Set<string>(); let current: Resource | undefined = row, depth = 0;
    while (current) {
      if (seen.has(current.id) || depth > CORE_RESOURCE_MAX_DEPTH) fail('resource_graph_invalid',409);
      seen.add(current.id); mask(current.inherit_permissions);
      if (!current.parent_resource_id) break;
      current = resources.get(current.parent_resource_id);
      if (!current) fail('resource_graph_invalid',409);
      depth++;
    }
  }
}
async function held<T>(ctx: Context, write: boolean, sql: Db, run: (db: Db, actor: any) => Promise<T>): Promise<T> {
  normalizeWorkspaceContext(ctx);
  return sql.begin(async tx => {
    const db = tx as unknown as Db;
    await db`SET LOCAL statement_timeout='15s'`;
    await lockCoreAuthority(db,write);
    await db`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace+':'+ctx.app},5))`;
    const actor = await coreResourceContext(db,ctx);
    if (!actor) fail('unavailable',404);
    return run(db,actor);
  }) as unknown as Promise<T>;
}
async function placementManagement(sql: Db, ctx: Context, resources: Map<string, Resource>, id: string, target: string | null) {
  const source = resources.get(id);
  if (!source || !await corePermission(sql,ctx,'resource.manage',id)) fail('unavailable',404);
  const parents = [source.parent_resource_id,target];
  for (const parent of parents) {
    if (parent === null) { if (!await coreManage(sql,ctx)) fail('unavailable',404); }
    else if (!resources.has(parent) || !await corePermission(sql,ctx,'resource.manage',parent)) fail('unavailable',404);
  }
  return source;
}
function descendants(resources: Map<string,Resource>, root: string) {
  return [...resources.values()].filter(row => {
    let current: Resource | undefined = row;
    while (current) { if (current.id === root) return true; current = current.parent_resource_id ? resources.get(current.parent_resource_id) : undefined; }
    return false;
  });
}
interface GrantImage { resource_id: string; actor_id: string; read: boolean; write: boolean; manage: boolean }
function effective(workspace:string,resources: Map<string,Resource>, members: any[], grants: any[], groups: any[], targets: Resource[]): GrantImage[] {
  const byActor = new Map<string, Set<string>>();
  for (const member of members) byActor.set(member.actor_id, new Set());
  for (const link of groups) byActor.get(link.actor_id)?.add(link.group_id);
  const direct = new Map<string,any[]>();
  for (const grant of grants) { const list = direct.get(grant.resource_id) ?? []; list.push(grant); direct.set(grant.resource_id,list); }
  const results: GrantImage[] = [];
  for (const resource of targets) for (const member of members) {
    const permissions = { read: resource.owner_actor_id === member.actor_id, write: resource.owner_actor_id === member.actor_id, manage: resource.owner_actor_id === member.actor_id };
    let current: Resource | undefined = resource;
    const inherited = new Set<Permission>(['read','write','manage']);
    while (current) {
      for (const grant of direct.get(current.id) ?? []) if (grant.principal_type === 'workspace' ? grant.principal_id === workspace : grant.principal_type === 'actor' ? grant.actor_id === member.actor_id : byActor.get(member.actor_id)?.has(grant.group_id)) {
        for (const permission of ['read','write','manage'] as Permission[]) if (inherited.has(permission) && grant['can_' + permission]) permissions[permission] = true;
      }
      for (const permission of inherited) if (!current.inherit_permissions.includes(permission)) inherited.delete(permission);
      if (!inherited.size) break;
      current = current.parent_resource_id ? resources.get(current.parent_resource_id) : undefined;
    }
    if (permissions.read || permissions.write || permissions.manage) results.push({ resource_id: resource.id, actor_id: member.actor_id, ...permissions });
    if (results.length > CORE_RESOURCE_PREVIEW_PAIR_LIMIT) fail('resource_preview_limit',413);
  }
  return results.sort((a,b) => (a.resource_id+a.actor_id).localeCompare(b.resource_id+b.actor_id));
}
async function previewLocked(sql: Db, ctx: Context, id: string, target: string | null, inheritance: Permission[]) {
  const resources = await graph(sql,ctx), source = await placementManagement(sql,ctx,resources,id,target);
  if (target === id) fail('resource_cycle',409);
  const moved = new Map(resources); moved.set(id,{...source,parent_resource_id:target,inherit_permissions:inheritance});
  verifyGraph(moved);
  const affected = descendants(resources,id);
  const members = await sql`SELECT actor_id FROM flightdeck_pg_workspace_memberships WHERE workspace_id=${ctx.workspace} ORDER BY actor_id LIMIT 1001`;
  const groups = await sql`SELECT group_id,actor_id FROM flightdeck_pg_group_memberships WHERE workspace_id=${ctx.workspace} ORDER BY group_id,actor_id LIMIT 1001`;
  if (members.length > 1000 || groups.length > 1000 || members.length * affected.length > CORE_RESOURCE_PREVIEW_PAIR_LIMIT) fail('resource_preview_limit',413);
  const ids = [...new Set([...resources.keys()])];
  const grants = await sql`SELECT * FROM nstack_app_resource_grants WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND resource_id=ANY(${ids}::uuid[]) ORDER BY resource_id,principal_type,principal_id LIMIT ${CORE_RESOURCE_LIMIT * 256 + 1}`;
  if (grants.length > CORE_RESOURCE_LIMIT * 256) fail('resource_preview_limit',413);
  const before = effective(ctx.workspace,resources,members,grants,groups,affected), after = effective(ctx.workspace,moved,members,grants,groups,affected.map(row=>moved.get(row.id)!));
  const index = (entries: GrantImage[]) => new Map(entries.map(row=>[row.resource_id+':'+row.actor_id,row]));
  const prior = index(before), next = index(after), gained: GrantImage[] = [], lost: GrantImage[] = [];
  for (const key of new Set([...prior.keys(),...next.keys()])) {
    const a = prior.get(key), b = next.get(key), first = a ?? b!;
    const add = {resource_id:first.resource_id,actor_id:first.actor_id,read:false,write:false,manage:false}, remove = {...add};
    for (const p of ['read','write','manage'] as Permission[]) { add[p] = !!b?.[p] && !a?.[p]; remove[p] = !!a?.[p] && !b?.[p]; }
    if (add.read || add.write || add.manage) gained.push(add);
    if (remove.read || remove.write || remove.manage) lost.push(remove);
  }
  const preview = { workspace_id:ctx.workspace,app_npub:ctx.app,requested_by_actor_id:(await coreResourceContext(sql,ctx))!.actor_id,
    resource_id:id,source_parent_resource_id:source.parent_resource_id,parent_resource_id:target,inherit_permissions:inheritance,
    source_revision:source.revision,source_parent_revision:source.parent_resource_id?resources.get(source.parent_resource_id)!.revision:null,
    destination_parent_revision:target?resources.get(target)!.revision:null,access_revision:await accessRevision(sql,ctx),
    affected_resource_ids:affected.map(row=>row.id).sort(),access_changes:{gained,lost},before_sha256:digest(before),after_sha256:digest(after) };
  if(Buffer.byteLength(JSON.stringify(preview))>1_000_000)fail('resource_preview_limit',413);
  return {...preview,confirmation_sha256:digest(preview)};
}
export async function previewCoreResourceMove(ctx:Context,id:string,input:unknown,sql:Db=getDb()) {
  fields(input,['parent_resource_id','inherit_permissions']);
  const body = {resource_id:id,...input as any}; placement(body);
  return held(ctx,false,sql,async db => ({preview:await previewLocked(db,ctx,id.toLowerCase(),body.parent_resource_id===null?null:body.parent_resource_id.toLowerCase(),body.inherit_permissions)}));
}
export async function readCoreResourceGraph(ctx:Context,sql:Db=getDb()) {
  return held(ctx,false,sql,async db => {
    const resources = await graph(db,ctx);
    const read = await allowedCoreContainers(db,ctx,'resource.read'), write=await allowedCoreContainers(db,ctx,'resource.write'), manage = await allowedCoreContainers(db,ctx,'resource.manage');
    const reads=new Set(read),writes=new Set(write),manages=new Set(manage);
    const visible = new Set([...read,...manage]), links = new Set<string>();
    for (const id of visible) { let parent = resources.get(id)?.parent_resource_id; while (parent) { if (!visible.has(parent)) links.add(parent); parent=resources.get(parent)?.parent_resource_id; } }
    return {workspace_id:ctx.workspace,app_npub:ctx.app,access_revision:await accessRevision(db,ctx),
      resources:[...visible].sort().map(id=>({...serializeCoreResource(resources.get(id)!),effective_permissions:{read:reads.has(id),write:writes.has(id),manage:manages.has(id)}})),
      ancestor_links:[...links].sort().map(id=>({id,parent_resource_id:resources.get(id)!.parent_resource_id,link_only:true}))};
  });
}
export async function transactCoreResources(ctx:Context,input:unknown,sql:Db=getDb()) {
  normalizeWorkspaceContext(ctx);
  const body = validateCoreResourceTransaction(input), checksum = digest([ctx.workspace,ctx.app,input]);
  return held(ctx,true,sql,async (db,actor) => {
    if(body.ops.some(op=>op.kind==='resource_create'))await requireMemberCreationEngine(db);
    const [receipt] = await db`SELECT request_sha256,result FROM nstack_app_resource_transactions WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${actor.actor_id} AND client_mutation_id=${body.client_mutation_id}`;
    if (receipt) {
      if (receipt.request_sha256 !== checksum) fail('resource_mutation_reused',409);
      const results=[];
      for (const op of body.ops) {
        if(op.kind==='object_publish')results.push(await publishResourceObject(db,ctx,op,true));
        else if(op.kind==='edit_session_assert'){await authorizeCoreAppRecord(db,ctx,op.table,op.key,true);results.push({kind:op.kind,table:op.table,key:op.key});}
        else if (op.kind.startsWith('row_')) results.push({kind:op.kind,...await readCoreResourceTransactionRow(db,ctx,(op as Row).table,(op as Row).key)});
        else {
          const item = op as Create|Move|Grants;
          if (!await corePermission(db,ctx,'resource.manage',item.resource_id)) fail('unavailable',404);
          const [current] = await db`SELECT * FROM nstack_app_resources WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${item.resource_id}`;
          if(item.kind==='resource_create')await requireCoreCreationParent(db,ctx,item.parent_resource_id,item.inherit_permissions);
          if (item.kind === 'resource_move') {
            const original = receipt.result.results.find((r:any)=>r.kind==='resource_move');
            if (!current || String(current.revision)!==original.resource.revision || current.parent_resource_id!==item.parent_resource_id) fail('resource_move_superseded',409);
            await placementManagement(db,ctx,await graph(db,ctx),item.resource_id,item.parent_resource_id);
            if(original.source_parent_resource_id===null){if(!await coreManage(db,ctx))fail('unavailable',404);}
            else if(!await corePermission(db,ctx,'resource.manage',original.source_parent_resource_id))fail('unavailable',404);
          }
          results.push({kind:item.kind,resource:serializeCoreResource(current)});
        }
      }
      return {...receipt.result,results,access_revision:await accessRevision(db,ctx),replayed:true};
    }
    if (await accessRevision(db,ctx)!==body.expected_access_revision) fail('resource_access_conflict',409);
    const results=[];
    const proofs=new Map<string,Assert>();
    for (const op of body.ops) {
      if(op.kind==='object_publish') {results.push(null);continue;}
      if(op.kind==='edit_session_assert'){
        await assertCoreEditSession(db,ctx,op.table,op.key,{lease_id:op.lease_id,lease_token:op.lease_token,editor_session_id:op.editor_session_id});
        proofs.set(op.table+'\0'+op.key,op);results.push({kind:op.kind,table:op.table,key:op.key});
      } else if (op.kind === 'resource_create') {
        await requireCoreCreationParent(db,ctx,op.parent_resource_id,op.inherit_permissions);
        const resources=await graph(db,ctx);
        if (resources.has(op.resource_id)) fail('resource_conflict',409);
        await assertCoreResourceCapacity(db,ctx,actor.actor_id);
        if (op.parent_resource_id!==null && !resources.has(op.parent_resource_id)) fail('unavailable',404);
        const allowMemberPrivateChildren = op.allow_member_private_children === true;
        resources.set(op.resource_id,{id:op.resource_id,owner_actor_id:actor.actor_id,parent_resource_id:op.parent_resource_id,inherit_permissions:op.inherit_permissions,allow_member_private_children:allowMemberPrivateChildren,revision:'1'});
        verifyGraph(resources);
        const [created]=await db`INSERT INTO nstack_app_resources(workspace_id,app_npub,id,owner_actor_id,parent_resource_id,inherit_permissions,allow_member_private_children)
          VALUES(${ctx.workspace},${ctx.app},${op.resource_id},${actor.actor_id},${op.parent_resource_id},${op.inherit_permissions},${allowMemberPrivateChildren}) RETURNING *`;
        await bumpCoreAccess(db,ctx); results.push({kind:op.kind,resource:serializeCoreResource(created)});
      } else if (op.kind === 'resource_grants') {
        const result=await replaceCoreResourceGrantsInTransaction(db,ctx,op.resource_id,{expected_revision:op.expected_revision,grants:op.grants});
        results.push({kind:op.kind,resource:result.resource});
      } else if (op.kind === 'resource_move') {
        const preview=await previewLocked(db,ctx,op.resource_id,op.parent_resource_id,op.inherit_permissions);
        if(preview.confirmation_sha256!==op.confirmation_sha256)fail('resource_move_preview_stale',409);
        const [moved]=await db`UPDATE nstack_app_resources SET parent_resource_id=${op.parent_resource_id},inherit_permissions=${op.inherit_permissions},revision=revision+1,last_change_hash=NULL
          WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND id=${op.resource_id} RETURNING *`;
        await bumpCoreAccess(db,ctx);results.push({kind:op.kind,resource:serializeCoreResource(moved),source_parent_resource_id:preview.source_parent_resource_id,access_changes:preview.access_changes});
      } else {
        const row=op as Row;
        const asserted=proofs.get(row.table+'\0'+row.key);
        const edit_session=asserted?{lease_id:asserted.lease_id,lease_token:asserted.lease_token,editor_session_id:asserted.editor_session_id}:undefined;
        results.push({kind:op.kind,...await applyCoreResourceRowOperation(db,ctx,{...row,kind:row.kind.slice(4),edit_session})});
      }
    }
    // Successful row operations (including protected-head lease/CAS) precede
    // durable attachments; any failure here rolls the entire transaction back.
    for(const [index,op] of body.ops.entries()) if(op.kind==='object_publish'){
      if(!body.ops.some(row=>(row.kind==='row_insert'||row.kind==='row_update')&&row.table===op.table&&row.key===op.key))fail('publication_requires_target_mutation',409);
      results[index]=await publishResourceObject(db,ctx,op);
    }
    const result={status:'committed',client_mutation_id:body.client_mutation_id,access_revision:await accessRevision(db,ctx),results,replayed:false};
    if(Buffer.byteLength(JSON.stringify(result))>8_388_608)fail('resource_transaction_result_limit',413);
    await db`INSERT INTO nstack_app_resource_transactions(workspace_id,app_npub,actor_id,client_mutation_id,request_sha256,result)
      VALUES(${ctx.workspace},${ctx.app},${actor.actor_id},${body.client_mutation_id},${checksum},${db.json(result as any)})`;
    return result;
  });
}

/** Read-only negotiation of the installed hierarchy kernel. Metadata presence
 * alone is insufficient: validate nullable parent shape, the same-namespace FK,
 * checked opt-in mask and the exact-intent transaction ledger. */
export async function inspectCoreResourceHierarchy(sql:Db) {
  const unavailable={ready:false,contract:'app-resource-hierarchy-v1',features:[] as string[]};
  const [tables]=await sql`SELECT to_regclass('public.nstack_app_resources')::text AS resources,
    to_regclass('public.nstack_app_resource_transactions')::text AS receipts`;
  if(!tables?.resources||!tables.receipts)return unavailable;
  const columns=await sql`SELECT column_name,data_type,udt_name,is_nullable FROM information_schema.columns
    WHERE table_schema='public' AND table_name='nstack_app_resources' AND column_name IN ('parent_resource_id','inherit_permissions')`;
  if(!columns.some(c=>c.column_name==='parent_resource_id'&&c.udt_name==='uuid'&&c.is_nullable==='YES')
    ||!columns.some(c=>c.column_name==='inherit_permissions'&&c.udt_name==='_text'&&c.is_nullable==='NO'))return unavailable;
  const constraints=await sql`SELECT c.conname,c.contype,c.convalidated,c.confrelid='nstack_app_resources'::regclass AS own_parent,
    ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,position) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.position) AS columns,
    pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c WHERE c.conrelid='nstack_app_resources'::regclass`;
  if(!constraints.some(c=>c.conname==='core_resource_parent'&&c.contype==='f'&&c.convalidated&&c.own_parent&&JSON.stringify(c.columns)===JSON.stringify(['workspace_id','app_npub','parent_resource_id']))
    ||!constraints.some(c=>c.conname==='core_resource_inheritance'&&c.contype==='c'&&c.convalidated&&c.definition.includes('inherit_permissions')&&c.definition.includes('parent_resource_id')))return unavailable;
  return {ready:true,contract:'app-resource-hierarchy-v1',features:['flat_compatibility','explicit_permission_inheritance','exact_move_preview','atomic_resource_row_transactions','authorized_graph_links'],
    limits:{max_resources:CORE_RESOURCE_LIMIT,max_depth:CORE_RESOURCE_MAX_DEPTH,max_operations:CORE_RESOURCE_TRANSACTION_LIMIT,max_preview_actor_resource_pairs:CORE_RESOURCE_PREVIEW_PAIR_LIMIT,max_preview_bytes:1_000_000}};
}
