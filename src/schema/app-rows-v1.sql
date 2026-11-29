-- Versioned private app rows share the existing application namespace and row store.
ALTER TABLE workspace_app_rows ADD COLUMN IF NOT EXISTS row_version bigint NOT NULL DEFAULT 0;
ALTER TABLE workspace_app_rows ADD COLUMN IF NOT EXISTS row_deleted boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS workspace_app_row_policies (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id),
 workspace_owner_npub text NOT NULL, app_npub text NOT NULL, collection text NOT NULL,
 append_only boolean NOT NULL DEFAULT false, created_by_npub text NOT NULL,
 UNIQUE(workspace_owner_npub,app_npub,collection)
);
CREATE TABLE IF NOT EXISTS workspace_app_row_grants (
 policy_id uuid NOT NULL REFERENCES workspace_app_row_policies(id), owner_npub text NOT NULL, grantee_npub text NOT NULL,
 can_read boolean NOT NULL, can_write boolean NOT NULL, revision bigint NOT NULL,
 PRIMARY KEY(policy_id,owner_npub,grantee_npub), CHECK(NOT can_write OR can_read), CHECK(revision>0)
);
CREATE TABLE IF NOT EXISTS workspace_app_row_receipts (
 policy_id uuid NOT NULL REFERENCES workspace_app_row_policies(id), operation_id uuid NOT NULL,
 actor_npub text NOT NULL, owner_npub text NOT NULL, body_digest text NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(policy_id,operation_id)
);
CREATE OR REPLACE FUNCTION guard_versioned_app_rows() RETURNS trigger AS $fn$
DECLARE p uuid;
BEGIN
 SELECT id INTO p FROM workspace_app_row_policies WHERE workspace_owner_npub=COALESCE(NEW.workspace_owner_npub,OLD.workspace_owner_npub)
 AND app_npub=COALESCE(NEW.app_npub,OLD.app_npub) AND collection=COALESCE(NEW.collection,OLD.collection);
 IF p IS NOT NULL AND current_setting('app.rows_v1_policy',true) IS DISTINCT FROM p::text THEN
  RAISE EXCEPTION 'versioned_rows_required' USING ERRCODE='42501';
 END IF;
 IF TG_OP='UPDATE' AND (NEW.workspace_owner_npub,NEW.app_npub,NEW.collection,NEW.row_id,NEW.owner_npub)
 IS DISTINCT FROM (OLD.workspace_owner_npub,OLD.app_npub,OLD.collection,OLD.row_id,OLD.owner_npub) THEN
  RAISE EXCEPTION 'row_identity_immutable' USING ERRCODE='42501';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END
$fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS guard_versioned_app_rows ON workspace_app_rows;
CREATE TRIGGER guard_versioned_app_rows BEFORE INSERT OR UPDATE OR DELETE ON workspace_app_rows FOR EACH ROW EXECUTE FUNCTION guard_versioned_app_rows();
