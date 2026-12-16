import { getDb } from '../db';
import { onCommittedRows, type CommittedRow, type Context } from '../app-data/service';
import { authorizeFlightDeckPgOperation } from './flightdeck-pg-authorization';
import { authorizeFlightDeckPgStorageRead } from './flightdeck-pg-storage-access';
import {
  createFlightDeckPgResourceViewStateOutboxEvent,
  isFlightDeckPgThreadParticipant,
  resolveFlightDeckPgResourceActivity,
  resolveFlightDeckPgViewStateProjection,
} from './flightdeck-pg-api';
import {
  genericViewStateTables,
  readGenericViewState,
  resolveGenericFamilyAuthority,
  type ViewStateResource,
} from './generic-family-compat';
import type { FlightDeckPgResourceViewState } from '../types';

type Sql = ReturnType<typeof getDb>;
const EVENT_TYPE = 'flightdeck_pg.resource_view_state.updated';

/**
 * Viewer-private live update for read state written natively through the App Data routes.
 *
 * Under generic authority a native client (Android, Mac) reads, marks read or marks unread by writing its own
 * `resource_view_states` / `file_resource_view_states` row. That write journals the App Data row but, unlike the typed
 * routes and the adapter, created no `flightdeck_pg.resource_view_state.updated` outbox event, so the viewer's other
 * connected devices never heard about it. This observer emits exactly that existing typed event, after the App Data
 * transaction commits, for rows the request actually wrote:
 *
 * - only in a workspace whose activation record names this app as the family authority, for the family's own tables;
 * - only for the writer's own live row (actor-keyed, owner-only), never for devices, deletes, replays or conflicts;
 * - resource identity, scope, channel and activity come from the live resource, never from client-written columns;
 * - the viewer must still be allowed to read the resource (same checks as the typed PUT); otherwise nothing is emitted;
 * - the payload is built from the current stored row and the same projection/serializer as the typed path, and is
 *   skipped when a newer write already superseded it or an event for that row version already exists.
 *
 * The App Data runtime role cannot write platform tables, so emission is post-commit on the platform connection: it is
 * at most once. A lost event leaves the other device to converge on its next list/catch-up, as before this fix.
 */
export async function publishGenericViewStateWrites(
  ctx: Pick<Context, 'workspace' | 'app'>,
  actor: { id: string; kind?: string },
  rows: CommittedRow[],
  sql: Sql = getDb(),
): Promise<number> {
  if (actor.kind === 'device') return 0;
  const candidates = rows.filter((r) => r.row && !r.row.deleted_at && String(r.row.created_by_actor_id) === actor.id);
  if (!candidates.length || !candidates.some((r) => r.table === 'resource_view_states' || r.table === 'file_resource_view_states')) return 0;
  const authority = await resolveGenericFamilyAuthority(sql, ctx.workspace).catch(() => null);
  if (!authority || authority.appNpub !== ctx.app) return 0;
  const tables = genericViewStateTables(authority);
  const [viewer] = await sql<{ npub: string; kind: string; app_npub: string | null }[]>`
    SELECT a.npub, a.kind, w.app_npub FROM flightdeck_pg_actors a
    JOIN flightdeck_pg_workspace_memberships m ON m.actor_id = a.id AND m.workspace_id = ${ctx.workspace}
    JOIN flightdeck_pg_workspaces w ON w.id = m.workspace_id
    WHERE a.id = ${actor.id}`;
  if (!viewer?.app_npub) return 0;
  let emitted = 0;
  for (const write of candidates) {
    const types = tables.get(write.table);
    const resourceType = String(write.row.resource_type) as ViewStateResource['resource_type'];
    if (!types?.includes(resourceType)) continue;
    const resource = await resolveFlightDeckPgResourceActivity(ctx.workspace, resourceType, String(write.row.resource_id), sql);
    if (!resource) continue;
    if (!(await viewerMayRead(sql, ctx.workspace, viewer.app_npub, { id: actor.id, npub: viewer.npub, kind: viewer.kind }, resource))) continue;
    const done = await sql.begin(async (tx) => {
      const t = tx as unknown as Sql;
      // Serializes with the adapter's own writes of this viewer/resource so the row read below is the latest.
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${`generic-view-state:${ctx.workspace}:${actor.id}:${resource.resource_type}:${resource.resource_id}`}, 0))`;
      const state = await readGenericViewState(t, authority, actor.id, resourceType, resource.resource_id);
      if (!state || state.row_version !== Number(write.row.row_version)) return false;
      const [existing] = await t`
        SELECT 1 FROM flightdeck_pg_outbox_events
        WHERE workspace_id = ${ctx.workspace} AND entity_type = 'resource_view_state' AND entity_id = ${resource.resource_id}
          AND event_type = ${EVENT_TYPE} AND entity_row_version = ${state.row_version} AND payload->>'viewer_actor_id' = ${actor.id}
        LIMIT 1`;
      if (existing) return false;
      const projection = await resolveFlightDeckPgViewStateProjection({ workspaceId: ctx.workspace, actorId: actor.id, resource }, t);
      await createFlightDeckPgResourceViewStateOutboxEvent({
        workspaceId: ctx.workspace, actorId: actor.id,
        state: { ...state, scope_id: resource.scope_id, channel_id: resource.channel_id } as FlightDeckPgResourceViewState,
        activityVersion: Number(resource.activity_version), projection,
      }, t);
      return true;
    });
    if (done) emitted++;
  }
  return emitted;
}

/** The typed PUT's read checks: permission on the resource's channel (file storage read for files), bot thread participation. */
async function viewerMayRead(
  sql: Sql, workspaceId: string, appNpub: string, viewer: { id: string; npub: string; kind: string },
  resource: { resource_type: string; resource_id: string; channel_id: string },
): Promise<boolean> {
  const type = resource.resource_type;
  const permission = type === 'thread' ? 'channel.read' : type === 'task' ? 'task.read' : type === 'file' ? 'file.read' : 'doc.read';
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: viewer.npub, appNpub, workspaceId, permission, resource: { type: 'channel', channelId: resource.channel_id } }, sql);
  if (!decision.allowed && !(type === 'file' && (await authorizeFlightDeckPgStorageRead({ actorNpub: viewer.npub, appNpub, workspaceId, entityType: 'file', channelId: resource.channel_id }, sql)).allowed)) return false;
  if (type === 'thread' && viewer.kind !== 'human') return isFlightDeckPgThreadParticipant({ workspaceId, threadId: resource.resource_id, actorId: viewer.id, actorNpub: viewer.npub }, sql);
  return true;
}

let registered = false;
/** Wires the observer once per process; App Data stays app-agnostic and only reports committed rows. */
export function registerGenericViewStateEvents(): void {
  if (registered) return;
  registered = true;
  onCommittedRows((ctx, actor, rows) => publishGenericViewStateWrites(ctx, actor, rows).then(() => undefined));
}
