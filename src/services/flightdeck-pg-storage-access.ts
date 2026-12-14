import { isE1EncryptedWorkspace } from './workspace-e1-presence';
import { getDb } from '../db';
import type {
  FlightDeckPgPermission,
  FlightDeckPgStorageEntityType,
  FlightDeckPgStorageLink,
  V4StorageObject,
} from '../types';
import { authorizeFlightDeckPgOperation, type FlightDeckPgAuthorizationDecision, resolveFlightDeckPgWorkspace } from './flightdeck-pg-authorization';
import { resolveFlightDeckPgChannel } from './flightdeck-pg-api';
import { canAccessStorageObject, getStorageObject, statStorageBytes } from './storage';

type DbClient = ReturnType<typeof getDb>;
type DbJsonValue = Parameters<DbClient['json']>[0];

function asDbJson(value: Record<string, unknown>): DbJsonValue {
  return value as DbJsonValue;
}

const entityPermissions: Record<FlightDeckPgStorageEntityType, { read: FlightDeckPgPermission; write: FlightDeckPgPermission }> = {
  doc: { read: 'doc.read', write: 'doc.write' },
  file: { read: 'file.read', write: 'file.write' },
  audio_note: { read: 'audio_note.read', write: 'audio_note.write' },
  message: { read: 'channel.read', write: 'channel.write' },
};

export type FlightDeckPgStorageAccessResult =
  | {
      allowed: true;
      permission: FlightDeckPgPermission;
      decision: Extract<FlightDeckPgAuthorizationDecision, { allowed: true }>;
    }
  | {
      allowed: false;
      permissions: FlightDeckPgPermission[];
      decision: Extract<FlightDeckPgAuthorizationDecision, { allowed: false }>;
    };

export type FlightDeckPgStorageObjectReadResult =
  | {
      ok: true;
      access: Extract<FlightDeckPgStorageAccessResult, { allowed: true }>;
      link: FlightDeckPgStorageLink;
      storageObject: V4StorageObject;
    }
  | {
      ok: false;
      reason: 'storage-link-not-found' | 'storage-object-not-found' | 'storage-object-workspace-mismatch' | 'permission-denied';
      access?: Extract<FlightDeckPgStorageAccessResult, { allowed: false }>;
      link?: FlightDeckPgStorageLink;
    };

async function authorizeWithAnyChannelPermission(
  input: {
    actorNpub: string;
    appNpub: string;
    workspaceId: string;
    channelId: string;
    permissions: FlightDeckPgPermission[];
  },
  sql: DbClient,
): Promise<FlightDeckPgStorageAccessResult> {
  let lastDenied: Extract<FlightDeckPgAuthorizationDecision, { allowed: false }> | null = null;

  for (const permission of input.permissions) {
    const decision = await authorizeFlightDeckPgOperation(
      {
        actorNpub: input.actorNpub,
        appNpub: input.appNpub,
        workspaceId: input.workspaceId,
        permission,
        resource: { type: 'channel', channelId: input.channelId },
      },
      sql,
    );
    if (decision.allowed) return { allowed: true, permission, decision };
    lastDenied = decision;
  }

  return {
    allowed: false,
    permissions: input.permissions,
    decision: lastDenied ?? {
      allowed: false,
      reason: 'permission-grant-required',
      category: 'permission-denied',
    },
  };
}

export async function authorizeFlightDeckPgStorageRead(
  input: {
    actorNpub: string;
    appNpub: string;
    workspaceId: string;
    entityType: FlightDeckPgStorageEntityType;
    channelId: string;
  },
  sql: DbClient = getDb(),
): Promise<FlightDeckPgStorageAccessResult> {
  return authorizeWithAnyChannelPermission(
    {
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      permissions: [entityPermissions[input.entityType].read, 'channel.read'],
    },
    sql,
  );
}

export async function authorizeFlightDeckPgStorageAttach(
  input: {
    actorNpub: string;
    appNpub: string;
    workspaceId: string;
    entityType: FlightDeckPgStorageEntityType;
    channelId: string;
  },
  sql: DbClient = getDb(),
): Promise<FlightDeckPgStorageAccessResult> {
  return authorizeWithAnyChannelPermission(
    {
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      permissions: [entityPermissions[input.entityType].write, 'channel.write'],
    },
    sql,
  );
}

