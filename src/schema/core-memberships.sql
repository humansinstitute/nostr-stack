-- App-neutral workspace membership/group authority. Revisions cover all writers
-- of these shared tables, not only the HTTP batch API.
CREATE TABLE IF NOT EXISTS nstack_core_authority_revisions (
 workspace_id uuid PRIMARY KEY REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0)
);
CREATE TABLE IF NOT EXISTS nstack_core_authority_receipts (
 workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 actor_id uuid NOT NULL REFERENCES flightdeck_pg_actors(id),
 client_mutation_id uuid NOT NULL,
 request_sha256 text NOT NULL CHECK(request_sha256 ~ '^[a-f0-9]{64}$'),
 result jsonb NOT NULL CHECK(octet_length(result::text)<=65536),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,actor_id,client_mutation_id)
);
CREATE OR REPLACE FUNCTION nstack_core_authority_revision_changed() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE workspace uuid;
BEGIN
 workspace:=CASE WHEN TG_OP='DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END;
 INSERT INTO public.nstack_core_authority_revisions(workspace_id,revision) VALUES(workspace,1)
  ON CONFLICT(workspace_id) DO UPDATE SET revision=nstack_core_authority_revisions.revision+1;
 IF TG_OP='UPDATE' AND OLD.workspace_id<>NEW.workspace_id THEN
  INSERT INTO public.nstack_core_authority_revisions(workspace_id,revision) VALUES(OLD.workspace_id,1)
   ON CONFLICT(workspace_id) DO UPDATE SET revision=nstack_core_authority_revisions.revision+1;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
DROP TRIGGER IF EXISTS core_authority_revision ON flightdeck_pg_workspace_memberships;
CREATE TRIGGER core_authority_revision AFTER INSERT OR UPDATE OR DELETE ON flightdeck_pg_workspace_memberships
 FOR EACH ROW EXECUTE FUNCTION nstack_core_authority_revision_changed();
DROP TRIGGER IF EXISTS core_authority_revision ON flightdeck_pg_groups;
CREATE TRIGGER core_authority_revision AFTER INSERT OR UPDATE OR DELETE ON flightdeck_pg_groups
 FOR EACH ROW EXECUTE FUNCTION nstack_core_authority_revision_changed();
DROP TRIGGER IF EXISTS core_authority_revision ON flightdeck_pg_group_memberships;
CREATE TRIGGER core_authority_revision AFTER INSERT OR UPDATE OR DELETE ON flightdeck_pg_group_memberships
 FOR EACH ROW EXECUTE FUNCTION nstack_core_authority_revision_changed();
DROP TRIGGER IF EXISTS core_authority_revision ON flightdeck_pg_group_edges;
CREATE TRIGGER core_authority_revision AFTER INSERT OR UPDATE OR DELETE ON flightdeck_pg_group_edges
 FOR EACH ROW EXECUTE FUNCTION nstack_core_authority_revision_changed();
