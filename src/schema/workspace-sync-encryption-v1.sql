-- Workspace sync encryption v1 (docs/contract/workspace-sync-encryption-v1.md).
-- Independent of E1 (workspace-e1-v1.sql). NULL encryption_epoch = plaintext legacy workspace.
ALTER TABLE flightdeck_pg_workspaces ADD COLUMN IF NOT EXISTS encryption_epoch INTEGER;
ALTER TABLE flightdeck_pg_workspaces ADD COLUMN IF NOT EXISTS encryption_rotation_required BOOLEAN NOT NULL DEFAULT FALSE;

DO $$ BEGIN
  ALTER TABLE flightdeck_pg_workspaces
    ADD CONSTRAINT flightdeck_pg_workspaces_encryption_epoch_check
    CHECK (encryption_epoch IS NULL OR encryption_epoch >= 1);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE flightdeck_pg_workspaces
    ADD CONSTRAINT flightdeck_pg_workspaces_rotation_flag_check
    CHECK (encryption_epoch IS NOT NULL OR encryption_rotation_required = FALSE);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Wrapped (NIP-44 v2) workspace keys. The server stores opaque ciphertext only.
CREATE TABLE IF NOT EXISTS flightdeck_pg_sync_enc_keys (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  recipient_actor_id UUID NOT NULL REFERENCES flightdeck_pg_actors(id) ON DELETE CASCADE,
  recipient_npub TEXT NOT NULL,
  wrapper_npub TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, epoch, recipient_actor_id)
);
CREATE INDEX IF NOT EXISTS idx_flightdeck_pg_sync_enc_keys_recipient
  ON flightdeck_pg_sync_enc_keys(workspace_id, recipient_actor_id);

-- Encryption can be chosen only at creation: never enabled later, never disabled, epoch never decreases.
CREATE OR REPLACE FUNCTION flightdeck_pg_sync_enc_epoch_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.encryption_epoch IS NULL AND NEW.encryption_epoch IS NOT NULL THEN
    RAISE EXCEPTION 'sync encryption cannot be enabled on an existing workspace' USING ERRCODE = '23514';
  END IF;
  IF OLD.encryption_epoch IS NOT NULL AND (NEW.encryption_epoch IS NULL OR NEW.encryption_epoch < OLD.encryption_epoch) THEN
    RAISE EXCEPTION 'sync encryption epoch cannot decrease or be cleared' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS flightdeck_pg_sync_enc_epoch_guard ON flightdeck_pg_workspaces;
CREATE TRIGGER flightdeck_pg_sync_enc_epoch_guard
  BEFORE UPDATE OF encryption_epoch ON flightdeck_pg_workspaces
  FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_sync_enc_epoch_guard();

-- Any membership removal (every code path) requires rotation and drops the removed actor's wraps.
CREATE OR REPLACE FUNCTION flightdeck_pg_sync_enc_member_removed() RETURNS trigger AS $$
BEGIN
  UPDATE flightdeck_pg_workspaces SET encryption_rotation_required = TRUE
   WHERE id = OLD.workspace_id AND encryption_epoch IS NOT NULL;
  DELETE FROM flightdeck_pg_sync_enc_keys WHERE workspace_id = OLD.workspace_id AND recipient_actor_id = OLD.actor_id;
  RETURN OLD;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS flightdeck_pg_sync_enc_member_removed ON flightdeck_pg_workspace_memberships;
CREATE TRIGGER flightdeck_pg_sync_enc_member_removed
  AFTER DELETE ON flightdeck_pg_workspace_memberships
  FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_sync_enc_member_removed();