export async function resolveFlightDeckPgStorageLink(
  input: { workspaceId: string; storageObjectId: string },
  sql: DbClient = getDb(),
): Promise<FlightDeckPgStorageLink | null> {
  const [link] = await sql<FlightDeckPgStorageLink[]>`
    SELECT *
    FROM flightdeck_pg_storage_links
    WHERE workspace_id = ${input.workspaceId}
      AND storage_object_id = ${input.storageObjectId}
      AND deleted_at IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `;
  return link ?? null;
}

export async function createFlightDeckPgStorageLink(
  input: {
    workspaceId: string;
    channelId: string;
    entityType: FlightDeckPgStorageEntityType;
    storageObjectId: string;
    entityId?: string | null;
    metadata?: Record<string, unknown>;
    createdByActorId?: string | null;
  },
  sql: DbClient = getDb(),
): Promise<FlightDeckPgStorageLink> {
  const workspace = await resolveFlightDeckPgWorkspace(input.workspaceId, sql);
  if (!workspace) throw new Error('flightdeck pg workspace not found');

  const channel = await resolveFlightDeckPgChannel(input.workspaceId, input.channelId, sql);
  if (!channel) throw new Error('flightdeck pg channel not found');

  const [storageObject] = await sql<V4StorageObject[]>`
    SELECT * FROM v4_storage_objects
    WHERE id = ${input.storageObjectId}
    LIMIT 1
  `;
  if (!storageObject) throw new Error('storage object not found');
  if (storageObject.owner_npub !== workspace.workspace_owner_npub) {
    throw new Error('storage object does not belong to this Flight Deck PG workspace owner');
  }

  if (storageObject.core_resource_bound || storageObject.pg_transfer_channel_id) {
    const [actor] = await sql`SELECT npub FROM flightdeck_pg_actors WHERE id=${input.createdByActorId ?? null}`;
    if (!actor || !['file', 'message', 'audio_note'].includes(input.entityType) ||
        !matchesChannelTransfer(storageObject, input.workspaceId, channel.id, actor.npub) ||
        await isE1EncryptedWorkspace(input.workspaceId, sql)) {
      throw new Error('storage object is not attachable in this channel');
    }
    const access = await authorizeFlightDeckPgStorageAttach({
      workspaceId: input.workspaceId, channelId: channel.id, appNpub: workspace.app_npub,
      actorNpub: actor.npub, entityType: input.entityType,
    }, sql);
    if (!access.allowed) throw new Error('storage attachment permission denied');
    if (input.entityType === 'audio_note' && !await matchesAudioTransfer(sql, storageObject,
        input.workspaceId, channel.id, input.entityId, input.createdByActorId)) {
      throw new Error('Audio note must match the verified audio object and uploader');
    }
    if (!await transferIntegrityMatches(storageObject)) throw new Error('storage_integrity_unavailable');
  }

  const [link] = await sql<FlightDeckPgStorageLink[]>`
    INSERT INTO flightdeck_pg_storage_links (
      workspace_id,
      scope_id,
      channel_id,
      entity_type,
      entity_id,
      storage_object_id,
      metadata,
      created_by_actor_id
    )
    VALUES (
      ${input.workspaceId},
      ${channel.scope_id},
      ${channel.id},
      ${input.entityType},
      ${input.entityId ?? null},
      ${input.storageObjectId},
      ${sql.json(asDbJson(input.metadata ?? {}))},
      ${input.createdByActorId ?? null}
    )
    RETURNING *
  `;
  return link;
}

export type FlightDeckPgMessageAttachmentSyncResult = {
  links: FlightDeckPgStorageLink[];
  created: number;
  retained: number;
  tombstoned: number;
};

