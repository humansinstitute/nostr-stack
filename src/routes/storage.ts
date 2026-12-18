import { readChannelTransfer } from '../services/flightdeck-pg-transfers';
import { resolveFlightDeckPgWorkspace } from '../services/flightdeck-pg-authorization';
import { AppDbError } from '../services/app-db';
import { inlineContentDisposition } from '../content-disposition';
import { createHash } from 'crypto';
import { Hono, type Context } from 'hono';
import { config } from '../config';
import { getEffectiveRequestUrl, requireNip98AuthResolved } from '../auth';
import { getInsufficientCreditsBlock } from '../services/billing';
import { hostingWriteBlock } from '../services/hosting-billing';
import {
  storageBlossomMetadata,
  completeStorageObject,
  getStorageDownloadUrl,
  getStorageObject,
  isE1BoundStorageObject,
  isSyncBoundStorageObject,
  getStorageObjectContent,
  getStorageUploadUrl,
  getStorageUploadOwner,
  isStorageContentFenced,
  prepareStorageObject,
  writeStorageObject,
} from '../services/storage';
import type { CompleteStorageInput, PrepareStorageInput, StorageUploadDescriptor } from '../types';
import { resolveReadablePrivateStorageObject } from '../services/flightdeck-pg-storage-access';
import {
  E1HttpError,
  E1_STORAGE,
  verifyE1BinaryStorageBytes,
} from '../services/workspace-e1-store';
import { SYNC_ENC_STORAGE_CONTENT_TYPE, SYNC_ENC_STORAGE_FILE_NAME, SyncEncError, parseSyncBlobHeader } from '../crypto/sync-encryption';
import { resolveSyncEncState } from '../services/workspace-sync-presence';

export const storageRouter = new Hono();
storageRouter.use('/:objectId/*', async (c,next) => {
  if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(c.req.param('objectId')!))return c.json({code:'unavailable'},404);
  const row=await getStorageObject(c.req.param('objectId')!);
  if (row?.pg_transfer_channel_id && c.req.method === 'GET' && c.req.path.endsWith('/content')) return next();
  if ((row as (import('../types').V4StorageObject & {core_resource_bound?:boolean}) | null)?.core_resource_bound) return c.json({code:'unavailable'},404);
  await next();
});
storageRouter.use('/:objectId', async (c,next) => {
  if(c.req.param('objectId')==='prepare')return next();
  if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(c.req.param('objectId')!))return c.json({code:'unavailable'},404);
  const row=await getStorageObject(c.req.param('objectId')!);
  if ((row as (import('../types').V4StorageObject & {core_resource_bound?:boolean}) | null)?.core_resource_bound) return c.json({code:'unavailable'},404);
  await next();
});

/**
 * E1 encrypted-workspace objects accept only a private nstack-e1.bin container whose header
 * binds this workspace. Decided from the object row itself, independent of who is uploading.
 */
/**
 * Sync-encrypted workspace objects accept only a private nstack-sync.bin NSSYNC1 container at the
 * current epoch. Decided from the object row itself, independent of who is uploading.
 */
async function refuseInvalidSyncStorageBytes(c: Context, objectId: string, bytes: Uint8Array): Promise<Response | null> {
  const target = await getStorageObject(objectId);
  if (!target || !await isSyncBoundStorageObject(target)) return null;
  if (target.file_name !== SYNC_ENC_STORAGE_FILE_NAME || target.content_type !== SYNC_ENC_STORAGE_CONTENT_TYPE || target.is_public) {
    return c.json({
      error: `encrypted workspaces require private storage objects with file_name=${SYNC_ENC_STORAGE_FILE_NAME} and content_type=${SYNC_ENC_STORAGE_CONTENT_TYPE}`,
      code: 'plaintext_write_rejected',
      status: 422,
    }, 422);
  }
  try {
    const { epoch } = parseSyncBlobHeader(bytes);
    const state = await resolveSyncEncState(target.pg_workspace_id!);
    if (!state) return null;
    if (state.rotation_required) throw new SyncEncError(409, 'encryption_rotation_required', 'a member was removed; rotate the workspace key before writing', { current_epoch: state.epoch });
    if (epoch !== state.epoch) throw new SyncEncError(409, 'stale_encryption_epoch', 'blob epoch is not the current workspace epoch', { current_epoch: state.epoch });
  } catch (error) {
    if (error instanceof SyncEncError) return c.json({ error: error.message, code: error.code, status: error.status, ...error.extra }, error.status as 400);
    throw error;
  }
  return null;
}

