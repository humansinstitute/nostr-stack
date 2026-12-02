-- workspace-encryption-e1 server storage (ENC-03). Additive and idempotent.
-- NStack stores signed governance events and ciphertext revisions only; it never
-- holds workspace keys and never stores plaintext for encrypted records.

CREATE TABLE IF NOT EXISTS flightdeck_pg_e1_workspace_state (
  workspace_id UUID PRIMARY KEY REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  membership_revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (membership_revision >= 1)
);

-- membership_revision covers the member SET: rows added or removed, or a member's npub
-- changing (identity rotation). Role-only updates do not change the set.
-- Each bump takes the same advisory lock as lockWorkspaceE1 (the workspace's E1 fence), so a
-- membership change and an E1 grant/roll/write admission never interleave.
CREATE OR REPLACE FUNCTION flightdeck_pg_e1_bump_workspace_revision(target_workspace_id UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  IF target_workspace_id IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM flightdeck_pg_e1_workspace_state WHERE workspace_id = target_workspace_id) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(target_workspace_id::text || ':e1-policy', 0));
  UPDATE flightdeck_pg_e1_workspace_state
  SET membership_revision = membership_revision + 1,
      updated_at = NOW()
  WHERE workspace_id = target_workspace_id;
END $$;

CREATE OR REPLACE FUNCTION flightdeck_pg_e1_bump_membership_revision() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS NOT DISTINCT FROM OLD.workspace_id AND NEW.actor_id IS NOT DISTINCT FROM OLD.actor_id THEN
      RETURN NEW;
    END IF;
    PERFORM flightdeck_pg_e1_bump_workspace_revision(OLD.workspace_id);
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
      PERFORM flightdeck_pg_e1_bump_workspace_revision(NEW.workspace_id);
    END IF;
    RETURN NEW;
  END IF;
  PERFORM flightdeck_pg_e1_bump_workspace_revision(COALESCE(NEW.workspace_id, OLD.workspace_id));
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE OR REPLACE FUNCTION flightdeck_pg_e1_bump_actor_npub_revision() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE member_workspace_id UUID;
BEGIN
  IF NEW.npub IS NOT DISTINCT FROM OLD.npub THEN
    RETURN NEW;
  END IF;
  -- Fixed order keeps concurrent rotations from deadlocking on the per-workspace locks.
  FOR member_workspace_id IN
    SELECT m.workspace_id FROM flightdeck_pg_workspace_memberships m
    WHERE m.actor_id = NEW.id
    ORDER BY m.workspace_id
  LOOP
    PERFORM flightdeck_pg_e1_bump_workspace_revision(member_workspace_id);
  END LOOP;
  RETURN NEW;
END $$;

-- Access revocations that do not change the member set (group membership, grants, group edges)
-- still take the workspace's E1 fence, so an E1 write that rechecks authorisation under the
-- fence observes a revocation serialised ahead of it. No revision bump.
CREATE OR REPLACE FUNCTION flightdeck_pg_e1_fence_access_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE target_workspace_id UUID;
BEGIN
  target_workspace_id := COALESCE(OLD.workspace_id, NEW.workspace_id);
  IF target_workspace_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM flightdeck_pg_e1_workspace_state WHERE workspace_id = target_workspace_id) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(target_workspace_id::text || ':e1-policy', 0));
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

