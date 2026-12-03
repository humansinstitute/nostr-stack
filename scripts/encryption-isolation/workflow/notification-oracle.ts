// Harness 36: event-bound notification oracle for ONE bot reply (M2.2). Replaces the category-blind "zero notifications" count.
//
// The approved contract (E1 §6.1; ENC03 neutral projections) ALLOWS one neutral channel-activity notification per eligible human
// channel reader for an encrypted message, with channel name + opaque IDs only. So the judge does not count to zero: it requires
// EXACTLY what Tower must produce for this one reply event, and fails everything else, including anything it cannot verify.
//
// Tower semantics mirrored (src 14ddc98 = e0cf4a7):
// - Inbox items: notification-projector.ts ensureRuleEvent (event_key outbox:<id>), buildSnapshot E1 branch (mode channel_readers,
//   context_title null, mentions only from signed e1_notify_pubkeys), resolveRuleRecipients (channel readers − trigger − agent
//   profiles, live ACL channel:<C>:thread), writeItem (mentions_only channel gate, inbox rule, fold by group_key, one
//   notification_item_events row per (event, recipient)), composePresentation default template.
// - Push deliveries: flightdeck-pg-notifications.ts buildCandidates E1 branch (chat_thread for every channel reader except the author;
//   body `New encrypted activity in <channel>`), evaluate…OutboxEvent (source order: channel_mentions_only -> preference_disabled ->
//   no_active_subscription -> one row per active subscription), recordDelivery (dedupe key, payload shape).
// - E1 push title: root decision (H36): fixed `Flight Deck` for encrypted workspaces. A legacy `Flight Deck: <workspace name>` row is
//   reported explicitly (legacyTitleRows) and still fails in 'fixed' mode.
//
// Output discipline: raw rows (names, presentation, delivery title/body/payload) stay in memory for template and canary checks.
// Problems and the summary carry only enums, counts, booleans and 8-character id prefixes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { towerQuery, type RunRef } from './ap';
import type { CanaryScanner } from './canaries';

const ORACLE_SQL = join(import.meta.dir, 'sql/m2-bot-notification-oracle.sql');
export const E1_PUSH_TITLE = 'Flight Deck';
export const CORE_SOURCE = 'flightdeck.core';
const PRESENTATION_KEYS = ['body', 'icon', 'push_preview', 'title'];
const SUBJECT_KEYS = ['activity_version', 'channel_id', 'kind', 'message_id', 'scope_id', 'thread_id'];
const ACTION_KEYS = ['target', 'type'];
const TARGET_KEYS = ['channel_id', 'kind', 'message_id', 'thread_id'];
const PAYLOAD_KEYS = ['body', 'category', 'outbox_event_id', 'route', 'target', 'title', 'workspace_id'];
const DELIVERY_TARGET_KEYS = ['channel_id', 'message_id', 'thread_id'];
const SKIP_REASONS = ['channel_mentions_only', 'preference_disabled', 'no_active_subscription'] as const;

