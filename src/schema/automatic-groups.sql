-- Freeze the pre-upgrade cohort before changing the insert default. Replays
-- never infer eligibility from a timestamp, workspace name or roster.
ALTER TABLE flightdeck_pg_workspaces ADD COLUMN IF NOT EXISTS encryption_epoch INTEGER;
ALTER TABLE flightdeck_pg_workspaces ADD COLUMN IF NOT EXISTS automatic_groups BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE flightdeck_pg_workspaces ALTER COLUMN automatic_groups SET DEFAULT TRUE;

-- Only revoke Admins rows that this trigger itself created on role assignment.
ALTER TABLE flightdeck_pg_group_memberships ADD COLUMN IF NOT EXISTS role_derived BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE VIEW flightdeck_pg_managed_groups AS
SELECT g.workspace_id, g.id, g.name
FROM flightdeck_pg_groups g JOIN flightdeck_pg_workspaces w ON w.id=g.workspace_id
WHERE (w.automatic_groups OR w.encryption_epoch IS NOT NULL)
  AND g.kind='system' AND g.name IN ('Workspace','Admins','Agents','People');

CREATE OR REPLACE VIEW flightdeck_pg_expected_system_members AS
SELECT m.workspace_id, m.actor_id, g.id AS group_id, m.created_by_actor_id
FROM flightdeck_pg_workspace_memberships m
JOIN flightdeck_pg_actors a ON a.id=m.actor_id
JOIN flightdeck_pg_managed_groups g ON g.workspace_id=m.workspace_id
WHERE g.name='Workspace'
   OR (g.name='Admins' AND m.role IN ('owner','admin'))
   OR (g.name='Agents' AND m.role <> 'app' AND (a.kind='agent' OR (a.kind='human' AND m.role='agent')))
   OR (g.name='People' AND a.kind='human' AND m.role NOT IN ('agent','app'));

CREATE OR REPLACE FUNCTION flightdeck_pg_ensure_workspace_group_membership()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM flightdeck_pg_workspaces WHERE id=NEW.workspace_id
                 AND (automatic_groups OR encryption_epoch IS NOT NULL)) THEN
    -- Legacy role-only updates never repaired or reclassified memberships.
    IF TG_OP='INSERT' OR OLD.actor_id IS DISTINCT FROM NEW.actor_id THEN
      INSERT INTO flightdeck_pg_group_memberships(workspace_id,actor_id,group_id,created_by_actor_id)
      SELECT NEW.workspace_id,NEW.actor_id,id,NEW.created_by_actor_id FROM flightdeck_pg_groups
      WHERE workspace_id=NEW.workspace_id AND name='Workspace' ON CONFLICT DO NOTHING;
    END IF;
    RETURN NEW;
  END IF;

  DELETE FROM flightdeck_pg_group_memberships gm USING flightdeck_pg_managed_groups g
  WHERE gm.workspace_id=NEW.workspace_id AND gm.actor_id=NEW.actor_id
    AND g.workspace_id=gm.workspace_id AND g.id=gm.group_id
    AND (g.name IN ('Agents','People') OR (g.name='Admins' AND gm.role_derived))
    AND NOT EXISTS (SELECT FROM flightdeck_pg_expected_system_members e
      WHERE e.workspace_id=gm.workspace_id AND e.actor_id=gm.actor_id AND e.group_id=gm.group_id);
  INSERT INTO flightdeck_pg_group_memberships(workspace_id,actor_id,group_id,created_by_actor_id,role_derived)
  SELECT e.workspace_id,e.actor_id,e.group_id,e.created_by_actor_id,g.name='Admins'
  FROM flightdeck_pg_expected_system_members e JOIN flightdeck_pg_managed_groups g
    ON g.workspace_id=e.workspace_id AND g.id=e.group_id
  WHERE e.workspace_id=NEW.workspace_id AND e.actor_id=NEW.actor_id
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_flightdeck_pg_workspace_group_membership ON flightdeck_pg_workspace_memberships;
CREATE TRIGGER trg_flightdeck_pg_workspace_group_membership
AFTER INSERT OR UPDATE OF actor_id, role ON flightdeck_pg_workspace_memberships
FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_ensure_workspace_group_membership();

-- Preserve the original legacy Workspace backfill, including name lookup.
INSERT INTO flightdeck_pg_group_memberships(workspace_id,actor_id,group_id,created_by_actor_id)
SELECT m.workspace_id,m.actor_id,g.id,m.created_by_actor_id
FROM flightdeck_pg_workspace_memberships m JOIN flightdeck_pg_groups g ON g.workspace_id=m.workspace_id
JOIN flightdeck_pg_workspaces w ON w.id=m.workspace_id
WHERE g.name='Workspace' AND NOT w.automatic_groups AND w.encryption_epoch IS NULL
ON CONFLICT DO NOTHING;

DELETE FROM flightdeck_pg_group_edges edge USING flightdeck_pg_managed_groups g
WHERE g.workspace_id=edge.workspace_id AND g.id=edge.parent_group_id AND g.name IN ('Agents','People');

DELETE FROM flightdeck_pg_group_memberships gm USING flightdeck_pg_managed_groups g
WHERE g.workspace_id=gm.workspace_id AND g.id=gm.group_id AND g.name IN ('Agents','People')
  AND NOT EXISTS (SELECT FROM flightdeck_pg_expected_system_members e
    WHERE e.workspace_id=gm.workspace_id AND e.actor_id=gm.actor_id AND e.group_id=gm.group_id);

INSERT INTO flightdeck_pg_group_memberships(workspace_id,actor_id,group_id,created_by_actor_id,role_derived)
SELECT e.workspace_id,e.actor_id,e.group_id,e.created_by_actor_id,g.name='Admins'
FROM flightdeck_pg_expected_system_members e JOIN flightdeck_pg_managed_groups g
  ON g.workspace_id=e.workspace_id AND g.id=e.group_id
ON CONFLICT DO NOTHING;
