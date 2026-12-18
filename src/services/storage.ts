import { isE1EncryptedWorkspace } from './workspace-e1-presence';
import { isSyncEncryptedWorkspace } from './workspace-sync-presence';
import { createHash } from 'crypto';
import { getDb } from '../db';
import { config } from '../config';
import { resolveWsKeyNpub } from './user-workspace-keys';
import type { CompleteStorageInput, PrepareStorageInput, V4StorageObject } from '../types';

function createS3Client(endpoint: string) {
  return new Bun.S3Client({
    accessKeyId: config.storage.s3AccessKey,
    secretAccessKey: config.storage.s3SecretKey,
    bucket: config.storage.s3Bucket,
    region: config.storage.s3Region,
    endpoint,
    virtualHostedStyle: !config.storage.s3ForcePathStyle,
  });
}

const storageBucket = createS3Client(config.storage.s3Endpoint);

/** Same bucket client the storage service uses; for operator tooling that must copy bytes between object keys. */
export function getStorageBucket() {
  return storageBucket;
}
let inMemoryStorageForTest = false;
const inMemoryStorageBytes = new Map<string, Uint8Array>();

export function enableInMemoryStorageForTest() {
  inMemoryStorageForTest = true;
  inMemoryStorageBytes.clear();
}

export function resetInMemoryStorageForTest() {
  inMemoryStorageForTest = false;
  inMemoryStorageBytes.clear();
}

function sanitizeFilename(name: string | null | undefined) {
  const trimmed = String(name || '').trim();
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  return safe || 'file.bin';
}

export function buildStorageKey(rowId: string, ownerNpub: string, ownerGroupId: string | null, fileName: string | null | undefined) {
  if (ownerGroupId) {
    return `v4/${ownerNpub}/${ownerGroupId}/${rowId}-${sanitizeFilename(fileName)}`;
  }
  return `v4/${ownerNpub}/${rowId}-${sanitizeFilename(fileName)}`;
}

/**
 * Verify that authNpub is authorized to upload to the given workspace/group.
 *
 * - If owner_group_id is set: authNpub must be a member of that group,
 *   and the group must belong to the workspace identified by owner_npub.
 * - If owner_group_id is null (workspace-owned): authNpub must be the workspace owner.
 */
async function verifyUploadAuthorization(
  ownerNpub: string,
  ownerGroupId: string | null,
  authNpub: string,
): Promise<{ authorized: boolean; reason?: string }> {
  const sql = getDb();

  // Resolve workspace
  const [workspace] = await sql<{ creator_npub: string; workspace_owner_npub: string }[]>`
    SELECT creator_npub, workspace_owner_npub
    FROM v4_workspaces
    WHERE workspace_owner_npub = ${ownerNpub}
    LIMIT 1
  `;

  if (!workspace) {
    return { authorized: false, reason: 'owner_npub does not match any workspace' };
  }

  if (!ownerGroupId) {
    // Workspace-owned: only workspace creator can upload
    if (authNpub !== workspace.creator_npub) {
      return { authorized: false, reason: 'only the workspace owner can upload workspace-owned objects' };
    }
    return { authorized: true };
  }

  // Group-owned: verify group belongs to this workspace and authNpub is a member
  const [group] = await sql<{ id: string; owner_npub: string }[]>`
    SELECT id, owner_npub
    FROM v4_groups
    WHERE id = ${ownerGroupId}
    LIMIT 1
  `;

  if (!group) {
    return { authorized: false, reason: 'owner_group_id does not match any group' };
  }

  if (group.owner_npub !== workspace.workspace_owner_npub) {
    return { authorized: false, reason: 'group does not belong to this workspace' };
  }

  const [membership] = await sql<{ ok: number }[]>`
    SELECT 1 AS ok
    FROM v4_group_members
    WHERE group_id = ${ownerGroupId}
      AND member_npub = ${authNpub}
    LIMIT 1
  `;

  if (!membership?.ok) {
    return { authorized: false, reason: 'authenticated npub is not a member of the specified group' };
  }

  return { authorized: true };
}

