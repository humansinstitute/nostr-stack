-- New aliases are enforced at the trusted writer as well as the HTTP policy layer.
SET ROLE nstack_app_owner;
CREATE OR REPLACE FUNCTION nstack_app.assert_manage_mutation(w uuid,a text,t text,k text,actor uuid,remove boolean,inserted jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $manage$
DECLARE m jsonb; p jsonb; prior jsonb; q text; verb text; resource uuid; BEGIN
 SELECT manifest INTO m FROM nstack_app.manifests WHERE workspace_id=w AND app_npub=a AND approved ORDER BY version DESC LIMIT 1;
 p:=m->'tables'->t->'policy';
 IF p->>'mode'<>'container' OR NOT EXISTS(SELECT 1 FROM jsonb_each_text(m->'verbs') x WHERE x.value='resource.manage') THEN RETURN; END IF;
 IF inserted IS NOT NULL THEN
  verb:=p->>'insert';
  IF m->'verbs'->>verb IS DISTINCT FROM 'resource.manage' THEN RETURN; END IF;
  IF inserted->>'workspace_id' IS DISTINCT FROM w::text OR inserted->>'created_by_actor_id' IS DISTINCT FROM actor::text
   OR inserted->>'id' IS DISTINCT FROM k THEN RAISE EXCEPTION 'resource_manage_denied'; END IF;
  resource:=(inserted->>'container_id')::uuid;
 ELSE
  SELECT format('%I.%I',schema_name,physical_table) INTO q FROM nstack_app.bindings WHERE workspace_id=w AND app_npub=a AND logical_table=t AND state='active';
  EXECUTE format('SELECT to_jsonb(r) FROM %s r WHERE workspace_id=$1 AND id::text=$2',q) USING w,k INTO prior;
  IF prior IS NULL THEN RETURN; END IF;
  verb:=p->>((CASE WHEN remove THEN 'delete_' ELSE 'update_' END)||CASE WHEN prior->>'created_by_actor_id'=actor::text THEN 'own' ELSE 'any' END);
  IF m->'verbs'->>verb IS DISTINCT FROM 'resource.manage' THEN RETURN; END IF;
  resource:=(prior->>'container_id')::uuid;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.flightdeck_pg_workspaces ws JOIN public.flightdeck_pg_workspace_memberships mem ON mem.workspace_id=ws.id
  WHERE ws.id=w AND ws.app_npub IS NULL AND mem.actor_id=actor) THEN RAISE EXCEPTION 'resource_manage_denied'; END IF;
 IF EXISTS(
  WITH RECURSIVE permissions AS (SELECT unnest(CASE WHEN inserted IS NULL THEN ARRAY['manage'] ELSE ARRAY['manage','read'] END) AS permission), ancestors AS (
   SELECT needed.permission,r.id,r.parent_resource_id,r.inherit_permissions,r.owner_actor_id,0 AS depth,ARRAY[r.id] AS path,false AS cycle
    FROM public.nstack_app_resources r CROSS JOIN permissions needed WHERE r.workspace_id=w AND r.app_npub=a AND r.id=resource
   UNION ALL
   SELECT p.permission,r.id,r.parent_resource_id,r.inherit_permissions,r.owner_actor_id,p.depth+1,p.path||r.id,r.id=ANY(p.path)
    FROM ancestors p JOIN public.nstack_app_resources r ON r.workspace_id=w AND r.app_npub=a AND r.id=p.parent_resource_id
    WHERE p.permission=ANY(p.inherit_permissions) AND p.depth<16 AND NOT p.cycle
  ) SELECT 1 FROM permissions needed WHERE NOT EXISTS(SELECT 1 FROM ancestors root WHERE root.depth=0 AND root.permission=needed.permission
   AND NOT EXISTS(SELECT 1 FROM ancestors x WHERE x.permission=needed.permission AND (x.cycle OR (x.depth=16 AND x.parent_resource_id IS NOT NULL AND x.permission=ANY(x.inherit_permissions))))
   AND (root.owner_actor_id=actor OR EXISTS(SELECT 1 FROM ancestors x JOIN public.nstack_app_resource_grants g
    ON g.workspace_id=w AND g.app_npub=a AND g.resource_id=x.id WHERE x.permission=needed.permission AND (CASE WHEN needed.permission='manage' THEN g.can_manage ELSE g.can_read END) AND
     ((g.principal_type='actor' AND g.actor_id=actor) OR (g.principal_type='workspace' AND g.principal_id=w)
      OR (g.principal_type='group' AND EXISTS(SELECT 1 FROM public.flightdeck_pg_group_memberships gm WHERE gm.workspace_id=w AND gm.group_id=g.group_id AND gm.actor_id=actor)))))
 )) THEN RAISE EXCEPTION 'resource_manage_denied'; END IF;
END
$manage$;
-- Keep the former internal signature for installations upgrading this source.
CREATE OR REPLACE FUNCTION nstack_app.assert_manage_mutation(w uuid,a text,t text,k text,actor uuid,remove boolean)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,nstack_app AS $$
 SELECT nstack_app.assert_manage_mutation(w,a,t,k,actor,remove,NULL::jsonb)
$$;
REVOKE ALL ON FUNCTION nstack_app.assert_manage_mutation(uuid,text,text,text,uuid,boolean),nstack_app.assert_manage_mutation(uuid,text,text,text,uuid,boolean,jsonb) FROM PUBLIC,nstack_app_runtime;
RESET ROLE;
