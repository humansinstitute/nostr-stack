-- NStack core schema v1. This file owns no application installation or domain tables.
-- Compatibility names are durable authority identifiers, not an Ambulando installation.
-- Keep this explicit dependency closure independent of 001_init.sql's legacy application schema.
CREATE TABLE IF NOT EXISTS v4_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_npub TEXT NOT NULL,
  name TEXT NOT NULL,
  group_npub TEXT NOT NULL UNIQUE,
  group_kind TEXT NOT NULL DEFAULT 'shared',
  private_member_npub TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_v4_groups_owner ON v4_groups(owner_npub);
CREATE INDEX IF NOT EXISTS idx_v4_groups_private_member ON v4_groups(private_member_npub);

CREATE TABLE IF NOT EXISTS v4_group_epochs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES v4_groups(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  group_npub TEXT NOT NULL UNIQUE,
  created_by_npub TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  superseded_at TIMESTAMPTZ,
  UNIQUE(group_id, epoch)
);

CREATE INDEX IF NOT EXISTS idx_v4_group_epochs_group ON v4_group_epochs(group_id);
CREATE INDEX IF NOT EXISTS idx_v4_group_epochs_npub ON v4_group_epochs(group_npub);

CREATE TABLE IF NOT EXISTS v4_workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL UNIQUE,
  creator_npub TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  wrapped_workspace_nsec TEXT NOT NULL,
  wrapped_by_npub TEXT NOT NULL,
  default_group_id UUID REFERENCES v4_groups(id) ON DELETE SET NULL,
  admin_group_id UUID REFERENCES v4_groups(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_v4_workspaces_creator ON v4_workspaces(creator_npub);

CREATE TABLE IF NOT EXISTS workspace_credit_accounts (
  workspace_owner_npub TEXT PRIMARY KEY REFERENCES v4_workspaces(workspace_owner_npub) ON DELETE CASCADE,
  balance_credits NUMERIC(20, 6) NOT NULL DEFAULT 0,
  low_balance_threshold_credits NUMERIC(20, 6) NOT NULL DEFAULT 24,
  billing_state TEXT NOT NULL DEFAULT 'active',
  depleted_at TIMESTAMPTZ,
  delete_eligible_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (billing_state IN ('active', 'low_balance', 'read_only_grace', 'delete_eligible', 'suspended'))
);

CREATE TABLE IF NOT EXISTS workspace_credit_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL REFERENCES v4_workspaces(workspace_owner_npub) ON DELETE CASCADE,
  type TEXT NOT NULL,
  amount_credits NUMERIC(20, 6) NOT NULL,
  balance_before_credits NUMERIC(20, 6) NOT NULL,
  balance_after_credits NUMERIC(20, 6) NOT NULL,
  reference_type TEXT,
  reference_id TEXT,
  notes TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workspace_credit_transactions_workspace_created
  ON workspace_credit_transactions(workspace_owner_npub, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_credit_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL REFERENCES v4_workspaces(workspace_owner_npub) ON DELETE CASCADE,
  requested_by_npub TEXT NOT NULL,
  mginx_order_id TEXT NOT NULL UNIQUE,
  product_id TEXT NOT NULL,
  quantity_credits NUMERIC(20, 6) NOT NULL,
  amount_sats INTEGER NOT NULL,
  bolt11 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  CHECK (status IN ('pending', 'paid', 'expired', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS idx_workspace_credit_orders_workspace_created
  ON workspace_credit_orders(workspace_owner_npub, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_usage_hourly_audits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL REFERENCES v4_workspaces(workspace_owner_npub) ON DELETE CASCADE,
  hour_start TIMESTAMPTZ NOT NULL,
  record_bytes BIGINT NOT NULL DEFAULT 0,
  object_bytes BIGINT NOT NULL DEFAULT 0,
  billable_bytes BIGINT NOT NULL DEFAULT 0,
  billable_mb NUMERIC(20, 6) NOT NULL DEFAULT 0,
  credits_charged NUMERIC(20, 6) NOT NULL DEFAULT 0,
  balance_after_credits NUMERIC(20, 6) NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_owner_npub, hour_start)
);

CREATE INDEX IF NOT EXISTS idx_workspace_usage_hourly_audits_workspace_hour
  ON workspace_usage_hourly_audits(workspace_owner_npub, hour_start DESC);

CREATE TABLE IF NOT EXISTS workspace_apps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL,
  app_npub TEXT NOT NULL,
  app_name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by_npub TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_owner_npub, app_npub)
);

-- PG-native Flight Deck workspaces also own WApp database namespaces. The
-- registration route authorizes their owner independently of v4_workspaces.
ALTER TABLE workspace_apps
  DROP CONSTRAINT IF EXISTS workspace_apps_workspace_owner_npub_fkey;

CREATE INDEX IF NOT EXISTS idx_workspace_apps_workspace
  ON workspace_apps(workspace_owner_npub, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_app_schema_manifests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL,
  app_npub TEXT NOT NULL,
  schema_hash TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  record_families JSONB NOT NULL DEFAULT '[]'::jsonb,
  owner_ciphertext TEXT NOT NULL,
  created_by_npub TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_owner_npub, app_npub, schema_hash),
  FOREIGN KEY (workspace_owner_npub, app_npub)
    REFERENCES workspace_apps(workspace_owner_npub, app_npub)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workspace_app_schema_manifests_workspace
  ON workspace_app_schema_manifests(workspace_owner_npub, app_npub, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_app_schema_group_payloads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  manifest_id UUID NOT NULL REFERENCES workspace_app_schema_manifests(id) ON DELETE CASCADE,
  group_id UUID REFERENCES v4_groups(id) ON DELETE SET NULL,
  group_epoch INTEGER,
  group_npub TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  can_write BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_workspace_app_schema_payloads_manifest
  ON workspace_app_schema_group_payloads(manifest_id);

CREATE INDEX IF NOT EXISTS idx_workspace_app_schema_payloads_group
  ON workspace_app_schema_group_payloads(group_id, group_epoch);

CREATE TABLE IF NOT EXISTS workspace_app_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL,
  app_npub TEXT NOT NULL,
  collection TEXT NOT NULL,
  row_id TEXT NOT NULL,
  owner_npub TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  group_id UUID REFERENCES v4_groups(id) ON DELETE SET NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_npub TEXT NOT NULL,
  updated_by_npub TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (visibility IN ('private', 'group', 'workspace')),
  UNIQUE (workspace_owner_npub, app_npub, collection, row_id),
  FOREIGN KEY (workspace_owner_npub, app_npub)
    REFERENCES workspace_apps(workspace_owner_npub, app_npub)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workspace_app_rows_scope
  ON workspace_app_rows(workspace_owner_npub, app_npub, collection, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_app_rows_owner
  ON workspace_app_rows(workspace_owner_npub, app_npub, owner_npub);
CREATE INDEX IF NOT EXISTS idx_workspace_app_rows_group
  ON workspace_app_rows(group_id);
CREATE INDEX IF NOT EXISTS idx_workspace_app_rows_data
  ON workspace_app_rows USING GIN (data);

CREATE TABLE IF NOT EXISTS workspace_app_db_namespaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_npub TEXT NOT NULL,
  app_npub TEXT NOT NULL,
  schema_name TEXT NOT NULL UNIQUE,
  app_slug TEXT NOT NULL,
  provisioned_by_npub TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_owner_npub, app_npub),
  FOREIGN KEY (workspace_owner_npub, app_npub)
    REFERENCES workspace_apps(workspace_owner_npub, app_npub)
    ON DELETE CASCADE,
  CHECK (schema_name ~ '^wapp_[a-z][a-z0-9_]*_[a-f0-9]{12}$')
);

CREATE INDEX IF NOT EXISTS idx_workspace_app_db_namespaces_workspace
  ON workspace_app_db_namespaces(workspace_owner_npub, created_at DESC);

CREATE TABLE IF NOT EXISTS v4_group_member_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES v4_groups(id) ON DELETE CASCADE,
  member_npub TEXT NOT NULL,
  wrapped_group_nsec TEXT NOT NULL,
  wrapped_by_npub TEXT NOT NULL,
  approved_by_npub TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  UNIQUE(group_id, member_npub, key_version)
);

