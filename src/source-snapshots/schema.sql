-- Explicit isolated installation only. Not part of ensure-runtime-schema.
CREATE SCHEMA IF NOT EXISTS nstack_source;
REVOKE ALL ON SCHEMA nstack_source FROM PUBLIC;
CREATE TABLE IF NOT EXISTS nstack_source.installations (
 provider_id text NOT NULL,
 provider_version integer NOT NULL CHECK(provider_version>0),
 UNIQUE(provider_id,provider_version),
 checksum text PRIMARY KEY CHECK (checksum ~ '^[a-f0-9]{64}$'),
 descriptor jsonb NOT NULL,
 epoch uuid NOT NULL DEFAULT gen_random_uuid(),
 baseline text NOT NULL CHECK (baseline = 'retained_at_install'),
 installed_at timestamptz NOT NULL DEFAULT now(),
 installed_by text NOT NULL DEFAULT current_user
);
CREATE TABLE IF NOT EXISTS nstack_source.invalidations (
 checksum text NOT NULL REFERENCES nstack_source.installations(checksum),
 workspace_id uuid NOT NULL,
 parent_id uuid NOT NULL,
 PRIMARY KEY(checksum,workspace_id,parent_id)
);
REVOKE ALL ON ALL TABLES IN SCHEMA nstack_source FROM PUBLIC;

-- One installation-owned implementation for every approved parent/child source.
-- No dynamic SQL, bodies, counters, journals, resets or source writes.
CREATE OR REPLACE FUNCTION nstack_source.invalidate_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE prior jsonb; next_row jsonb;
BEGIN
 prior := to_jsonb(OLD);
 IF TG_OP = 'UPDATE' THEN
  next_row := to_jsonb(NEW);
  IF prior->>TG_ARGV[1] IS NOT DISTINCT FROM next_row->>TG_ARGV[1]
    AND prior->>TG_ARGV[2] IS NOT DISTINCT FROM next_row->>TG_ARGV[2]
    AND prior->>TG_ARGV[3] IS NOT DISTINCT FROM next_row->>TG_ARGV[3] THEN
   RETURN NEW;
  END IF;
 END IF;
 INSERT INTO nstack_source.invalidations(checksum,workspace_id,parent_id)
 VALUES(TG_ARGV[0],(prior->>TG_ARGV[1])::uuid,(prior->>TG_ARGV[2])::uuid)
 ON CONFLICT DO NOTHING;
 IF TG_OP = 'UPDATE' THEN
  INSERT INTO nstack_source.invalidations(checksum,workspace_id,parent_id)
  VALUES(TG_ARGV[0],(next_row->>TG_ARGV[1])::uuid,(next_row->>TG_ARGV[2])::uuid)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
 END IF;
 RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION nstack_source.invalidate_retention() FROM PUBLIC;

-- TRUNCATE bypasses row DELETE triggers, so deny it while an installation exists.
CREATE OR REPLACE FUNCTION nstack_source.deny_truncate() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'source_retention_truncate_forbidden'; END $$;
REVOKE ALL ON FUNCTION nstack_source.deny_truncate() FROM PUBLIC;
