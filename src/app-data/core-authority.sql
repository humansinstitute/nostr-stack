-- Generic, app-scoped resource authority. Resource IDs carry no application type.
CREATE TABLE IF NOT EXISTS nstack_app_resources (
 workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 app_npub text NOT NULL,
 id uuid NOT NULL,
 owner_actor_id uuid NOT NULL,
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
 last_change_hash text,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,app_npub,id),
 FOREIGN KEY(workspace_id,owner_actor_id) REFERENCES flightdeck_pg_workspace_memberships(workspace_id,actor_id)
);
-- Existing flat resources keep null parents and no inherited permissions.
ALTER TABLE nstack_app_resources ADD COLUMN IF NOT EXISTS parent_resource_id uuid;
ALTER TABLE nstack_app_resources ADD COLUMN IF NOT EXISTS inherit_permissions text[] NOT NULL DEFAULT '{}';
-- Opt-in parent flag: lets members with read access create strictly private (inherit_permissions='{}') self-owned children without parent management.
ALTER TABLE nstack_app_resources ADD COLUMN IF NOT EXISTS allow_member_private_children boolean NOT NULL DEFAULT false;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='nstack_app_resources'::regclass AND conname='core_resource_parent') THEN
  ALTER TABLE nstack_app_resources ADD CONSTRAINT core_resource_parent FOREIGN KEY(workspace_id,app_npub,parent_resource_id)
   REFERENCES nstack_app_resources(workspace_id,app_npub,id);
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='nstack_app_resources'::regclass AND conname='core_resource_inheritance') THEN
  ALTER TABLE nstack_app_resources ADD CONSTRAINT core_resource_inheritance CHECK(
   parent_resource_id IS DISTINCT FROM id
   AND inherit_permissions <@ ARRAY['read','write','manage']::text[] AND cardinality(inherit_permissions)<=3
   AND (parent_resource_id IS NOT NULL OR cardinality(inherit_permissions)=0));
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS nstack_app_resources_parent ON nstack_app_resources(workspace_id,app_npub,parent_resource_id);
CREATE TABLE IF NOT EXISTS nstack_app_resource_grants (
 workspace_id uuid NOT NULL,
 app_npub text NOT NULL,
 resource_id uuid NOT NULL,
 principal_type text NOT NULL CHECK(principal_type IN ('actor','group')),
 principal_id uuid NOT NULL,
 actor_id uuid,
 group_id uuid,
 can_read boolean NOT NULL,
 can_write boolean NOT NULL,
 can_manage boolean NOT NULL,
 PRIMARY KEY(workspace_id,app_npub,resource_id,principal_type,principal_id),
 FOREIGN KEY(workspace_id,app_npub,resource_id) REFERENCES nstack_app_resources(workspace_id,app_npub,id) ON DELETE CASCADE,
 FOREIGN KEY(workspace_id,actor_id) REFERENCES flightdeck_pg_workspace_memberships(workspace_id,actor_id) ON DELETE CASCADE,
 FOREIGN KEY(workspace_id,group_id) REFERENCES flightdeck_pg_groups(workspace_id,id) ON DELETE CASCADE,
 CHECK((principal_type='actor' AND actor_id=principal_id AND actor_id IS NOT NULL AND group_id IS NULL)
   OR (principal_type='group' AND group_id=principal_id AND group_id IS NOT NULL AND actor_id IS NULL)),
 CHECK(can_read OR can_write OR can_manage)
);
-- Additive explicit workspace audience. Existing actor/group grants are unchanged;
-- no grant is inserted and no workspace membership is created by this migration.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='nstack_app_resource_grants'::regclass AND conname='core_resource_principal_types') THEN
  ALTER TABLE nstack_app_resource_grants DROP CONSTRAINT nstack_app_resource_grants_principal_type_check;
  ALTER TABLE nstack_app_resource_grants DROP CONSTRAINT nstack_app_resource_grants_check;
  ALTER TABLE nstack_app_resource_grants ADD CONSTRAINT core_resource_principal_types CHECK(principal_type IN ('actor','group','workspace'));
  ALTER TABLE nstack_app_resource_grants ADD CONSTRAINT core_resource_principal_scope CHECK(
   (principal_type='actor' AND actor_id=principal_id AND actor_id IS NOT NULL AND group_id IS NULL)
   OR (principal_type='group' AND group_id=principal_id AND group_id IS NOT NULL AND actor_id IS NULL)
   OR (principal_type='workspace' AND principal_id=workspace_id AND actor_id IS NULL AND group_id IS NULL));
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS nstack_app_resource_grants_principal
 ON nstack_app_resource_grants(workspace_id,app_npub,principal_type,principal_id,resource_id);
-- Authority changes invalidate the same sync cursor access generation as app rows.
-- Resource/grant mutations below bump explicitly in their transaction. Membership
-- and direct group membership changes may also be written by other core APIs.
CREATE OR REPLACE FUNCTION nstack_app_core_membership_access_changed() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE workspace uuid;
BEGIN
 workspace:=CASE WHEN TG_OP='DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END;
 INSERT INTO public.flightdeck_pg_record_clock(workspace_id) VALUES(workspace) ON CONFLICT DO NOTHING;
 UPDATE public.flightdeck_pg_record_clock SET access_revision=access_revision+1 WHERE workspace_id=workspace;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
DROP TRIGGER IF EXISTS nstack_app_core_membership_access ON flightdeck_pg_workspace_memberships;
CREATE TRIGGER nstack_app_core_membership_access AFTER INSERT OR UPDATE OR DELETE ON flightdeck_pg_workspace_memberships
 FOR EACH ROW EXECUTE FUNCTION nstack_app_core_membership_access_changed();
DROP TRIGGER IF EXISTS nstack_app_core_group_access ON flightdeck_pg_group_memberships;
CREATE TRIGGER nstack_app_core_group_access AFTER INSERT OR UPDATE OR DELETE ON flightdeck_pg_group_memberships
 FOR EACH ROW EXECUTE FUNCTION nstack_app_core_membership_access_changed();

-- Preserve existing rows; serialize new admissions and count all retained resources.
CREATE OR REPLACE FUNCTION nstack_app_core_resource_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $admission$
DECLARE total integer; own integer; BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.workspace_id::text||':'||NEW.app_npub,5));
 SELECT count(*),count(*) FILTER(WHERE owner_actor_id=NEW.owner_actor_id) INTO total,own
  FROM public.nstack_app_resources WHERE workspace_id=NEW.workspace_id AND app_npub=NEW.app_npub;
 IF total>=1000 THEN RAISE EXCEPTION 'resource_limit'; END IF;
 IF own>=100 AND NOT EXISTS(SELECT 1 FROM public.flightdeck_pg_workspaces w JOIN public.flightdeck_pg_actors actor ON actor.npub=w.workspace_owner_npub
  WHERE w.id=NEW.workspace_id AND actor.id=NEW.owner_actor_id) THEN RAISE EXCEPTION 'resource_actor_limit'; END IF;
 RETURN NEW;
END
$admission$;
DROP TRIGGER IF EXISTS core_resource_admission ON nstack_app_resources;
CREATE TRIGGER core_resource_admission BEFORE INSERT ON nstack_app_resources FOR EACH ROW EXECUTE FUNCTION nstack_app_core_resource_admission();
ALTER TABLE nstack_app_resources ENABLE ALWAYS TRIGGER core_resource_admission;