// Bun's S3 stat may omit the quotes returned by the multipart SDK.
async function transferIntegrityMatches(row: V4StorageObject) {
  const stat = await statStorageBytes(row);
  const opaque = (etag: string) => etag.replace(/^"(.+)"$/, '$1');
  return !!stat?.etag && stat.size === Number(row.size_bytes) &&
    opaque(stat.etag) === opaque(row.sha256_verified_etag ?? '');
}

// Check the persisted note, never client link metadata. Recheck it on every media path.
async function matchesAudioTransfer(sql: DbClient, row: V4StorageObject, workspaceId: string,
  channelId: string, noteId?: string | null, actorId?: string | null) {
  if (!noteId || !actorId || !/^audio\/[a-z0-9.+-]+$/.test(row.content_type) ||
      Number(row.size_bytes) < 1) return false;
  const [note] = await sql`SELECT a.npub FROM flightdeck_pg_audio_notes n
    JOIN flightdeck_pg_actors a ON a.id=n.created_by_actor_id
    JOIN flightdeck_pg_channels c ON c.id=n.channel_id AND c.workspace_id=n.workspace_id
      AND c.scope_id=n.scope_id AND c.archived_at IS NULL
    WHERE n.id=${noteId} AND n.workspace_id=${workspaceId} AND n.channel_id=${channelId}
      AND n.storage_object_id=${row.id} AND n.deleted_at IS NULL
      AND n.created_by_actor_id=${actorId}
      AND n.mime_type=${row.content_type} AND n.size_bytes=${row.size_bytes}
      AND n.media_encryption='{}'::jsonb`;
  return !!note && matchesChannelTransfer(row, workspaceId, channelId, note.npub);
}

function matchesChannelTransfer(row: V4StorageObject, workspaceId: string, channelId: string, actor: string) {
  return !!(row.core_resource_bound && row.pg_transfer_channel_id === channelId.toLowerCase() &&
    row.pg_workspace_id === workspaceId && row.created_by_npub === actor && !row.is_public &&
    row.completed_at && row.sha256_hex && row.sha256_verified_etag);
}

export async function validateFlightDeckPgMessageAttachmentObjects(
  input: {
    actorNpub: string;
    workspaceId: string;
    channelId?: string;
    storageObjectIds: string[];
    messageId?: string;
  },
  sql: DbClient = getDb(),
): Promise<{ ok: true } | { ok: false; storageObjectId: string; reason: 'not-found-or-not-attachable' | 'workspace-mismatch' | 'already-attached' }> {
  const workspace = await resolveFlightDeckPgWorkspace(input.workspaceId, sql);
  if (!workspace) {
    return { ok: false, storageObjectId: input.storageObjectIds[0] ?? '', reason: 'workspace-mismatch' };
  }

  for (const storageObjectId of input.storageObjectIds) {
    const row = await getStorageObject(storageObjectId);
    const storageObject = row?.core_resource_bound
      ? input.channelId && matchesChannelTransfer(row, input.workspaceId, input.channelId, input.actorNpub)
        && !await isE1EncryptedWorkspace(input.workspaceId, sql) ? row : null
      : await canAccessStorageObject(storageObjectId, input.actorNpub);
    if (!storageObject) return { ok: false, storageObjectId, reason: 'not-found-or-not-attachable' };
    if (storageObject.owner_npub !== workspace.workspace_owner_npub) {
      return { ok: false, storageObjectId, reason: 'workspace-mismatch' };
    }
    const [activeLink] = await sql<FlightDeckPgStorageLink[]>`
      SELECT * FROM flightdeck_pg_storage_links
      WHERE workspace_id = ${input.workspaceId}
        AND storage_object_id = ${storageObjectId}
        AND deleted_at IS NULL
      LIMIT 1
    `;
    if (activeLink && input.messageId && !(activeLink.entity_type === 'message' && activeLink.entity_id === input.messageId)) {
      return { ok: false, storageObjectId, reason: 'already-attached' };
    }
  }

  return { ok: true };
}

