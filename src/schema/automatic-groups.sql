-- Membership derives from canonical actor kind and workspace-local role. Never
-- infer authority from a group name alone, a delivery profile or a supplied key.
CREATE OR REPLACE VIEW flightdeck_pg_expected_system_members AS
SELECT m.workspace_id, m.actor_id, g.id AS group_id, m.created_by_actor_id
FROM flightdeck_pg_workspace_memberships m
JOIN flightdeck_pg_actors a ON a.id=m.actor_id
JOIN flightdeck_pg_groups g ON g.workspace_id=m.workspace_id AND g.kind='system'
WHERE g.name='Workspace'
   OR (g.name='Admins' AND m.role IN ('owner','admin'))
   OR (g.name='Agents' AND m.role <> 'app' AND (a.kind='agent' OR (a.kind='human' AND m.role='agent')))
   OR (g.name='People' AND a.kind='human' AND m.role NOT IN ('agent','app'));

CREATE OR REPLACE FUNCTION flightdeck_pg_ensure_workspace_group_membership()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM flightdeck_pg_group_memberships gm USING flightdeck_pg_groups g
  WHERE gm.workspace_id=NEW.workspace_id AND gm.actor_id=NEW.actor_id
    AND g.workspace_id=gm.workspace_id AND g.id=gm.group_id
    AND g.kind='system' AND g.name IN ('Workspace','Admins','Agents','People')
    AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_expected_system_members e
      WHERE e.workspace_id=gm.workspace_id AND e.actor_id=gm.actor_id AND e.group_id=gm.group_id);
  INSERT INTO flightdeck_pg_group_memberships(workspace_id,actor_id,group_id,created_by_actor_id)
  SELECT workspace_id,actor_id,group_id,created_by_actor_id FROM flightdeck_pg_expected_system_members
  WHERE workspace_id=NEW.workspace_id AND actor_id=NEW.actor_id
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_flightdeck_pg_workspace_group_membership ON flightdeck_pg_workspace_memberships;
CREATE TRIGGER trg_flightdeck_pg_workspace_group_membership
AFTER INSERT OR UPDATE OF actor_id, role ON flightdeck_pg_workspace_memberships
FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_ensure_workspace_group_membership();

-- Do not rewrite memberships to fire triggers: removal/rotation and audit
-- semantics belong to real membership changes. Preserve custom parents.
DELETE FROM flightdeck_pg_group_edges edge USING flightdeck_pg_groups g
WHERE g.workspace_id=edge.workspace_id AND g.id=edge.parent_group_id
  AND g.kind='system' AND g.name IN ('Workspace','Admins','Agents','People');

DELETE FROM flightdeck_pg_group_memberships gm USING flightdeck_pg_groups g
WHERE g.workspace_id=gm.workspace_id AND g.id=gm.group_id
  AND g.kind='system' AND g.name IN ('Workspace','Admins','Agents','People')
  AND NOT EXISTS (SELECT 1 FROM flightdeck_pg_expected_system_members e
    WHERE e.workspace_id=gm.workspace_id AND e.actor_id=gm.actor_id AND e.group_id=gm.group_id);

INSERT INTO flightdeck_pg_group_memberships(workspace_id,actor_id,group_id,created_by_actor_id)
SELECT workspace_id,actor_id,group_id,created_by_actor_id FROM flightdeck_pg_expected_system_members
ON CONFLICT DO NOTHING;
