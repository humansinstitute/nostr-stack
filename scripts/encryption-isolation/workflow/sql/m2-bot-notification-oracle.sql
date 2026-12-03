-- Harness 36: event-bound notification oracle for ONE bot reply (replaces the category-blind Q4 count as the M2.2 judge input).
-- Read-only; the harness runs each N block inside BEGIN TRANSACTION READ ONLY ... ROLLBACK in the run's own Postgres.
-- Mirrors Tower src 14ddc98 (= e0cf4a7): notification-projector.ts (ensureRuleEvent, buildSnapshot E1 branch, resolveRuleRecipients,
-- writeItem fold/item_events) and flightdeck-pg-notifications.ts (buildCandidates E1 branch, evaluate…OutboxEvent, recordDelivery).
-- Binds (psql -v, public values only):
--   :'ws'        workspace UUID
--   :'bot_npub'  bot npub (flightdeck_pg_actors.npub)
--   :'reply_m'   the bot reply's signed M event id (64 hex), from the bot revision (emission Q3)
--   :'t0'        run Postgres clock captured before the question was posted
-- Binding is by EVENT, never by created_at/trigger alone: open chat_thread items fold (group_key chat_thread:thread:<T>) and keep their
-- original created_at/trigger_actor_id. Rows are NOT filtered by recipient, category or decision here: the judge sees every row bound to
-- the reply event (and every stray bot-triggered row since t0) and decides. Each block returns exactly one JSON column.
-- Text fields (channel/workspace names, presentation, delivery title/body/payload) are returned only for in-memory template and canary
-- checks; the harness never writes them to evidence or logs.

-- N1  Context: the bot reply revision, its message, channel/thread, encryption state, outbox row(s) and rule event(s).
WITH bot AS (SELECT id FROM flightdeck_pg_actors WHERE npub = :'bot_npub'),
rev AS (SELECT record_id, channel_id, thread_id FROM flightdeck_pg_e1_record_revisions WHERE workspace_id = :'ws'::uuid AND m_event_id = :'reply_m'),
ob AS (
  SELECT o.id, o.event_type, o.entity_type, o.entity_id, o.channel_id, o.workspace_id, o.created_at, (o.actor_id = (SELECT id FROM bot)) AS actor_is_bot
  FROM flightdeck_pg_outbox_events o
  WHERE o.workspace_id = :'ws'::uuid AND o.payload->'e1'->>'m_event_id' = :'reply_m'
)
SELECT json_build_object(
  'bot_actor_id', (SELECT id FROM bot),
  'revisions', (SELECT count(*) FROM rev),
  'message_id', (SELECT record_id FROM rev LIMIT 1),
  'message', (SELECT json_build_object('id', m.id, 'channel_id', m.channel_id, 'thread_id', m.thread_id, 'scope_id', m.scope_id,
      'created_by_bot', m.created_by_actor_id = (SELECT id FROM bot), 'deleted', m.deleted_at IS NOT NULL)
    FROM flightdeck_pg_messages m WHERE m.workspace_id = :'ws'::uuid AND m.id = (SELECT record_id FROM rev LIMIT 1)),
  'channel', (SELECT json_build_object('id', c.id, 'kind', c.kind, 'name', c.name)
    FROM flightdeck_pg_channels c WHERE c.workspace_id = :'ws'::uuid AND c.id = (SELECT channel_id FROM rev LIMIT 1)),
  'workspace_name', (SELECT name FROM flightdeck_pg_workspaces WHERE id = :'ws'::uuid),
  'encrypted', EXISTS (SELECT 1 FROM flightdeck_pg_e1_workspace_state WHERE workspace_id = :'ws'::uuid),
  'outbox', (SELECT coalesce(json_agg(json_build_object('id', id, 'event_type', event_type, 'entity_type', entity_type, 'entity_id', entity_id,
      'channel_id', channel_id, 'workspace_id', workspace_id, 'actor_is_bot', actor_is_bot, 'created_at', created_at) ORDER BY created_at), '[]'::json) FROM ob),
  'events', (SELECT coalesce(json_agg(json_build_object('id', e.id, 'workspace_id', e.workspace_id, 'source_app_id', e.source_app_id, 'event_key', e.event_key,
      'outbox_event_id', e.outbox_event_id, 'category', e.category, 'trigger_is_bot', e.trigger_actor_id = (SELECT id FROM bot), 'state', e.state,
      'mode', e.snapshot->>'mode', 'skip', e.snapshot->>'skip', 'context_title_null', (e.snapshot->'context_title') IS NULL OR jsonb_typeof(e.snapshot->'context_title') = 'null',
      'mention_actor_ids', e.snapshot->'mention_actor_ids', 'subject', e.subject) ORDER BY e.created_at), '[]'::json)
    FROM flightdeck_pg_notification_events e WHERE e.outbox_event_id IN (SELECT id FROM ob))
)::text;