export type OracleRule = { source_app_id: string; category: string; client_app_id: string; channel: string; mode: string };
export type OracleRecipient = {
  actor_id: string; is_bot: boolean; kind: string; is_member: boolean; agent_profile: boolean; acl: boolean; in_channel_list: boolean;
  mentions_only: boolean; rules: OracleRule[]; pref_row: boolean; chat_threads_enabled: boolean | null;
  active_subscription_ids: string[]; subscriptions_changed_after_event: boolean;
};
export type OracleEvent = {
  id: string; workspace_id: string; source_app_id: string; event_key: string; outbox_event_id: string; category: string; trigger_is_bot: boolean;
  state: string; mode: string | null; skip: string | null; context_title_null: boolean; mention_actor_ids: unknown; subject: Record<string, unknown> | null;
};
export type OracleContext = {
  bot_actor_id: string | null; revisions: number; message_id: string | null;
  message: { id: string; channel_id: string; thread_id: string | null; scope_id: string; created_by_bot: boolean; deleted: boolean } | null;
  channel: { id: string; kind: string; name: string } | null; workspace_name: string | null; encrypted: boolean;
  outbox: { id: string; event_type: string; entity_type: string | null; entity_id: string | null; channel_id: string | null; workspace_id: string; actor_is_bot: boolean; created_at: string }[];
  events: OracleEvent[];
};
export type OracleItem = {
  workspace_id: string; recipient_actor_id: string; source_app_id: string; category: string; reasons: string[]; group_key: string | null;
  first_event_id: string; last_event_id: string; trigger_actor_id: string | null; acl_family: string | null; acl_channel_id: string | null;
  resource_type: string | null; resource_id: string | null; subject: Record<string, unknown>; presentation: Record<string, unknown>;
  action: Record<string, unknown> | null; event_count: number; audience_client_apps: string[]; removed: boolean;
};
export type OracleItemEvent = { event_id: string; recipient_actor_id: string; item_id: string; item: OracleItem | null };
export type OracleStrays = { events: number; item_events: number; items: number; deliveries: number };
export type OracleDelivery = {
  id: string; workspace_id: string; outbox_event_id: string; recipient_actor_id: string; subscription_id: string | null; category: string;
  source_entity_type: string | null; source_entity_id: string | null; dedupe_key: string; decision: string; failure_reason: string | null;
  delivered: boolean; title: string; body: string; payload: Record<string, unknown> | null;
};
export type OracleRaw = { context: OracleContext; recipients: OracleRecipient[]; itemEvents: OracleItemEvent[]; strays: OracleStrays; deliveries: OracleDelivery[] };
export type TitleMode = 'fixed';
export type NotificationSummary = {
  outbox: number; events: number; expected_recipients: number; push_candidates: number; item_events: number; folded_items: number;
  deliveries: number; decisions: Record<string, number>; reasons: Record<string, number>; legacy_title_rows: number; canary_hits: number;
  strays: OracleStrays; problems: number;
};
export type NotificationVerdict = { problems: string[]; legacyTitleRows: number; summary: NotificationSummary };

/** Splits the vendored oracle SQL into its named blocks (N1..N5). */
export function splitOracleQueries(sql: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = sql.split(/^-- (N\d+)\b.*$/m);
  for (let i = 1; i < parts.length; i += 2) out[parts[i]!] = parts[i + 1]!.split('\n').filter((line) => !line.startsWith('--')).join('\n').trim();
  return out;
}

/** Each block returns ONE json column; '|' inside JSON text was split by towerQuery, so the parts are re-joined. */
function jsonRow<T>(rows: string[][], block: string): T {
  if (rows.length !== 1) throw new Error(`notification oracle ${block}: expected one row, got ${rows.length}`);
  return JSON.parse(rows[0]!.join('|')) as T;
}

/** Read-only fetch (BEGIN TRANSACTION READ ONLY via towerQuery). Never logs or returns row text outside the in-memory raw object. */
export async function notificationOracleRaw(run: RunRef, binds: { ws: string; bot_npub: string; reply_m: string; t0: string }): Promise<OracleRaw> {
  const q = splitOracleQueries(readFileSync(ORACLE_SQL, 'utf8'));
  const get = async <T>(block: string) => jsonRow<T>(await towerQuery(run, q[block]!, binds), block);
  return {
    context: await get<OracleContext>('N1'),
    recipients: await get<OracleRecipient[]>('N2'),
    itemEvents: await get<OracleItemEvent[]>('N3'),
    strays: await get<OracleStrays>('N4'),
    deliveries: await get<OracleDelivery[]>('N5'),
  };
}

/** Tower notification-core plainText: controls/bidi -> space, whitespace collapsed, trimmed, bounded by code points. */
export function towerPlainText(value: unknown, max: number): string {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...text].slice(0, max).join('');
}

/** Tower notification-core resolveRuleMode, for the inbox channel. */
export function resolveInboxMode(rules: OracleRule[], source: string, category: string, fallback: 'on' | 'off'): 'on' | 'off' {
  for (const [s, c] of [[source, category], [source, '*'], ['*', category], ['*', '*']] as const) {
    const hit = rules.filter((r) => r.channel === 'inbox' && r.mode !== 'default' && r.client_app_id === '*' && r.source_app_id === s && r.category === c);
    if (hit.length) return hit.some((r) => r.mode === 'off') ? 'off' : 'on';
  }
  return fallback;
}

