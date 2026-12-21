-- Explicit opt-in migration, run by the deployment provisioner, never request DML.
CREATE SCHEMA IF NOT EXISTS nstack_app AUTHORIZATION nstack_app_owner;
SET ROLE nstack_app_owner;
CREATE TABLE IF NOT EXISTS nstack_app.registrations (
 workspace_id uuid NOT NULL, app_npub text NOT NULL, schema_name text NOT NULL UNIQUE,
 PRIMARY KEY(workspace_id,app_npub)
);
CREATE TABLE IF NOT EXISTS nstack_app.manifests (
 workspace_id uuid NOT NULL, app_npub text NOT NULL, version integer NOT NULL,
 checksum text NOT NULL, manifest jsonb NOT NULL, approved boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id,app_npub,version),
 FOREIGN KEY(workspace_id,app_npub) REFERENCES nstack_app.registrations
);
CREATE TABLE IF NOT EXISTS nstack_app.installation_approvals (
 workspace_id uuid NOT NULL,app_npub text NOT NULL,manifest_version integer NOT NULL,
 manifest_sha256 text NOT NULL,expected_version integer NOT NULL,expected_sha256 text,
 approved_by_actor_id uuid NOT NULL,request_sha256 text NOT NULL,approval_event jsonb,approved_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,app_npub,manifest_version),
 FOREIGN KEY(workspace_id,app_npub,manifest_version) REFERENCES nstack_app.manifests(workspace_id,app_npub,version)
);
ALTER TABLE nstack_app.installation_approvals ADD COLUMN IF NOT EXISTS approval_event jsonb;
CREATE TABLE IF NOT EXISTS nstack_app.bindings (
 workspace_id uuid NOT NULL, app_npub text NOT NULL, logical_table text NOT NULL,
 schema_name text NOT NULL, physical_table text NOT NULL,
 state text NOT NULL CHECK(state IN ('active','fenced')), generation bigint NOT NULL DEFAULT 1,
 migration_id uuid, profile text NOT NULL CHECK(profile IN ('MR','IH')),
 PRIMARY KEY(workspace_id,app_npub,logical_table), UNIQUE(schema_name,physical_table)
);
-- Additive: existing bindings keep global keys and are never reinterpreted.
ALTER TABLE nstack_app.bindings ADD COLUMN IF NOT EXISTS bumps_access boolean NOT NULL DEFAULT false;
ALTER TABLE nstack_app.bindings ADD COLUMN IF NOT EXISTS key_scope text NOT NULL DEFAULT 'global' CHECK(key_scope IN ('global','actor'));
ALTER TABLE nstack_app.bindings ADD COLUMN IF NOT EXISTS edit_session_required boolean NOT NULL DEFAULT false;
-- Release-only import ledger: one digest per imported key keeps provenance imports idempotent and non-overwriting.
CREATE TABLE IF NOT EXISTS nstack_app.imports (
 workspace_id uuid NOT NULL, app_npub text NOT NULL, logical_table text NOT NULL, row_key text NOT NULL,
 migration_id uuid NOT NULL, image_sha256 text NOT NULL, imported_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,app_npub,logical_table,row_key)
);
CREATE TABLE IF NOT EXISTS nstack_app.receipts (
 workspace_id uuid NOT NULL, app_npub text NOT NULL, actor_id uuid NOT NULL, client_mutation_id text NOT NULL,
 request_sha256 text NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,app_npub,actor_id,client_mutation_id)
);
CREATE TABLE IF NOT EXISTS nstack_app.cursors (
 token uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, app_npub text NOT NULL, actor_id uuid NOT NULL,
 state jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
-- Ephemeral bounded recovery projection, never an authoritative app row store.
CREATE TABLE IF NOT EXISTS nstack_app.snapshots (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),workspace_id uuid NOT NULL,app_npub text NOT NULL,actor_id uuid NOT NULL,
 rows jsonb NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '1 hour'
);
-- Hard database backstop only; the effective per-deployment ceiling is NSTACK_APP_DATA_SNAPSHOT_MAX_ROWS/_BYTES
-- (reviewed, validated in the service). jsonb text adds separators, so the byte backstop is twice the 8 MiB service maximum.
-- Idempotent: replaces the original inline 2000 row / 8 MiB check on existing installs, a no-op once current.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='nstack_app.snapshots'::regclass AND conname='snapshots_hard_bounds'
   AND pg_get_constraintdef(oid) LIKE '%10000%' AND pg_get_constraintdef(oid) LIKE '%16777216%') THEN
  ALTER TABLE nstack_app.snapshots DROP CONSTRAINT IF EXISTS snapshots_rows_check;
  ALTER TABLE nstack_app.snapshots DROP CONSTRAINT IF EXISTS snapshots_hard_bounds;
  ALTER TABLE nstack_app.snapshots ADD CONSTRAINT snapshots_hard_bounds CHECK(jsonb_array_length(rows)<=10000 AND octet_length(rows::text)<=16777216);
 END IF;