export async function syncFlightDeckPgMessageAttachmentLinks(
  input: {
    workspaceId: string;
    channelId: string;
    messageId: string;
    storageObjectIds: string[];
    createdByActorId: string;
  },
  sql: DbClient = getDb(),
): Promise<FlightDeckPgMessageAttachmentSyncResult> {
  const desiredIds = [...new Set(input.storageObjectIds)];
  const existing = await sql<FlightDeckPgStorageLink[]>`
    SELECT *
    FROM flightdeck_pg_storage_links
    WHERE workspace_id = ${input.workspaceId}
      AND entity_type = 'message'
      AND entity_id = ${input.messageId}
      AND deleted_at IS NULL
    ORDER BY created_at, id
  `;
  const desiredSet = new Set(desiredIds);
  const retained = existing.filter((link) => desiredSet.has(link.storage_object_id));
  const obsolete = existing.filter((link) => !desiredSet.has(link.storage_object_id));

  if (obsolete.length) {
    await sql`
      UPDATE flightdeck_pg_storage_links
      SET deleted_at = NOW()
      WHERE id = ANY(${obsolete.map((link) => link.id)}::uuid[])
        AND deleted_at IS NULL
    `;
  }

  const retainedIds = new Set(retained.map((link) => link.storage_object_id));
  const created: FlightDeckPgStorageLink[] = [];
  for (const storageObjectId of desiredIds) {
    if (retainedIds.has(storageObjectId)) continue;
    const [conflicting] = await sql<FlightDeckPgStorageLink[]>`
      SELECT *
      FROM flightdeck_pg_storage_links
      WHERE workspace_id = ${input.workspaceId}
        AND storage_object_id = ${storageObjectId}
        AND deleted_at IS NULL
      LIMIT 1
    `;
    if (conflicting) throw new Error('storage object is already attached to another active Flight Deck PG entity');
    created.push(await createFlightDeckPgStorageLink({
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      entityType: 'message',
      entityId: input.messageId,
      storageObjectId,
      metadata: { attachment_context: 'channel_message' },
      createdByActorId: input.createdByActorId,
    }, sql));
  }

  return {
    links: [...retained, ...created],
    created: created.length,
    retained: retained.length,
    tombstoned: obsolete.length,
  };
}

export async function tombstoneFlightDeckPgStorageLinksForEntity(
  input: { workspaceId: string; entityType: FlightDeckPgStorageEntityType; entityId: string },
  sql: DbClient = getDb(),
): Promise<FlightDeckPgStorageLink[]> {
  return sql<FlightDeckPgStorageLink[]>`
    UPDATE flightdeck_pg_storage_links
    SET deleted_at = NOW()
    WHERE workspace_id = ${input.workspaceId}
      AND entity_type = ${input.entityType}
      AND entity_id = ${input.entityId}
      AND deleted_at IS NULL
    RETURNING *
  `;
}

export async function resolveReadableFlightDeckPgStorageObject(
  input: { actorNpub: string; appNpub: string; workspaceId: string; storageObjectId: string },
  sql: DbClient = getDb(),
): Promise<FlightDeckPgStorageObjectReadResult> {
  const link = await resolveFlightDeckPgStorageLink(
    { workspaceId: input.workspaceId, storageObjectId: input.storageObjectId },
    sql,
  );
  if (!link) return { ok: false, reason: 'storage-link-not-found' };

  const access = await authorizeFlightDeckPgStorageRead(
    {
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      entityType: link.entity_type,
      channelId: link.channel_id,
    },
    sql,
  );
  if (!access.allowed) return { ok: false, reason: 'permission-denied', access, link };

  const workspace = await resolveFlightDeckPgWorkspace(input.workspaceId, sql);
  const [storageObject] = await sql<V4StorageObject[]>`
    SELECT * FROM v4_storage_objects
    WHERE id = ${input.storageObjectId}
    LIMIT 1
  `;
  if (!storageObject) return { ok: false, reason: 'storage-object-not-found', link };
  if (!workspace || storageObject.owner_npub !== workspace.workspace_owner_npub) {
    return { ok: false, reason: 'storage-object-workspace-mismatch', link };
  }

  if (link.entity_type === 'audio_note' && (storageObject.core_resource_bound || storageObject.pg_transfer_channel_id) &&
      (!await matchesAudioTransfer(sql, storageObject, workspace.id, link.channel_id, link.entity_id, link.created_by_actor_id) ||
       await isE1EncryptedWorkspace(workspace.id, sql))) {
    return { ok: false, reason: 'storage-object-workspace-mismatch', link };
  }
  return { ok: true, access, link, storageObject };
}