CREATE INDEX IF NOT EXISTS idx_v4_gmk_group ON v4_group_member_keys(group_id);
CREATE INDEX IF NOT EXISTS idx_v4_gmk_member ON v4_group_member_keys(member_npub);

CREATE TABLE IF NOT EXISTS v4_group_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES v4_groups(id) ON DELETE CASCADE,
  member_npub TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(group_id, member_npub)
);

CREATE INDEX IF NOT EXISTS idx_v4_group_members_group ON v4_group_members(group_id);

CREATE TABLE IF NOT EXISTS v4_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  record_id TEXT NOT NULL,
  owner_npub TEXT NOT NULL,
  record_family_hash TEXT NOT NULL,
  version INTEGER NOT NULL,
  previous_version INTEGER NOT NULL DEFAULT 0,
  signature_npub TEXT NOT NULL,
  owner_ciphertext TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(record_id, version)
);

CREATE INDEX IF NOT EXISTS idx_v4_records_owner ON v4_records(owner_npub);
CREATE INDEX IF NOT EXISTS idx_v4_records_family ON v4_records(owner_npub, record_family_hash);
CREATE INDEX IF NOT EXISTS idx_v4_records_record_id ON v4_records(record_id);
CREATE INDEX IF NOT EXISTS idx_v4_records_updated ON v4_records(updated_at);

