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
-- Starts reference the assignment in signed intent without consuming its
-- unique successor. Only completion spends the individual start.
CREATE OR REPLACE FUNCTION nstack_app.append_bound_run(w uuid,a text,c uuid,actor uuid,
 d jsonb,proof text,signed_at bigint) RETURNS nstack_app.execution_events
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE stamp timestamptz; result nstack_app.execution_events; op text:=d->>'action';
BEGIN
 stamp:=clock_timestamp();
 IF signed_at IS NOT NULL AND abs(extract(epoch from stamp)-signed_at)>60 THEN RETURN NULL; END IF;
 IF op NOT IN ('claim','complete') OR proof IS NULL THEN RETURN NULL; END IF;
 INSERT INTO execution_events(workspace_id,app_npub,channel_id,actor_id,action,subject_id,
 binding_id,previous_id,proof_id,intent,recorded_at,expires_at)
 VALUES(w,a,c,actor,op,(d->>'subject_id')::uuid,(d->>'binding_id')::uuid,
 CASE WHEN op='complete' THEN (d->>'previous_id')::uuid END,proof,d,stamp,NULL)
 RETURNING * INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION nstack_app.append_bound_run(uuid,text,uuid,uuid,jsonb,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nstack_app.append_bound_run(uuid,text,uuid,uuid,jsonb,text,bigint) TO nstack_app_runtime;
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

-- Installation principals have no platform actor or workspace membership.
SET ROLE nstack_app_owner;
CREATE TABLE IF NOT EXISTS nstack_app.execution_devices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL, app_npub text NOT NULL, signer_npub text NOT NULL,
 enrollment jsonb NOT NULL, manager_id uuid NOT NULL, proof_id text NOT NULL UNIQUE,
 enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(workspace_id,app_npub) REFERENCES nstack_app.registrations
);
CREATE INDEX IF NOT EXISTS device_namespace ON nstack_app.execution_devices(workspace_id,app_npub);
CREATE TABLE IF NOT EXISTS nstack_app.device_changes (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 device_id uuid NOT NULL REFERENCES nstack_app.execution_devices,
 manager_id uuid NOT NULL, group_id uuid, request_id text NOT NULL UNIQUE,
 action text NOT NULL CHECK(action IN ('add_group','remove_group','revoke')),
 CHECK((action='revoke')=(group_id IS NULL)),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS device_change_lookup ON nstack_app.device_changes(device_id,group_id,seq DESC);
CREATE TABLE IF NOT EXISTS nstack_app.device_nonces (
 nonce text PRIMARY KEY, manager_id uuid, workspace_id uuid NOT NULL, app_npub text NOT NULL,
 expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS device_expiry ON nstack_app.device_nonces(expires_at);
GRANT SELECT,INSERT ON nstack_app.execution_devices,nstack_app.device_changes,nstack_app.device_nonces TO nstack_app_runtime;
GRANT DELETE ON nstack_app.device_nonces TO nstack_app_runtime;
-- Machine-signed model identifier reports share the append-only change log.
-- A report has no manager; every manager change still names one.
ALTER TABLE nstack_app.device_changes ADD COLUMN IF NOT EXISTS model_ids jsonb;
ALTER TABLE nstack_app.device_changes ALTER COLUMN manager_id DROP NOT NULL;
ALTER TABLE nstack_app.device_changes DROP CONSTRAINT IF EXISTS device_changes_action_check;
ALTER TABLE nstack_app.device_changes ADD CONSTRAINT device_changes_action_check
 CHECK(action IN ('add_group','remove_group','revoke','models'));
ALTER TABLE nstack_app.device_changes DROP CONSTRAINT IF EXISTS device_changes_check;
ALTER TABLE nstack_app.device_changes ADD CONSTRAINT device_changes_check
 CHECK((action IN ('revoke','models'))=(group_id IS NULL));
ALTER TABLE nstack_app.device_changes DROP CONSTRAINT IF EXISTS device_changes_models_check;
ALTER TABLE nstack_app.device_changes ADD CONSTRAINT device_changes_models_check
 CHECK((action='models')=(manager_id IS NULL) AND (action='models')=(model_ids IS NOT NULL)
   AND (model_ids IS NULL OR (jsonb_typeof(model_ids)='array' AND jsonb_array_length(model_ids)<=256)));
CREATE INDEX IF NOT EXISTS device_model_lookup ON nstack_app.device_changes(device_id,seq DESC) WHERE action='models';
CREATE OR REPLACE VIEW nstack_app.device_directory AS
 SELECT d.*, EXISTS(SELECT FROM nstack_app.device_changes WHERE device_id=d.id AND action='revoke') AS revoked,
 ARRAY(SELECT group_id FROM (SELECT DISTINCT ON(group_id) group_id,action FROM nstack_app.device_changes
 WHERE device_id=d.id AND group_id IS NOT NULL ORDER BY group_id,seq DESC) latest
 WHERE action='add_group' AND EXISTS (SELECT FROM public.flightdeck_pg_groups g
   WHERE g.workspace_id=d.workspace_id AND g.id=latest.group_id)) AS groups,
 m.model_ids, m.recorded_at AS models_reported_at
 FROM nstack_app.execution_devices d
 LEFT JOIN LATERAL (SELECT model_ids,recorded_at FROM nstack_app.device_changes
   WHERE device_id=d.id AND action='models' ORDER BY seq DESC LIMIT 1) m ON true;
GRANT SELECT ON nstack_app.device_directory TO nstack_app_runtime;
RESET ROLE;

-- Existing admissions never implicitly opt into publication.
ALTER TABLE nstack_app.execution_admissions ADD COLUMN IF NOT EXISTS post_to_chat boolean NOT NULL DEFAULT false;
ALTER TABLE nstack_app.execution_admissions ADD COLUMN IF NOT EXISTS scope_id uuid;
-- Platform transaction only. Survives chat deletion and service key changes.
CREATE TABLE IF NOT EXISTS nstack_app.execution_deliveries (
 occurrence_id uuid PRIMARY KEY REFERENCES nstack_app.execution_admissions,
 message_id uuid NOT NULL UNIQUE, delivered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON nstack_app.execution_deliveries FROM PUBLIC,nstack_app_runtime;

-- Only a platform receipt for this exact message and actor can stand in for
-- membership. Historical receipts are never converted to authorizations.
ALTER TABLE nstack_app.execution_deliveries ADD COLUMN IF NOT EXISTS service_actor_id uuid
 REFERENCES public.flightdeck_pg_actors(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS execution_delivery_author
 ON nstack_app.execution_deliveries(message_id,service_actor_id);
DO $migration$
BEGIN
 IF to_regclass('public.flightdeck_pg_messages') IS NULL THEN RETURN; END IF;
 IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.flightdeck_pg_messages'::regclass
                AND conname='routine_delivery_author_fk') THEN
  ALTER TABLE public.flightdeck_pg_messages
   ADD COLUMN routine_author_id uuid,
   ADD COLUMN member_workspace_id uuid GENERATED ALWAYS AS
     (CASE WHEN routine_author_id IS NULL THEN workspace_id END) STORED,
   ADD CONSTRAINT routine_delivery_author_fk FOREIGN KEY (id,routine_author_id)
     REFERENCES nstack_app.execution_deliveries(message_id,service_actor_id)
     DEFERRABLE INITIALLY DEFERRED,
   ADD CONSTRAINT routine_author_matches CHECK (routine_author_id IS NULL OR
     (routine_author_id=created_by_actor_id AND routine_author_id=updated_by_actor_id)),
   DROP CONSTRAINT flightdeck_pg_messages_created_by_membership_fkey,
   DROP CONSTRAINT flightdeck_pg_messages_updated_by_membership_fkey,
   ADD CONSTRAINT flightdeck_pg_messages_created_by_membership_fkey
     FOREIGN KEY (member_workspace_id,created_by_actor_id)
     REFERENCES public.flightdeck_pg_workspace_memberships(workspace_id,actor_id) ON DELETE RESTRICT,
   ADD CONSTRAINT flightdeck_pg_messages_updated_by_membership_fkey
     FOREIGN KEY (member_workspace_id,updated_by_actor_id)
     REFERENCES public.flightdeck_pg_workspace_memberships(workspace_id,actor_id) ON DELETE RESTRICT;
 END IF;
END $migration$;

-- Occurrence-scoped durable step data independent of the 64 KiB completion
-- summary. Attempts bind an active step to one authorized agent actor and
-- explicit upstream steps; revisions are append-only and retained after both
-- completion and failure.
SET ROLE nstack_app_owner;
CREATE TABLE IF NOT EXISTS nstack_app.execution_step_attempts (
 attempt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL,
 app_npub text NOT NULL,
 channel_id uuid NOT NULL,
 subject_id uuid NOT NULL,
 occurrence_id uuid NOT NULL REFERENCES nstack_app.execution_admissions(occurrence_id),
 step_key text NOT NULL CHECK (step_key ~ '^[a-z][a-z0-9_]{0,63}$'),
 attempt_no integer NOT NULL CHECK (attempt_no >= 1),
 start_event_id uuid NOT NULL REFERENCES nstack_app.execution_events(id),
 executor_id uuid NOT NULL,
 agent_actor_id uuid NOT NULL,
 agent_npub text NOT NULL,
 upstream_steps text[] NOT NULL DEFAULT '{}',
 state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','succeeded','failed','superseded')),
 repair_only boolean NOT NULL DEFAULT false,
 opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 closed_at timestamptz,
 UNIQUE (occurrence_id, step_key, attempt_no),
 FOREIGN KEY (workspace_id, app_npub) REFERENCES nstack_app.registrations
);
CREATE UNIQUE INDEX IF NOT EXISTS execution_step_active_attempt
 ON nstack_app.execution_step_attempts (occurrence_id, step_key) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS execution_step_attempt_lookup
 ON nstack_app.execution_step_attempts (workspace_id, app_npub, channel_id, subject_id, occurrence_id, step_key, attempt_no DESC);

CREATE TABLE IF NOT EXISTS nstack_app.execution_step_data (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 workspace_id uuid NOT NULL,
 app_npub text NOT NULL,
 channel_id uuid NOT NULL,
 subject_id uuid NOT NULL,
 occurrence_id uuid NOT NULL REFERENCES nstack_app.execution_admissions(occurrence_id),
 step_key text NOT NULL CHECK (step_key ~ '^[a-z][a-z0-9_]{0,63}$'),
 attempt_id uuid NOT NULL REFERENCES nstack_app.execution_step_attempts(attempt_id),
 attempt_no integer NOT NULL CHECK (attempt_no >= 1),
 revision integer NOT NULL CHECK (revision >= 1),
 writer_actor_id uuid NOT NULL,
 writer_npub text NOT NULL,
 data jsonb NOT NULL,
 data_sha256 text NOT NULL CHECK (data_sha256 ~ '^[0-9a-f]{64}$'),
 size_bytes integer NOT NULL CHECK (size_bytes >= 1 AND size_bytes <= 524288),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (occurrence_id, step_key, revision),
 FOREIGN KEY (workspace_id, app_npub) REFERENCES nstack_app.registrations
);
CREATE INDEX IF NOT EXISTS execution_step_data_latest
 ON nstack_app.execution_step_data (occurrence_id, step_key, revision DESC);
CREATE INDEX IF NOT EXISTS execution_step_data_attempt
 ON nstack_app.execution_step_data (attempt_id, revision DESC);

REVOKE ALL ON nstack_app.execution_step_attempts, nstack_app.execution_step_data FROM PUBLIC, nstack_app_runtime;
GRANT SELECT, INSERT, UPDATE ON nstack_app.execution_step_attempts TO nstack_app_runtime;
GRANT SELECT, INSERT ON nstack_app.execution_step_data TO nstack_app_runtime;
RESET ROLE;
