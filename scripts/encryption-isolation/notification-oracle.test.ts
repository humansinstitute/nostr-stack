// Harness 36: event-bound notification oracle. Pure predicate tests over fixtures shaped like the real M2-4 rows, plus static checks
// of the vendored SQL and the M2.2 wiring. No browser, DB or runtime.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CanaryScanner, generateCanaries } from './workflow/canaries';
import {
  E1_PUSH_TITLE, expectedDeliveryPlan, expectedItem, judgeNotifications, resolveInboxMode, splitOracleQueries, towerPlainText,
  type OracleDelivery, type OracleRaw, type OracleRecipient,
} from './workflow/notification-oracle';

const canaries = generateCanaries();
const scanner = new CanaryScanner(canaries);
const WS = '7742a690-e3dc-4559-8be6-5fc2e27301dc';
const BOT = '0b0b0b0b-0000-4000-8000-000000000001';
const A = '0a0a0a0a-0000-4000-8000-000000000002';
const AGENT2 = '0c0c0c0c-0000-4000-8000-000000000003';
const C = '4055c6c3-0000-4000-8000-000000000004';
const T = '0d0d0d0d-0000-4000-8000-000000000005';
const S = '3fbc2c8e-0000-4000-8000-000000000006';
const MSG = 'f149429b-0000-4000-8000-000000000007';
const OB = '6ea35674-0000-4000-8000-000000000008';
const EV = '20253287-0000-4000-8000-000000000009';
const ITEM = 'e9a3422a-0000-4000-8000-00000000000a';
const DLV = 'f468a899-0000-4000-8000-00000000000b';
const SUB1 = '51515151-0000-4000-8000-00000000000c';
const SUB2 = '52525252-0000-4000-8000-00000000000d';
const CHANNEL = 'general';
const WS_NAME = 'ws-7742a690e3dc';