CREATE TABLE IF NOT EXISTS v4_record_group_payloads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  record_row_id UUID NOT NULL REFERENCES v4_records(id) ON DELETE CASCADE,
  group_id UUID REFERENCES v4_groups(id) ON DELETE SET NULL,
  group_epoch INTEGER,
  group_npub TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  can_write BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_v4_rgp_row ON v4_record_group_payloads(record_row_id);
CREATE INDEX IF NOT EXISTS idx_v4_rgp_group_id_epoch ON v4_record_group_payloads(group_id, group_epoch);
CREATE INDEX IF NOT EXISTS idx_v4_rgp_group ON v4_record_group_payloads(group_npub);

CREATE TABLE IF NOT EXISTS v4_record_checkouts (
  checkout_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_service_npub TEXT NOT NULL,
  record_id TEXT NOT NULL,
  record_family_hash TEXT NOT NULL,
  idempotency_key TEXT,
  checked_out_by_user_npub TEXT NOT NULL,
  checked_out_by_workspace_user_key_npub TEXT,
  checked_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_expires_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'checked_out',
  released_at TIMESTAMPTZ,
  CHECK (state IN ('checked_in', 'checked_out', 'expired'))
);

CREATE INDEX IF NOT EXISTS idx_v4_record_checkouts_record
  ON v4_record_checkouts(workspace_service_npub, record_id, checked_out_at DESC);
CREATE INDEX IF NOT EXISTS idx_v4_record_checkouts_holder
  ON v4_record_checkouts(checked_out_by_user_npub, checked_out_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_v4_record_checkouts_idempotency
  ON v4_record_checkouts(workspace_service_npub, record_id, checked_out_by_user_npub, idempotency_key)
  WHERE state = 'checked_out' AND idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_v4_record_checkouts_active
  ON v4_record_checkouts(workspace_service_npub, record_id)
  WHERE state = 'checked_out';

CREATE TABLE IF NOT EXISTS v4_storage_objects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_npub TEXT NOT NULL,
  owner_group_id UUID REFERENCES v4_groups(id) ON DELETE SET NULL,
  created_by_npub TEXT NOT NULL,
  access_group_ids UUID[] NOT NULL DEFAULT '{}',
  is_public BOOLEAN NOT NULL DEFAULT false,
  file_name TEXT,
  content_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  sha256_hex TEXT,
  sha256_verified_etag TEXT,
  storage_path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_v4_storage_hash ON v4_storage_objects(sha256_hex) WHERE completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_v4_storage_owner ON v4_storage_objects(owner_npub);
CREATE INDEX IF NOT EXISTS idx_v4_storage_creator ON v4_storage_objects(created_by_npub);
CREATE INDEX IF NOT EXISTS idx_v4_storage_group ON v4_storage_objects(owner_group_id);

-- User profiles: durable user entity for billing, display, and key registration
CREATE TABLE IF NOT EXISTS user_profiles (
  user_npub        TEXT PRIMARY KEY,
  display_name     TEXT,
  avatar_url       TEXT,
  credit_balance   INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Workspace session keys: maps ws_key_npub to real user identity per workspace
CREATE TABLE IF NOT EXISTS user_workspace_keys (
  user_npub            TEXT NOT NULL REFERENCES user_profiles(user_npub),
  workspace_owner_npub TEXT NOT NULL,
  ws_key_npub          TEXT NOT NULL,
  ws_key_epoch         INTEGER NOT NULL DEFAULT 1,
  active               BOOLEAN NOT NULL DEFAULT true,
  device_label         TEXT,
  device_platform      TEXT,
  device_policy        JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at         TIMESTAMPTZ,
  revoked_at           TIMESTAMPTZ,
  registered_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_owner_npub, ws_key_npub)
);

CREATE INDEX IF NOT EXISTS idx_uwk_user ON user_workspace_keys(user_npub);
CREATE INDEX IF NOT EXISTS idx_uwk_wskey ON user_workspace_keys(ws_key_npub);

CREATE TABLE IF NOT EXISTS flightdeck_pg_actors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  npub TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (kind IN ('human', 'agent', 'app', 'service'))
);

