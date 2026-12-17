-- Bounded generic edit sessions. Tokens/receipts are private to definer functions.
SET ROLE nstack_app_owner;
CREATE TABLE IF NOT EXISTS nstack_app.edit_sessions (
 workspace_id uuid NOT NULL, app_npub text NOT NULL, logical_table text NOT NULL, row_key text NOT NULL,
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid NOT NULL, editor_session_id text NOT NULL,
 lease_token text NOT NULL, mode text NOT NULL CHECK(mode IN ('exclusive','concurrent')),
 expires_at timestamptz NOT NULL, released boolean NOT NULL DEFAULT false,
 FOREIGN KEY(workspace_id,app_npub,logical_table) REFERENCES nstack_app.bindings
);
CREATE INDEX IF NOT EXISTS edit_sessions_target ON nstack_app.edit_sessions(workspace_id,app_npub,logical_table,row_key,expires_at);
CREATE TABLE IF NOT EXISTS nstack_app.edit_session_receipts (
 workspace_id uuid NOT NULL,app_npub text NOT NULL,actor_id uuid NOT NULL,client_mutation_id text NOT NULL,
 request jsonb NOT NULL,result jsonb NOT NULL,
 PRIMARY KEY(workspace_id,app_npub,actor_id,client_mutation_id)
);
CREATE OR REPLACE FUNCTION nstack_app.assert_edit_session(w uuid,a text,t text,k text,actor uuid,proof jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$ BEGIN
 PERFORM nstack_app.lock_authority();
 PERFORM pg_advisory_xact_lock(hashtextextended(w::text||':'||a,5));
 IF proof IS NULL OR NOT EXISTS(SELECT 1 FROM nstack_app.edit_sessions e WHERE e.workspace_id=w AND e.app_npub=a
  AND e.logical_table=t AND e.row_key=k AND e.id::text=proof->>'lease_id' AND e.actor_id=actor
  AND e.editor_session_id=proof->>'editor_session_id' AND e.lease_token=proof->>'lease_token'
  AND NOT e.released AND e.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'edit_session_invalid'; END IF;
END $$;
CREATE OR REPLACE FUNCTION nstack_app.edit_session_command(w uuid,a text,t text,k text,actor uuid,op text,input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE e nstack_app.edit_sessions; prior nstack_app.edit_session_receipts; result jsonb; active_count int; ttl int; BEGIN
 PERFORM nstack_app.lock_authority();
 PERFORM pg_advisory_xact_lock(hashtextextended(w::text||':'||a,5));
 IF NOT EXISTS(SELECT 1 FROM nstack_app.bindings WHERE workspace_id=w AND app_npub=a AND logical_table=t AND state='active' AND key_scope='global' AND profile='MR') THEN RAISE EXCEPTION 'edit_session_invalid'; END IF;
 IF op='inspect' THEN
  RETURN jsonb_build_object('sessions',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',s.id,'holder_actor_npub',p.npub,
   'editor_session_id',s.editor_session_id,'expires_at',s.expires_at,'mode',s.mode) ORDER BY s.id)
   FROM nstack_app.edit_sessions s JOIN public.flightdeck_pg_actors p ON p.id=s.actor_id WHERE s.workspace_id=w AND s.app_npub=a AND s.logical_table=t AND s.row_key=k AND NOT s.released AND s.expires_at>clock_timestamp()),'[]'::jsonb),'modes',jsonb_build_array('exclusive','concurrent'));
 END IF;
 SELECT * INTO prior FROM nstack_app.edit_session_receipts WHERE workspace_id=w AND app_npub=a AND actor_id=actor AND client_mutation_id=input->>'client_mutation_id';
 IF FOUND THEN
  IF prior.request<>jsonb_build_array(t,k,op,input) THEN RAISE EXCEPTION 'mutation_id_reused'; END IF;
  IF op IN ('acquire','renew') AND NOT EXISTS(SELECT 1 FROM nstack_app.edit_sessions s
   WHERE s.workspace_id=w AND s.app_npub=a AND s.logical_table=t AND s.row_key=k AND s.actor_id=actor
    AND s.id::text=prior.result->'session'->>'id' AND s.lease_token=prior.result->'session'->>'lease_token'
    AND NOT s.released AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'edit_session_invalid'; END IF;
  RETURN prior.result;
 END IF;
 ttl:=COALESCE((input->>'ttl_seconds')::int,120);
 IF ttl<1 OR ttl>300 THEN RAISE EXCEPTION 'bad_edit_session'; END IF;
 IF op='acquire' THEN
  IF input->>'mode' NOT IN ('exclusive','concurrent') OR length(input->>'editor_session_id') NOT BETWEEN 1 AND 128 THEN RAISE EXCEPTION 'bad_edit_session'; END IF;
  SELECT count(*) INTO active_count FROM nstack_app.edit_sessions WHERE workspace_id=w AND app_npub=a AND logical_table=t AND row_key=k AND NOT released AND expires_at>clock_timestamp();
  IF input ? 'expected_lease_id' THEN
   SELECT * INTO e FROM nstack_app.edit_sessions WHERE workspace_id=w AND app_npub=a AND logical_table=t AND row_key=k AND NOT released AND expires_at>clock_timestamp() AND mode='exclusive' AND id::text=input->>'expected_lease_id';
   IF NOT FOUND OR active_count<>1 THEN RAISE EXCEPTION 'edit_session_invalid'; END IF;
   UPDATE nstack_app.edit_sessions SET released=true WHERE id=e.id;
  ELSIF active_count>0 AND (input->>'mode'='exclusive' OR EXISTS(SELECT 1 FROM nstack_app.edit_sessions WHERE workspace_id=w AND app_npub=a AND logical_table=t AND row_key=k AND NOT released AND expires_at>clock_timestamp() AND mode='exclusive')) THEN
   RETURN jsonb_build_object('code','edit_session_held','sessions',nstack_app.edit_session_command(w,a,t,k,actor,'inspect','{}')->'sessions');
  END IF;
  IF active_count>=32 THEN RAISE EXCEPTION 'edit_session_limit'; END IF;
  INSERT INTO nstack_app.edit_sessions(workspace_id,app_npub,logical_table,row_key,actor_id,editor_session_id,lease_token,mode,expires_at)
   VALUES(w,a,t,k,actor,input->>'editor_session_id',gen_random_uuid()::text||gen_random_uuid()::text,input->>'mode',clock_timestamp()+make_interval(secs=>ttl)) RETURNING * INTO e;
 ELSIF op IN ('renew','release') THEN
  SELECT * INTO e FROM nstack_app.edit_sessions WHERE workspace_id=w AND app_npub=a AND logical_table=t AND row_key=k
   AND id::text=input->>'lease_id' AND actor_id=actor AND lease_token=input->>'lease_token' AND NOT released AND expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'edit_session_invalid'; END IF;
  UPDATE nstack_app.edit_sessions SET released=(op='release'),expires_at=CASE WHEN op='renew' THEN clock_timestamp()+make_interval(secs=>ttl) ELSE expires_at END WHERE id=e.id RETURNING * INTO e;
 ELSE RAISE EXCEPTION 'bad_edit_session'; END IF;
 result:=CASE WHEN op='release' THEN jsonb_build_object('released',true) ELSE jsonb_build_object('session',jsonb_build_object('id',e.id,'lease_token',e.lease_token,'editor_session_id',e.editor_session_id,'holder_actor_npub',(SELECT npub FROM public.flightdeck_pg_actors WHERE id=actor),'expires_at',e.expires_at,'mode',e.mode)) END;
 INSERT INTO nstack_app.edit_session_receipts VALUES(w,a,actor,input->>'client_mutation_id',jsonb_build_array(t,k,op,input),result);
 RETURN result;
END $$;
CREATE OR REPLACE FUNCTION nstack_app.write_row(w uuid,a text,t text,k text,d jsonb,v bigint,actor uuid,container uuid,remove boolean,proof jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
DECLARE b nstack_app.bindings; q text; r jsonb; names text; values_sql text; updates text; BEGIN
 PERFORM nstack_app.lock_authority();
 PERFORM pg_advisory_xact_lock(hashtextextended(w::text||':'||a,5));
 SELECT * INTO STRICT b FROM nstack_app.bindings WHERE workspace_id=w AND app_npub=a AND logical_table=t FOR SHARE;
 IF b.state<>'active' THEN RAISE EXCEPTION 'app_data_binding_fenced'; END IF;
 IF b.edit_session_required AND v>0 THEN PERFORM nstack_app.assert_edit_session(w,a,t,k,actor,proof); END IF;
 PERFORM nstack_app.assert_manage_mutation(w,a,t,k,actor,remove OR d->>'deleted_at' IS NOT NULL,CASE WHEN v=0 THEN d ELSE NULL::jsonb END);
 q:=format('%I.%I',b.schema_name,b.physical_table);
 IF v=0 THEN
   IF EXISTS(SELECT 1 FROM nstack_app.manifests m CROSS JOIN LATERAL jsonb_array_elements(m.manifest->'tables'->t->'foreign_keys') fk
    WHERE m.workspace_id=w AND m.app_npub=a AND m.approved AND m.version=(SELECT max(version) FROM nstack_app.manifests WHERE workspace_id=w AND app_npub=a AND approved) AND fk->>'same_creator'='true')
    AND d->>'created_by_actor_id' IS DISTINCT FROM actor::text THEN RAISE EXCEPTION 'app_data_creator_mismatch'; END IF;
   SELECT string_agg(format('%I',key),',' ORDER BY key),string_agg(format('(jsonb_populate_record(NULL::%s,$1)).%I',q,key),',' ORDER BY key) INTO names,values_sql FROM jsonb_object_keys(d) key;
   EXECUTE format('INSERT INTO %s (%s) SELECT %s RETURNING to_jsonb(%I.*)',q,names,values_sql,b.physical_table) USING d INTO r;
 ELSE
   SELECT string_agg(format('%I=(jsonb_populate_record(NULL::%s,$1)).%I',key,q,key),',' ORDER BY key) INTO updates FROM jsonb_object_keys(d) key WHERE key NOT IN ('id','workspace_id','created_at','created_by_actor_id') AND (key<>'container_id' OR t='routines');
   EXECUTE format('UPDATE %s SET %s WHERE id::text=$2 AND workspace_id=$3 AND row_version=$4 AND deleted_at IS NULL AND (%L<>''actor'' OR created_by_actor_id=$5) RETURNING to_jsonb(%I.*)',q,updates,b.key_scope,b.physical_table) USING d,k,w,v,actor INTO r;
   IF r IS NULL THEN RAISE EXCEPTION 'app_data_cas_conflict'; END IF;
 END IF;
 IF b.edit_session_required AND v>0 THEN PERFORM nstack_app.assert_edit_session(w,a,t,k,actor,proof); END IF;
 RETURN nstack_app.serialize(w,a,t,r);
END $$;
-- Preserve the legacy signature, but never let it bypass protected bindings.
CREATE OR REPLACE FUNCTION nstack_app.write_row(w uuid,a text,t text,k text,d jsonb,v bigint,actor uuid,container uuid,remove boolean)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
 SELECT nstack_app.write_row(w,a,t,k,d,v,actor,container,remove,NULL::jsonb)
$$;
REVOKE ALL ON nstack_app.edit_sessions,nstack_app.edit_session_receipts FROM PUBLIC,nstack_app_runtime;
REVOKE ALL ON FUNCTION nstack_app.assert_edit_session(uuid,text,text,text,uuid,jsonb),nstack_app.edit_session_command(uuid,text,text,text,uuid,text,jsonb),nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nstack_app.assert_edit_session(uuid,text,text,text,uuid,jsonb),nstack_app.edit_session_command(uuid,text,text,text,uuid,text,jsonb),nstack_app.write_row(uuid,text,text,text,jsonb,bigint,uuid,uuid,boolean,jsonb) TO nstack_app_runtime;
RESET ROLE;