export async function prepareStorageObject(input: PrepareStorageInput, authNpub: string): Promise<V4StorageObject> {
  const sql = getDb();
  const fileName = String(input.file_name || '').trim() || null;
  const contentType = String(input.content_type || '').trim() || 'application/octet-stream';
  const sizeBytes = Number.isFinite(Number(input.size_bytes)) ? Number(input.size_bytes) : 0;
  const ownerGroupId = String(input.owner_group_id || '').trim() || null;
  const accessGroupIds = [...new Set((input.access_group_ids || []).map((value) => String(value || '').trim()).filter(Boolean))];
  const isPublic = input.is_public === true;

  // Verify upload authorization
  const auth = await verifyUploadAuthorization(input.owner_npub, ownerGroupId, authNpub);
  if (!auth.authorized) {
    throw new Error(auth.reason || 'upload not authorized');
  }

  const [row] = await sql<V4StorageObject[]>`
    INSERT INTO v4_storage_objects (owner_npub, owner_group_id, created_by_npub, access_group_ids, is_public, file_name, content_type, size_bytes, storage_path)
    VALUES (${input.owner_npub}, ${ownerGroupId}, ${authNpub}, ${accessGroupIds}, ${isPublic}, ${fileName}, ${contentType}, ${sizeBytes}, '')
    RETURNING *
  `;

  const storagePath = buildStorageKey(row.id, row.owner_npub, row.owner_group_id, fileName);

  const [updated] = await sql<V4StorageObject[]>`
    UPDATE v4_storage_objects
    SET storage_path = ${storagePath}
    WHERE id = ${row.id}
    RETURNING *
  `;

  return updated;
}

export async function prepareStorageObjectForAuthorizedOwner(input: PrepareStorageInput, authNpub: string, options: { workspaceId?: string } = {}): Promise<V4StorageObject> {
  const sql = getDb();
  const ownerNpub = String(input.owner_npub || '').trim();
  const fileName = String(input.file_name || '').trim() || null;
  const contentType = String(input.content_type || '').trim() || 'application/octet-stream';
  const sizeBytes = Number.isFinite(Number(input.size_bytes)) ? Number(input.size_bytes) : 0;
  const ownerGroupId = String(input.owner_group_id || '').trim() || null;
  const accessGroupIds = [...new Set((input.access_group_ids || []).map((value) => String(value || '').trim()).filter(Boolean))];
  const isPublic = input.is_public === true;

  if (!ownerNpub) throw new Error('owner_npub required');
  if (options.workspaceId) {
    const [member] = await sql`
      SELECT 1 FROM flightdeck_pg_workspaces w
      JOIN flightdeck_pg_workspace_memberships m ON m.workspace_id=w.id
      JOIN flightdeck_pg_actors a ON a.id=m.actor_id
      WHERE w.id=${options.workspaceId} AND w.workspace_owner_npub=${ownerNpub} AND a.npub=${authNpub}
    `;
    if (!member) throw new Error('workspace membership required for storage prepare');
  }

  const [row] = await sql<V4StorageObject[]>`
    INSERT INTO v4_storage_objects (owner_npub, owner_group_id, created_by_npub, access_group_ids, is_public, file_name, content_type, size_bytes, storage_path, pg_workspace_id)
    VALUES (${ownerNpub}, ${ownerGroupId}, ${authNpub}, ${accessGroupIds}, ${isPublic}, ${fileName}, ${contentType}, ${sizeBytes}, '', ${options.workspaceId ?? null})
    RETURNING *
  `;

  const storagePath = buildStorageKey(row.id, row.owner_npub, row.owner_group_id, fileName);

  const [updated] = await sql<V4StorageObject[]>`
    UPDATE v4_storage_objects
    SET storage_path = ${storagePath}
    WHERE id = ${row.id}
    RETURNING *
  `;

  return updated;
}

/** Objects bound to an E1 encrypted workspace: bytes must pass Tower's E1 container check. */
export async function isE1BoundStorageObject(row: Pick<V4StorageObject, 'pg_workspace_id'>): Promise<boolean> {
  return row.pg_workspace_id ? isE1EncryptedWorkspace(row.pg_workspace_id) : false;
}

/** Objects bound to a sync-encrypted workspace: bytes must be an NSSYNC1 container at the current epoch. */
export async function isSyncBoundStorageObject(row: Pick<V4StorageObject, 'pg_workspace_id'>): Promise<boolean> {
  return row.pg_workspace_id ? isSyncEncryptedWorkspace(row.pg_workspace_id) : false;
}