-- Created only when missing, so a normal boot takes no table lock on memberships or actors.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'fd_e1_membership_revision_bump_v2'
      AND tgrelid = 'flightdeck_pg_workspace_memberships'::regclass
  ) THEN
    PERFORM set_config('lock_timeout', '10s', true);
    DROP TRIGGER IF EXISTS fd_e1_membership_revision_bump ON flightdeck_pg_workspace_memberships;
    CREATE TRIGGER fd_e1_membership_revision_bump_v2
      AFTER INSERT OR DELETE OR UPDATE OF workspace_id, actor_id ON flightdeck_pg_workspace_memberships
      FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_e1_bump_membership_revision();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'fd_e1_group_membership_fence' AND tgrelid = 'flightdeck_pg_group_memberships'::regclass) THEN
    PERFORM set_config('lock_timeout', '10s', true);
    CREATE TRIGGER fd_e1_group_membership_fence
      AFTER UPDATE OR DELETE ON flightdeck_pg_group_memberships
      FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_e1_fence_access_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'fd_e1_permission_grant_fence' AND tgrelid = 'flightdeck_pg_permission_grants'::regclass) THEN
    PERFORM set_config('lock_timeout', '10s', true);
    CREATE TRIGGER fd_e1_permission_grant_fence
      AFTER UPDATE OR DELETE ON flightdeck_pg_permission_grants
      FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_e1_fence_access_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'fd_e1_group_edge_fence' AND tgrelid = 'flightdeck_pg_group_edges'::regclass) THEN
    PERFORM set_config('lock_timeout', '10s', true);
    CREATE TRIGGER fd_e1_group_edge_fence
      AFTER UPDATE OR DELETE ON flightdeck_pg_group_edges
      FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_e1_fence_access_change();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'fd_e1_actor_npub_revision_bump'
      AND tgrelid = 'flightdeck_pg_actors'::regclass
  ) THEN
    PERFORM set_config('lock_timeout', '10s', true);
    CREATE TRIGGER fd_e1_actor_npub_revision_bump
      AFTER UPDATE OF npub ON flightdeck_pg_actors
      FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_e1_bump_actor_npub_revision();
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS flightdeck_pg_e1_governance_events (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  protocol TEXT NOT NULL,
  author_pubkey TEXT NOT NULL,
  recipient_pubkey TEXT,
  ordinal INTEGER,
  ref_uuid UUID,
  operation_uuid UUID,
  policy_mode TEXT,
  policy_active_epoch INTEGER,
  policy_key_id UUID,
  policy_epoch_event_id TEXT,
  policy_min_generation INTEGER,
  event JSONB NOT NULL,
  created_by_actor_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, event_id),
  CHECK (event_id ~ '^[0-9a-f]{64}$'),
  CHECK (author_pubkey ~ '^[0-9a-f]{64}$'),
  CHECK (recipient_pubkey IS NULL OR recipient_pubkey ~ '^[0-9a-f]{64}$'),
  CHECK (protocol IN (
    'nstack-epoch-v1',
    'nstack-policy-v1',
    'nstack-key-grant-v1',
    'nstack-invite-anchor-v1',
    'nstack-recipient-proof-v1'
  )),
  CHECK (protocol <> 'nstack-policy-v1' OR (
    ordinal >= 1
    AND policy_mode IN ('encrypted_active', 'encrypted_paused')
    AND policy_active_epoch >= 1
    AND policy_key_id IS NOT NULL
    AND policy_epoch_event_id IS NOT NULL
    AND policy_min_generation >= 1
  )),
  CHECK (protocol <> 'nstack-epoch-v1' OR ordinal >= 1)
);

ALTER TABLE flightdeck_pg_e1_governance_events ADD COLUMN IF NOT EXISTS operation_uuid UUID;

CREATE UNIQUE INDEX IF NOT EXISTS flightdeck_pg_e1_epoch_ordinal_uidx
  ON flightdeck_pg_e1_governance_events (workspace_id, ordinal)
  WHERE protocol = 'nstack-epoch-v1';

CREATE UNIQUE INDEX IF NOT EXISTS flightdeck_pg_e1_policy_ordinal_uidx
  ON flightdeck_pg_e1_governance_events (workspace_id, ordinal)
  WHERE protocol = 'nstack-policy-v1';

CREATE UNIQUE INDEX IF NOT EXISTS flightdeck_pg_e1_ref_uidx
  ON flightdeck_pg_e1_governance_events (workspace_id, protocol, ref_uuid)
  WHERE protocol IN ('nstack-key-grant-v1', 'nstack-invite-anchor-v1');

CREATE UNIQUE INDEX IF NOT EXISTS flightdeck_pg_e1_gov_op_uidx
  ON flightdeck_pg_e1_governance_events (workspace_id, protocol, author_pubkey, operation_uuid)
  WHERE operation_uuid IS NOT NULL;

CREATE INDEX IF NOT EXISTS flightdeck_pg_e1_grant_recipient_idx
  ON flightdeck_pg_e1_governance_events (workspace_id, recipient_pubkey)
  WHERE protocol = 'nstack-key-grant-v1';

CREATE INDEX IF NOT EXISTS flightdeck_pg_e1_proof_inviter_idx
  ON flightdeck_pg_e1_governance_events (workspace_id, recipient_pubkey, ref_uuid)
  WHERE protocol = 'nstack-recipient-proof-v1';