END $$;
CREATE OR REPLACE FUNCTION nstack_app.save_snapshot(w uuid,a text,actor uuid,r jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$ DECLARE result uuid; BEGIN
 DELETE FROM nstack_app.snapshots WHERE workspace_id=w AND app_npub=a AND actor_id=actor AND expires_at<=now();
 IF (SELECT count(*) FROM nstack_app.snapshots WHERE workspace_id=w AND app_npub=a AND actor_id=actor)>=16 THEN RAISE EXCEPTION 'app_data_snapshot_limit'; END IF;
 INSERT INTO nstack_app.snapshots(workspace_id,app_npub,actor_id,rows) VALUES(w,a,actor,r) RETURNING id INTO result;
 RETURN result;
END $$;
CREATE OR REPLACE FUNCTION nstack_app.guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,nstack_app AS $$
DECLARE b nstack_app.bindings; BEGIN
 -- current_user is the function owner only within the engine's SECURITY DEFINER function.
 -- No session flag, SET ROLE by the runtime, or caller-owned object can authorize a write.
 IF current_user <> 'nstack_app_owner' THEN RAISE EXCEPTION 'app_data_engine_required'; END IF;
 SELECT * INTO b FROM nstack_app.bindings WHERE schema_name=TG_TABLE_SCHEMA AND physical_table=TG_TABLE_NAME FOR SHARE;
 IF NOT FOUND OR b.state<>'active' THEN RAISE EXCEPTION 'app_data_binding_fenced'; END IF;
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'app_data_hard_delete_forbidden'; END IF;
 IF NEW.workspace_id<>b.workspace_id THEN RAISE EXCEPTION 'app_data_scope_mismatch'; END IF;
 IF TG_OP='UPDATE' THEN
   IF NEW.id<>OLD.id OR NEW.workspace_id<>OLD.workspace_id OR NEW.created_by_actor_id<>OLD.created_by_actor_id OR NEW.created_at<>OLD.created_at THEN RAISE EXCEPTION 'app_data_immutable_scope'; END IF;
   IF NEW.container_id IS DISTINCT FROM OLD.container_id THEN
     IF b.logical_table<>'routines' OR NEW.container_id IS NULL OR to_jsonb(NEW)->>'state' IS DISTINCT FROM 'paused'
        OR (SELECT (version,checksum) IN (
              (6,'687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c'),
              (7,'2ab2003e2a4ec6eca74598be63bf9f889925e124aa3c52f420fb3e6860a163f9'),
              (8,'7f490205ddfcfd5a486dda6809de9a965a705f5113cb68ea0e4beefcdaf8dc09'),
              (9,'3e9873ce354fb553d1c301665ec2d81e663a3fddb7ed1b9e2ef3022932b970b3')
            ) FROM nstack_app.manifests WHERE workspace_id=b.workspace_id AND app_npub=b.app_npub
            AND approved ORDER BY version DESC LIMIT 1) IS NOT TRUE
     THEN RAISE EXCEPTION 'app_data_immutable_scope'; END IF;
     UPDATE public.flightdeck_pg_record_clock SET access_revision=access_revision+1 WHERE workspace_id=b.workspace_id;
   END IF;
   IF b.profile='IH' THEN RAISE EXCEPTION 'app_data_immutable_history'; END IF;
   IF NEW.row_version<>OLD.row_version+1 THEN RAISE EXCEPTION 'app_data_bad_revision'; END IF;
 END IF;
 IF octet_length(to_jsonb(NEW)::text)>262144 THEN RAISE EXCEPTION 'app_data_row_too_large'; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION nstack_app.serialize(w uuid,a text,t text,r jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE c record; m jsonb; BEGIN
 SELECT manifest INTO m FROM nstack_app.manifests WHERE workspace_id=w AND app_npub=a AND approved ORDER BY version DESC LIMIT 1;
 FOR c IN SELECT key FROM jsonb_each(m->'tables'->t->'columns') WHERE value->>'type'='bigint' LOOP
  IF r ? c.key AND r->c.key<>'null'::jsonb THEN r:=jsonb_set(r,ARRAY[c.key],to_jsonb(r->>c.key)); END IF;
 END LOOP;
 RETURN r||jsonb_build_object('row_version',r->>'row_version');
END $$;
CREATE OR REPLACE FUNCTION nstack_app.capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE b nstack_app.bindings; r jsonb; p bigint; f text; acl jsonb; op text; k text; ck jsonb; BEGIN
 IF TG_OP='UPDATE' AND to_jsonb(NEW)=to_jsonb(OLD) THEN RETURN NEW; END IF;
 SELECT * INTO STRICT b FROM nstack_app.bindings WHERE schema_name=TG_TABLE_SCHEMA AND physical_table=TG_TABLE_NAME;
 r:=nstack_app.serialize(b.workspace_id,b.app_npub,b.logical_table,to_jsonb(NEW));
 PERFORM nstack_app.capture_revision(b.workspace_id,b.app_npub,b.logical_table,CASE WHEN TG_OP='UPDATE' THEN nstack_app.serialize(b.workspace_id,b.app_npub,b.logical_table,to_jsonb(OLD)) ELSE NULL END,r); f:='app:'||b.app_npub||':'||b.logical_table;
 -- Actor-keyed tables journal under '<actor uuid>/<id>' ('/' cannot occur in a key), so equal ids stay distinct.
 k:=CASE WHEN b.key_scope='actor' THEN NEW.created_by_actor_id::text||'/'||(r->>'id') ELSE r->>'id' END;
 ck:=CASE WHEN b.key_scope='actor' THEN jsonb_build_object('id',r->'id','actor_id',r->'created_by_actor_id') ELSE jsonb_build_object('id',r->'id') END;
 acl:=jsonb_build_object('policy_mode',TG_ARGV[0],'owner_actor_id',NEW.created_by_actor_id,'container_id',NEW.container_id);
 op:=CASE WHEN NEW.deleted_at IS NOT NULL THEN 'delete' ELSE 'upsert' END;
 INSERT INTO public.flightdeck_pg_record_clock(workspace_id) VALUES(b.workspace_id) ON CONFLICT DO NOTHING;
 UPDATE public.flightdeck_pg_record_clock SET position=position+1 WHERE workspace_id=b.workspace_id RETURNING position INTO p;
 IF b.bumps_access THEN UPDATE public.flightdeck_pg_record_clock SET access_revision=access_revision+1 WHERE workspace_id=b.workspace_id; END IF;
 INSERT INTO public.flightdeck_pg_record_journal(workspace_id,position,family,id,operation,row,app_npub,logical_table,canonical_key,acl_context)
 VALUES(b.workspace_id,p,f,k,op,r,b.app_npub,b.logical_table,ck,acl);
 IF op='delete' THEN DELETE FROM public.flightdeck_pg_record_current WHERE workspace_id=b.workspace_id AND family=f AND id=k;
 ELSE INSERT INTO public.flightdeck_pg_record_current(workspace_id,family,id,row,app_npub,logical_table,canonical_key,acl_context,position)
 VALUES(b.workspace_id,f,k,r,b.app_npub,b.logical_table,ck,acl,p)
 ON CONFLICT(workspace_id,family,id) DO UPDATE SET row=EXCLUDED.row,acl_context=EXCLUDED.acl_context,position=EXCLUDED.position; END IF;
 INSERT INTO public.flightdeck_pg_record_heads(workspace_id,family,id,operation,position,bytes,context)
 VALUES(b.workspace_id,f,k,op,p,octet_length(r::text),acl)
 ON CONFLICT(workspace_id,family,id) DO UPDATE SET operation=EXCLUDED.operation,position=EXCLUDED.position,bytes=EXCLUDED.bytes,context=EXCLUDED.context;
 RETURN NEW;
END $$;
-- Typed server data has already been validated and authorized in the same locked transaction.
-- Fixed, bound identifiers only; this function never accepts SQL or physical names.
CREATE OR REPLACE FUNCTION nstack_app.write_row(w uuid,a text,t text,k text,d jsonb,v bigint,actor uuid,container uuid,remove boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE b nstack_app.bindings; q text; r jsonb; names text; values_sql text; updates text; BEGIN
 SELECT * INTO STRICT b FROM nstack_app.bindings WHERE workspace_id=w AND app_npub=a AND logical_table=t FOR SHARE;
 IF b.state<>'active' THEN RAISE EXCEPTION 'app_data_binding_fenced'; END IF;
 q:=format('%I.%I',b.schema_name,b.physical_table);
 IF v=0 THEN
   SELECT string_agg(format('%I',key),',' ORDER BY key),string_agg(format('(jsonb_populate_record(NULL::%s,$1)).%I',q,key),',' ORDER BY key) INTO names,values_sql FROM jsonb_object_keys(d) key;
   EXECUTE format('INSERT INTO %s (%s) SELECT %s RETURNING to_jsonb(%I.*)',q,names,values_sql,b.physical_table) USING d INTO r;
 ELSE
   SELECT string_agg(format('%I=(jsonb_populate_record(NULL::%s,$1)).%I',key,q,key),',' ORDER BY key) INTO updates FROM jsonb_object_keys(d) key WHERE key NOT IN ('id','workspace_id','created_at','created_by_actor_id','container_id');
   EXECUTE format('UPDATE %s SET %s WHERE id::text=$2 AND workspace_id=$3 AND row_version=$4 AND deleted_at IS NULL AND (%L<>''actor'' OR created_by_actor_id=$5) RETURNING to_jsonb(%I.*)',q,updates,b.key_scope,b.physical_table) USING d,k,w,v,actor INTO r;
   IF r IS NULL THEN RAISE EXCEPTION 'app_data_cas_conflict'; END IF;
 END IF;
 RETURN nstack_app.serialize(w,a,t,r);
END $$;
CREATE OR REPLACE FUNCTION nstack_app.save_receipt(w uuid,a text,actor uuid,k text,h text,r jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$ INSERT INTO nstack_app.receipts(workspace_id,app_npub,actor_id,client_mutation_id,request_sha256,result) VALUES(w,a,actor,k,h,r) $$;
CREATE OR REPLACE FUNCTION nstack_app.save_cursor(w uuid,a text,actor uuid,s jsonb) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$ INSERT INTO nstack_app.cursors(workspace_id,app_npub,actor_id,state) VALUES(w,a,actor,s) RETURNING token $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA nstack_app FROM PUBLIC;
-- Platform-owned delivery receipts share this schema. Reinstall must neither
-- grant access to them nor attempt DCL as the restricted App Data owner.
DO $privileges$
DECLARE obj regclass;
BEGIN
 FOR obj IN SELECT oid::regclass FROM pg_class
   WHERE relnamespace='nstack_app'::regnamespace AND relowner=current_user::regrole
     AND relkind IN ('r','p','v','m','f')
 LOOP
   EXECUTE format('REVOKE ALL ON %s FROM PUBLIC',obj);
   EXECUTE format('GRANT SELECT ON %s TO nstack_app_runtime',obj);
 END LOOP;
END $privileges$;
GRANT USAGE ON SCHEMA nstack_app TO nstack_app_runtime;

GRANT EXECUTE ON FUNCTION nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean),nstack_app.save_receipt(uuid,text,uuid,text,text,jsonb),nstack_app.save_cursor(uuid,text,uuid,jsonb) TO nstack_app_runtime;
RESET ROLE;

GRANT EXECUTE ON FUNCTION nstack_app.lock_authority() TO nstack_app_owner,nstack_app_runtime;

GRANT EXECUTE ON FUNCTION nstack_app.serialize(uuid,text,text,jsonb) TO nstack_app_runtime;

GRANT EXECUTE ON FUNCTION nstack_app.save_snapshot(uuid,text,uuid,jsonb) TO nstack_app_runtime;