export async function getStorageUploadUrl(objectId: string): Promise<string | null> {
  const row = await getStorageObject(objectId);
  if (!row || row.core_resource_bound || row.completed_at || row.registered_app_npub) return null;
  // A direct S3 bearer PUT would bypass E1 byte validation; E1 uploads use the API PUT.
  if (await isE1BoundStorageObject(row)) return null;
  // Same for sync-encrypted workspaces: bytes are validated on the API PUT.
  if (await isSyncBoundStorageObject(row)) return null;

  const publicEndpoint = config.storage.s3PublicEndpoint;
  if (!publicEndpoint) return null;

  const publicBucket = createS3Client(publicEndpoint);
  return publicBucket.presign(row.storage_path, {
    method: 'PUT',
    type: row.content_type || 'application/octet-stream',
    expiresIn: Math.max(60, config.storage.presignUploadTtlSeconds),
  });
}

/** Mirror app_db_check_fenced_object before issuing a new bearer write capability.
 * The DB trigger alone cannot protect an S3 PUT that never updates the row.
 */
export async function isStorageContentFenced(objectId: string): Promise<boolean> {
  const sql = getDb();
  const [schema] = await sql`SELECT to_regclass('public.app_db_content_fences') IS NOT NULL AS present`;
  if (!schema?.present) return false; // Legacy databases have no native-app fence contract.
  const [fence] = await sql`SELECT EXISTS (
    SELECT 1 FROM app_db_content_fences fence
    JOIN flightdeck_pg_files f ON f.workspace_id=fence.workspace_id AND f.channel_id=fence.channel_id
    JOIN v4_storage_objects o ON o.id=${objectId} AND o.content_type=fence.content_type
    WHERE fence.active AND (f.storage_object_id=o.id OR EXISTS (
      SELECT 1 FROM flightdeck_pg_file_versions v WHERE v.workspace_id=f.workspace_id AND v.file_id=f.id AND v.storage_object_id=o.id))
  ) AS active`;
  return fence?.active === true;
}

/** Refresh authority is uploader-only, in addition to current workspace/group access.
 * Registered/managed app objects must continue through their own lifecycle API.
 */
export async function getStorageUploadOwner(objectId: string, authNpub: string): Promise<V4StorageObject | null> {
  const row = await getStorageObject(objectId);
  if (!row || row.core_resource_bound || row.registered_app_npub || !await hasBoundWorkspaceMembership(row, authNpub) || await isStorageContentFenced(objectId)) return null;
  const creator = await resolveWsKeyNpub(row.created_by_npub) ?? row.created_by_npub;
  if (creator !== authNpub) return null;
  // Legacy group upload rights are revoked with membership, even for public bytes.
  if (row.owner_group_id && !(await verifyUploadAuthorization(row.owner_npub, row.owner_group_id, authNpub)).authorized) return null;
  return row;
}

export async function getStorageObject(objectId: string, sql=getDb()): Promise<V4StorageObject | null> {
  const [row] = await sql<V4StorageObject[]>`
    SELECT *
    FROM v4_storage_objects
    WHERE id = ${objectId}
    LIMIT 1
  `;
  return row || null;
}

async function hasBoundWorkspaceMembership(row: V4StorageObject, actorNpub: string): Promise<boolean> {
  if (!row.pg_workspace_id) return true;
  const [member] = await getDb()`
    SELECT 1 FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id=m.actor_id
    WHERE m.workspace_id=${row.pg_workspace_id} AND a.npub=${actorNpub}
  `;
  return Boolean(member);
}

/**
 * Check if authNpub can access a storage object. Returns the object if accessible, null otherwise.
 * Also handles is_public — pass authNpub as null for unauthenticated public access.
 */
