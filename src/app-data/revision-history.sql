-- Generic immutable revision persistence. Application fields remain in each row's
-- app-owned manifest; no domain schema or client-provided SQL is installed here.
SET ROLE nstack_app_owner;
CREATE TABLE IF NOT EXISTS nstack_app.row_revisions (
 workspace_id uuid NOT NULL,
 app_npub text NOT NULL,
 logical_table text NOT NULL,
 canonical_key text NOT NULL,
 row_version bigint NOT NULL CHECK(row_version>0),
 manifest_version integer NOT NULL CHECK(manifest_version>0),
 capture_kind text NOT NULL CHECK(capture_kind IN ('mutation','baseline')),
 actor_id uuid NOT NULL,
 saved_at timestamptz NOT NULL DEFAULT now(),
 row jsonb NOT NULL CHECK(jsonb_typeof(row)='object' AND octet_length(row::text)<=262144),
 PRIMARY KEY(workspace_id,app_npub,logical_table,canonical_key,row_version)
);
CREATE OR REPLACE FUNCTION nstack_app.revision_history_immutable() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,nstack_app AS $$ BEGIN
 RAISE EXCEPTION 'app_data_immutable_revision_history';
END $$;
DROP TRIGGER IF EXISTS app_data_revision_history_immutable ON nstack_app.row_revisions;
CREATE TRIGGER app_data_revision_history_immutable BEFORE UPDATE OR DELETE ON nstack_app.row_revisions
 FOR EACH ROW EXECUTE FUNCTION nstack_app.revision_history_immutable();
ALTER TABLE nstack_app.row_revisions ENABLE ALWAYS TRIGGER app_data_revision_history_immutable;

-- Only the trusted capture trigger calls this function; the runtime has no EXECUTE
-- or INSERT privilege. It shares the admitted row transaction, so capture failure
-- rolls back the row, journal, receipt and the other rows of an atomic batch.
CREATE OR REPLACE FUNCTION nstack_app.capture_revision(w uuid,a text,t text,previous_row jsonb,current_row jsonb)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE b nstack_app.bindings; manifest jsonb; manifest_version integer; canonical text; actor uuid;
BEGIN
 SELECT m.manifest,m.version INTO manifest,manifest_version FROM nstack_app.manifests m
 WHERE m.workspace_id=w AND m.app_npub=a AND m.approved ORDER BY m.version DESC LIMIT 1;
 IF manifest->'tables'->t->>'revision_history' IS DISTINCT FROM 'true' THEN RETURN; END IF;
 SELECT * INTO STRICT b FROM nstack_app.bindings WHERE workspace_id=w AND app_npub=a AND logical_table=t;
 IF b.profile<>'MR' OR b.state<>'active' THEN RAISE EXCEPTION 'app_data_history_binding_invalid'; END IF;
 IF current_row->>'workspace_id' IS DISTINCT FROM w::text OR current_row->>'id' IS NULL THEN RAISE EXCEPTION 'app_data_history_scope_mismatch'; END IF;
 canonical:=CASE WHEN b.key_scope='actor' THEN (current_row->>'created_by_actor_id')||'/'||(current_row->>'id') ELSE current_row->>'id' END;
 actor:=COALESCE(current_row->>'updated_by_actor_id',current_row->>'created_by_actor_id')::uuid;
 IF previous_row IS NOT NULL THEN
  IF previous_row->>'id' IS DISTINCT FROM current_row->>'id'
    OR previous_row->>'workspace_id' IS DISTINCT FROM current_row->>'workspace_id'
    OR previous_row->>'created_by_actor_id' IS DISTINCT FROM current_row->>'created_by_actor_id'
    OR (previous_row->>'row_version')::bigint+1<>(current_row->>'row_version')::bigint
  THEN RAISE EXCEPTION 'app_data_history_revision_mismatch'; END IF;
  -- Enabling history on an existing table begins with an explicit baseline. It
  -- does not invent older history or rewrite an already captured prior image.
  INSERT INTO nstack_app.row_revisions(workspace_id,app_npub,logical_table,canonical_key,row_version,manifest_version,capture_kind,actor_id,row)
   VALUES(w,a,t,canonical,(previous_row->>'row_version')::bigint,manifest_version,'baseline',
    COALESCE(previous_row->>'updated_by_actor_id',previous_row->>'created_by_actor_id')::uuid,previous_row)
   ON CONFLICT DO NOTHING;
 END IF;
 INSERT INTO nstack_app.row_revisions(workspace_id,app_npub,logical_table,canonical_key,row_version,manifest_version,capture_kind,actor_id,row)
  VALUES(w,a,t,canonical,(current_row->>'row_version')::bigint,manifest_version,'mutation',actor,current_row);
END $$;
REVOKE ALL ON nstack_app.row_revisions FROM PUBLIC,nstack_app_runtime;
GRANT SELECT ON nstack_app.row_revisions TO nstack_app_runtime;
REVOKE ALL ON FUNCTION nstack_app.capture_revision(uuid,text,text,jsonb,jsonb),nstack_app.revision_history_immutable() FROM PUBLIC,nstack_app_runtime;
RESET ROLE;
