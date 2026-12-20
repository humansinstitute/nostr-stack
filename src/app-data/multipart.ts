import { randomUUID } from 'node:crypto';
import { getDb } from '../db';
import { buildStorageKey } from '../services/storage';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';
import { allowResourceUpload, getActiveMigrationRun } from '../services/storage-migration';
import { normalizeWorkspaceContext } from './workspace-context';
import { authorizeCoreAppRecord, type Context } from './service';
import { objectRecordKey } from './resource-storage';
import { lockCoreAuthority } from './core-authority';
import { fields, digest, fail } from './manifest';
import * as provider from './multipart-provider';
import { partBytes, maxBytes, type Part } from './multipart-provider';

type Db = ReturnType<typeof getDb>;
export type MultipartAdapter = {
  // App Data takes authority locks before the namespace lock.
  lockContext?: (sql: Db) => Promise<void>;
  afterPrepare?: (sql: Db) => Promise<void>;
  beforeCommit?: (sql: Db) => Promise<void>;
  staged?: boolean;
  preparedId?: string;
  authorize: (sql: Db, finishingVerification?: boolean) => Promise<{ bound?:boolean; key?:string; actorId: string; ownerNpub: string; binding: unknown; deadline?: Date }>;
  publish: (
    sql: Db,
    object: {
      id: string;
      path: string;
      name: string;
      contentType: string;
      size: number;
      sha256: string;
      etag: string;
    },
  ) => Promise<void>;
};
export async function multipartCapability(workspace: string) {
  const sql = getDb();
  const [schema] =
    await sql`SELECT to_regclass('public.nstack_resource_uploads') AS uploads,to_regclass('public.nstack_resource_parts') AS parts,
      (SELECT count(*)=3 FROM pg_attribute WHERE attrelid=to_regclass('public.nstack_resource_uploads')
       AND attname IN ('lease_id','lease_until','cleanup_at') AND NOT attisdropped) AS durable`;
  return {
    id: 'app-resource-multipart.v1',
    version: 1,
    part_bytes: partBytes,
    max_bytes: maxBytes,
    url_seconds: 900,
    session_seconds: 604800,
    ready:
      !!schema.uploads &&
      !!schema.parts &&
      !!schema.durable &&
      provider.enabled() &&
      !(await isE1EncryptedWorkspace(workspace, sql)) &&
      !(await getActiveMigrationRun(sql)),
  };
}
type Action = 'prepare' | 'create' | 'status' | 'sign' | 'complete' | 'abort';
const uuid = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s);
const sha = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
function size(n: number) {
  if (!Number.isSafeInteger(n) || n < 1) fail('invalid_size');
  if (n > maxBytes) fail('object_limit', 413);
}
export function validatePart(p: Part, total: number | null, parts: Part[]) {
  fields(p, ['part_number', 'size_bytes', 'sha256_hex']);
  const n = p.part_number;
  if (
    !sha(p.sha256_hex) ||
    !Number.isInteger(n) ||
    n < 1 ||
    !Number.isInteger(p.size_bytes) ||
    p.size_bytes < 1 ||
    p.size_bytes > partBytes
  )
    fail('invalid_part');
  const offset = (n - 1) * partBytes;
  size(offset + p.size_bytes);
  const prior = parts.find((x) => x.part_number === n);
  if (prior && (prior.sha256_hex !== p.sha256_hex || prior.size_bytes !== p.size_bytes)) fail('part_reused', 409);
  if (total !== null && p.size_bytes !== Math.min(partBytes, total - offset)) fail('invalid_part_size', 409);
  if (total === null && !prior && (n !== parts.length + 1 || parts.some((x) => x.size_bytes < partBytes)))
    fail('part_order', 409);
  return !prior;
}
async function reserve(sql: Db, workspace: string, extra: number, creating = false) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${workspace},88))`;
  const [r] =
    await sql`SELECT coalesce(sum(reserved),0) AS used,count(*) FILTER(WHERE state IN ('uploading','verifying')) AS active
 FROM nstack_resource_uploads WHERE workspace_id=${workspace}`;
  if (Number(r.used) + extra > provider.quota || (creating && Number(r.active) >= 100))
    fail('workspace_quota', 413);
}
function view(u: any, parts: Part[] = []) {
  return {
    object_id: u.object_id,
    state: u.state,
    part_bytes: partBytes,
    max_bytes: maxBytes,
    size_bytes: u.size_bytes === null ? null : Number(u.size_bytes),
    sha256_hex: u.sha256_hex,
    expires_at: u.expires_at,
    parts,
    completed_at: u.completed_at,
    ...(u.prepared_id ? {prepared_id:u.prepared_id} : {}),
  };
}
const verifying = new Set<string>();
export async function multipart(
  ctx: Context,
  table: string,
  key: string,
  action: Action,
  id: string | undefined,
  input: any,
  adapter?: MultipartAdapter,
) {
  normalizeWorkspaceContext(ctx);
  if (!provider.enabled()) fail('multipart_disabled', 503);
  const staged=adapter?.staged===true;
  if (action==='prepare' && !staged) fail('invalid_action');
  if (staged && process.env.NSTACK_EXECUTION_STAGING!=='versioned-v1') fail('staging_disabled',503);
  if (action === 'create') {
    fields(input, ['client_mutation_id', 'file_name', 'content_type', 'size_bytes', 'sha256_hex']);
    if (
      !uuid(input.client_mutation_id) ||
      typeof input.file_name !== 'string' ||
      !input.file_name ||
      input.file_name.length > 128 ||
      /[\r\n\0]/.test(input.file_name) ||
      typeof input.content_type !== 'string' ||
      input.content_type.length > 128 ||
      !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(input.content_type) ||
      (input.sha256_hex !== null && !sha(input.sha256_hex))
    )
      fail('bad_storage_identity');
    if (input.size_bytes !== null) size(input.size_bytes);
  } else if (!uuid(id)) fail('unavailable', 404);
  if (action === 'complete' || action === 'prepare') {
    fields(input, ['size_bytes', 'sha256_hex']);
    size(input.size_bytes);
    if (!sha(input.sha256_hex)) fail('invalid_digest');
  }
  // No authority or namespace locks held during full-object verification.
  const lease = randomUUID();
  const step = async (verified?: { etag: string | null; version?:string }, admission?: { uploadId?: string; receipts?: Part[] }) =>
    getDb().begin(async (tx) => {
      const sql = tx as unknown as Db;
      await adapter?.lockContext?.(sql);
      if (!adapter) await lockCoreAuthority(sql);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.workspace + ':' + ctx.app},5))`;
      const record = adapter ? null : await authorizeCoreAppRecord(sql, ctx, table, key, true);
      const external = await adapter?.authorize(sql,!!verified && action==='prepare');
      const ownerNpub = external?.ownerNpub ?? record!.workspace.workspace_owner_npub;
      if (await isE1EncryptedWorkspace(ctx.workspace, sql)) fail('encrypted_workspace_unsupported', 409);
      if (!(await allowResourceUpload(sql))) fail('storage_migrating', 503);
      const actor = external?.actorId ?? record!.actor.id,
        owner = record?.table.policy.mode === 'owner_only' ? actor : null;
      const resource = owner ? null : record?.row.container_id;
      if (!adapter && !owner && !resource) fail('resource_storage_requires_container', 409);
      const bindingKey=external?.key??key;
      const canonical = record ? objectRecordKey(record, key) : { id: bindingKey };
      const binding = digest([table, canonical, owner, resource ?? null, ownerNpub, external?.binding ?? null]);
      const creating = action === 'create';
      const [prior] =
        await sql`SELECT *,coalesce(lease_until>clock_timestamp(),false) AS busy FROM nstack_resource_uploads WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND actor_id=${actor}
 AND ${creating ? sql`mutation_id=${input.client_mutation_id}` : sql`object_id=${id!}`} FOR UPDATE`;
      if (prior && prior.binding_hash !== binding) fail('unavailable', 404);
      if (creating) {
        const request = digest([table, bindingKey, input]);
        if (prior) {
          if (prior.request_hash !== request) fail('storage_mutation_reused', 409);
          return { response: view(prior) };
        }
        const [legacy] = adapter
          ? []
          : await sql`SELECT 1 FROM nstack_app_resource_objects WHERE workspace_id=${ctx.workspace} AND app_npub=${ctx.app} AND created_by_actor_id=${actor} AND mutation_id=${input.client_mutation_id}`;
        if (legacy) fail('storage_mutation_reused', 409);
        await reserve(sql, ctx.workspace, input.size_bytes ?? 0, true);
        const objectId = randomUUID(),
          path = staged ? 'execution-stage/'+objectId : buildStorageKey(objectId, ownerNpub, null, input.file_name);
        const [created] =
          await sql`INSERT INTO nstack_resource_uploads(object_id,workspace_id,app_npub,actor_id,mutation_id,request_hash,binding_hash,storage_path,file_name,content_type,size_bytes,sha256_hex,reserved,expires_at)
 VALUES(${objectId},${ctx.workspace},${ctx.app},${actor},${input.client_mutation_id},${request},${binding},${path},${input.file_name},${input.content_type},${input.size_bytes},${input.sha256_hex},${input.size_bytes ?? 0},CASE WHEN ${staged} THEN clock_timestamp()+interval '1 hour' ELSE least(now()+interval '7 days',${external?.deadline??null}::timestamptz) END) RETURNING *`;
        return { response: view(created) };
      }
      const u = prior;
      if (!u) fail('unavailable', 404);
      const total = u.size_bytes === null ? null : Number(u.size_bytes);
      if (
        action === 'complete' &&
        ((total !== null && total !== input.size_bytes) || (u.sha256_hex && u.sha256_hex !== input.sha256_hex))
      )
        fail('storage_identity_mismatch', 422);
      if (!['uploading', 'verifying'].includes(u.state)) {
        if (
          action === 'status' ||
          (action === 'abort' && u.state === 'aborted') ||
          (action === 'complete' && u.state === 'completed')
        )
          return { response: view(u) };
        fail(u.state, u.state === 'expired' ? 410 : 409);
      }
      if (staged && !external?.bound && (!external?.deadline || +external.deadline<=Date.now())) fail('execution_conflict',409);
      if (+u.expires_at <= Date.now()) fail('expired', 410);
      if (((verified && !(staged && action==='complete')) || admission?.uploadId) && (u.lease_id !== lease || !u.busy)) fail('upload_lease_lost', 503);
      const claim = async () => {
        if (u.busy) fail('upload_busy', 503);
        await sql`UPDATE nstack_resource_uploads SET lease_id=${lease},lease_until=now()+interval '5 minutes' WHERE object_id=${u.object_id}`;
      };
      if (action === 'abort' || verified?.etag === null) {
        const [end] =
          await sql`UPDATE nstack_resource_uploads SET state=${verified ? 'failed' : 'aborted'},reserved=0,cleanup_at=now() WHERE object_id=${u.object_id} RETURNING *`;
        return { response: view(end) };
      }
      if (staged && action==='prepare') {
        if (u.prepared_id) return {response:view(u)};
        if (verified) {
          if (!verified.version || !verified.etag || u.state!=='verifying') return fail('invalid_state',409);
          const [ready]=await sql`UPDATE nstack_resource_uploads SET prepared_id=gen_random_uuid(),
            prepared_version=${verified.version},prepared_etag=${verified.etag}
            WHERE object_id=${u.object_id} AND expires_at>clock_timestamp()
            AND lease_id=${lease} AND lease_until>clock_timestamp() RETURNING *`;
          if(!ready) fail('upload_lease_lost',409);
          await adapter?.afterPrepare?.(sql);
          return {response:view(ready)};
        }
      }
      if (staged && action==='complete') {
        if (!u.prepared_id || u.prepared_id!==adapter?.preparedId || !u.prepared_version || !u.prepared_etag)
          fail('preparation_required',409);
        // Version identity survives the unlocked HEAD. Reads also reject a
        // replacement, including one with identical length and ETag.
        if (!verified) return {checkVersion:u};
        if (verified.version!==u.prepared_version || verified.etag!==u.prepared_etag)
          fail('storage_identity_mismatch',422);
      }
      if (verified) {
        if (u.state !== 'verifying') fail('invalid_state', 409);
        if (adapter)
          await adapter.publish(sql, {
            id: u.object_id,
            path: u.storage_path,
            name: u.file_name,
            contentType: u.content_type,
            size: Number(total),
            sha256: u.sha256_hex,
            etag: verified.etag!,
          });
        else {
          await sql`INSERT INTO v4_storage_objects(id,owner_npub,created_by_npub,access_group_ids,is_public,file_name,content_type,size_bytes,storage_path,pg_workspace_id,core_resource_bound,sha256_hex,sha256_verified_etag,completed_at)
 VALUES(${u.object_id},${ownerNpub},${ctx.actor},ARRAY[]::uuid[],false,${u.file_name},${u.content_type},${total},${u.storage_path},${ctx.workspace},true,${u.sha256_hex},${verified.etag},now())`;
          await sql`INSERT INTO nstack_app_resource_objects(workspace_id,app_npub,logical_table,row_key,resource_id,object_id,mutation_id,request_sha256,expected_sha256,expected_size,created_by_actor_id,owner_actor_id,canonical_key,multipart)
 VALUES(${ctx.workspace},${ctx.app},${table},${key},${resource},${u.object_id},${u.mutation_id},${u.request_hash},${u.sha256_hex},${total},${actor},${owner},${sql.json(canonical)},true)`;
        }
        const [done] =
          await sql`UPDATE nstack_resource_uploads SET state='completed',completed_at=now() WHERE object_id=${u.object_id} RETURNING *`;
        await sql`DELETE FROM nstack_resource_parts WHERE object_id=${u.object_id}`;
        if(staged) {
          const [live]=await sql`SELECT 1 FROM nstack_resource_uploads WHERE object_id=${u.object_id}
            AND expires_at>clock_timestamp()`;
          if(!live) fail('expired',410);
        }
        await adapter?.beforeCommit?.(sql);
        return { response: view(done) };
      }
      const parts = await sql<
        Part[]
      >`SELECT part_number,size_bytes,sha256_hex FROM nstack_resource_parts WHERE object_id=${u.object_id} ORDER BY part_number`;
      if (action === 'status') {
        if (u.state !== 'uploading' || !u.upload_id) return { response: view(u) };
        if (admission?.receipts) return { response: view(u, admission.receipts) };
        return { list: u as provider.Upload, parts };
      }
      if (action === 'sign') {
        if (u.state !== 'uploading') fail('invalid_state', 409);
        if (validatePart(input, total, parts)) {
          if (total === null) {
            await reserve(sql, ctx.workspace, input.size_bytes);
            await sql`UPDATE nstack_resource_uploads SET reserved=reserved+${input.size_bytes} WHERE object_id=${u.object_id}`;
          }
          await sql`INSERT INTO nstack_resource_parts VALUES(${u.object_id},${input.part_number},${input.size_bytes},${input.sha256_hex})`;
        }
        if (!u.upload_id) {
          if (!admission?.uploadId) {
            await claim();
            return { initiate: u.storage_path as string };
          }
          u.upload_id = admission.uploadId;
          await sql`UPDATE nstack_resource_uploads SET upload_id=${u.upload_id} WHERE object_id=${u.object_id}`;
        }
        const expires_at=staged && external?.deadline && external.deadline<u.expires_at ? external.deadline : u.expires_at;
        return { response: await provider.signPart({...u,expires_at} as provider.Upload, input) };
      }
      if (
        parts.length !== Math.ceil(input.size_bytes / partBytes) ||
        parts.reduce((n, p) => n + p.size_bytes, 0) !== input.size_bytes
      )
        fail('parts_incomplete', 409);
      if (!u.upload_id) fail('parts_incomplete', 409);
      if (u.state === 'uploading') {
        if (!admission?.receipts) return { list: u as provider.Upload, parts };
        if (digest(parts) !== digest(admission.receipts)) fail('parts_incomplete', 409);
        await sql`UPDATE nstack_resource_uploads SET state='verifying',size_bytes=${input.size_bytes},sha256_hex=${input.sha256_hex} WHERE object_id=${u.object_id}`;
      }
      if (u.busy || verifying.size >= 4) return { response: view({ ...u, state: 'verifying', ...input }) };
      await claim();
      return { upload: u as provider.Upload, parts };
    });
  let result = await step();
  if (result.checkVersion) {
    const u=result.checkVersion;
    const info=await provider.head(u.storage_path);
    if (!info?.ETag || info.VersionId!==u.prepared_version || info.ETag!==u.prepared_etag ||
        info.ContentLength!==Number(u.size_bytes)) return fail('storage_identity_mismatch',422);
    return (await step({etag:info.ETag,version:info.VersionId})).response;
  }
  if (result.list) {
    const receipts = (await provider.reconcile(result.list, result.parts)).map((p) => p.local);
    result = await step(undefined, { receipts });
  }
  if (!result.upload && !result.initiate) return result.response;
  const sql = getDb();
  // A crash leaves a bounded lease. Cancellation immediately prevents publication,
  // but cleanup waits until the provider operation finishes or its lease lapses.
  const refresh = setInterval(() => {
    void sql`UPDATE nstack_resource_uploads SET lease_until=now()+interval '5 minutes'
    WHERE object_id=${id!} AND lease_id=${lease} AND lease_until>now() AND expires_at>now() AND state IN ('uploading','verifying')`.catch(() => {});
  }, 60000);
  try {
    if (result.initiate) {
      const uploadId = await provider.initiate(result.initiate);
      return (await step(undefined, { uploadId })).response;
    }
    if (verifying.size >= 4) fail('verification_busy', 503);
    verifying.add(lease);
    await provider.assemble(result.upload!, result.parts!);
    const identity = await provider.verifyIdentity(result.upload!.storage_path, input.size_bytes, input.sha256_hex,staged);
    const final = await step(identity??{etag:null});
    if (!identity) fail('storage_identity_mismatch', 422);
    return final.response;
  } finally {
    clearInterval(refresh);
    verifying.delete(lease);
    await sql`UPDATE nstack_resource_uploads SET lease_until=NULL,lease_id=NULL WHERE object_id=${id!} AND lease_id=${lease}`;
  }
}