export async function canAccessStorageObject(objectId: string, authNpub: string | null): Promise<V4StorageObject | null> {
  const sql = getDb();
  const row = await getStorageObject(objectId);
  if (!row) return null;
  if ((row as V4StorageObject & {core_resource_bound?:boolean}).core_resource_bound) return null;

  // App-principal objects never inherit uploader/group/public authority. Only
  // the canonical human workspace owner retains generic read recovery.
  if (row.registered_app_npub) {
    if (!authNpub || authNpub === row.registered_app_npub) return null;
    const [owner] = await sql`SELECT 1 FROM v4_workspaces w
      WHERE w.workspace_owner_npub=${row.owner_npub} AND (w.creator_npub=${authNpub} OR w.workspace_owner_npub=${authNpub})
      UNION ALL SELECT 1 FROM flightdeck_pg_workspaces w JOIN flightdeck_pg_actors a ON a.id=w.created_by_actor_id
      WHERE w.id=${row.pg_workspace_id ?? null} AND w.workspace_owner_npub=${row.owner_npub}
        AND (a.npub=${authNpub} OR w.workspace_owner_npub=${authNpub})`;
    return owner ? row : null;
  }

  // Public objects are accessible by anyone
  if (row.is_public) return row;

  // All remaining checks require authentication
  if (!authNpub) return null;
  if (!await hasBoundWorkspaceMembership(row, authNpub)) return null;

  // Resolve created_by_npub in case the object was created with a ws_key
  const creatorRealNpub = await resolveWsKeyNpub(row.created_by_npub) ?? row.created_by_npub;

  // Owner or uploader can always read
  if (row.owner_npub === authNpub || creatorRealNpub === authNpub) return row;

  // Check if authNpub is the workspace creator (workspace owner can always read)
  const [workspace] = await sql<{ creator_npub: string }[]>`
    SELECT creator_npub
    FROM v4_workspaces
    WHERE workspace_owner_npub = ${row.owner_npub}
    LIMIT 1
  `;
  if (workspace?.creator_npub === authNpub) return row;

  // Check group-based read access via stable group UUIDs
  const accessGroups = Array.isArray(row.access_group_ids)
    ? row.access_group_ids.map((value) => String(value || '').trim()).filter(Boolean)
    : [];
  if (accessGroups.length === 0) return null;

  const [membership] = await sql<{ ok: number }[]>`
    SELECT 1 AS ok
    FROM v4_group_members gm
    WHERE gm.group_id = ANY(${accessGroups}::uuid[])
      AND gm.member_npub = ${authNpub}
    LIMIT 1
  `;

  return membership?.ok ? row : null;
}

export async function completeStorageObject(
  objectId: string,
  input: CompleteStorageInput,
  authNpub: string,
  options: { verifiedIdentity?: { sha256: string; size: number } } = {},
): Promise<V4StorageObject | null> {
  const sql = getDb();
  const existing = await getStorageObject(objectId);
  if (!existing || existing.core_resource_bound || existing.registered_app_npub) return null;
  if (!await hasBoundWorkspaceMembership(existing, authNpub)) return null;

  // Resolve created_by_npub in case the object was created with a ws_key
  const creatorRealNpub = await resolveWsKeyNpub(existing.created_by_npub) ?? existing.created_by_npub;
  if (creatorRealNpub !== authNpub) return null;

  if (existing.completed_at) return verifyStorageIdentity(existing);
  const identity = await hashStorageBytes(existing);
  if (!identity) return null;
  // The caller validated exactly these bytes; refuse if the stored object changed since.
  if (options.verifiedIdentity
    && (options.verifiedIdentity.sha256 !== identity.sha256 || options.verifiedIdentity.size !== identity.size)) {
    throw new Error('storage bytes changed after validation');
  }
  // Client claims are hints only; identity and size always come from stored bytes.
  if (input.sha256_hex && input.sha256_hex.toLowerCase() !== identity.sha256) {
    throw new Error('storage SHA-256 mismatch');
  }

  // Use the original created_by_npub for the WHERE clause (matches what's in the DB)
  const [row] = await sql<V4StorageObject[]>`
    UPDATE v4_storage_objects
    SET
      sha256_hex = ${identity.sha256},
      sha256_verified_etag = ${identity.etag},
      size_bytes = ${identity.size},
      completed_at = NOW()
    WHERE id = ${objectId}
      AND created_by_npub = ${existing.created_by_npub}
    RETURNING *
  `;
  return row || null;
}

export async function writeStorageObject(objectId: string, bytes: Uint8Array, authNpub: string): Promise<V4StorageObject | null> {
  const row = await getStorageObject(objectId);
  if (!row || row.core_resource_bound || row.completed_at || row.registered_app_npub) return null;
  if (!await hasBoundWorkspaceMembership(row, authNpub)) return null;

  // Resolve created_by_npub in case the object was created with a ws_key
  const creatorRealNpub = await resolveWsKeyNpub(row.created_by_npub) ?? row.created_by_npub;
  if (creatorRealNpub !== authNpub) return null;

  return writeAuthorizedStorageBytes(row, bytes);
}