-- N2  Recipient facts: every workspace member and every channel.read holder of the reply channel (same CTE as listChannelRecipients).
WITH RECURSIVE bot AS (SELECT id FROM flightdeck_pg_actors WHERE npub = :'bot_npub'),
rev AS (SELECT channel_id, thread_id FROM flightdeck_pg_e1_record_revisions WHERE workspace_id = :'ws'::uuid AND m_event_id = :'reply_m' LIMIT 1),
ob AS (SELECT min(created_at) AS created_at FROM flightdeck_pg_outbox_events WHERE workspace_id = :'ws'::uuid AND payload->'e1'->>'m_event_id' = :'reply_m'),
granted_groups(group_id) AS (
  SELECT pg.principal_group_id FROM flightdeck_pg_permission_grants pg
  WHERE pg.workspace_id = :'ws'::uuid AND pg.resource_type = 'channel' AND pg.resource_channel_id = (SELECT channel_id FROM rev)
    AND pg.permission = 'channel.read' AND pg.revoked_at IS NULL AND pg.principal_type = 'group' AND pg.principal_group_id IS NOT NULL
  UNION
  SELECT ge.child_group_id FROM flightdeck_pg_group_edges ge JOIN granted_groups gg ON gg.group_id = ge.parent_group_id WHERE ge.workspace_id = :'ws'::uuid
),
readers(actor_id) AS (
  SELECT pg.principal_actor_id FROM flightdeck_pg_permission_grants pg
  WHERE pg.workspace_id = :'ws'::uuid AND pg.resource_type = 'channel' AND pg.resource_channel_id = (SELECT channel_id FROM rev)
    AND pg.permission = 'channel.read' AND pg.revoked_at IS NULL AND pg.principal_type = 'actor' AND pg.principal_actor_id IS NOT NULL
  UNION
  SELECT gm.actor_id FROM flightdeck_pg_group_memberships gm JOIN granted_groups gg ON gg.group_id = gm.group_id WHERE gm.workspace_id = :'ws'::uuid
),
channel_list AS (SELECT DISTINCT r.actor_id FROM readers r JOIN flightdeck_pg_workspace_memberships wm ON wm.workspace_id = :'ws'::uuid AND wm.actor_id = r.actor_id),
candidates AS (SELECT actor_id FROM flightdeck_pg_workspace_memberships WHERE workspace_id = :'ws'::uuid UNION SELECT actor_id FROM readers)
SELECT coalesce(json_agg(json_build_object(
  'actor_id', a.id,
  'is_bot', a.id = (SELECT id FROM bot),
  'kind', a.kind,
  'is_member', EXISTS (SELECT 1 FROM flightdeck_pg_workspace_memberships wm WHERE wm.workspace_id = :'ws'::uuid AND wm.actor_id = a.id),
  'agent_profile', EXISTS (SELECT 1 FROM flightdeck_pg_agent_access_profiles p WHERE p.workspace_id = :'ws'::uuid AND p.actor_id = a.id),
  'acl', flightdeck_pg_record_access(:'ws'::uuid, a.id) @> to_jsonb(('channel:' || (SELECT channel_id FROM rev)::text || CASE WHEN (SELECT thread_id FROM rev) IS NULL THEN ':message' ELSE ':thread' END)::text),
  'in_channel_list', a.id IN (SELECT actor_id FROM channel_list),
  'mentions_only', EXISTS (SELECT 1 FROM flightdeck_pg_notification_channel_preferences cp JOIN flightdeck_pg_channels c ON c.workspace_id = cp.workspace_id AND c.id = cp.channel_id
      WHERE cp.workspace_id = :'ws'::uuid AND cp.actor_id = a.id AND cp.channel_id = (SELECT channel_id FROM rev) AND cp.mode = 'mentions_only' AND c.kind <> 'dm'),
  'rules', (SELECT coalesce(json_agg(json_build_object('source_app_id', r.source_app_id, 'category', r.category, 'client_app_id', r.client_app_id, 'channel', r.channel, 'mode', r.mode)), '[]'::json)
      FROM flightdeck_pg_notification_rules r WHERE r.workspace_id = :'ws'::uuid AND r.actor_id = a.id),
  'pref_row', EXISTS (SELECT 1 FROM flightdeck_pg_notification_preferences np WHERE np.workspace_id = :'ws'::uuid AND np.actor_id = a.id),
  'chat_threads_enabled', (SELECT np.chat_threads_enabled FROM flightdeck_pg_notification_preferences np WHERE np.workspace_id = :'ws'::uuid AND np.actor_id = a.id),
  'active_subscription_ids', (SELECT coalesce(json_agg(s.id ORDER BY s.id), '[]'::json) FROM flightdeck_pg_push_subscriptions s WHERE s.actor_id = a.id AND s.status = 'active'),
  'subscriptions_changed_after_event', EXISTS (SELECT 1 FROM flightdeck_pg_push_subscriptions s WHERE s.actor_id = a.id AND s.updated_at > (SELECT created_at FROM ob))
) ORDER BY a.id), '[]'::json)::text
FROM candidates c JOIN flightdeck_pg_actors a ON a.id = c.actor_id;

