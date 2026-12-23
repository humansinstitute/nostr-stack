-- Run with psql -X -v ON_ERROR_STOP=1 after freezing all legacy writers.
-- Read only. Review every row. Never manufacture receipts to clear this report.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH heads AS (
 SELECT DISTINCT ON (workspace_id,app_npub,channel_id,subject_id)
   workspace_id,app_npub,channel_id,subject_id,action,intent
 FROM nstack_app.execution_events WHERE subject_id IS NOT NULL
 ORDER BY workspace_id,app_npub,channel_id,subject_id,seq DESC
), blockers AS (
 SELECT workspace_id,app_npub,channel_id,subject_id,NULL::uuid AS occurrence_id,'assignment not cancelled' AS reason
 FROM heads WHERE intent->>'family'='routine_decisions' AND action<>'cancel'
 UNION ALL
 SELECT a.workspace_id,a.app_npub,a.channel_id,a.subject_id,a.occurrence_id,
   CASE WHEN e.id IS NULL THEN 'unresolved admission' ELSE 'missing delivery receipt' END
 FROM nstack_app.execution_admissions a
 LEFT JOIN nstack_app.execution_events e ON e.workspace_id=a.workspace_id AND e.app_npub=a.app_npub
   AND e.channel_id=a.channel_id AND e.subject_id=a.subject_id AND e.action='complete'
   AND e.intent->>'occurrence_id'=a.occurrence_id::text
 LEFT JOIN nstack_app.execution_deliveries d USING (occurrence_id)
 WHERE (a.post_to_chat OR EXISTS (
   SELECT FROM nstack_app.execution_events s WHERE s.workspace_id=a.workspace_id AND s.app_npub=a.app_npub
   AND s.channel_id=a.channel_id AND s.subject_id=a.subject_id AND s.action='assign'
   AND s.intent->>'family'='routine_decisions'))
 AND (e.id IS NULL OR (a.post_to_chat AND d.message_id IS NULL))
 UNION ALL
 SELECT c.workspace_id,c.app_npub,c.channel_id,c.subject_id,(c.intent->>'occurrence_id')::uuid,'unfinished start'
 FROM nstack_app.execution_events c WHERE c.action='claim' AND c.intent->>'family'='routine_decisions'
 AND NOT EXISTS (SELECT FROM nstack_app.execution_events e WHERE e.workspace_id=c.workspace_id AND e.app_npub=c.app_npub
   AND e.channel_id=c.channel_id AND e.subject_id=c.subject_id AND e.action='complete'
   AND e.intent->>'occurrence_id'=c.intent->>'occurrence_id')
)
SELECT * FROM blockers;
\set blockers :ROW_COUNT
SELECT :blockers = 0 AS clear
\gset
\if :clear
COMMIT;
\else
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'Legacy execution requires reconciliation'; END $$;
\endif