/** Internal transport only: caller must hold lifecycle authorization and object lock. */
export async function writeAuthorizedStorageBytes(row: V4StorageObject, bytes: Uint8Array) {
  if (inMemoryStorageForTest) {
    inMemoryStorageBytes.set(row.storage_path, new Uint8Array(bytes));
    return row;
  }

  await storageBucket.write(row.storage_path, bytes, { type: row.content_type || 'application/octet-stream' });
  return row;
}

export async function getStorageObjectContent(objectId: string, sql=getDb(), maxBytes=Infinity): Promise<{ row: V4StorageObject; bytes: Uint8Array; size: number } | null> {
  const row = await getStorageObject(objectId,sql);
  // Large bound objects must never enter a legacy whole-buffer consumer.
  if (!row || (row.core_resource_bound && Number(row.size_bytes) > 8388608)) return null;

  if (inMemoryStorageForTest) {
    const bytes = inMemoryStorageBytes.get(row.storage_path);
    if (!bytes) return null;
    return { row, bytes: new Uint8Array(bytes), size: bytes.byteLength };
  }

  try {
    const stat = await storageBucket.stat(row.storage_path);
    if (stat.size > maxBytes || (row.core_resource_bound && stat.size > 8388608)) return null;
    const file = storageBucket.file(row.storage_path);
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { row, bytes, size: stat.size };
  } catch {
    return null;
  }
}

export async function getStorageDownloadUrl(objectId: string): Promise<string | null> {
  const row = await getStorageObject(objectId);
  if (!row || row.core_resource_bound || !row.completed_at) return null;
  // Private reads must go through Tower's signed content route, which checks
  // current membership and resource ACLs. An S3 bearer URL outlives revocation.
  if (!row.is_public) return null;

  const publicEndpoint = config.storage.s3PublicEndpoint;
  if (!publicEndpoint) return null;

  const publicBucket = createS3Client(publicEndpoint);
  // The served type comes from the row, never from the store: a store may infer a
  // type from the key extension (SeaweedFS does for generic-binary objects).
  return publicBucket.presign(row.storage_path, {
    expiresIn: Math.max(60, config.storage.presignDownloadTtlSeconds),
    type: row.content_type || 'application/octet-stream',
  });
}

// Hash incrementally so historical backfill never buffers an entire object.
export async function hashStorageBytes(row: V4StorageObject, maxBytes = Infinity) {
  try {
    const stat = await statStorageBytes(row);
    if (!stat || stat.size > maxBytes) return null;
    const hash = createHash('sha256');
    let size = 0;
    const stream = inMemoryStorageForTest
      ? new Blob([new Uint8Array(inMemoryStorageBytes.get(row.storage_path)!)]).stream()
      : storageBucket.file(row.storage_path).stream();
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > maxBytes) return null;
      hash.update(chunk);
    }
    const after = await statStorageBytes(row);
    if (!after || stat.etag !== after.etag || size !== stat.size) return null;
    return { sha256: hash.digest('hex'), size, etag: stat.etag };
  } catch { return null; }
}

export async function statStorageBytes(row: V4StorageObject) {
  try {
    if (!inMemoryStorageForTest) return await storageBucket.stat(row.storage_path);
    const bytes = inMemoryStorageBytes.get(row.storage_path);
    return bytes ? { size: bytes.byteLength, etag: createHash('sha256').update(bytes).digest('hex') } : null;
  } catch { return null; }
}

export interface StorageIntegrityAlert {
  object_id: string;
  storage_path: string;
  reason: 'sha256_mismatch' | 'size_mismatch' | 'concurrent_identity_conflict';
  expected_sha256: string | null;
  actual_sha256: string;
  expected_size: number | null;
  actual_size: number;
}

let integrityAlertHandler: ((alert: StorageIntegrityAlert) => void) | null = null;

export function setStorageIntegrityAlertHandler(handler: ((alert: StorageIntegrityAlert) => void) | null) {
  integrityAlertHandler = handler;
}

function emitStorageIntegrityAlert(alert: StorageIntegrityAlert) {
  if (integrityAlertHandler) {
    integrityAlertHandler(alert);
  } else {
    console.error('[nstack][storage-integrity-alert]', JSON.stringify(alert));
  }
}