async function refuseInvalidE1StorageBytes(c: Context, objectId: string, bytes: Uint8Array): Promise<Response | null> {
  const target = await getStorageObject(objectId);
  if (!target || !await isE1BoundStorageObject(target)) return null;
  if (target.file_name !== E1_STORAGE.fileName || target.content_type !== E1_STORAGE.contentType || target.is_public) {
    return c.json({
      error: `encrypted workspaces require private storage objects with file_name=${E1_STORAGE.fileName} and content_type=${E1_STORAGE.contentType}`,
      code: 'plaintext_write_rejected',
      status: 422,
    }, 422);
  }
  try {
    verifyE1BinaryStorageBytes(target.pg_workspace_id!, bytes);
  } catch (error) {
    if (error instanceof E1HttpError) return c.json({ error: error.message, code: error.code, status: error.status }, error.status);
    throw error;
  }
  return null;
}

storageRouter.post('/prepare', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const authNpub = auth.userNpub;

  const body = await c.req.json<PrepareStorageInput>();
  if (!body?.owner_npub) return c.json({ error: 'owner_npub required' }, 400);
  if (!body?.content_type) return c.json({ error: 'content_type required' }, 400);

  const billingBlock = await getInsufficientCreditsBlock(body.owner_npub);
  if (billingBlock) return c.json(billingBlock, 402);

  try {
    const row = await prepareStorageObject(body, authNpub);
    const origin = getEffectiveRequestUrl(c.req.raw).origin;
    const uploadUrl = await getStorageUploadUrl(row.id);
    const downloadUrl = await getStorageDownloadUrl(row.id);
    return c.json({
      ...(await storageBlossomMetadata(row, origin)),
      object_id: row.id,
      owner_npub: row.owner_npub,
      owner_group_id: row.owner_group_id,
      access_group_ids: row.access_group_ids,
      is_public: row.is_public,
      file_name: row.file_name,
      content_type: row.content_type,
      size_bytes: row.size_bytes,
      upload_url: uploadUrl || `${origin}/api/v4/storage/${row.id}`,
      complete_url: `${origin}/api/v4/storage/${row.id}/complete`,
      content_url: `${origin}/api/v4/storage/${row.id}/content`,
      download_url: downloadUrl || `${origin}/api/v4/storage/${row.id}/content`,
      completed_at: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to prepare storage object';
    const status = message.includes('not authorized') || message.includes('not a member') || message.includes('only the workspace owner') || message.includes('does not match')
      ? 403
      : 500;
    return c.json({ error: message }, status);
  }
});

storageRouter.get('/:objectId', async (c) => {
  const objectId = c.req.param('objectId');
  if (!objectId) return c.json({ error: 'objectId required' }, 400);

  // Check if public first
  const obj = await getStorageObject(objectId);
  if (obj?.is_public) {
    const origin = getEffectiveRequestUrl(c.req.raw).origin;
    const downloadUrl = obj.completed_at ? await getStorageDownloadUrl(obj.id) : null;
    return c.json({
      ...(await storageBlossomMetadata(obj, origin)),
      object_id: obj.id,
      owner_npub: obj.owner_npub,
      owner_group_id: obj.owner_group_id,
      created_by_npub: obj.created_by_npub,
      access_group_ids: obj.access_group_ids,
      is_public: obj.is_public,
      file_name: obj.file_name,
      content_type: obj.content_type,
      size_bytes: obj.size_bytes,
      sha256_hex: obj.sha256_hex,
      content_url: `${origin}/api/v4/storage/${obj.id}/content`,
      download_url: downloadUrl,
      created_at: obj.created_at instanceof Date ? obj.created_at.toISOString() : obj.created_at,
      completed_at: obj.completed_at instanceof Date ? obj.completed_at.toISOString() : obj.completed_at,
    });
  }

  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const authNpub = auth.userNpub;

  const row = await resolveReadablePrivateStorageObject(objectId, authNpub);
  if (!row) return c.json({ error: 'storage object not found or not readable by this npub' }, 404);

  const origin = getEffectiveRequestUrl(c.req.raw).origin;
  const downloadUrl = row.completed_at ? await getStorageDownloadUrl(row.id) : null;
  return c.json({
    ...(await storageBlossomMetadata(row, getEffectiveRequestUrl(c.req.raw).origin)),
    object_id: row.id,
    owner_npub: row.owner_npub,
    owner_group_id: row.owner_group_id,
    created_by_npub: row.created_by_npub,
    access_group_ids: row.access_group_ids,
    is_public: row.is_public,
    file_name: row.file_name,
    content_type: row.content_type,
    size_bytes: row.size_bytes,
    sha256_hex: row.sha256_hex,
    content_url: `${origin}/api/v4/storage/${row.id}/content`,
    download_url: downloadUrl || `${origin}/api/v4/storage/${row.id}/content`,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    completed_at: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
  });
});

// Additive recovery: never prepare a replacement object to renew an expired bearer URL.
storageRouter.post('/:objectId/upload-url', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const objectId = c.req.param('objectId');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectId)) return c.json({ error: 'invalid objectId' }, 400);
  const row = await getStorageUploadOwner(objectId, auth.userNpub);
  if (!row || !await resolveReadablePrivateStorageObject(objectId, auth.userNpub)) {
    return c.json({ error: 'storage object not found or not writable by this npub' }, 404);
  }
  const origin = getEffectiveRequestUrl(c.req.raw).origin;
  let uploadUrl: string | null = null;
  if (!row.completed_at) {
    const block = row.pg_workspace_id ? await hostingWriteBlock(row.pg_workspace_id) : null;
    if (block) return c.json(block, 402);
    const creditBlock = await getInsufficientCreditsBlock(row.owner_npub);
    if (creditBlock) return c.json(creditBlock, 402);
    uploadUrl = await getStorageUploadUrl(objectId);
    // A completion racing URL generation must not turn a null presign into an API PUT.
    const current = await getStorageObject(objectId);
    if (!current || current.registered_app_npub || await isStorageContentFenced(objectId)) return c.json({ error: 'storage lifecycle changed' }, 409);
    if (current.completed_at) {
      return c.json({ object_id: current.id, upload_url: null, completed_at: current.completed_at,
        size_bytes: current.size_bytes, sha256_hex: current.sha256_hex }, 200, { 'Cache-Control': 'no-store' });
    }
    if (!uploadUrl && config.storage.s3PublicEndpoint && !await isE1BoundStorageObject(current) && !await isSyncBoundStorageObject(current)) {
      return c.json({ error: 'storage lifecycle changed' }, 409);
    }
    uploadUrl ||= `${origin}/api/v4/storage/${objectId}`;
  }
  const descriptor: StorageUploadDescriptor = { object_id: row.id, upload_url: uploadUrl,
    completed_at: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
    size_bytes: row.size_bytes, sha256_hex: row.sha256_hex };
  return c.json(descriptor, 200, { 'Cache-Control': 'no-store' });
});