/** Expected inbox item for one eligible recipient (writeItem gates, chat_thread default_inbox 'on', not mandatory). */
export function expectedItem(r: Pick<OracleRecipient, 'mentions_only' | 'rules'>): boolean {
  if (r.mentions_only) return false;
  return resolveInboxMode(r.rules, CORE_SOURCE, 'chat_thread', 'on') === 'on';
}

export type DeliveryPlan = { kind: 'skipped'; reason: typeof SKIP_REASONS[number] } | { kind: 'per_subscription'; ids: string[] } | { kind: 'unverifiable'; why: string };

/** Expected delivery rows for one push candidate, in evaluate…OutboxEvent source order. */
export function expectedDeliveryPlan(r: Pick<OracleRecipient, 'mentions_only' | 'pref_row' | 'chat_threads_enabled' | 'active_subscription_ids' | 'subscriptions_changed_after_event'>): DeliveryPlan {
  if (r.mentions_only) return { kind: 'skipped', reason: 'channel_mentions_only' };
  // Tower upserts the preference row before deciding, so a missing row means this evaluation cannot be verified.
  if (!r.pref_row || typeof r.chat_threads_enabled !== 'boolean') return { kind: 'unverifiable', why: 'no notification preference row' };
  if (!r.chat_threads_enabled) return { kind: 'skipped', reason: 'preference_disabled' };
  if (r.subscriptions_changed_after_event) return { kind: 'unverifiable', why: 'push subscriptions changed after the event' };
  if (!r.active_subscription_ids.length) return { kind: 'skipped', reason: 'no_active_subscription' };
  return { kind: 'per_subscription', ids: [...r.active_subscription_ids].sort() };
}

const p8 = (id: unknown) => String(id ?? '').slice(0, 8) || '∅';
const sameKeys = (o: unknown, keys: string[]): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o) && JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());
const isObj = (o: unknown): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o);