CREATE TABLE IF NOT EXISTS flightdeck_pg_e1_record_revisions (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  record_id UUID NOT NULL,
  revision_write_uuid UUID NOT NULL,
  previous_revision_write_uuid UUID,
  record_row_version INTEGER NOT NULL,
  operation TEXT NOT NULL,
  purpose TEXT NOT NULL,
  channel_id UUID,
  scope_id UUID,
  thread_id UUID,
  thread_mode TEXT,
  container BYTEA,
  storage_object_id UUID REFERENCES v4_storage_objects(id) ON DELETE RESTRICT,
  content_digest TEXT NOT NULL,
  m_event_id TEXT NOT NULL,
  m_event JSONB NOT NULL,
  author_pubkey TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  key_id UUID NOT NULL,
  policy_generation INTEGER NOT NULL,
  operation_uuid UUID NOT NULL,
  actor_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, record_id, revision_write_uuid),
  UNIQUE (workspace_id, m_event_id),
  UNIQUE (workspace_id, family, record_id, record_row_version),
  CHECK (family IN ('message', 'document', 'task')),
  CHECK (operation IN ('create', 'update')),
  CHECK (purpose IN ('record', 'doc-body')),
  CHECK ((container IS NULL) <> (storage_object_id IS NULL)),
  CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  CHECK (record_row_version >= 1)
);

ALTER TABLE flightdeck_pg_e1_record_revisions ADD COLUMN IF NOT EXISTS channel_id UUID;
ALTER TABLE flightdeck_pg_e1_record_revisions ADD COLUMN IF NOT EXISTS scope_id UUID;
ALTER TABLE flightdeck_pg_e1_record_revisions ADD COLUMN IF NOT EXISTS thread_id UUID;
ALTER TABLE flightdeck_pg_e1_record_revisions ADD COLUMN IF NOT EXISTS thread_mode TEXT;

CREATE TABLE IF NOT EXISTS flightdeck_pg_e1_receipts (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  app_namespace TEXT NOT NULL,
  author_pubkey TEXT NOT NULL,
  operation_uuid UUID NOT NULL,
  request_digest TEXT NOT NULL,
  family TEXT NOT NULL,
  record_id UUID NOT NULL,
  revision_write_uuid UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, app_namespace, author_pubkey, operation_uuid),
  CHECK (request_digest ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS flightdeck_pg_e1_instructions (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  instruction_uuid UUID NOT NULL,
  parent_instruction_uuid UUID,
  i_event_id TEXT NOT NULL,
  i_event JSONB NOT NULL,
  m_event_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  family TEXT NOT NULL,
  record_id UUID NOT NULL,
  revision_write_uuid UUID,
  record_row_version INTEGER,
  channel_id UUID,
  scope_id UUID,
  thread_id UUID,
  author_pubkey TEXT NOT NULL,
  operation_uuid UUID NOT NULL,
  recipients JSONB NOT NULL,
  dispatched_recipients JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, instruction_uuid),
  UNIQUE (workspace_id, i_event_id),
  UNIQUE (workspace_id, author_pubkey, operation_uuid),
  CHECK (status IN ('admitted', 'instruction_stale'))
);

ALTER TABLE flightdeck_pg_e1_instructions ADD COLUMN IF NOT EXISTS parent_instruction_uuid UUID;
ALTER TABLE flightdeck_pg_e1_instructions ADD COLUMN IF NOT EXISTS revision_write_uuid UUID;
ALTER TABLE flightdeck_pg_e1_instructions ADD COLUMN IF NOT EXISTS record_row_version INTEGER;
ALTER TABLE flightdeck_pg_e1_instructions ADD COLUMN IF NOT EXISTS channel_id UUID;
ALTER TABLE flightdeck_pg_e1_instructions ADD COLUMN IF NOT EXISTS scope_id UUID;
ALTER TABLE flightdeck_pg_e1_instructions ADD COLUMN IF NOT EXISTS thread_id UUID;
ALTER TABLE flightdeck_pg_e1_instructions ADD COLUMN IF NOT EXISTS dispatched_recipients JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS flightdeck_pg_e1_inst_parent_uidx
  ON flightdeck_pg_e1_instructions (workspace_id, parent_instruction_uuid)
  WHERE parent_instruction_uuid IS NOT NULL;

CREATE INDEX IF NOT EXISTS flightdeck_pg_e1_inst_m_event_idx
  ON flightdeck_pg_e1_instructions (workspace_id, m_event_id);

CREATE INDEX IF NOT EXISTS flightdeck_pg_e1_inst_admitted_idx
  ON flightdeck_pg_e1_instructions (workspace_id, status, created_at);