export async function verifyStorageIdentity(row: V4StorageObject, maxBytes = Infinity) {
  if (!row.completed_at || !await hasActiveStorageReference(row.id)) return null;
  const stat = await statStorageBytes(row);
  if (!stat || stat.size > maxBytes) return null;
  const expectedSha = row.sha256_hex ? row.sha256_hex.toLowerCase() : null;
  const expectedSize = row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes);
  if (
    row.sha256_verified_etag === stat.etag &&
    expectedSha !== null &&
    /^[0-9a-f]{64}$/.test(expectedSha) &&
    (expectedSize === null || expectedSize === stat.size)
  ) {
    return row;
  }
  const identity = await hashStorageBytes(row, maxBytes);
  if (!identity) return null;
  if (expectedSha !== null && expectedSha !== identity.sha256) {
    emitStorageIntegrityAlert({
      object_id: row.id,
      storage_path: row.storage_path,
      reason: 'sha256_mismatch',
      expected_sha256: expectedSha,
      actual_sha256: identity.sha256,
      expected_size: expectedSize,
      actual_size: identity.size,
    });
    return null;
  }
  if (expectedSize !== null && expectedSize !== identity.size) {
    emitStorageIntegrityAlert({
      object_id: row.id,
      storage_path: row.storage_path,
      reason: 'size_mismatch',
      expected_sha256: expectedSha,
      actual_sha256: identity.sha256,
      expected_size: expectedSize,
      actual_size: identity.size,
    });
    return null;
  }
  const [updated] = await getDb()<V4StorageObject[]>`
    UPDATE v4_storage_objects
    SET sha256_hex = COALESCE(sha256_hex, ${identity.sha256}),
        sha256_verified_etag = ${identity.etag},
        size_bytes = COALESCE(size_bytes, ${identity.size})
    WHERE id = ${row.id}
      AND completed_at IS NOT NULL
      AND storage_path = ${row.storage_path}
      AND (sha256_hex IS NULL OR LOWER(sha256_hex) = ${identity.sha256})
      AND (size_bytes IS NULL OR size_bytes = ${identity.size})
    RETURNING *
  `;
  if (!updated) {
    emitStorageIntegrityAlert({
      object_id: row.id,
      storage_path: row.storage_path,
      reason: 'concurrent_identity_conflict',
      expected_sha256: expectedSha,
      actual_sha256: identity.sha256,
      expected_size: expectedSize,
      actual_size: identity.size,
    });
    return null;
  }
  return updated;
}

export async function storageBlossomMetadata(row: V4StorageObject, origin: string) {
  const verified = await verifyStorageIdentity(row);
  if (verified) Object.assign(row, verified);
  return {
    blossom_url: verified ? `${origin}/${verified.sha256_hex}` : null,
    blossom_auth: row.is_public ? 'public' as const : 'nostr' as const,
  };
}

export async function storageObjectsByHash(hash: string) {
  return getDb()<V4StorageObject[]>`
    SELECT * FROM v4_storage_objects
    WHERE sha256_hex = ${hash} AND sha256_verified_etag IS NOT NULL AND completed_at IS NOT NULL
      AND COALESCE((to_jsonb(v4_storage_objects)->>'core_resource_bound')::boolean,false)=false
    ORDER BY id
  `;
}

/** Keyset cursor bounds each run and permits failures to be retried on a new pass. */
export async function backfillStorageHashes(options: { after?: string; limit?: number; maxBytes?: number } = {}) {
  const limit = Math.min(100, Math.max(1, options.limit || 20));
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const rows = await getDb()<V4StorageObject[]>`
    SELECT * FROM v4_storage_objects WHERE completed_at IS NOT NULL
      AND sha256_verified_etag IS NULL AND id > ${options.after || '00000000-0000-0000-0000-000000000000'}::uuid
    ORDER BY id LIMIT ${limit}
  `;
  let remaining = maxBytes;
  const results = [];
  for (const row of rows) {
    const stat = await statStorageBytes(row);
    if (!stat) { results.push({ id: row.id, status: 'missing' }); continue; }
    if (!await hasActiveStorageReference(row.id)) { results.push({ id: row.id, status: 'deleted_reference' }); continue; }
    if (stat.size > remaining) { results.push({ id: row.id, status: 'budget_exceeded' }); continue; }
    remaining -= stat.size;
    const verified = await verifyStorageIdentity(row, stat.size);
    results.push({ id: row.id, status: verified ? 'verified' : 'failed' });
  }
  return { results, next_cursor: rows.at(-1)?.id || null, bytes_budget_used: maxBytes - remaining };
}

