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

-- Reactions in a sync-encrypted workspace keep the real emoji inside this envelope; the emoji column holds a placeholder.
ALTER TABLE flightdeck_pg_reactions ADD COLUMN IF NOT EXISTS sync_enc JSONB;

-- Encrypted member display names (per workspace; the global actor display name is never written for these).
CREATE TABLE IF NOT EXISTS flightdeck_pg_sync_enc_profiles (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES flightdeck_pg_actors(id) ON DELETE CASCADE,
  enc JSONB NOT NULL,
  row_version INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  updated_by_actor_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, actor_id)
);

-- Confidential out-of-band invitation bindings. The invite secret never reaches the server: it stores two
-- derived PUBLIC keys (wrap, proof) and the workspace keys NIP-44-wrapped to the wrap public key.
CREATE TABLE IF NOT EXISTS flightdeck_pg_sync_enc_invites (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  invite_id UUID NOT NULL,
  issuer_actor_id UUID NOT NULL REFERENCES flightdeck_pg_actors(id) ON DELETE CASCADE,
  issuer_npub TEXT NOT NULL,
  wrap_pubkey TEXT NOT NULL,
  proof_pubkey TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  kind TEXT NOT NULL DEFAULT 'human',
  wraps JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_by_npub TEXT,
  redeemed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, invite_id)
);

-- Legacy reactions stay unique per (target, emoji, reactor). Encrypted reactions hide the emoji, so the server
-- cannot dedupe them; the unique index excludes rows that carry an envelope. Idempotent: only rebuilt once.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_flightdeck_pg_reactions_active_target_actor_unique'
             AND indexdef NOT LIKE '%sync_enc IS NULL%') THEN
    DROP INDEX idx_flightdeck_pg_reactions_active_target_actor_unique;
    CREATE UNIQUE INDEX idx_flightdeck_pg_reactions_active_target_actor_unique
      ON flightdeck_pg_reactions(workspace_id, target_type, target_id, emoji, reactor_actor_id)
      WHERE deleted_at IS NULL AND sync_enc IS NULL;
  END IF;
END $$;