export async function resolveReadableFlightDeckPgMessageAttachment(
  input: { actorNpub: string; storageObjectId: string },
  sql: DbClient = getDb(),
): Promise<V4StorageObject | null> {
  const [linked] = await sql<(FlightDeckPgStorageLink & { app_npub: string; workspace_owner_npub: string })[]>`
    SELECT link.*, workspace.app_npub, workspace.workspace_owner_npub
    FROM flightdeck_pg_storage_links link
    JOIN flightdeck_pg_workspaces workspace ON workspace.id = link.workspace_id
    JOIN flightdeck_pg_messages message
      ON message.workspace_id = link.workspace_id
      AND message.id = link.entity_id
      AND message.scope_id = link.scope_id
      AND message.channel_id = link.channel_id
      AND message.deleted_at IS NULL
    WHERE link.storage_object_id = ${input.storageObjectId}
      AND link.entity_type = 'message'
      AND link.deleted_at IS NULL
    LIMIT 1
  `;
  if (!linked) return null;

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: input.actorNpub,
    appNpub: linked.app_npub,
    workspaceId: linked.workspace_id,
    entityType: 'message',
    channelId: linked.channel_id,
  }, sql);
  if (!access.allowed) return null;

  const [storageObject] = await sql<V4StorageObject[]>`
    SELECT * FROM v4_storage_objects
    WHERE id = ${input.storageObjectId}
      AND owner_npub = ${linked.workspace_owner_npub}
    LIMIT 1
  `;
  return storageObject ?? null;
}