-- N3  Inbox items bound to the reply's rule event(s) through notification_item_events (fold-safe), with the full item row.
WITH ob AS (SELECT id FROM flightdeck_pg_outbox_events WHERE workspace_id = :'ws'::uuid AND payload->'e1'->>'m_event_id' = :'reply_m'),
ev AS (SELECT id FROM flightdeck_pg_notification_events WHERE outbox_event_id IN (SELECT id FROM ob))
SELECT coalesce(json_agg(json_build_object(
  'event_id', ie.event_id, 'recipient_actor_id', ie.recipient_actor_id, 'item_id', ie.item_id,
  'item', (SELECT json_build_object('workspace_id', i.workspace_id, 'recipient_actor_id', i.recipient_actor_id, 'source_app_id', i.source_app_id,
      'category', i.category, 'reasons', i.reasons, 'group_key', i.group_key, 'first_event_id', i.first_event_id, 'last_event_id', i.last_event_id,
      'trigger_actor_id', i.trigger_actor_id, 'acl_family', i.acl_family, 'acl_channel_id', i.acl_channel_id, 'resource_type', i.resource_type,
      'resource_id', i.resource_id, 'subject', i.subject, 'presentation', i.presentation, 'action', i.action, 'event_count', i.event_count,
      'audience_client_apps', i.audience_client_apps, 'removed', i.removed_at IS NOT NULL)
    FROM flightdeck_pg_notification_items i WHERE i.id = ie.item_id)
) ORDER BY ie.recipient_actor_id, ie.item_id), '[]'::json)::text
FROM flightdeck_pg_notification_item_events ie WHERE ie.event_id IN (SELECT id FROM ev);

-- N4  Stray bot-triggered notification rows since t0 that are NOT bound to the reply event (must all be zero).
WITH bot AS (SELECT id FROM flightdeck_pg_actors WHERE npub = :'bot_npub'),
ob AS (SELECT id FROM flightdeck_pg_outbox_events WHERE workspace_id = :'ws'::uuid AND payload->'e1'->>'m_event_id' = :'reply_m'),
ev AS (SELECT id FROM flightdeck_pg_notification_events WHERE outbox_event_id IN (SELECT id FROM ob)),
bound_items AS (SELECT item_id FROM flightdeck_pg_notification_item_events WHERE event_id IN (SELECT id FROM ev))
SELECT json_build_object(
  'events', (SELECT count(*) FROM flightdeck_pg_notification_events e WHERE e.workspace_id = :'ws'::uuid AND e.trigger_actor_id = (SELECT id FROM bot)
      AND e.created_at >= :'t0'::timestamptz AND e.id NOT IN (SELECT id FROM ev)),
  'item_events', (SELECT count(*) FROM flightdeck_pg_notification_item_events ie JOIN flightdeck_pg_notification_events e ON e.id = ie.event_id
      WHERE e.workspace_id = :'ws'::uuid AND e.trigger_actor_id = (SELECT id FROM bot) AND e.created_at >= :'t0'::timestamptz AND e.id NOT IN (SELECT id FROM ev)),
  'items', (SELECT count(*) FROM flightdeck_pg_notification_items i WHERE i.workspace_id = :'ws'::uuid AND i.trigger_actor_id = (SELECT id FROM bot)
      AND (i.created_at >= :'t0'::timestamptz OR i.updated_at >= :'t0'::timestamptz) AND i.id NOT IN (SELECT item_id FROM bound_items)),
  'deliveries', (SELECT count(*) FROM flightdeck_pg_notification_deliveries d JOIN flightdeck_pg_outbox_events o ON o.id = d.outbox_event_id
      WHERE d.workspace_id = :'ws'::uuid AND o.actor_id = (SELECT id FROM bot) AND d.created_at >= :'t0'::timestamptz AND d.outbox_event_id NOT IN (SELECT id FROM ob))
)::text;

-- N5  Every push delivery row of the reply's outbox event (any workspace, recipient, category or decision).
WITH ob AS (SELECT id FROM flightdeck_pg_outbox_events WHERE workspace_id = :'ws'::uuid AND payload->'e1'->>'m_event_id' = :'reply_m')
SELECT coalesce(json_agg(json_build_object(
  'id', d.id, 'workspace_id', d.workspace_id, 'outbox_event_id', d.outbox_event_id, 'recipient_actor_id', d.recipient_actor_id,
  'subscription_id', d.subscription_id, 'category', d.category, 'source_entity_type', d.source_entity_type, 'source_entity_id', d.source_entity_id,
  'dedupe_key', d.dedupe_key, 'decision', d.decision, 'failure_reason', d.failure_reason, 'delivered', d.delivered_at IS NOT NULL,
  'title', d.title, 'body', d.body, 'payload', d.payload
) ORDER BY d.recipient_actor_id, d.subscription_id NULLS FIRST, d.id), '[]'::json)::text
FROM flightdeck_pg_notification_deliveries d WHERE d.outbox_event_id IN (SELECT id FROM ob);
