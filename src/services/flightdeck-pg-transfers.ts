import { inlineContentDisposition } from '../content-disposition';
import type { MultipartAdapter } from '../app-data/multipart';
import { fail } from '../app-data/manifest';
import { streamMultipart } from '../app-data/multipart-read';
import type { V4StorageObject } from '../types';
import { isE1EncryptedWorkspace } from './workspace-e1-presence';
import { authorizeFlightDeckPgStorageAttach, resolveReadableFlightDeckPgStorageObject } from './flightdeck-pg-storage-access';
import { getDb } from '../db';
import { resolveFlightDeckPgChannel, resolveFlightDeckPgRequestContext } from './flightdeck-pg-api';

type Channel = { workspaceId: string; channelId: string; actorNpub: string; appNpub: string };

export function channelAdapter(channel: Channel, current: () => Promise<boolean>): MultipartAdapter {
  const { workspaceId, channelId, actorNpub, appNpub } = channel;
  return {
    async authorize(sql) {
      if (!await resolveFlightDeckPgChannel(workspaceId, channelId, sql)) return fail('unavailable', 404);
      const ctx = await resolveFlightDeckPgRequestContext({ workspaceId, actorNpub }, sql);
      if (!ctx.actor || !ctx.membership || ctx.workspace?.app_npub !== appNpub || !await current()) {
        return fail('permission_denied', 403);
      }
      const access = await authorizeFlightDeckPgStorageAttach({ ...channel, entityType: 'file' }, sql);
      if (!access.allowed) return fail('permission_denied', 403);
      return { actorId: ctx.actor.id, ownerNpub: ctx.workspace.workspace_owner_npub, binding: appNpub };
    },
    async publish(sql, object) {
      // Fence legacy upload, public and group paths. No channel read until a typed link exists.
      const [created] = await sql`INSERT INTO v4_storage_objects (
        id, owner_npub, created_by_npub, access_group_ids, is_public, file_name, content_type,
        size_bytes, storage_path, pg_workspace_id, core_resource_bound, pg_transfer_channel_id,
        sha256_hex, sha256_verified_etag, completed_at
      ) SELECT ${object.id}, workspace_owner_npub, ${actorNpub}, ARRAY[]::uuid[], false,
        ${object.name}, ${object.contentType}, ${object.size}, ${object.path}, id, true, ${channelId},
        ${object.sha256}, ${object.etag}, now() FROM flightdeck_pg_workspaces WHERE id=${workspaceId} AND app_npub=${appNpub} RETURNING id`;
      if (!created) fail('unavailable', 404);
    },
  };
}

export async function streamChannelTransfer(row: V4StorageObject, workspaceId: string, channelId: string, request: Headers, versionId?: string) {
  if (!row.core_resource_bound || row.pg_workspace_id !== workspaceId || row.pg_transfer_channel_id !== channelId ||
      await isE1EncryptedWorkspace(workspaceId)) return fail('unavailable', 404);
  const etag = `"${row.sha256_hex}"`;
  const ifRange = request.get('if-range');
  const range = ifRange && ifRange !== etag ? undefined : request.get('range') ?? undefined;
  const response = await streamMultipart(row, range);
  const headers = new Headers({
    ETag: etag, 'Cache-Control': 'private, no-store', 'X-Wingman-Sha256': row.sha256_hex!,
    'Content-Security-Policy': "default-src 'none'; sandbox", 'Accept-Ranges': 'bytes',
  });
  if (versionId) headers.set('X-Wingman-File-Version-Id', versionId);
  if (response.ok && request.get('if-none-match')?.split(',').some(tag =>
    tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag)) {
    await response.body?.cancel();
    return new Response(null, { status: 304, headers });
  }
  headers.forEach((value, key) => response.headers.set(key, value));
  if (response.ok) response.headers.set('Content-Disposition', inlineContentDisposition(row.file_name || row.id));
  return response;
}

export async function readChannelTransfer(channel: Channel, storageObjectId: string, request: Headers) {
  const sql = getDb();
  const [link] = await sql`SELECT l.id FROM flightdeck_pg_storage_links l
    JOIN flightdeck_pg_channels c ON c.workspace_id=l.workspace_id AND c.id=l.channel_id AND c.archived_at IS NULL
    WHERE l.workspace_id=${channel.workspaceId} AND l.channel_id=${channel.channelId}
      AND l.storage_object_id=${storageObjectId} AND l.deleted_at IS NULL AND (
        l.entity_type='audio_note' OR (l.entity_type='message' AND EXISTS (SELECT 1 FROM flightdeck_pg_messages m
          WHERE m.workspace_id=l.workspace_id AND m.channel_id=l.channel_id AND m.id=l.entity_id AND m.deleted_at IS NULL))
        OR (l.entity_type='file' AND EXISTS (SELECT 1 FROM flightdeck_pg_files f
          WHERE f.workspace_id=l.workspace_id AND f.channel_id=l.channel_id AND f.id=l.entity_id AND f.deleted_at IS NULL))
      )`;
  if (!link) return fail('unavailable', 404);
  const result = await resolveReadableFlightDeckPgStorageObject({ ...channel, storageObjectId });
  if (!result.ok || result.link.id !== link.id || result.link.channel_id !== channel.channelId ||
      !['message', 'file', 'audio_note'].includes(result.link.entity_type)) return fail('unavailable', 404);
  return streamChannelTransfer(result.storageObject, channel.workspaceId, channel.channelId, request);
}