export async function sweepMultipart() {
  if (!provider.enabled()) return;
  const sql = getDb();
  if (await getActiveMigrationRun(sql)) return;
  await sql`UPDATE nstack_resource_uploads SET state='expired',reserved=0,cleanup_at=now() WHERE object_id IN
    (SELECT object_id FROM nstack_resource_uploads WHERE state IN ('uploading','verifying') AND expires_at<=now()
     ORDER BY expires_at LIMIT 20 FOR UPDATE SKIP LOCKED)`;
  const jobs =
    await sql`UPDATE nstack_resource_uploads SET cleanup_at=now()+interval '5 minutes' WHERE object_id IN
 (SELECT object_id FROM nstack_resource_uploads WHERE cleanup_at<=now() AND (lease_until IS NULL OR lease_until<=now()) ORDER BY cleanup_at LIMIT 20 FOR UPDATE SKIP LOCKED) RETURNING *`;
  for (const job of jobs) {
    try {
      await provider.discard(job as provider.Upload);
    } catch {
      console.error('[multipart] provider cleanup deferred');
      continue;
    }
    await sql`DELETE FROM nstack_resource_parts WHERE object_id=${job.object_id}`;
    await sql`UPDATE nstack_resource_uploads SET cleanup_at=NULL,upload_id=NULL WHERE object_id=${job.object_id}`;
  }
}