storageRouter.put('/:objectId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const authNpub = auth.userNpub;

  const objectId = c.req.param('objectId');
  if (!objectId) return c.json({ error: 'objectId required' }, 400);

  const body = await c.req.json<{ base64_data?: string }>().catch(() => ({}));
  const base64Data = String(body?.base64_data || '').trim();
  if (!base64Data) return c.json({ error: 'base64_data required' }, 400);

  const buffer = new Uint8Array(Buffer.from(base64Data, 'base64'));
  const e1Refusal = await refuseInvalidE1StorageBytes(c, objectId, buffer);
  if (e1Refusal) return e1Refusal;
  const syncRefusal = await refuseInvalidSyncStorageBytes(c, objectId, buffer);
  if (syncRefusal) return syncRefusal;
  const row = await writeStorageObject(objectId, buffer, authNpub);
  if (!row) return c.json({ error: 'storage object not found or not writable by this npub' }, 404);

  return c.json({
    ...(await storageBlossomMetadata(row, getEffectiveRequestUrl(c.req.raw).origin)),
    object_id: row.id,
    size_bytes: buffer.byteLength,
    content_type: row.content_type,
  });
});

storageRouter.post('/:objectId/complete', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const authNpub = auth.userNpub;

  const objectId = c.req.param('objectId');
  if (!objectId) return c.json({ error: 'objectId required' }, 400);

  const body = await c.req.json<CompleteStorageInput>().catch(() => ({} as CompleteStorageInput));
  let verifiedIdentity: { sha256: string; size: number } | undefined;
  const e1Object = await getStorageObject(objectId);
  if (e1Object && await isE1BoundStorageObject(e1Object)) {
    const stored = await getStorageObjectContent(objectId).catch(() => null);
    if (!stored) {
      return c.json({ error: 'encrypted storage object bytes are missing before completion', code: 'invalid_e1_envelope', status: 422 }, 422);
    }
    const e1Refusal = await refuseInvalidE1StorageBytes(c, objectId, stored.bytes);
    if (e1Refusal) return e1Refusal;
    // Completion must record the identity of exactly the bytes validated above.
    verifiedIdentity = { sha256: createHash('sha256').update(stored.bytes).digest('hex'), size: stored.bytes.byteLength };
  }
  if (e1Object && await isSyncBoundStorageObject(e1Object)) {
    const stored = await getStorageObjectContent(objectId).catch(() => null);
    if (!stored) {
      return c.json({ error: 'encrypted storage object bytes are missing before completion', code: 'invalid_sync_blob', status: 422 }, 422);
    }
    const syncRefusal = await refuseInvalidSyncStorageBytes(c, objectId, stored.bytes);
    if (syncRefusal) return syncRefusal;
    verifiedIdentity = { sha256: createHash('sha256').update(stored.bytes).digest('hex'), size: stored.bytes.byteLength };
  }
  let row;
  try { row = await completeStorageObject(objectId, body, authNpub, { verifiedIdentity }); }
  catch (error) {
    if (error instanceof Error && error.message === 'storage SHA-256 mismatch') return c.json({ error: error.message }, 409);
    if (error instanceof Error && error.message === 'storage bytes changed after validation') {
      return c.json({ error: error.message, code: 'invalid_e1_envelope', status: 422 }, 422);
    }
    throw error;
  }
  if (!row) return c.json({ error: 'storage object not found or not writable by this npub' }, 404);

  return c.json({
    ...(await storageBlossomMetadata(row, getEffectiveRequestUrl(c.req.raw).origin)),
    object_id: row.id,
    owner_npub: row.owner_npub,
    owner_group_id: row.owner_group_id,
    access_group_ids: row.access_group_ids,
    is_public: row.is_public,
    file_name: row.file_name,
    content_type: row.content_type,
    size_bytes: row.size_bytes,
    content_url: `${getEffectiveRequestUrl(c.req.raw).origin}/api/v4/storage/${row.id}/content`,
    completed_at: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
  });
});