/** Tombstoned app references revoke links; another active reference keeps bytes available. */
export async function hasActiveStorageReference(id: string): Promise<boolean> {
  const [result] = await getDb()<[{ eligible: boolean }]>`
    SELECT (NOT EXISTS (SELECT 1 FROM flightdeck_pg_storage_links WHERE storage_object_id = ${id})
      AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_docs WHERE storage_object_id = ${id})
      AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_files WHERE storage_object_id = ${id})
      AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_audio_notes WHERE storage_object_id = ${id})
      AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_doc_versions WHERE storage_object_id = ${id})
      AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_file_versions WHERE storage_object_id = ${id})
      AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_doc_recovery_versions WHERE storage_object_id = ${id} OR head_storage_object_id = ${id}))
      OR EXISTS (SELECT 1 FROM flightdeck_pg_docs WHERE storage_object_id = ${id} AND deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM flightdeck_pg_files WHERE storage_object_id = ${id} AND deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM flightdeck_pg_audio_notes WHERE storage_object_id = ${id} AND deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM flightdeck_pg_doc_versions v JOIN flightdeck_pg_docs d ON d.workspace_id=v.workspace_id AND d.id=v.doc_id WHERE v.storage_object_id=${id} AND d.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM flightdeck_pg_file_versions v JOIN flightdeck_pg_files f ON f.workspace_id=v.workspace_id AND f.id=v.file_id WHERE v.storage_object_id=${id} AND f.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM flightdeck_pg_doc_recovery_versions v JOIN flightdeck_pg_docs d ON d.workspace_id=v.workspace_id AND d.id=v.doc_id WHERE (v.storage_object_id=${id} OR v.head_storage_object_id=${id}) AND d.deleted_at IS NULL)
      OR EXISTS (
        SELECT 1 FROM flightdeck_pg_storage_links l
        WHERE l.storage_object_id = ${id} AND l.deleted_at IS NULL
          AND (l.entity_type = 'message' AND EXISTS (SELECT 1 FROM flightdeck_pg_messages e WHERE e.id = l.entity_id AND e.workspace_id = l.workspace_id AND e.deleted_at IS NULL)
            OR l.entity_type = 'doc' AND EXISTS (SELECT 1 FROM flightdeck_pg_docs e WHERE e.id = l.entity_id AND e.workspace_id = l.workspace_id AND e.deleted_at IS NULL)
            OR l.entity_type = 'file' AND EXISTS (SELECT 1 FROM flightdeck_pg_files e WHERE e.id = l.entity_id AND e.workspace_id = l.workspace_id AND e.deleted_at IS NULL)
            OR l.entity_type = 'audio_note' AND EXISTS (SELECT 1 FROM flightdeck_pg_audio_notes e WHERE e.id = l.entity_id AND e.workspace_id = l.workspace_id AND e.deleted_at IS NULL))
      ) AS eligible
  `;
  return result.eligible;
}

/** Conditional S3 GET freezes the verified object version without buffering file bytes. */
export async function openVerifiedStorageStream(row: V4StorageObject & {prepared_version?:string|null}, range: { start: number; end: number } | null) {
  if (inMemoryStorageForTest) {
    const bytes = inMemoryStorageBytes.get(row.storage_path);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== row.sha256_hex) return null;
    return new Blob([new Uint8Array(range ? bytes.slice(range.start, range.end + 1) : bytes)]).stream();
  }
  const url = storageBucket.presign(row.storage_path, { method: 'GET', expiresIn: 60 });
  const headers: Record<string, string> = { 'If-Match': row.sha256_verified_etag! };
  if (range) headers.Range = `bytes=${range.start}-${range.end}`;
  const response = await fetch(url, { headers });
  const expectedLength = range ? range.end - range.start + 1 : Number(row.size_bytes);
  if (!response.body || response.status !== (range ? 206 : 200) ||
      (row.prepared_version && response.headers.get('x-amz-version-id') !== row.prepared_version) ||
      (row.core_resource_bound && response.headers.get('etag') !== row.sha256_verified_etag) ||
      Number(response.headers.get('content-length')) !== expectedLength ||
      (range && response.headers.get('content-range') !== `bytes ${range.start}-${range.end}/${row.size_bytes}`)) {
    await response.body?.cancel();
    return null;
  }
  return response.body;
}
