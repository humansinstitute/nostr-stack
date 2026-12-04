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