CREATE TABLE IF NOT EXISTS flightdeck_pg_actor_identity_history (
  actor_id UUID NOT NULL REFERENCES flightdeck_pg_actors(id) ON DELETE CASCADE,
  npub TEXT NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  rotation_id TEXT NOT NULL,
  proof_event_id TEXT NOT NULL,
  PRIMARY KEY (actor_id, npub), UNIQUE (rotation_id), UNIQUE (proof_event_id),
  CHECK (char_length(rotation_id) BETWEEN 1 AND 128), CHECK (valid_until >= valid_from)
);

CREATE TABLE IF NOT EXISTS flightdeck_pg_workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tower_service_npub TEXT NOT NULL,
  workspace_service_npub TEXT NOT NULL,
  workspace_owner_npub TEXT NOT NULL,
  app_npub TEXT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL DEFAULT '',
  description TEXT,
  avatar_url TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  v4_workspace_id UUID REFERENCES v4_workspaces(id) ON DELETE SET NULL,
  created_by_actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tower_service_npub, workspace_service_npub, app_npub),
  UNIQUE (id, workspace_service_npub, app_npub)
);

CREATE TABLE IF NOT EXISTS flightdeck_pg_actor_identity_rotations (
  rotation_id TEXT PRIMARY KEY,
  actor_id UUID NOT NULL REFERENCES flightdeck_pg_actors(id) ON DELETE RESTRICT,
  context_workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE RESTRICT,
  old_npub TEXT NOT NULL, new_npub TEXT NOT NULL, requester_npub TEXT NOT NULL,
  proof_event_id TEXT NOT NULL UNIQUE, proof_created_at TIMESTAMPTZ NOT NULL,
  proof_expires_at TIMESTAMPTZ NOT NULL, completed_at TIMESTAMPTZ NOT NULL,
  result TEXT NOT NULL DEFAULT 'completed', migration_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
  CHECK (result = 'completed'), CHECK (old_npub <> new_npub),
  CHECK (char_length(rotation_id) BETWEEN 1 AND 128),
  CHECK (jsonb_typeof(migration_counts) = 'object'), CHECK (jsonb_typeof(warnings) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_flightdeck_pg_workspaces_service
  ON flightdeck_pg_workspaces(workspace_service_npub);
CREATE INDEX IF NOT EXISTS idx_flightdeck_pg_workspaces_owner
  ON flightdeck_pg_workspaces(workspace_owner_npub);
CREATE INDEX IF NOT EXISTS idx_flightdeck_pg_workspaces_v4
  ON flightdeck_pg_workspaces(v4_workspace_id);

CREATE TABLE IF NOT EXISTS flightdeck_pg_workspace_memberships (
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES flightdeck_pg_actors(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  created_by_actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, actor_id),
  CHECK (role IN ('owner', 'admin', 'member', 'guest', 'agent', 'app'))
);

CREATE INDEX IF NOT EXISTS idx_flightdeck_pg_workspace_memberships_actor
  ON flightdeck_pg_workspace_memberships(actor_id);

CREATE TABLE IF NOT EXISTS flightdeck_pg_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_by_actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, name),
  UNIQUE (workspace_id, id),
  CHECK (kind IN ('system', 'workspace', 'scope', 'channel', 'dm', 'agent', 'app', 'custom'))
);

