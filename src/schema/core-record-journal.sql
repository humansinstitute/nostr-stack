-- Reusable app record journal. Historical physical names are retained for
-- compatibility; core installs register no application families or domain triggers.
CREATE TABLE IF NOT EXISTS flightdeck_pg_record_clock (
 workspace_id uuid PRIMARY KEY REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 position bigint NOT NULL DEFAULT 0,epoch uuid NOT NULL DEFAULT gen_random_uuid(),
 access_revision bigint NOT NULL DEFAULT 0,journal_floor bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS flightdeck_pg_record_current (
 workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 family text NOT NULL,id text NOT NULL,row jsonb NOT NULL,
 bytes integer GENERATED ALWAYS AS (octet_length(row::text)) STORED,
 app_npub text,logical_table text,canonical_key jsonb,acl_context jsonb,position bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(workspace_id,family,id)
);
CREATE INDEX IF NOT EXISTS core_record_current_app ON flightdeck_pg_record_current(workspace_id,app_npub,logical_table,id);
CREATE TABLE IF NOT EXISTS flightdeck_pg_record_journal (
 workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 position bigint NOT NULL,family text NOT NULL,id text NOT NULL,
 operation text NOT NULL CHECK(operation IN ('upsert','delete')),row jsonb NOT NULL,
 bytes integer GENERATED ALWAYS AS (octet_length(row::text)) STORED,
 app_npub text,logical_table text,canonical_key jsonb,acl_context jsonb,
 PRIMARY KEY(workspace_id,position)
);
CREATE INDEX IF NOT EXISTS core_record_journal_app ON flightdeck_pg_record_journal(workspace_id,app_npub,position);
CREATE TABLE IF NOT EXISTS flightdeck_pg_record_heads (
 workspace_id uuid NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 family text NOT NULL,id text NOT NULL,operation text NOT NULL CHECK(operation IN ('upsert','delete')),
 position bigint NOT NULL,bytes integer NOT NULL,context jsonb NOT NULL,
 PRIMARY KEY(workspace_id,family,id)
);