const recipientA = (over: Partial<OracleRecipient> = {}): OracleRecipient => ({
  actor_id: A, is_bot: false, kind: 'human', is_member: true, agent_profile: false, acl: true, in_channel_list: true, mentions_only: false,
  rules: [], pref_row: true, chat_threads_enabled: true, active_subscription_ids: [], subscriptions_changed_after_event: false, ...over,
});
const botRow: OracleRecipient = { ...recipientA(), actor_id: BOT, is_bot: true, kind: 'agent', agent_profile: false, acl: true };
const delivery = (over: Partial<OracleDelivery> = {}): OracleDelivery => {
  const sub = over.subscription_id ?? null;
  const base: OracleDelivery = {
    id: DLV, workspace_id: WS, outbox_event_id: OB, recipient_actor_id: A, subscription_id: sub, category: 'chat_thread',
    source_entity_type: 'message', source_entity_id: MSG, dedupe_key: `${OB}:chat_thread:${A}:${sub ?? 'no-subscription'}`,
    decision: 'skipped', failure_reason: 'no_active_subscription', delivered: false, title: E1_PUSH_TITLE, body: `New encrypted activity in ${CHANNEL}`,
    payload: { title: E1_PUSH_TITLE, body: `New encrypted activity in ${CHANNEL}`, route: `/workspaces/${WS}/channels/${C}/threads/${T}`, category: 'chat_thread',
      workspace_id: WS, outbox_event_id: OB, target: { channel_id: C, thread_id: T, message_id: MSG } },
  };
  return { ...base, ...over };
};
const clean = (): OracleRaw => ({
  context: {
    bot_actor_id: BOT, revisions: 1, message_id: MSG,
    message: { id: MSG, channel_id: C, thread_id: T, scope_id: S, created_by_bot: true, deleted: false },
    channel: { id: C, kind: 'channel', name: CHANNEL }, workspace_name: WS_NAME, encrypted: true,
    outbox: [{ id: OB, event_type: 'flightdeck_pg.message.created', entity_type: 'message', entity_id: MSG, channel_id: C, workspace_id: WS, actor_is_bot: true, created_at: '2026-12-03T10:32:48.803Z' }],
    events: [{ id: EV, workspace_id: WS, source_app_id: 'flightdeck.core', event_key: `outbox:${OB}`, outbox_event_id: OB, category: 'chat_thread', trigger_is_bot: true,
      state: 'projected', mode: 'channel_readers', skip: null, context_title_null: true, mention_actor_ids: [],
      subject: { kind: 'thread', scope_id: S, channel_id: C, thread_id: T, message_id: MSG } }],
  },
  recipients: [recipientA(), botRow],
  itemEvents: [{ event_id: EV, recipient_actor_id: A, item_id: ITEM, item: {
    workspace_id: WS, recipient_actor_id: A, source_app_id: 'flightdeck.core', category: 'chat_thread', reasons: ['chat_thread'],
    group_key: `chat_thread:thread:${T}`, first_event_id: EV, last_event_id: EV, trigger_actor_id: BOT, acl_family: 'thread', acl_channel_id: C,
    resource_type: 'thread', resource_id: T, subject: { kind: 'thread', scope_id: S, channel_id: C, thread_id: T, message_id: MSG, activity_version: 3 },
    presentation: { title: `New activity in ${CHANNEL}`, body: '', icon: 'chat_thread', push_preview: 'generic' },
    action: { type: 'open', target: { kind: 'thread', channel_id: C, thread_id: T, message_id: MSG } }, event_count: 1, audience_client_apps: ['*'], removed: false,
  } }],
  strays: { events: 0, item_events: 0, items: 0, deliveries: 0 },
  deliveries: [delivery()],
});
const judge = (raw: OracleRaw, extra: { intendedMentions?: number } = {}) => judgeNotifications(raw, { ws: WS, scanner, titleMode: 'fixed', ...extra });
const mutate = (fn: (raw: OracleRaw) => void) => { const raw = structuredClone(clean()); fn(raw); return judge(raw); };
const fails = (fn: (raw: OracleRaw) => void, pattern: RegExp) => {
  const v = mutate(fn);
  expect(v.problems.length).toBeGreaterThan(0);
  expect(v.problems.some((p) => pattern.test(p)), v.problems.join(' | ')).toBe(true);
};

describe('notification oracle: positive cases', () => {
  test('the M2-4 shape with the fixed E1 title passes: one neutral item and one skipped (no subscription) delivery for A', () => {
    const v = judge(clean());
    expect(v.problems).toEqual([]);
    expect(v.summary).toMatchObject({ outbox: 1, events: 1, expected_recipients: 1, push_candidates: 1, item_events: 1, folded_items: 0, deliveries: 1, decisions: { skipped: 1 }, reasons: { no_active_subscription: 1 }, legacy_title_rows: 0, canary_hits: 0 });
  });
  test('a folded open item (later event folded in) is matched through item_events, not created_at', () => {
    expect(mutate((r) => { const i = r.itemEvents[0]!.item!; i.first_event_id = '11111111-0000-4000-8000-000000000000'; i.event_count = 2; i.trigger_actor_id = A; i.presentation.title = `2 new messages in ${CHANNEL}`; }).problems).toEqual([]);
    const later = mutate((r) => { const i = r.itemEvents[0]!.item!; i.last_event_id = '22222222-0000-4000-8000-000000000000'; i.event_count = 2; i.presentation.title = `2 new messages in ${CHANNEL}`; i.subject.message_id = '33333333-0000-4000-8000-000000000000'; (i.action as any).target.message_id = '33333333-0000-4000-8000-000000000000'; });
    expect(later.problems).toEqual([]);
    expect(later.summary.folded_items).toBe(1);
  });
  test('active subscriptions give exactly one row per subscription (sent / failed with reason)', () => {
    expect(mutate((r) => {
      r.recipients[0]!.active_subscription_ids = [SUB1, SUB2];
      r.deliveries = [delivery({ id: 'a1', subscription_id: SUB1, decision: 'sent', failure_reason: null, delivered: true }), delivery({ id: 'a2', subscription_id: SUB2, decision: 'failed', failure_reason: 'provider_410' })];
    }).problems).toEqual([]);
  });
  test('mentions-only and preference-off readers get exactly one skipped row and no item', () => {
    expect(mutate((r) => { r.recipients[0]!.mentions_only = true; r.itemEvents = []; r.deliveries = [delivery({ failure_reason: 'channel_mentions_only' })]; }).problems).toEqual([]);
    expect(mutate((r) => { r.recipients[0]!.chat_threads_enabled = false; r.deliveries = [delivery({ failure_reason: 'preference_disabled' })]; }).problems).toEqual([]);
  });
});

