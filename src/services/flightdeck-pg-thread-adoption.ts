import { getDb } from '../db';
import type { FlightDeckPgMessage, FlightDeckPgThread } from '../types';
import { authorizeFlightDeckPgOperation } from './flightdeck-pg-authorization';
import {
  type FlightDeckPgChannelRow, advanceFlightDeckPgResourceActivity, createFlightDeckPgChatOutboxEvent,
  createFlightDeckPgResourceViewStateOutboxEvent, createFlightDeckPgThread,
} from './flightdeck-pg-api';

type DbClient = ReturnType<typeof getDb>;
export class ThreadAdoptionError extends Error {
  constructor(public status: 403 | 404 | 409, public code: string, message: string) { super(message); }
}

/** Runs inside the caller's transaction. The source row lock serializes retries and concurrent adoptions. */
export async function adoptFlightDeckPgThreadSource(input: {
  workspaceId: string; appNpub: string; actorNpub: string; actorId: string;
  channel: FlightDeckPgChannelRow; sourceMessageId: string; sourceRowVersion: number;
  title: string; metadata?: Record<string, unknown>;
}, sql: DbClient) {
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: input.actorNpub, appNpub: input.appNpub,
    workspaceId: input.workspaceId, permission: 'channel.write', resource: { type: 'channel', channelId: input.channel.id } }, sql);
  if (!decision.allowed) throw new ThreadAdoptionError(403, 'permission_denied', 'Channel write permission is required');
  const [source] = await sql<FlightDeckPgMessage[]>`SELECT * FROM flightdeck_pg_messages
    WHERE workspace_id=${input.workspaceId} AND channel_id=${input.channel.id} AND id=${input.sourceMessageId} AND deleted_at IS NULL FOR UPDATE`;
  if (!source) throw new ThreadAdoptionError(404, 'source_message_not_found', 'Source message is not available in this channel');
  // The source lock may have waited behind another transaction; recheck current membership/grants after the wait.
  const lockedDecision = await authorizeFlightDeckPgOperation({ actorNpub: input.actorNpub, appNpub: input.appNpub,
    workspaceId: input.workspaceId, permission: 'channel.write', resource: { type: 'channel', channelId: input.channel.id } }, sql);
  if (!lockedDecision.allowed) throw new ThreadAdoptionError(403, 'permission_denied', 'Channel write permission is required');
  if (source.metadata?.e1) throw new ThreadAdoptionError(409, 'encrypted_source_adoption_unsupported', 'Encrypted source routing cannot be changed without its author proof');
  const threads = await sql<(FlightDeckPgThread & { archived_at: Date | null })[]>`SELECT * FROM flightdeck_pg_threads
    WHERE workspace_id=${input.workspaceId} AND source_message_id=${source.id} AND deleted_at IS NULL FOR UPDATE`;
  if (threads.some(t => t.archived_at !== null)) {
    throw new ThreadAdoptionError(409, 'source_thread_unavailable', 'The source conversation is archived; restore it before adoption');
  }
  // Existing references must be unambiguous, and a branch must never be mistaken for a new root.
  if (threads.length > 1 || threads.some(t => t.channel_id !== input.channel.id || t.parent_thread_id !== null)) {
    throw new ThreadAdoptionError(409, 'source_thread_ambiguous', 'Source message has an existing conflicting thread reference');
  }
  if (source.thread_id) {
    const thread = threads.find(t => t.id === source.thread_id);
    if (!thread) throw new ThreadAdoptionError(409, 'source_message_already_threaded', 'Source message already belongs to another conversation');
    return { thread, message: source, replayed: true as const, auditId: null, outbox: null, messageOutbox: null, viewStateOutbox: null };
  }
  if (Number(source.row_version) !== input.sourceRowVersion) throw new ThreadAdoptionError(409, 'stale_row_version', 'Source message row_version is stale');
  const thread = threads[0] ?? await createFlightDeckPgThread({ workspaceId: input.workspaceId, channel: input.channel,
    title: input.title, sourceMessageId: source.id, latest: source.body, metadata: input.metadata, actorId: input.actorId }, sql);
  const [message] = await sql<FlightDeckPgMessage[]>`UPDATE flightdeck_pg_messages
    SET thread_id=${thread.id}, row_version=row_version+1, updated_at=NOW(), updated_by_actor_id=${input.actorId}
    WHERE workspace_id=${input.workspaceId} AND id=${source.id} AND thread_id IS NULL AND row_version=${input.sourceRowVersion} RETURNING *`;
  if (!message) throw new ThreadAdoptionError(409, 'stale_row_version', 'Source message changed during adoption');
  const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: input.workspaceId, actorId: input.actorId,
    resourceType: 'thread', resourceId: thread.id }, sql);
  thread.activity_version = activity.resource.activity_version;
  const [audit] = await sql<{ id: string }[]>`INSERT INTO flightdeck_pg_audit_events(workspace_id,actor_id,action,resource_type,resource_id,metadata)
    VALUES(${input.workspaceId},${input.actorId},'thread.source_adopt','thread',${thread.id},
      ${sql.json({ source_message_id: source.id, prior_source_row_version: Number(source.row_version), source_row_version: Number(message.row_version),
        channel_id: input.channel.id, scope_id: input.channel.scope_id })}) RETURNING id`;
  const auditId = audit!.id;
  const outbox = await createFlightDeckPgChatOutboxEvent({ workspaceId: input.workspaceId, actorId: input.actorId,
    scopeId: thread.scope_id, channelId: thread.channel_id, eventType: threads.length ? 'flightdeck_pg.thread.updated' : 'flightdeck_pg.thread.created',
    entityType: 'thread', entityId: thread.id, operation: threads.length ? 'updated' : 'created', entityRowVersion: thread.row_version,
    payload: { thread_id: thread.id, source_message_id: source.id, activity_version: Number(thread.activity_version) } }, sql);
  const messageOutbox = await createFlightDeckPgChatOutboxEvent({ workspaceId: input.workspaceId, actorId: input.actorId,
    scopeId: message.scope_id, channelId: message.channel_id, eventType: 'flightdeck_pg.message.updated', entityType: 'message',
    entityId: message.id, operation: 'updated', entityRowVersion: message.row_version,
    payload: { message_id: message.id, thread_id: thread.id, prior_thread_id: null, source_adopted: true } }, sql);
  const viewStateOutbox = await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: input.workspaceId, actorId: input.actorId,
    state: activity.state, activityVersion: Number(thread.activity_version) }, sql);
  return { thread, message, replayed: false as const, auditId, outbox, messageOutbox, viewStateOutbox };
}
