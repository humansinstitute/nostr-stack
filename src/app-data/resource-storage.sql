-- Private immutable objects bound to an exact app record and generic resource.
ALTER TABLE v4_storage_objects ADD COLUMN IF NOT EXISTS core_resource_bound boolean NOT NULL DEFAULT false;
ALTER TABLE v4_storage_objects ADD COLUMN IF NOT EXISTS pg_workspace_id uuid REFERENCES flightdeck_pg_workspaces(id);
CREATE TABLE IF NOT EXISTS nstack_app_resource_objects (
 workspace_id uuid NOT NULL,app_npub text NOT NULL,logical_table text NOT NULL,row_key text NOT NULL,
 resource_id uuid NOT NULL,object_id uuid PRIMARY KEY REFERENCES v4_storage_objects(id) ON DELETE RESTRICT,
 mutation_id uuid NOT NULL,request_sha256 text NOT NULL,expected_sha256 text NOT NULL,
 expected_size integer NOT NULL CHECK(expected_size BETWEEN 1 AND 8388608),
 created_by_actor_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(workspace_id,app_npub,resource_id) REFERENCES nstack_app_resources(workspace_id,app_npub,id),
 UNIQUE(workspace_id,app_npub,created_by_actor_id,mutation_id)
);

-- Additive migration: historical resource objects keep their exact global key.
ALTER TABLE nstack_app_resource_objects ALTER COLUMN resource_id DROP NOT NULL;
ALTER TABLE nstack_app_resource_objects ADD COLUMN IF NOT EXISTS owner_actor_id uuid;
ALTER TABLE nstack_app_resource_objects ADD COLUMN IF NOT EXISTS canonical_key jsonb;
UPDATE nstack_app_resource_objects SET canonical_key=jsonb_build_object('id',row_key) WHERE canonical_key IS NULL;
ALTER TABLE nstack_app_resource_objects ALTER COLUMN canonical_key SET NOT NULL;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='nstack_app_resource_objects'::regclass AND conname='core_object_private_binding') THEN
  ALTER TABLE nstack_app_resource_objects ADD CONSTRAINT core_object_private_binding CHECK (
   (owner_actor_id IS NOT NULL AND owner_actor_id=created_by_actor_id AND resource_id IS NULL)
   OR (owner_actor_id IS NULL AND resource_id IS NOT NULL));
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS nstack_app_object_publications (
 workspace_id uuid NOT NULL, app_npub text NOT NULL, logical_table text NOT NULL, row_key text NOT NULL,
 canonical_key jsonb NOT NULL, resource_id uuid NOT NULL,
 object_id uuid NOT NULL REFERENCES nstack_app_resource_objects(object_id) ON DELETE RESTRICT,
 published_by_actor_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,app_npub,logical_table,canonical_key,object_id),
 FOREIGN KEY(workspace_id,app_npub,resource_id) REFERENCES nstack_app_resources(workspace_id,app_npub,id)
);

-- Only verified multipart objects may exceed the original bound.
ALTER TABLE nstack_app_resource_objects ADD COLUMN IF NOT EXISTS multipart boolean NOT NULL DEFAULT false;
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='nstack_app_resource_objects'::regclass AND conname='resource_object_size_v2') THEN
  ALTER TABLE nstack_app_resource_objects DROP CONSTRAINT IF EXISTS nstack_app_resource_objects_expected_size_check;
  ALTER TABLE nstack_app_resource_objects ALTER COLUMN expected_size TYPE bigint;
  ALTER TABLE nstack_app_resource_objects ADD CONSTRAINT resource_object_size_v2
   CHECK(expected_size BETWEEN 1 AND CASE WHEN multipart THEN 5368709120 ELSE 8388608 END);
 END IF;
END $$;