describe('notification oracle: negative cases', () => {
  test('wrong recipient: an item or delivery for anyone outside the eligible set fails', () => {
    fails((r) => { r.itemEvents.push({ ...structuredClone(r.itemEvents[0]!), recipient_actor_id: BOT, item_id: 'b0b0b0b0' }); }, /non-eligible recipient/);
    fails((r) => { r.deliveries.push(delivery({ id: 'x', recipient_actor_id: BOT, dedupe_key: `${OB}:chat_thread:${BOT}:no-subscription` })); }, /not an eligible push candidate/);
  });
  test('ACL: A without live channel thread access is not eligible, so its item and delivery fail', () => {
    fails((r) => { r.recipients[0]!.acl = false; }, /not an eligible human recipient/);
  });
  test('any agent channel reader fails, even with no rows (stricter than Tower push)', () => {
    fails((r) => { r.recipients.push({ ...recipientA(), actor_id: AGENT2, kind: 'agent', agent_profile: true }); }, /0c0c0c0c is not an eligible human recipient/);
  });
  test('workspace, route and target routing mismatches fail', () => {
    fails((r) => { r.deliveries[0]!.workspace_id = '99999999-0000-4000-8000-000000000000'; }, /workspace\/outbox binding mismatch/);
    fails((r) => { (r.deliveries[0]!.payload as any).route = `/workspaces/${WS}/channels/${C}`; }, /payload route/);
    fails((r) => { (r.deliveries[0]!.payload as any).target.message_id = T; }, /payload target/);
    fails((r) => { r.itemEvents[0]!.item!.acl_channel_id = T; }, /ACL\/resource routing mismatch/);
    fails((r) => { r.context.outbox[0]!.workspace_id = '99999999-0000-4000-8000-000000000000'; }, /outbox workspace\/channel routing/);
  });
  test('a canary or prose in a delivery body or item presentation fails', () => {
    fails((r) => { r.deliveries[0]!.body = `New encrypted activity in ${CHANNEL} ${canaries.botFact}`; (r.deliveries[0]!.payload as any).body = r.deliveries[0]!.body; }, /canary hit|neutral template/);
    fails((r) => { r.itemEvents[0]!.item!.presentation.body = canaries.message; }, /canary hit|neutral template/);
    fails((r) => { r.context.channel!.name = canaries.taskTitle; }, /channel-name carries/);
  });
  test('an unknown payload, presentation, subject or action field fails', () => {
    fails((r) => { (r.deliveries[0]!.payload as any).preview = 'x'; }, /payload has unexpected/);
    fails((r) => { (r.deliveries[0]!.payload as any).target.thread_title = 'x'; }, /payload target/);
    fails((r) => { r.itemEvents[0]!.item!.presentation.context_title = 'x'; }, /presentation has unexpected/);
    fails((r) => { r.itemEvents[0]!.item!.subject.title = 'x'; }, /subject keys/);
  });
  test('duplicates fail: two item_events for one recipient, a repeated (dedupe, subscription), or extra skipped rows', () => {
    fails((r) => { r.itemEvents.push(structuredClone(r.itemEvents[0]!)); }, /duplicate/);
    fails((r) => { r.deliveries.push(delivery()); }, /duplicate|expected exactly one skipped row/);
  });
  test('fold misuse fails: an item bound to the event that is neither its first event nor folded', () => {
    fails((r) => { r.itemEvents[0]!.item!.first_event_id = '11111111-0000-4000-8000-000000000000'; }, /neither first event nor folded/);
    fails((r) => { r.itemEvents[0]!.item!.event_count = 2; }, /neutral template/);
  });
  test('unknown category, mention and DM fail', () => {
    fails((r) => { r.deliveries[0]!.category = 'mention'; }, /category is not chat_thread/);
    fails((r) => { r.itemEvents[0]!.item!.category = 'reminder'; }, /category\/reasons/);
    fails((r) => { r.context.events[0]!.category = 'mention'; r.context.events[0]!.mention_actor_ids = [A]; }, /category is not chat_thread|mention recipients/);
    fails((r) => { r.context.channel!.kind = 'dm'; }, /DM channel/);
    expect(judge(clean(), { intendedMentions: 1 }).problems.join(' ')).toMatch(/not supported/);
  });
  test('legacy workspace-name push title is reported explicitly and fails', () => {
    const v = mutate((r) => { r.deliveries[0]!.title = `Flight Deck: ${WS_NAME}`; (r.deliveries[0]!.payload as any).title = r.deliveries[0]!.title; });
    expect(v.legacyTitleRows).toBe(1);
    expect(v.summary.legacy_title_rows).toBe(1);
    expect(v.problems).toEqual([expect.stringMatching(/legacy push title/)]);
  });
  test('stray bot-triggered rows not bound to the reply event fail', () => {
    fails((r) => { r.strays.deliveries = 1; }, /stray/);
    fails((r) => { r.strays.items = 1; }, /stray/);
  });
  test('context failures: no encryption, extra outbox rows, context title or skipped projection', () => {
    fails((r) => { r.context.encrypted = false; }, /not encrypted/);
    fails((r) => { r.context.outbox.push({ ...r.context.outbox[0]!, id: 'other' }); }, /exactly one outbox row/);
    fails((r) => { r.context.events[0]!.context_title_null = false; }, /context_title/);
    fails((r) => { r.context.events[0]!.skip = 'subject_deleted'; }, /channel_readers projection/);
  });
  test('cardinality: a missing item, an item Tower must suppress, sent without an active subscription, unverifiable plans', () => {
    fails((r) => { r.itemEvents = []; }, /missing item/);
    fails((r) => { r.recipients[0]!.mentions_only = true; r.deliveries = [delivery({ failure_reason: 'channel_mentions_only' })]; }, /must suppress/);
    fails((r) => { r.deliveries = [delivery({ subscription_id: SUB1, decision: 'sent', failure_reason: null, delivered: true })]; }, /expected exactly one skipped row/);
    fails((r) => { r.recipients[0]!.pref_row = false; }, /unverifiable: no notification preference row/);
    fails((r) => { r.recipients[0]!.subscriptions_changed_after_event = true; }, /unverifiable: push subscriptions changed/);
    fails((r) => { r.deliveries = []; }, /expected exactly one skipped row/);
    // Same row count as the active subscriptions, but one row is for a NON-active subscription: the id set must match exactly.
    fails((r) => {
      r.recipients[0]!.active_subscription_ids = [SUB1, SUB2];
      r.deliveries = [delivery({ id: 'a1', subscription_id: SUB1, decision: 'sent', failure_reason: null, delivered: true }),
        delivery({ id: 'a3', subscription_id: '53535353-0000-4000-8000-00000000000e', decision: 'sent', failure_reason: null, delivered: true })];
    }, /expected one row per active subscription/);
  });
});

