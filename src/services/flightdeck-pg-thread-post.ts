import {
  advanceFlightDeckPgResourceActivity, attachFlightDeckPgThreadSourceMessage,
  createFlightDeckPgResourceViewStateOutboxEvent, createFlightDeckPgThread,
  touchFlightDeckPgThreadAfterMessage, type FlightDeckPgMessageRow,
  type FlightDeckPgThreadRow,
} from './flightdeck-pg-api';

type Transaction = NonNullable<Parameters<typeof createFlightDeckPgThread>[1]>;
type Root = Omit<Parameters<typeof createFlightDeckPgThread>[0], 'sourceMessageId'>;
type Target = Pick<Root, 'workspaceId' | 'actorId' | 'channel'>;
type Written = { message: FlightDeckPgMessageRow };
type ActivityPolicy = 'interactive' | 'e1' | 'routine' | 'workroom';
type ViewEvent = Awaited<ReturnType<typeof createFlightDeckPgResourceViewStateOutboxEvent>>;

// The caller owns ACL, replay locks and the transaction. Signing may need the
// allocated UUID. Finish must persist the producer's audit and delivery events
// before returning to the transaction owner.
export async function createThreadPost<W extends Written, R>(
  sql: Transaction, root: Root, policy: ActivityPolicy,
  write: (threadId: string) => Promise<W>,
  finish: (written: W, thread: FlightDeckPgThreadRow, viewStateOutbox: ViewEvent | null) => Promise<R>,
): Promise<R> {
  if (typeof sql.begin === 'function') throw new Error('thread_transaction_required');
  const {workspaceId, actorId, channel} = root;
  const created = await createFlightDeckPgThread(root, sql);
  const written = await write(created.id);
  const {message} = written;
  if (message.workspace_id !== workspaceId || message.channel_id !== channel.id ||
      message.scope_id !== channel.scope_id || message.thread_id !== created.id) {
    throw new Error('thread_source_mismatch');
  }
  const thread = await attachFlightDeckPgThreadSourceMessage({
    workspaceId, actorId, threadId: created.id, sourceMessageId: message.id, latest: message.body,
  }, sql);
  if (!thread) throw new Error('thread_unavailable');
  const event = await recordThreadActivity(sql, root, policy, thread, message);
  return finish(written, thread, event);
}

// Interactive posts mark only the signer viewed. E1 never projects plaintext
// mentions. Replies touch the existing thread and never replace its source.
export async function postInteractiveMessage<W extends Written, R>(
  sql: Transaction, target: Target,
  options: { root: Omit<Root, keyof Target> | null; requestedThreadId: string | null; encryptedE1: boolean },
  write: (threadId: string | null) => Promise<W>,
  publish: (written: W, thread: FlightDeckPgThreadRow | null, viewStateOutbox: ViewEvent | null) => Promise<R>,
): Promise<R> {
  const {workspaceId, actorId} = target;
  const policy = options.encryptedE1 ? 'e1' : 'interactive';
  if (options.root) return createThreadPost(sql, {...options.root, ...target}, policy, write, publish);
  const threadId = options.requestedThreadId;
  const written = await write(threadId);
  const thread = threadId ? await touchFlightDeckPgThreadAfterMessage({
    workspaceId, actorId, threadId, latest: written.message.body,
  }, sql) : null;
  const event = thread ? await recordThreadActivity(sql, target, policy, thread, written.message) : null;
  return publish(written, thread, event);
}

// Workroom announcements historically emit only workroom/chat events.
// Routine posts advance unread activity without impersonating a human viewer.
export async function recordThreadActivity(
  sql: Transaction, {workspaceId, actorId}: Target, policy: ActivityPolicy,
  thread: FlightDeckPgThreadRow, message: FlightDeckPgMessageRow,
): Promise<ViewEvent | null> {
  if (policy === 'workroom') return null;
  const activity = policy === 'routine' ? null : await advanceFlightDeckPgResourceActivity({
    workspaceId, actorId, resourceType: 'thread', resourceId: thread.id,
  }, sql);
  if (activity) {
    thread.activity_version = activity.resource.activity_version;
  } else {
    const [row] = await sql`UPDATE flightdeck_pg_threads SET activity_version=activity_version+1
      WHERE workspace_id=${workspaceId} AND id=${thread.id} RETURNING activity_version`;
    thread.activity_version = row.activity_version;
  }
  const activityVersion = Number(thread.activity_version);
  if (policy !== 'e1') {
    await sql`UPDATE flightdeck_pg_messages SET mention_activity_version=${activityVersion}
      WHERE workspace_id=${workspaceId} AND id=${message.id}`;
  }
  if (policy === 'interactive') {
    const [fresh] = await sql`SELECT attention FROM flightdeck_pg_threads
      WHERE workspace_id=${workspaceId} AND id=${thread.id}`;
    Object.assign(thread, {attention: fresh?.attention});
  }
  return activity ? createFlightDeckPgResourceViewStateOutboxEvent({
    workspaceId, actorId, state: activity.state, activityVersion,
  }, sql) : null;
}
