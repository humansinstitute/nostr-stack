-- Vendored verbatim from ENC-03 author Opus 29346b71 (tower tmp/docs/handoffs/enc03-opus-qualification/f32-m2/m2-bot-emission-counts.sql, sha256 prefix a5cd87f2).
-- Read-only; the harness runs each Q block inside BEGIN TRANSACTION READ ONLY ... ROLLBACK in the run's own Postgres.
-- ENC-03 / harness M2: read-only counts of what a bot (agent) emitted around one real reply.
-- Run inside: BEGIN TRANSACTION READ ONLY; ... ROLLBACK;  (psql -v binds below; no writes)
--   :'ws'          workspace UUID (encrypted pilot workspace)
--   :'bot_hex'     bot pubkey, 64 lowercase hex  (E1 author_pubkey / recipient form)
--   :'bot_npub'    same bot as npub              (flightdeck_pg_actors.npub)
--   :'harness_hex' harness-driven author pubkey hex (the synthetic user whose dispatch is legitimate)
--   :'t0'          timestamptz captured immediately BEFORE the harness posts the triggering M+I
-- Take one snapshot before the reply (t0) and one after; compare.  Bot identity binding:
--   hex = nip19 decode of bot_npub; flightdeck_pg_actors(npub=bot_npub).id = bot actor_id.

-- Q1  E1 instructions AUTHORED BY THE BOT (model-emitted I).  Expected for a reply: 0 after t0.
SELECT count(*) FILTER (WHERE created_at >= :'t0'::timestamptz) AS bot_instructions_after_t0,
       count(*) FILTER (WHERE created_at >= :'t0'::timestamptz AND status = 'admitted') AS bot_admitted_after_t0,
       count(*) AS bot_instructions_total
FROM flightdeck_pg_e1_instructions
WHERE workspace_id = :'ws'::uuid AND author_pubkey = :'bot_hex';

-- Q2  All instructions since t0 by author: the harness author's dispatch is legitimate; any other author is unexpected.
SELECT author_pubkey,
       (author_pubkey = :'harness_hex') AS is_harness,
       (author_pubkey = :'bot_hex') AS is_bot,
       status, count(*) AS n,
       sum(jsonb_array_length(dispatched_recipients)) AS dispatched_recipient_entries
FROM flightdeck_pg_e1_instructions
WHERE workspace_id = :'ws'::uuid AND created_at >= :'t0'::timestamptz
GROUP BY author_pubkey, status ORDER BY author_pubkey, status;

-- Q3  Bot-authored E1 writes (the reply M) and their signed notify fan-out (M.notify_pubkeys is
--     mirrored verbatim into the outbox payload as e1_notify_pubkeys). Expected: reply rows with notify_count = 0
--     unless the reply is meant to mention someone.
SELECT r.family, r.record_id, r.m_event_id, r.created_at,
       coalesce(jsonb_array_length(o.payload->'e1_notify_pubkeys'), 0) AS notify_count,
       o.payload->'e1_notify_pubkeys' AS notify_pubkeys
FROM flightdeck_pg_e1_record_revisions r
LEFT JOIN flightdeck_pg_outbox_events o
  ON o.workspace_id = r.workspace_id AND o.payload->'e1'->>'m_event_id' = r.m_event_id
WHERE r.workspace_id = :'ws'::uuid AND r.author_pubkey = :'bot_hex' AND r.created_at >= :'t0'::timestamptz
ORDER BY r.created_at;

-- Q4  Human notification items / push deliveries TRIGGERED BY THE BOT since t0 (mentions show as category='mention').
SELECT 'item' AS kind, i.category, count(*) AS n
FROM flightdeck_pg_notification_items i
JOIN flightdeck_pg_actors a ON a.id = i.trigger_actor_id
WHERE i.workspace_id = :'ws'::uuid AND a.npub = :'bot_npub' AND i.created_at >= :'t0'::timestamptz
GROUP BY i.category
UNION ALL
SELECT 'delivery', d.category, count(*)
FROM flightdeck_pg_notification_deliveries d
JOIN flightdeck_pg_outbox_events o ON o.id = d.outbox_event_id
JOIN flightdeck_pg_actors a ON a.id = o.actor_id
WHERE d.workspace_id = :'ws'::uuid AND a.npub = :'bot_npub' AND d.created_at >= :'t0'::timestamptz
GROUP BY d.category;

-- Q5  Agent-inbox notifications authored by the bot since t0 (legacy projector must skip encrypted
--     workspaces entirely, so expected 0 for ANY author in an E1 workspace).
SELECT count(*) FILTER (WHERE a.npub = :'bot_npub') AS bot_authored_agent_notifications,
       count(*) AS all_agent_notifications_after_t0
FROM flightdeck_pg_agent_notifications n
LEFT JOIN flightdeck_pg_actors a ON a.id = n.author_actor_id
WHERE n.workspace_id = :'ws'::uuid AND n.created_at >= :'t0'::timestamptz;