/** Use the linked app/workspace ACL for hash retrieval, without broadening uploader rights. */
export async function resolveReadableFlightDeckPgBlossomObject(
  input: { actorNpub: string; storageObjectId: string },
): Promise<V4StorageObject | null> {
  const sql = getDb();
  const links = await sql<(FlightDeckPgStorageLink & { app_npub: string })[]>`
    SELECT l.*, w.app_npub FROM flightdeck_pg_storage_links l
    JOIN flightdeck_pg_workspaces w ON w.id = l.workspace_id
    WHERE l.storage_object_id = ${input.storageObjectId} AND l.deleted_at IS NULL
      AND (l.entity_type = 'message' AND EXISTS (SELECT 1 FROM flightdeck_pg_messages e WHERE e.id=l.entity_id AND e.workspace_id=l.workspace_id AND e.deleted_at IS NULL)
        OR l.entity_type = 'doc' AND EXISTS (SELECT 1 FROM flightdeck_pg_docs e WHERE e.id=l.entity_id AND e.workspace_id=l.workspace_id AND e.deleted_at IS NULL)
        OR l.entity_type = 'file' AND EXISTS (SELECT 1 FROM flightdeck_pg_files e WHERE e.id=l.entity_id AND e.workspace_id=l.workspace_id AND e.deleted_at IS NULL)
        OR l.entity_type = 'audio_note' AND EXISTS (SELECT 1 FROM flightdeck_pg_audio_notes e WHERE e.id=l.entity_id AND e.workspace_id=l.workspace_id AND e.deleted_at IS NULL))
  `;
  for (const link of links) {
    const readable = await resolveReadableFlightDeckPgStorageObject({
      ...input, workspaceId: link.workspace_id, appNpub: link.app_npub,
    });
    if (readable.ok) return readable.storageObject;
  }
  // Retained versions of a live resource remain readable under its current ACL.
  const versions = await sql<{ workspace_id: string; channel_id: string; entity_type: 'doc' | 'file' | 'audio_note'; app_npub: string; workspace_owner_npub: string }[]>`
    SELECT r.*, w.app_npub, w.workspace_owner_npub FROM (
      SELECT workspace_id, channel_id, 'doc'::text AS entity_type FROM flightdeck_pg_docs WHERE storage_object_id=${input.storageObjectId} AND deleted_at IS NULL
      UNION
      SELECT workspace_id, channel_id, 'file'::text AS entity_type FROM flightdeck_pg_files WHERE storage_object_id=${input.storageObjectId} AND deleted_at IS NULL
      UNION
      SELECT workspace_id, channel_id, 'audio_note'::text AS entity_type FROM flightdeck_pg_audio_notes WHERE storage_object_id=${input.storageObjectId} AND deleted_at IS NULL
      UNION
      SELECT d.workspace_id, d.channel_id, 'doc'::text AS entity_type
      FROM flightdeck_pg_doc_versions v JOIN flightdeck_pg_docs d ON d.workspace_id=v.workspace_id AND d.id=v.doc_id
      WHERE v.storage_object_id=${input.storageObjectId} AND d.deleted_at IS NULL
      UNION
      SELECT f.workspace_id, f.channel_id, 'file'::text AS entity_type
      FROM flightdeck_pg_file_versions v JOIN flightdeck_pg_files f ON f.workspace_id=v.workspace_id AND f.id=v.file_id
      WHERE v.storage_object_id=${input.storageObjectId} AND f.deleted_at IS NULL
      UNION
      SELECT d.workspace_id, d.channel_id, 'doc'::text AS entity_type
      FROM flightdeck_pg_doc_recovery_versions v JOIN flightdeck_pg_docs d ON d.workspace_id=v.workspace_id AND d.id=v.doc_id
      WHERE (v.storage_object_id=${input.storageObjectId} OR v.head_storage_object_id=${input.storageObjectId}) AND d.deleted_at IS NULL
    ) r JOIN flightdeck_pg_workspaces w ON w.id=r.workspace_id
  `;
  for (const version of versions) {
    const access = await authorizeFlightDeckPgStorageRead({ actorNpub: input.actorNpub, appNpub: version.app_npub,
      workspaceId: version.workspace_id, channelId: version.channel_id, entityType: version.entity_type }, sql);
    if (!access.allowed) continue;
    const object = await getStorageObject(input.storageObjectId);
    if (object?.owner_npub === version.workspace_owner_npub) return object;
  }
  return null;
}

/** A linked typed resource uses its current channel ACL, even for its uploader. */
export async function hasFlightDeckPgStorageAuthority(storageObjectId: string, sql: DbClient = getDb()) {
  const [row] = await sql`SELECT EXISTS (
    SELECT 1 FROM flightdeck_pg_storage_links WHERE storage_object_id=${storageObjectId}
    UNION ALL SELECT 1 FROM flightdeck_pg_docs WHERE storage_object_id=${storageObjectId}
    UNION ALL SELECT 1 FROM flightdeck_pg_files WHERE storage_object_id=${storageObjectId}
    UNION ALL SELECT 1 FROM flightdeck_pg_audio_notes WHERE storage_object_id=${storageObjectId}
    UNION ALL SELECT 1 FROM flightdeck_pg_doc_versions WHERE storage_object_id=${storageObjectId}
    UNION ALL SELECT 1 FROM flightdeck_pg_file_versions WHERE storage_object_id=${storageObjectId}
    UNION ALL SELECT 1 FROM flightdeck_pg_doc_recovery_versions WHERE storage_object_id=${storageObjectId} OR head_storage_object_id=${storageObjectId}
  ) AS linked`;
  return row?.linked === true;
}

/** The read gate shared by `GET /api/v4/storage/{id}/content` and the migration export: typed workspace resources use their current
 * channel ACL, anything else the generic storage contract. */
export async function resolveReadablePrivateStorageObject(objectId: string, actorNpub: string) {
  if ((await getStorageObject(objectId))?.core_resource_bound) return null;
  if (await hasFlightDeckPgStorageAuthority(objectId)) {
    return resolveReadableFlightDeckPgBlossomObject({ actorNpub, storageObjectId: objectId });
  }
  return canAccessStorageObject(objectId, actorNpub);
}