/** Pure judge over the raw rows. intendedMentions must be 0 (the M2 question never mentions anyone from the bot reply). */
export function judgeNotifications(raw: OracleRaw, opts: { ws: string; scanner: Pick<CanaryScanner, 'scan'>; intendedMentions?: number; titleMode?: TitleMode }): NotificationVerdict {
  const problems: string[] = [];
  const fail = (text: string) => problems.push(`notification: ${text}`);
  const { context: c } = raw;
  let canaryHits = 0;
  const scan = (label: string, value: unknown) => { const hits = opts.scanner.scan(`notification:${label}`, typeof value === 'string' ? value : JSON.stringify(value ?? null)).length; canaryHits += hits; if (hits) fail(`${label} carries ${hits} canary hit(s)`); };
  if ((opts.intendedMentions ?? 0) !== 0) fail('intended mentions > 0 are not supported by this oracle');
  if (opts.titleMode && opts.titleMode !== 'fixed') fail(`unknown title mode`);

  // ---- context: one bot reply in a thread of a non-DM channel of an encrypted workspace, one outbox row, one rule event.
  const msg = c.message; const ch = c.channel;
  if (!c.bot_actor_id) fail('bot actor not found');
  if (c.revisions !== 1) fail(`expected exactly one bot reply revision for the M, saw ${c.revisions}`);
  if (!c.encrypted) fail('workspace is not encrypted (no e1 workspace state)');
  if (!msg || msg.deleted) fail('bot reply message missing or deleted');
  else {
    if (!msg.created_by_bot) fail('reply message is not authored by the bot');
    if (!msg.thread_id) fail('reply is not inside a thread');
  }
  if (!ch) fail('reply channel missing');
  else if (ch.kind === 'dm') fail('reply channel is a DM channel');
  else if (ch.kind !== 'channel') fail(`unknown channel kind`);
  if (ch) scan('channel-name', ch.name);
  scan('workspace-name', c.workspace_name ?? '');
  const ob = c.outbox.length === 1 ? c.outbox[0]! : null;
  if (!ob) fail(`expected exactly one outbox row for the reply M, saw ${c.outbox.length}`);
  else {
    if (ob.event_type !== 'flightdeck_pg.message.created') fail('outbox row is not flightdeck_pg.message.created');
    if (ob.entity_type !== 'message' || ob.entity_id !== c.message_id) fail('outbox entity is not the reply message');
    if (!ob.actor_is_bot) fail('outbox actor is not the bot');
    if (ob.workspace_id !== opts.ws || ob.channel_id !== msg?.channel_id) fail('outbox workspace/channel routing mismatch');
  }
  const ev = c.events.length === 1 ? c.events[0]! : null;
  if (!ev) fail(`expected exactly one rule event for the outbox row, saw ${c.events.length}`);
  else {
    if (ev.workspace_id !== opts.ws || ev.source_app_id !== CORE_SOURCE || ev.event_key !== `outbox:${ob?.id}` || ev.outbox_event_id !== ob?.id) fail('rule event binding mismatch');
    if (ev.category !== 'chat_thread') fail(`rule event category is not chat_thread`);
    if (!ev.trigger_is_bot) fail('rule event trigger is not the bot');
    if (ev.mode !== 'channel_readers' || ev.skip !== null) fail('rule event is not a channel_readers projection');
    if (!ev.context_title_null) fail('rule event snapshot carries a context_title');
    if (!Array.isArray(ev.mention_actor_ids) || ev.mention_actor_ids.length !== 0) fail('rule event carries mention recipients');
    if (ev.state !== 'projected') fail('rule event is not projected');
    const s = ev.subject;
    if (!sameKeys(s, ['channel_id', 'kind', 'message_id', 'scope_id', 'thread_id']) || s!.kind !== 'thread' || s!.channel_id !== msg?.channel_id
      || s!.thread_id !== msg?.thread_id || s!.message_id !== msg?.id || s!.scope_id !== msg?.scope_id) fail('rule event subject is not exactly the reply');
  }

  // ---- recipients: R (items) = human, current member, no agent profile, live ACL, channel reader, not the bot.
  const eligible = (r: OracleRecipient) => !r.is_bot && r.kind === 'human' && r.is_member && !r.agent_profile && r.acl && r.in_channel_list;
  const R = new Map(raw.recipients.filter(eligible).map((r) => [r.actor_id, r]));
  // Push candidates (listChannelRecipients − author). Tower adds no human/ACL filter here, so the harness is stricter: ANY candidate that
  // is not an eligible human fails (agents with or without a profile, ACL mismatch).
  const P = raw.recipients.filter((r) => r.in_channel_list && !r.is_bot);
  for (const r of P) if (!R.has(r.actor_id)) fail(`channel reader ${p8(r.actor_id)} is not an eligible human recipient (kind ${r.kind}, member ${r.is_member}, agent profile ${r.agent_profile}, acl ${r.acl})`);

  // ---- items: exactly one item_event per expected recipient, none for anyone else; every bound item exact and neutral.
  const byRecipient = new Map<string, OracleItemEvent[]>();
  for (const ie of raw.itemEvents) (byRecipient.get(ie.recipient_actor_id) ?? byRecipient.set(ie.recipient_actor_id, []).get(ie.recipient_actor_id)!).push(ie);
  for (const [actor, rows] of byRecipient) {
    if (!R.has(actor)) fail(`item for non-eligible recipient ${p8(actor)}`);
    if (rows.length !== 1) fail(`recipient ${p8(actor)} has ${rows.length} item_events for the reply event (duplicate)`);
  }
  for (const r of R.values()) {
    const want = expectedItem(r); const got = byRecipient.get(r.actor_id)?.length ?? 0;
    if (want && got === 0) fail(`missing item for eligible recipient ${p8(r.actor_id)}`);
    if (!want && got > 0) fail(`item for recipient ${p8(r.actor_id)} that Tower must suppress (mentions_only or inbox rule off)`);
  }
  let folded = 0;
  for (const ie of raw.itemEvents) {
    const i = ie.item; const tag = `item ${p8(ie.item_id)}`;
    if (ie.event_id !== ev?.id) fail(`${tag}: item_event not bound to the reply rule event`);
    if (!i) { fail(`${tag}: item row missing`); continue; }
    if (i.removed) fail(`${tag}: removed`);
    if (i.workspace_id !== opts.ws || i.recipient_actor_id !== ie.recipient_actor_id || i.source_app_id !== CORE_SOURCE) fail(`${tag}: workspace/recipient/source mismatch`);
    if (i.category !== 'chat_thread' || JSON.stringify(i.reasons) !== JSON.stringify(['chat_thread'])) fail(`${tag}: category/reasons are not exactly chat_thread`);
    if (i.group_key !== `chat_thread:thread:${msg?.thread_id}`) fail(`${tag}: group_key is not the reply thread`);
    if (i.acl_family !== 'thread' || i.acl_channel_id !== msg?.channel_id || i.resource_type !== 'thread' || i.resource_id !== msg?.thread_id) fail(`${tag}: ACL/resource routing mismatch`);
    if (JSON.stringify(i.audience_client_apps) !== JSON.stringify(['*'])) fail(`${tag}: audience is not ['*']`);
    const isFirst = i.first_event_id === ev?.id; const isLast = i.last_event_id === ev?.id;
    if (i.event_count > 1 || !isFirst) folded += 1;
    if (isFirst && i.trigger_actor_id !== c.bot_actor_id) fail(`${tag}: trigger is not the bot`);
    if (!isFirst && i.event_count < 2) fail(`${tag}: bound to the reply event but neither first event nor folded`);
    // Subject/action: exact keys and routing; the message id is the reply unless a later event has folded in since.
    const s = i.subject;
    if (!sameKeys(s, SUBJECT_KEYS) || s.kind !== 'thread' || s.channel_id !== msg?.channel_id || s.thread_id !== msg?.thread_id || s.scope_id !== msg?.scope_id) fail(`${tag}: subject keys/routing mismatch`);
    else if (isLast && s.message_id !== msg?.id) fail(`${tag}: subject message is not the reply`);
    const a = i.action; const t = isObj(a) ? a.target : null;
    if (!sameKeys(a, ACTION_KEYS) || a!.type !== 'open' || !sameKeys(t, TARGET_KEYS) || (t as any).kind !== 'thread'
      || (t as any).channel_id !== msg?.channel_id || (t as any).thread_id !== msg?.thread_id) fail(`${tag}: action keys/routing mismatch`);
    else if (isLast && (t as any).message_id !== msg?.id) fail(`${tag}: action message is not the reply`);
    // Presentation: composePresentation default template, empty body, generic preview, no extra fields.
    const pr = i.presentation; const ctx = towerPlainText(ch?.name ?? '', 200);
    const title = towerPlainText(i.event_count > 1 ? `${i.event_count} new messages in ${ctx}` : `New activity in ${ctx}`, 120);
    if (!sameKeys(pr, PRESENTATION_KEYS)) fail(`${tag}: presentation has unexpected or missing fields`);
    else if (pr.title !== title || pr.body !== '' || pr.icon !== 'chat_thread' || pr.push_preview !== 'generic') fail(`${tag}: presentation is not the neutral template`);
    scan(`${tag}`, { presentation: pr, subject: s, action: a });
  }
  if (raw.strays.events || raw.strays.item_events || raw.strays.items || raw.strays.deliveries) {
    fail(`stray bot-triggered rows not bound to the reply event (events ${raw.strays.events}, item_events ${raw.strays.item_events}, items ${raw.strays.items}, deliveries ${raw.strays.deliveries})`);
  }

  // ---- deliveries: every row bound, exact and neutral; per-candidate cardinality by Tower's decision order.
  let legacy = 0;
  const decisions: Record<string, number> = {}; const reasons: Record<string, number> = {};
  const seen = new Set<string>();
  const route = `/workspaces/${opts.ws}/channels/${msg?.channel_id}/threads/${msg?.thread_id}`;
  const body = `New encrypted activity in ${ch?.name ?? ''}`;
  const legacyTitle = `Flight Deck: ${c.workspace_name ?? 'Workspace'}`;
  const candidateIds = new Set(P.map((r) => r.actor_id));
  for (const d of raw.deliveries) {
    const tag = `delivery ${p8(d.id)}`;
    decisions[d.decision] = (decisions[d.decision] ?? 0) + 1;
    if (d.failure_reason) {
      const rk = SKIP_REASONS.includes(d.failure_reason as typeof SKIP_REASONS[number]) || d.failure_reason === 'web_push_not_configured' ? d.failure_reason : 'other';
      reasons[rk] = (reasons[rk] ?? 0) + 1;
    }
    const key = `${d.dedupe_key}|${d.subscription_id ?? 'null'}`;
    if (seen.has(key)) fail(`${tag}: duplicate (dedupe_key, subscription)`); seen.add(key);
    if (d.workspace_id !== opts.ws || d.outbox_event_id !== ob?.id) fail(`${tag}: workspace/outbox binding mismatch`);
    if (!candidateIds.has(d.recipient_actor_id) || !R.has(d.recipient_actor_id)) fail(`${tag}: recipient ${p8(d.recipient_actor_id)} is not an eligible push candidate`);
    if (d.category !== 'chat_thread') fail(`${tag}: category is not chat_thread`);
    if (d.source_entity_type !== 'message' || d.source_entity_id !== msg?.id) fail(`${tag}: source entity is not the reply message`);
    if (d.dedupe_key !== `${ob?.id}:chat_thread:${d.recipient_actor_id}:${d.subscription_id ?? 'no-subscription'}`) fail(`${tag}: dedupe key mismatch`);
    if (!['sent', 'skipped', 'failed'].includes(d.decision)) fail(`${tag}: unknown decision`);
    if (d.delivered !== (d.decision === 'sent')) fail(`${tag}: delivered_at inconsistent with decision`);
    if (d.title === legacyTitle && d.title !== E1_PUSH_TITLE) { legacy += 1; fail(`${tag}: legacy push title (workspace display name) instead of '${E1_PUSH_TITLE}'`); }
    else if (d.title !== E1_PUSH_TITLE) fail(`${tag}: push title is not '${E1_PUSH_TITLE}'`);
    if (d.body !== body) fail(`${tag}: body is not the neutral template`);
    const pl = d.payload;
    if (!sameKeys(pl, PAYLOAD_KEYS)) fail(`${tag}: payload has unexpected or missing fields`);
    else {
      if (pl.title !== d.title || pl.body !== d.body || pl.category !== d.category) fail(`${tag}: payload title/body/category differ from the row`);
      if (pl.route !== route || pl.workspace_id !== opts.ws || pl.outbox_event_id !== ob?.id) fail(`${tag}: payload route/workspace/outbox mismatch`);
      const t = pl.target;
      if (!sameKeys(t, DELIVERY_TARGET_KEYS) || (t as any).channel_id !== msg?.channel_id || (t as any).thread_id !== msg?.thread_id || (t as any).message_id !== msg?.id) fail(`${tag}: payload target is not exactly the opaque reply ids`);
    }
    scan(tag, { title: d.title, body: d.body, payload: pl });
  }
  for (const r of P) {
    const rows = raw.deliveries.filter((d) => d.recipient_actor_id === r.actor_id);
    const plan = expectedDeliveryPlan(r); const who = p8(r.actor_id);
    if (plan.kind === 'unverifiable') { fail(`delivery plan for ${who} unverifiable: ${plan.why}`); continue; }
    if (plan.kind === 'skipped') {
      if (rows.length !== 1 || rows[0]!.subscription_id !== null || rows[0]!.decision !== 'skipped' || rows[0]!.failure_reason !== plan.reason) {
        fail(`${who}: expected exactly one skipped row (${plan.reason}), saw ${rows.length} row(s)`);
      }
    } else {
      const ids = rows.map((d) => d.subscription_id ?? 'null').sort();
      if (JSON.stringify(ids) !== JSON.stringify(plan.ids)) fail(`${who}: expected one row per active subscription (${plan.ids.length}), saw ${rows.length}`);
      for (const d of rows) if (d.decision !== 'sent' && !d.failure_reason) fail(`delivery ${p8(d.id)}: ${d.decision} without a reason`);
    }
  }
  for (const d of raw.deliveries) if (!P.some((r) => r.actor_id === d.recipient_actor_id)) fail(`delivery ${p8(d.id)}: recipient is not a push candidate`);

  const summary: NotificationSummary = {
    outbox: c.outbox.length, events: c.events.length, expected_recipients: R.size, push_candidates: P.length, item_events: raw.itemEvents.length,
    folded_items: folded, deliveries: raw.deliveries.length, decisions, reasons, legacy_title_rows: legacy, canary_hits: canaryHits, strays: raw.strays,
    problems: problems.length,
  };
  return { problems, legacyTitleRows: legacy, summary };
}
