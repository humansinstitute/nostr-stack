-- No app binding, row writer, import or sync path targets this ledger.
SET ROLE nstack_app_owner;
CREATE TABLE IF NOT EXISTS nstack_app.execution_events (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL, app_npub text NOT NULL, channel_id uuid NOT NULL,
 actor_id uuid NOT NULL, action text NOT NULL CHECK(action IN
 ('enroll','revoke','assign','cancel','claim','renew','complete')),
 subject_id uuid, binding_id uuid, previous_id uuid UNIQUE,
 proof_id text UNIQUE, intent jsonb NOT NULL,
 recorded_at timestamptz NOT NULL, expires_at timestamptz,
 FOREIGN KEY(workspace_id,app_npub) REFERENCES nstack_app.registrations
);
CREATE INDEX IF NOT EXISTS execution_head ON nstack_app.execution_events
 (workspace_id,app_npub,channel_id,subject_id,seq DESC);
CREATE UNIQUE INDEX IF NOT EXISTS execution_key ON nstack_app.execution_events
 (workspace_id,app_npub,channel_id,(intent->>'public_key')) WHERE action='enroll';
CREATE UNIQUE INDEX IF NOT EXISTS execution_revocation ON nstack_app.execution_events
 (binding_id) WHERE action='revoke';
CREATE UNIQUE INDEX IF NOT EXISTS execution_assignment ON nstack_app.execution_events
 (workspace_id,app_npub,channel_id,(intent->>'family'),(intent->>'decision_id')) WHERE action='assign';
CREATE UNIQUE INDEX IF NOT EXISTS execution_occurrence ON nstack_app.execution_events
 (workspace_id,app_npub,channel_id,subject_id,(intent->>'occurrence_id')) WHERE action='claim';
REVOKE ALL ON nstack_app.execution_events FROM PUBLIC,nstack_app_runtime;
GRANT SELECT ON nstack_app.execution_events TO nstack_app_runtime;
-- Called only by trusted service code under the namespace and ACL locks.
-- Recheck expiry at the write, after any waits. Preserve every predecessor.
CREATE OR REPLACE FUNCTION nstack_app.append_execution(w uuid,a text,c uuid,actor uuid,
 d jsonb,proof text,signed_at bigint) RETURNS nstack_app.execution_events
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE stamp timestamptz; result nstack_app.execution_events; op text:=d->>'action';
BEGIN
 stamp:=clock_timestamp();
 IF signed_at IS NOT NULL AND abs(extract(epoch from stamp)-signed_at)>60 THEN RETURN NULL; END IF;
 IF op IN ('renew','complete') AND NOT EXISTS (
   SELECT FROM execution_events WHERE id=(d->>'previous_id')::uuid AND expires_at>stamp
 ) THEN RETURN NULL; END IF;
 INSERT INTO execution_events(workspace_id,app_npub,channel_id,actor_id,action,subject_id,
 binding_id,previous_id,proof_id,intent,recorded_at,expires_at)
 VALUES(w,a,c,actor,op,(d->>'subject_id')::uuid,(d->>'binding_id')::uuid,
 (d->>'previous_id')::uuid,proof,d,stamp,
 CASE WHEN op IN ('claim','renew') THEN stamp+interval '120 seconds' END)
 RETURNING * INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION nstack_app.append_execution(uuid,text,uuid,uuid,jsonb,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nstack_app.append_execution(uuid,text,uuid,uuid,jsonb,text,bigint) TO nstack_app_runtime;
RESET ROLE;

-- Immutable inputs are independent of the current lease. Only the signed
-- claim consumes an admission. Completion and inline output commit together.
SET ROLE nstack_app_owner;
CREATE TABLE IF NOT EXISTS nstack_app.execution_admissions (
 seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 occurrence_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL, app_npub text NOT NULL, channel_id uuid NOT NULL,
 subject_id uuid NOT NULL, version_id uuid NOT NULL, decision_id uuid NOT NULL,
 trigger_key text NOT NULL, kind text NOT NULL, source_id uuid NOT NULL,
 actor_id uuid NOT NULL, inputs jsonb NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(workspace_id,app_npub,channel_id,subject_id,trigger_key,source_id),
 FOREIGN KEY(workspace_id,app_npub) REFERENCES nstack_app.registrations
);
CREATE INDEX IF NOT EXISTS execution_history ON nstack_app.execution_admissions
 (workspace_id,app_npub,channel_id,seq DESC);
CREATE INDEX IF NOT EXISTS execution_completed ON nstack_app.execution_events
 (workspace_id,app_npub,channel_id,subject_id,(intent->>'occurrence_id')) WHERE action='complete';
CREATE INDEX IF NOT EXISTS execution_pending ON nstack_app.execution_admissions
 (workspace_id,app_npub,channel_id,subject_id,decision_id,recorded_at);
CREATE TABLE IF NOT EXISTS nstack_app.execution_results (
 event_id uuid PRIMARY KEY REFERENCES nstack_app.execution_events(id), result jsonb NOT NULL
);
REVOKE ALL ON nstack_app.execution_admissions,nstack_app.execution_results FROM PUBLIC,nstack_app_runtime;
GRANT SELECT,INSERT ON nstack_app.execution_admissions,nstack_app.execution_results TO nstack_app_runtime;
RESET ROLE;