CREATE TABLE IF NOT EXISTS flightdeck_pg_group_memberships (
  workspace_id UUID NOT NULL,
  group_id UUID NOT NULL,
  actor_id UUID NOT NULL REFERENCES flightdeck_pg_actors(id) ON DELETE CASCADE,
  created_by_actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, group_id, actor_id),
  FOREIGN KEY (workspace_id, group_id)
    REFERENCES flightdeck_pg_groups(workspace_id, id)
    ON DELETE CASCADE,
  CONSTRAINT flightdeck_pg_group_memberships_workspace_actor_membership_fkey
    FOREIGN KEY (workspace_id, actor_id)
    REFERENCES flightdeck_pg_workspace_memberships(workspace_id, actor_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_flightdeck_pg_group_memberships_actor
  ON flightdeck_pg_group_memberships(actor_id);

CREATE TABLE IF NOT EXISTS flightdeck_pg_group_edges (
  workspace_id UUID NOT NULL,
  parent_group_id UUID NOT NULL,
  child_group_id UUID NOT NULL,
  created_by_actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, parent_group_id, child_group_id),
  CHECK (parent_group_id <> child_group_id),
  FOREIGN KEY (workspace_id, parent_group_id)
    REFERENCES flightdeck_pg_groups(workspace_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, child_group_id)
    REFERENCES flightdeck_pg_groups(workspace_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_flightdeck_pg_group_edges_child
  ON flightdeck_pg_group_edges(workspace_id, child_group_id);


-- Workspace-wide grants remain generic. Application resource grants are installed by
-- an application's reviewed contract; core does not pretend channels/scopes exist.
CREATE TABLE IF NOT EXISTS flightdeck_pg_permission_definitions (
 permission TEXT PRIMARY KEY,
 resource_type TEXT NOT NULL CHECK(resource_type = 'workspace'),
 description TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 CONSTRAINT fdpg_perm_defs_permission_resource_type_key UNIQUE(permission,resource_type)
);
INSERT INTO flightdeck_pg_permission_definitions(permission,resource_type,description) VALUES
 ('workspace.read','workspace','Read workspace metadata'),
 ('workspace.manage','workspace','Manage workspace and app installations'),
 ('workspace.invite','workspace','Invite workspace members')
ON CONFLICT(permission) DO NOTHING;
CREATE TABLE IF NOT EXISTS flightdeck_pg_permission_grants (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 principal_type TEXT NOT NULL CHECK(principal_type IN ('actor','group')),
 principal_actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE CASCADE,
 principal_group_id UUID,
 resource_type TEXT NOT NULL CHECK(resource_type='workspace'),
 resource_scope_id UUID CHECK(resource_scope_id IS NULL),
 resource_channel_id UUID CHECK(resource_channel_id IS NULL),
 permission TEXT NOT NULL,
 created_by_actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 revoked_at TIMESTAMPTZ,
 CHECK((principal_type='actor' AND principal_actor_id IS NOT NULL AND principal_group_id IS NULL)
  OR (principal_type='group' AND principal_group_id IS NOT NULL AND principal_actor_id IS NULL)),
 FOREIGN KEY(workspace_id,principal_group_id) REFERENCES flightdeck_pg_groups(workspace_id,id) ON DELETE CASCADE,
 FOREIGN KEY(workspace_id,principal_actor_id) REFERENCES flightdeck_pg_workspace_memberships(workspace_id,actor_id) ON DELETE CASCADE,
 FOREIGN KEY(permission,resource_type) REFERENCES flightdeck_pg_permission_definitions(permission,resource_type)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_flightdeck_pg_permission_grants_active_unique
 ON flightdeck_pg_permission_grants(workspace_id,principal_type,
  COALESCE(principal_actor_id,'00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(principal_group_id,'00000000-0000-0000-0000-000000000000'::uuid),resource_type,
  COALESCE(resource_scope_id,'00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(resource_channel_id,'00000000-0000-0000-0000-000000000000'::uuid),permission)
 WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS flightdeck_pg_audit_events (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id UUID NOT NULL REFERENCES flightdeck_pg_workspaces(id) ON DELETE CASCADE,
 actor_id UUID REFERENCES flightdeck_pg_actors(id) ON DELETE SET NULL,
 action TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id UUID,
 metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tower_metadata (
 singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton),
 tower_name TEXT, tower_description TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A durable schema lineage prevents a partial core install from entering the legacy
-- application bootstrap after an interrupted upgrade. Created atomically with core.
CREATE TABLE IF NOT EXISTS nstack_core_installation (
 singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton),
 schema_version INTEGER NOT NULL CHECK(schema_version=1),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO nstack_core_installation(singleton,schema_version) VALUES(true,1)
 ON CONFLICT(singleton) DO NOTHING;