describe('Tower decision mirrors', () => {
  test('delivery plan follows evaluate…OutboxEvent source order', () => {
    const base = { mentions_only: false, pref_row: true, chat_threads_enabled: true, active_subscription_ids: [] as string[], subscriptions_changed_after_event: false };
    expect(expectedDeliveryPlan({ ...base, mentions_only: true, chat_threads_enabled: false })).toEqual({ kind: 'skipped', reason: 'channel_mentions_only' });
    expect(expectedDeliveryPlan({ ...base, chat_threads_enabled: false, active_subscription_ids: [SUB1] })).toEqual({ kind: 'skipped', reason: 'preference_disabled' });
    expect(expectedDeliveryPlan(base)).toEqual({ kind: 'skipped', reason: 'no_active_subscription' });
    expect(expectedDeliveryPlan({ ...base, active_subscription_ids: [SUB2, SUB1] })).toEqual({ kind: 'per_subscription', ids: [SUB1, SUB2] });
  });
  test('inbox rule resolution and item expectation', () => {
    const rule = (source_app_id: string, category: string, mode: string) => ({ source_app_id, category, client_app_id: '*', channel: 'inbox', mode });
    expect(resolveInboxMode([], 'flightdeck.core', 'chat_thread', 'on')).toBe('on');
    expect(resolveInboxMode([rule('*', '*', 'off'), rule('flightdeck.core', 'chat_thread', 'on')], 'flightdeck.core', 'chat_thread', 'on')).toBe('on');
    expect(resolveInboxMode([rule('*', 'chat_thread', 'off')], 'flightdeck.core', 'chat_thread', 'on')).toBe('off');
    expect(expectedItem({ mentions_only: false, rules: [rule('*', '*', 'off')] })).toBe(false);
    expect(expectedItem({ mentions_only: true, rules: [] })).toBe(false);
  });
  test('plainText mirror collapses whitespace and strips controls', () => {
    expect(towerPlainText(' a\u0000\n b  ', 120)).toBe('a b');
  });
});

