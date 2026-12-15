CREATE TABLE IF NOT EXISTS nstack_resource_uploads (
 object_id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id),
 app_npub text NOT NULL, actor_id uuid NOT NULL, mutation_id uuid NOT NULL, request_hash text NOT NULL,
 binding_hash text NOT NULL, storage_path text UNIQUE NOT NULL, upload_id text,
 file_name text NOT NULL, content_type text NOT NULL,
 size_bytes bigint CHECK(size_bytes BETWEEN 1 AND 5368709120), sha256_hex text,
 reserved bigint NOT NULL CHECK(reserved BETWEEN 0 AND 5368709120),
 state text NOT NULL DEFAULT 'uploading' CHECK(state IN ('uploading','verifying','completed','failed','expired','aborted')),
 expires_at timestamptz NOT NULL, completed_at timestamptz, cleanup_at timestamptz,
 UNIQUE(workspace_id,app_npub,actor_id,mutation_id)
);
CREATE INDEX IF NOT EXISTS resource_upload_expiry ON nstack_resource_uploads(expires_at) WHERE state IN ('uploading','verifying');
CREATE TABLE IF NOT EXISTS nstack_resource_parts (
 object_id uuid NOT NULL REFERENCES nstack_resource_uploads ON DELETE CASCADE,
 part_number integer NOT NULL CHECK(part_number BETWEEN 1 AND 640),
 size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 8388608),
 sha256_hex text NOT NULL, PRIMARY KEY(object_id,part_number)
);
-- Network requests run after admission commits. A worker may only finish its own lease.
ALTER TABLE nstack_resource_uploads ADD COLUMN IF NOT EXISTS lease_id uuid;
ALTER TABLE nstack_resource_uploads ADD COLUMN IF NOT EXISTS lease_until timestamptz;
CREATE INDEX IF NOT EXISTS resource_upload_cleanup ON nstack_resource_uploads(cleanup_at) WHERE cleanup_at IS NOT NULL;
-- Private execution preparation. Legacy uploads leave all three fields null.
ALTER TABLE nstack_resource_uploads ADD COLUMN IF NOT EXISTS prepared_id uuid;
ALTER TABLE nstack_resource_uploads ADD COLUMN IF NOT EXISTS prepared_version text;
ALTER TABLE nstack_resource_uploads ADD COLUMN IF NOT EXISTS prepared_etag text;
