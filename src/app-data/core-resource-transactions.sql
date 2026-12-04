-- Resource hierarchy/mutations share one exact-intent receipt with app row writes.
-- The control-plane service is the only writer; app runtime/provisioner roles gain
-- no public-resource DML and clients supply no SQL or physical identifiers.
CREATE TABLE IF NOT EXISTS nstack_app_resource_transactions (
 workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 app_npub text NOT NULL,
 actor_id uuid NOT NULL REFERENCES flightdeck_pg_actors(id),
 client_mutation_id uuid NOT NULL,
 request_sha256 text NOT NULL CHECK(request_sha256 ~ '^[a-f0-9]{64}$'),
 result jsonb NOT NULL CHECK(octet_length(result::text)<=8388608),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,app_npub,actor_id,client_mutation_id)
);