storageRouter.get('/:objectId/download-url', async (c) => {
  const objectId = c.req.param('objectId');
  if (!objectId) return c.json({ error: 'objectId required' }, 400);

  // Check if public first
  const obj = await getStorageObject(objectId);
  if (obj?.is_public) {
    const origin = getEffectiveRequestUrl(c.req.raw).origin;
    return c.json({
      ...(await storageBlossomMetadata(obj, origin)),
      object_id: obj.id,
      content_url: `${origin}/api/v4/storage/${obj.id}/content`,
      download_url: (await getStorageDownloadUrl(obj.id)) || `${origin}/api/v4/storage/${obj.id}/content`,
    });
  }

  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const authNpub = auth.userNpub;

  const row = await resolveReadablePrivateStorageObject(objectId, authNpub);
  if (!row) return c.json({ error: 'storage object not found or not readable by this npub' }, 404);

  const origin = getEffectiveRequestUrl(c.req.raw).origin;
  return c.json({
    ...(await storageBlossomMetadata(row, getEffectiveRequestUrl(c.req.raw).origin)),
    object_id: row.id,
    content_url: `${origin}/api/v4/storage/${row.id}/content`,
    download_url: (await getStorageDownloadUrl(row.id)) || `${origin}/api/v4/storage/${row.id}/content`,
  });
});

storageRouter.get('/:objectId/content', async (c) => {
  const objectId = c.req.param('objectId');
  if (!objectId) return c.json({ error: 'objectId required' }, 400);

  // Check if public first
  const obj = await getStorageObject(objectId);
  if (obj?.is_public) {
    if (!obj.completed_at) return c.json({ error: 'storage object upload not completed' }, 409);
    const content = await getStorageObjectContent(objectId);
    if (!content) return c.json({ error: 'storage object content missing' }, 404);
    const { bytes, size } = content;
    return new Response(bytes, {
      headers: {
        'Content-Type': obj.content_type || 'application/octet-stream',
        'Content-Length': String(obj.size_bytes || size || 0),
        'Content-Disposition': inlineContentDisposition(obj.file_name || `${obj.id}.bin`),
        'Cache-Control': 'public, max-age=3600',
      },
    });
  }

  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const authNpub = auth.userNpub;

  if (obj?.pg_transfer_channel_id && obj.pg_workspace_id) {
    const workspace = await resolveFlightDeckPgWorkspace(obj.pg_workspace_id);
    if (!workspace) return c.json({ code: 'unavailable' }, 404);
    try {
      return await readChannelTransfer({
        actorNpub: authNpub, workspaceId: workspace.id, appNpub: workspace.app_npub, channelId: obj.pg_transfer_channel_id,
      }, objectId, c.req.raw.headers);
    } catch (error) {
      if (error instanceof AppDbError) return Response.json({ code: error.code }, { status: error.status });
      return c.json({ code: 'transfer_unavailable' }, 503);
    }
  }
  const row = await resolveReadablePrivateStorageObject(objectId, authNpub);
  if (!row) return c.json({ error: 'storage object not found or not readable by this npub' }, 404);
  if (!row.completed_at) return c.json({ error: 'storage object upload not completed' }, 409);

  const content = await getStorageObjectContent(objectId);
  if (!content) return c.json({ error: 'storage object content missing' }, 404);
  const { bytes, size } = content;

  return new Response(bytes, {
    headers: {
      'Content-Type': row.content_type || 'application/octet-stream',
      'Content-Length': String(row.size_bytes || size || 0),
      'Content-Disposition': inlineContentDisposition(row.file_name || `${row.id}.bin`),
      ...(row.registered_app_npub ? { 'Content-Security-Policy': "sandbox; default-src 'none'", 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } : {}),
      'Cache-Control': 'private, no-store',
    },
  });
});