describe('vendored oracle SQL and M2.2 wiring', () => {
  const sql = readFileSync(join(import.meta.dir, 'workflow/sql/m2-bot-notification-oracle.sql'), 'utf8');
  const blocks = splitOracleQueries(sql);
  test('five read-only blocks, public binds only, event-bound', () => {
    expect(Object.keys(blocks)).toEqual(['N1', 'N2', 'N3', 'N4', 'N5']);
    for (const q of Object.values(blocks)) {
      expect(q).toMatch(/^(WITH|SELECT)\b/);
      expect(q).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|COPY)\b/i);
      for (const bind of q.match(/:'([a-z_0-9]+)'/g) ?? []) expect([":'ws'", ":'bot_npub'", ":'reply_m'", ":'t0'"]).toContain(bind);
    }
    // Items via notification_item_events of the reply's rule event; deliveries via outbox_event_id; neither by created_at.
    expect(blocks.N3).toContain('notification_item_events ie WHERE ie.event_id IN (SELECT id FROM ev)');
    expect(blocks.N5).toMatch(/WHERE d\.outbox_event_id IN \(SELECT id FROM ob\);?$/);
    // No hidden bad rows: bound rows are never filtered by recipient, category or decision in SQL.
    for (const q of [blocks.N3!, blocks.N5!]) expect(q).not.toMatch(/(category|decision|recipient_actor_id)\s*(=|IN|<>)/);
  });
  test('M2.2 judges notifications with the oracle and judgeEmissions no longer counts human notifications to zero', () => {
    const run = readFileSync(join(import.meta.dir, 'workflow/run.ts'), 'utf8');
    const bot = readFileSync(join(import.meta.dir, 'workflow/bot.ts'), 'utf8');
    expect(run).toContain("import { judgeNotifications, notificationOracleRaw } from './notification-oracle';");
    expect(run).toContain('...notifications.problems,');
    expect(run).toContain("intendedMentions: 0, titleMode: 'fixed'");
    expect(run).toContain('notifications: notifications.summary,');
    for (const kept of ['...binding.problems,', '...judgeEmissions(emissions),', 'answerCarriesFact(replyText, canaries.botFact)', "'more than one bot reply'"]) expect(run).toContain(kept);
    expect(bot).not.toContain('notification item(s)/deliveries');
    expect(bot).toContain('agent notification(s) in an encrypted workspace');
  });
});
