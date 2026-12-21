export interface CoreResourceCreateInput { expected_revision: '0' }
export type CoreMemberAuthorityCapability = 'app-member-resource-create.v1' | 'app-resource-manage-policy.v1' | 'app-creator-bound-references.v1';
export type { ChannelApproval as AppDataChannelApproval, Manifest as AppDataManifest, Table as AppDataTable, Column as AppDataColumn } from './app-data/manifest';
export type { CoreWorkspace, CoreWorkspaceCreateInput } from './services/core-workspaces';
export type { CollectionRef as ManagedStorageCollectionRef, CollectionMetadata as ManagedStorageCollectionMetadata } from './managed-storage/collections-contract';
// ---- Space learning API ----

export type LearningMasteryState = 'developing' | 'demonstrated' | 'remembered';
export interface LearningConcept { id: string; title: string; explanation: string; objective: string; source: string; prerequisites: string[] }
export interface LearningEdge { from: string; to: string; type: 'prerequisite' }
export interface LearningMilestone { id: string; title: string; prerequisites: string[]; objective: string }
export interface LearningTraversal { corpus: string; version: string; goal: string; order: LearningMilestone[]; cycles: string[][]; missing: string[]; valid: boolean }
export interface LearningCurriculum { corpus: string; version: string; reviewedAt: string; reviewStatus: 'reviewed'; concepts: LearningConcept[]; edges: LearningEdge[] }
export interface LearningDelegation { id: string; grantee_npub: string; role: 'guardian' | 'agent' | 'reviewer'; can_read: boolean; can_write: boolean; created_at: string }
export interface LearningPlan { id: string; learner_npub: string; goal: string; corpus: string; curriculum_version: string; milestones: LearningMilestone[]; created_at: string }
export interface LearningLesson { id: string; learner_npub: string; concept: string; corpus: string; curriculum_version: string; frame: string | null; content: string; created_at: string }
export interface LearningAttempt { id: string; concept: string; kind: 'assessment' | 'recall'; corpus: string; curriculum_version: string; prompt: string; issued_at: string }
export interface LearningEvidence { id: string; learner_npub: string; attempt_id: string; concept: string; kind: 'assessment' | 'recall'; corpus: string; curriculum_version: string; answer: string; submitted_by_npub: string; independent: boolean; passed: boolean; score: string; rationale: Record<string, unknown>; created_at: string }
export interface LearningReview { id: string; learner_npub: string; evidence_id: string; reviewer_npub: string; approved: boolean; rationale: string; created_at: string }
export interface LearningMastery { concept: string; state: LearningMasteryState; dueAt: string | null; due: boolean; evidenceCount: number }

// ---- Groups ----

export interface V4Group {
  id: string;
  owner_npub: string;
  name: string;
  group_npub: string;
  group_kind: string;
  private_member_npub: string | null;
  created_at: Date;
}

export interface V4GroupEpoch {
  id: string;
  group_id: string;
  epoch: number;
  group_npub: string;
  created_by_npub: string;
  created_at: Date;
  superseded_at: Date | null;
}

export interface V4Workspace {
  id: string;
  workspace_owner_npub: string;
  creator_npub: string;
  name: string;
  slug: string;
  description: string;
  avatar_url: string | null;
  wrapped_workspace_nsec: string;
  wrapped_by_npub: string;
  default_group_id: string | null;
  admin_group_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export type BillingMode = 'disabled' | 'metered';
export type BillingState = 'active' | 'low_balance' | 'read_only_grace' | 'delete_eligible' | 'suspended' | 'disabled';

export interface WorkspaceCreditAccount {
  workspace_owner_npub: string;
  balance_credits: string;
  low_balance_threshold_credits: string;
  billing_state: Exclude<BillingState, 'disabled'>;
  depleted_at: Date | null;
  delete_eligible_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface WorkspaceCreditTransaction {
  id: string;
  workspace_owner_npub: string;
  type: string;
  amount_credits: string;
  balance_before_credits: string;
  balance_after_credits: string;
  reference_type: string | null;
  reference_id: string | null;
  notes: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface WorkspaceCreditOrder {
  id: string;
  workspace_owner_npub: string;
  requested_by_npub: string;
  mginx_order_id: string;
  product_id: string;
  quantity_credits: string;
  amount_sats: number;
  bolt11: string;
  status: 'pending' | 'paid' | 'expired' | 'cancelled';
  created_at: Date;
  updated_at: Date;
  paid_at: Date | null;
}

export interface WorkspaceUsageHourlyAudit {
  id: string;
  workspace_owner_npub: string;
  hour_start: Date;
  record_bytes: number;
  object_bytes: number;
  billable_bytes: number;
  billable_mb: string;
  credits_charged: string;
  balance_after_credits: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface WorkspaceApp {
  id: string;
  workspace_owner_npub: string;
  app_npub: string;
  app_name: string;
  enabled: boolean;
  capabilities: string[];
  created_by_npub: string;
  updated_at: Date;
  created_at: Date;
}

/** Public registration fields for one app namespace in a Flight Deck PG workspace. */
export interface WorkspaceAppNamespaceRegistration {
  installed: boolean;
  enabled: boolean;
  app_npub: string;
  app_name: string | null;
  capabilities: string[];
}

/** Status of the caller's explicit public publication of one app-bound storage object. */
export interface WorkspaceAppStorageBlossomStatus {
  app_npub: string;
  storage_object_id: string;
  sha256_hex: string | null;
  size_bytes: number | null;
  content_type: string;
  completed: boolean;
  available: boolean;
  /** Linked to workspace content (file/doc/message/...): not publishable through the app route. */
  linked: boolean;
  published_by_you: boolean;
  published_sha256: string | null;
  published_at: string | Date | null;
  /** The caller's publication currently grants public reads. */
  publication_active: boolean;
  /** Any current authority serves these bytes, possibly another publisher's identical copy. */
  public: boolean;
  blossom_url: string | null;
}

export interface WorkspaceAppSchemaFamily {
  record_family_hash: string;
  collection_space?: string;
  schema_version: number;
  schema_hash?: string;
  title?: string;
  summary?: string;
}

export interface WorkspaceAppSchemaManifest {
  id: string;
  workspace_owner_npub: string;
  app_npub: string;
  schema_hash: string;
  schema_version: number;
  record_families: WorkspaceAppSchemaFamily[];
  owner_ciphertext: string;
  created_by_npub: string;
  created_at: Date;
  updated_at: Date;
}

export interface WorkspaceAppSchemaGroupPayload {
  id: string;
  manifest_id: string;
  group_id: string | null;
  group_epoch: number | null;
  group_npub: string;
  ciphertext: string;
  can_write: boolean;
}

export interface WorkspaceAppSchemaResponse {
  id: string;
  workspace_owner_npub: string;
  app_npub: string;
  app_name: string;
  schema_hash: string;
  schema_version: number;
  record_families: WorkspaceAppSchemaFamily[];
  owner_payload: { ciphertext: string };
  group_payloads: {
    group_id?: string;
    group_epoch?: number;
    group_npub: string;
    ciphertext: string;
    write: boolean;
  }[];
  created_by_npub: string;
  created_at: string;
  updated_at: string;
}

export interface WappDbNamespace {
  id: string;
  workspace_owner_npub: string;
  app_npub: string;
  schema_name: string;
  app_slug: string;
  provisioned_by_npub: string;
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface WappDbNamespaceDescriptor {
  workspace_owner_npub: string;
  app_npub: string;
  schema_name: string;
  capabilities: {
    migrations: boolean;
    crud: boolean;
    query: boolean;
    public_app_data: boolean;
  };
  limits: {
    max_tables: number;
    max_columns_per_table: number;
    max_query_limit: number;
    statement_timeout_ms: number;
  };
}

// ---- Flight Deck Autopilot connections ----

export interface FlightDeckPgAutopilotConnection {
  id: string;
  workspace_id: string;
  installation_id: string;
  display_name: string;
  fips_endpoint: string;
  fips_transport_npub: string | null;
  https_endpoint: string | null;
  api_version: string;
  capabilities: string[];
  metadata: Record<string, unknown>;
  row_version: number;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  archived_by_actor_id: string | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

export interface FlightDeckPgWorkspaceAgent {
  id: string;
  workspace_id: string;
  connection_id: string;
  agent_id: string;
  agent_npub: string;
  display_name: string;
  avatar_url: string | null;
  capabilities: string[];
  sort_order: number;
  is_visible: boolean;
  metadata: Record<string, unknown>;
  row_version: number;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  archived_by_actor_id: string | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

// ---- WApp-to-Flight-Deck publishing v1 ----

/** Stable Flight Deck role label: `wapp_management`; canonical API permission: `wapp.manage`. */
export type WappManagementPermission = 'wapp.manage';
export interface WappManagementFilters {
  installation_ids: string[];
  app_ids: string[];
  scope_ids: string[];
  channel_ids: string[];
  capabilities: ('activity.publish')[];
  open_origins: string[];
  autopilot_origins: string[];
}
export type WappInstallIntentStatus = 'pending' | 'claimed' | 'active' | 'failed' | 'revoked' | 'uninstalled' | 'reconciliation_required';

export type WappPublishingGrantStatus = 'active' | 'disabled' | 'revoked';
export type WappActivityProjectionState = 'active' | 'resolved' | 'withdrawn';
export type WappActivityProjectionPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface WappPublishingDestination {
  scope_id: string;
  scope_name?: string;
  channel_id: string;
  channel_name?: string;
  available?: boolean;
}

export interface WappPublishingGrantContract {
  grant_id: string;
  app_id: string;
  wapp_installation_id: string;
  publisher_npub: string;
  flightdeck_app_npub: string;
  owner_npub: string;
  display_name: string;
  publisher_key_version: number;
  workspace_id: string;
  grant_version: number;
  status: WappPublishingGrantStatus;
  capabilities: ['activity.publish'];
  destinations: WappPublishingDestination[];
  registered_open_origins: string[];
  disable_open_links: boolean;
  approved_by_npub: string;
  last_published_at: string | null;
  last_rejected_at: string | null;
  last_rejection_code: string | null;
  disabled_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WappActivityPublishRequest {
  external_id: string;
  version: number;
  scope_id: string;
  channel_id: string;
  category: string;
  title: string;
  summary?: string;
  occurred_at: string;
  priority?: WappActivityProjectionPriority;
  state?: WappActivityProjectionState;
  open_url?: string | null;
}

export interface WappActivityProjectionContract extends WappActivityPublishRequest {
  id: string;
  app_id: string;
  wapp_installation_id: string;
  publisher_npub: string;
  display_name: string;
  workspace_id: string;
  priority: WappActivityProjectionPriority;
  state: WappActivityProjectionState;
  open_url: string | null;
  source_status: WappPublishingGrantStatus;
  open_url_allowed: boolean;
  read_at: string | null;
  dismissed_at: string | null;
  unread: boolean;
  muted: boolean;
  created_at: string;
  updated_at: string;
}

export interface WappDbMigrationInput {
  version: string;
  checksum: string;
  sql: string;
}

export interface RunWappDbMigrationsInput {
  migrations: WappDbMigrationInput[];
}

export interface WappDbMigrationRecord {
  version: string;
  checksum: string;
  applied_at: Date;
}

export interface CreateWappDbTableRowInput {
  id?: string;
  data: Record<string, unknown>;
}

export interface UpdateWappDbTableRowInput {
  /** Optional atomic predicates, evaluated in the UPDATE statement. No match returns 409. */
  where?: Record<string, Record<string, unknown>>;
  set: Record<string, unknown>;
}

export interface QueryWappDbTableRowsInput {
  select?: string[];
  where?: Record<string, Record<string, unknown>>;
  order?: { field: string; dir?: 'asc' | 'desc' }[];
  limit?: number;
  offset?: number;
}

export interface WorkspaceAppNamespaceDescriptor {
  type: 'wingman_workspace_locator';
  version: 1;
  installed: boolean;
  enabled: boolean;
  app_npub: string;
  app_name: string | null;
  tower_base_url: string;
  tower_service_npub: string | null;
  service_npub: string | null;
  workspace_service_npub: string;
  workspace_owner_npub: string;
  workspace_id: string | null;
  schema_version: number | null;
  schema_hash: string | null;
  capabilities: string[];
  created_at: number | null;
}

export type FlightDeckPgNotificationCategory = 'chat_thread' | 'mention' | 'dm' | 'comment_tag' | 'task_assignment';

export interface FlightDeckPgNotificationPreferences {
  workspace_id: string;
  actor_id: string;
  chat_threads_enabled: boolean;
  mentions_enabled: boolean;
  dms_enabled: boolean;
  comment_tags_enabled: boolean;
  task_assignments_enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface FlightDeckPgPushSubscriptionDevice {
  id: string;
  actor_id: string;
  endpoint: string;
  device_label: string | null;
  platform: string | null;
  user_agent: string | null;
  app_version: string | null;
  last_seen_workspace_id: string | null;
  status: 'active' | 'revoked' | 'stale' | 'failed';
  failure_count: number;
  last_success_at: Date | string | null;
  last_failure_at: Date | string | null;
  revoked_at: Date | string | null;
  stale_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface FlightDeckPgNotificationDeliveryEvidence {
  id: string;
  workspace_id: string;
  outbox_event_id: string;
  recipient_actor_id: string;
  subscription_id: string | null;
  category: FlightDeckPgNotificationCategory;
  source_entity_type: string;
  source_entity_id: string | null;
  decision: 'queued' | 'sent' | 'skipped' | 'failed';
  title: string;
  body: string;
  payload: Record<string, unknown>;
  provider_status: number | null;
  provider_response: string | null;
  failure_reason: string | null;
  created_at: Date | string;
  delivered_at: Date | string | null;
}

export const flightDeckPgContractNames = [
  'flightdeck_pg.service_metadata',
  'flightdeck_pg.workspace_descriptor',
  'flightdeck_pg.me',
  'flightdeck_pg.scopes.list',
  'flightdeck_pg.scopes.create',
  'flightdeck_pg.channels.list',
  'flightdeck_pg.channels.create',
  'flightdeck_pg.channel_threads.list',
  'flightdeck_pg.channel_threads.create',
  'flightdeck_pg.channel_thread_branches.create',
  'flightdeck_pg.channel_messages.list',
  'flightdeck_pg.channel_messages.create',
  'flightdeck_pg.channel_docs.list',
  'flightdeck_pg.channel_docs.create',
  'flightdeck_pg.docs.read',
  'flightdeck_pg.docs.body.read',
  'flightdeck_pg.channel_files.list',
  'flightdeck_pg.channel_files.create',
  'flightdeck_pg.files.read',
  'flightdeck_pg.files.object.read',
  'flightdeck_pg.files.delete',
  'flightdeck_pg.file_folders.delete',
  'flightdeck_pg.files.versions.list',
  'flightdeck_pg.files.versions.create',
  'flightdeck_pg.drive.tree',
  'flightdeck_pg.drive.delta',
  'flightdeck_pg.channel_audio_notes.list',
  'flightdeck_pg.channel_audio_notes.create',
  'flightdeck_pg.audio_notes.read',
  'flightdeck_pg.audio_notes.media.read',
  'flightdeck_pg.reactions.list',
  'flightdeck_pg.reactions.create',
  'flightdeck_pg.reactions.delete',
  'flightdeck_pg.channel_grants.list',
  'flightdeck_pg.channel_grants.create',
  'flightdeck_pg.events.list',
  'flightdeck_pg.context.components.list',
  'flightdeck_pg.context.components.create',
  'flightdeck_pg.context.components.update',
  'flightdeck_pg.context.references.list',
  'flightdeck_pg.context.references.attach',
  'flightdeck_pg.context.references.unlink',
  'flightdeck_pg.context.delete.preview',
  'flightdeck_pg.context.delete.confirm',
  'flightdeck_pg.auth_error',
  'flightdeck_pg.permission_denied',
  'flightdeck_pg.validation_error',
] as const;

export type FlightDeckPgContractName = typeof flightDeckPgContractNames[number];

export const flightDeckPgContractFixturePaths: Record<FlightDeckPgContractName, string> = {
  'flightdeck_pg.service_metadata': 'fixtures/flightdeck-pg/service-metadata.json',
  'flightdeck_pg.workspace_descriptor': 'fixtures/flightdeck-pg/workspace-descriptor.json',
  'flightdeck_pg.me': 'fixtures/flightdeck-pg/me.json',
  'flightdeck_pg.scopes.list': 'fixtures/flightdeck-pg/scopes-list.json',
  'flightdeck_pg.scopes.create': 'fixtures/flightdeck-pg/scopes-create.json',
  'flightdeck_pg.channels.list': 'fixtures/flightdeck-pg/channels-list.json',
  'flightdeck_pg.channels.create': 'fixtures/flightdeck-pg/channels-create.json',
  'flightdeck_pg.channel_threads.list': 'fixtures/flightdeck-pg/channel-threads-list.json',
  'flightdeck_pg.channel_threads.create': 'fixtures/flightdeck-pg/channel-threads-create.json',
  'flightdeck_pg.channel_thread_branches.create': 'fixtures/flightdeck-pg/channel-thread-branches-create.json',
  'flightdeck_pg.channel_messages.list': 'fixtures/flightdeck-pg/channel-messages-list.json',
  'flightdeck_pg.channel_messages.create': 'fixtures/flightdeck-pg/channel-messages-create.json',
  'flightdeck_pg.channel_docs.list': 'fixtures/flightdeck-pg/channel-docs-list.json',
  'flightdeck_pg.channel_docs.create': 'fixtures/flightdeck-pg/channel-docs-create.json',
  'flightdeck_pg.docs.read': 'fixtures/flightdeck-pg/docs-read.json',
  'flightdeck_pg.docs.body.read': 'fixtures/flightdeck-pg/docs-body-read.json',
  'flightdeck_pg.channel_files.list': 'fixtures/flightdeck-pg/channel-files-list.json',
  'flightdeck_pg.channel_files.create': 'fixtures/flightdeck-pg/channel-files-create.json',
  'flightdeck_pg.files.read': 'fixtures/flightdeck-pg/files-read.json',
  'flightdeck_pg.files.object.read': 'fixtures/flightdeck-pg/files-object-read.json',
  'flightdeck_pg.files.delete': 'fixtures/flightdeck-pg/files-delete.json',
  'flightdeck_pg.file_folders.delete': 'fixtures/flightdeck-pg/file-folders-delete.json',
  'flightdeck_pg.files.versions.list': 'fixtures/flightdeck-pg/files-versions-list.json',
  'flightdeck_pg.files.versions.create': 'fixtures/flightdeck-pg/files-versions-create.json',
  'flightdeck_pg.drive.tree': 'fixtures/flightdeck-pg/drive-tree.json',
  'flightdeck_pg.drive.delta': 'fixtures/flightdeck-pg/drive-delta.json',
  'flightdeck_pg.channel_audio_notes.list': 'fixtures/flightdeck-pg/channel-audio-notes-list.json',
  'flightdeck_pg.channel_audio_notes.create': 'fixtures/flightdeck-pg/channel-audio-notes-create.json',
  'flightdeck_pg.audio_notes.read': 'fixtures/flightdeck-pg/audio-notes-read.json',
  'flightdeck_pg.audio_notes.media.read': 'fixtures/flightdeck-pg/audio-notes-media-read.json',
  'flightdeck_pg.reactions.list': 'fixtures/flightdeck-pg/reactions-list.json',
  'flightdeck_pg.reactions.create': 'fixtures/flightdeck-pg/reactions-create.json',
  'flightdeck_pg.reactions.delete': 'fixtures/flightdeck-pg/reactions-delete.json',
  'flightdeck_pg.channel_grants.list': 'fixtures/flightdeck-pg/channel-grants-list.json',
  'flightdeck_pg.channel_grants.create': 'fixtures/flightdeck-pg/channel-grants-create.json',
  'flightdeck_pg.events.list': 'fixtures/flightdeck-pg/events-list.json',
  'flightdeck_pg.context.components.list': 'fixtures/flightdeck-pg/context-components-list.json',
  'flightdeck_pg.context.components.create': 'fixtures/flightdeck-pg/context-components-create.json',
  'flightdeck_pg.context.components.update': 'fixtures/flightdeck-pg/context-components-update.json',
  'flightdeck_pg.context.references.list': 'fixtures/flightdeck-pg/context-references-list.json',
  'flightdeck_pg.context.references.attach': 'fixtures/flightdeck-pg/context-references-attach.json',
  'flightdeck_pg.context.references.unlink': 'fixtures/flightdeck-pg/context-references-unlink.json',
  'flightdeck_pg.context.delete.preview': 'fixtures/flightdeck-pg/context-delete-preview.json',
  'flightdeck_pg.context.delete.confirm': 'fixtures/flightdeck-pg/context-delete-confirm.json',
  'flightdeck_pg.auth_error': 'fixtures/flightdeck-pg/auth-error.json',
  'flightdeck_pg.permission_denied': 'fixtures/flightdeck-pg/permission-denied.json',
  'flightdeck_pg.validation_error': 'fixtures/flightdeck-pg/validation-error.json',
};

export interface FlightDeckPgIdentityFields {
  tower_service_npub: string | null;
  workspace_service_npub: string | null;
  workspace_owner_npub: string | null;
  workspace_id: string | null;
  app_npub: string;
}

export interface FlightDeckPgEventSubscriptionAgentsRequest {
  agent_npubs: string[];
}

export interface FlightDeckPgEventSubscriptionAgentsResponse {
  identity: FlightDeckPgIdentityFields;
  manager_npub: string;
  agent_npubs: string[];
}

export interface FlightDeckPgMultiAgentEventAudienceEvidence {
  visible_to_agent_npubs: string[];
}

export interface FlightDeckPgContractFixture {
  contract_name: FlightDeckPgContractName;
  fixture_version: 1;
  route: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  required_nip98_actor: string;
  required_app_npub: string;
  required_permissions: string[];
  stable_identity_fields: (keyof FlightDeckPgIdentityFields)[];
  request_shape: Record<string, unknown> | null;
  response_shape: Record<string, unknown>;
  example: {
    request: Record<string, unknown> | null;
    response: Record<string, unknown>;
  };
  notes?: string;
}

export type FlightDeckPgActorKind = 'human' | 'agent' | 'app' | 'service';
export type FlightDeckPgPersonKind = 'human' | 'agent';

/** Additive person enrollment on POST workspace groups/:groupId/members. */
export type FlightDeckPgGroupMemberEnrollmentRequest = {
  member_npub: string;
  ensure_workspace_member: true;
  kind: FlightDeckPgPersonKind;
};
/** Members join Workspace; content visibility still requires explicit scope/channel grants to an actor or sharing group. */
export type FlightDeckPgWorkspaceRole = 'owner' | 'admin' | 'member' | 'guest' | 'agent' | 'app';

/** Server-computed CURRENT effective authority for a listed workspace member (not a historical
 * write-time attestation). Absent on older servers: clients must fail closed. */
export interface FlightDeckPgMemberAuthority {
  can_manage_workspace: boolean;
}

/** GET /api/v4/flightdeck-pg/workspaces/:workspaceId/members entry; membership only for workspace.manage callers. */
export interface FlightDeckPgWorkspaceDirectoryEntry {
  actor: { actor_id: string; id: string; npub: string; kind: FlightDeckPgActorKind; display_name: string | null };
  authority: FlightDeckPgMemberAuthority;
  membership?: { workspace_id: string; actor_id: string; role: FlightDeckPgWorkspaceRole; joined_at: string; created_at: string };
}

export interface FlightDeckPgHostedSignupRequest {
  workspace_name: string;
  idempotency_key: string;
  terms_version: 'hosted-usd-v1';
}

export interface FlightDeckPgHostedPolicy {
  plan: 'hosted_free';
  allowance_bytes: 1000000000;
  terms_version: 'hosted-usd-v1';
  billing_state: 'usd_prepaid';
  billing_version: 1;
  welcome_credit_usd: '5';
  promo_expiry_days: 30;
  payment_required: false;
}

export type FlightDeckPgAgentIdentityRotationStatus = 'completed' | 'idempotent_replay';
export type FlightDeckPgAgentIdentityRotationRequest = {
  rotation_id: string;
  old_npub: string;
  new_npub: string;
  proof: {
    id: string;
    pubkey: string;
    created_at: number;
    kind: 33359;
    tags: string[][];
    content: string;
    sig: string;
  };
};
export type FlightDeckPgAgentIdentityRotationResponse = {
  status: FlightDeckPgAgentIdentityRotationStatus;
  actor_id: string;
  old_npub: string;
  new_npub: string;
  rotation_id: string;
  proof_event_id: string;
  completed_at: string;
  migration_counts: Record<string, number>;
  warnings: string[];
};
export type FlightDeckPgGroupKind = 'system' | 'workspace' | 'scope' | 'channel' | 'dm' | 'agent' | 'app' | 'custom';

export const flightDeckPgPermissions = [
  'org_data.read',
  'org_data.write',
  'org_data.schema',
  'napplet.publish',
  'napplet.install',

  'workspace.read',
  'workspace.manage',
  'workspace.invite',
  'event_subscription.manage',
  'scope.read',
  'scope.create',
  'scope.manage',
  'context.edit',
  'channel.read',
  'channel.create',
  'channel.write',
  'channel.manage',
  'channel.grant',
  'channel.grants.read',
  'channel.grants.manage',
  'task.read',
  'task.create',
  'task.update',
  'task.comment',
  'comment.create',
  'doc.read',
  'doc.write',
  'file.read',
  'file.write',
  'audio_note.read',
  'audio_note.write',
  'daily_note.read',
  'daily_note.write',
] as const;

export type FlightDeckPgPermission = typeof flightDeckPgPermissions[number];
export type FlightDeckPgScopeKind = 'business_unit' | 'department' | 'project' | 'customer' | 'dm' | 'temporary' | 'custom';
export type FlightDeckPgChannelKind = 'channel' | 'dm' | 'system';
export type FlightDeckPgPrincipalType = 'actor' | 'group';
export type FlightDeckPgGrantResourceType = 'workspace' | 'scope' | 'channel';
export type FlightDeckPgTaskState = 'new' | 'ready' | 'in_progress' | 'review' | 'done' | 'archive' | 'backlog' | 'blocked' | 'archived';
export type FlightDeckPgTaskPriority = 'rock' | 'pebble' | 'sand' | 'low' | 'normal' | 'high' | 'urgent';
export type FlightDeckPgOutboxStatus = 'pending' | 'processing' | 'published' | 'failed';
export type FlightDeckPgTaskEntityType = 'task' | 'task_comment' | 'task_assignment' | 'task_watcher';
export type FlightDeckPgChatEntityType = 'message' | 'thread';
export type FlightDeckPgOutboxOperation = 'created' | 'updated' | 'deleted' | 'assigned' | 'unassigned' | 'watched' | 'unwatched';
export type FlightDeckPgInvocationStatus = 'open' | 'closed';
export type FlightDeckPgInvocationRecipientType = 'person' | 'agent';
export type FlightDeckPgInvocationRecipientStatus = 'pending' | 'done';
export type FlightDeckPgInvocationTargetType = 'document' | 'task' | 'file';
export type FlightDeckPgDocumentAgentTrigger = 'document_mention_added' | 'document_comment_mention_added' | 'full_document_review_requested';
export type FlightDeckPgStorageEntityType = 'doc' | 'file' | 'audio_note' | 'message';
export type FlightDeckPgReactionTargetType = 'message' | 'task' | 'task_comment' | 'doc' | 'file' | 'audio_note';
export type FlightDeckPgReactionEmoji = 'thumbs_up' | 'smile' | 'heart' | 'eyes' | 'party' | 'white_check_mark';
export type FlightDeckPgAudioNoteTargetType = FlightDeckPgReactionTargetType;
export type FlightDeckPgDailyNoteStatus = 'active' | 'archived';
export type FlightDeckPgPersonalWappStatus = 'active' | 'archived';
export type FlightDeckPgCanvasVisibilityMode = 'workspace' | 'restricted';
export type FlightDeckPgCanvasSourceType = 'document' | 'task_list' | 'task_tree' | 'chat_thread' | 'html' | 'excalidraw' | 'canvas';
export type FlightDeckPgCanvasElementKind = 'text' | 'rectangle' | 'diamond' | 'ellipse' | 'arrow' | 'line' | 'draw' | 'frame';
export type FlightDeckPgResponseActivityTargetType = 'chat_thread' | 'task_comment' | 'doc_comment';
export type FlightDeckPgResponseActivityStatus = 'queued' | 'thinking' | 'drafting' | 'publishing' | 'failed' | 'cleared';
export type FlightDeckPgResponseActivitySeverity = 'info' | 'warning' | 'error';
export type FlightDeckPgAgentActivityState = 'accepted' | 'queued' | 'working' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export type FlightDeckPgWorkroomStatus =
  | 'draft'
  | 'active'
  | 'waiting_review'
  | 'waiting_approval'
  | 'integrating'
  | 'deploying'
  | 'blocked'
  | 'complete'
  | 'archived';
export type FlightDeckPgWorkroomParticipantKind = 'human' | 'agent' | 'autopilot' | 'app' | 'service';
export type FlightDeckPgWorkroomParticipantRole = 'integration' | 'contributor' | 'reviewer' | 'human_approver' | 'observer';
export type FlightDeckPgWorkroomParticipantStatus = 'invited' | 'active' | 'inactive' | 'removed';
export type FlightDeckPgWorkroomAccessStatus = 'pending' | 'granted' | 'failed' | 'not_required';
export type FlightDeckPgWorkroomEventType =
  | 'created'
  | 'started'
  | 'status_changed'
  | 'participant_invited'
  | 'access_grant_failed'
  | 'artifact_added'
  | 'link_added'
  | 'pr_opened'
  | 'pr_ready'
  | 'review_requested'
  | 'review_complete'
  | 'approval_requested'
  | 'approval_decided'
  | 'merge_started'
  | 'merge_complete'
  | 'deploy_started'
  | 'deploy_complete'
  | 'blocker_added'
  | 'blocker_cleared'
  | 'completed'
  | 'archived'
  | 'note';
export type FlightDeckPgWorkroomEventVisibility = 'room' | 'workspace' | 'private';
export type FlightDeckPgWorkroomLinkType =
  | 'pull_request'
  | 'file'
  | 'doc'
  | 'task'
  | 'artifact'
  | 'app_target'
  | 'preview_url'
  | 'production_url'
  | 'approval'
  | 'deployment'
  | 'thread'
  | 'message'
  | 'external_url';
export type FlightDeckPgApprovalTargetType = 'workroom' | (string & {});
export type FlightDeckPgApprovalAction = 'production_merge' | (string & {});
export type FlightDeckPgApprovalStatus = 'requested' | 'in_review' | 'approved' | 'rejected' | 'superseded' | 'cancelled';
export type FlightDeckPgPermissionResourceType =
  | FlightDeckPgGrantResourceType
  | 'thread'
  | 'task'
  | 'doc'
  | 'file'
  | 'daily_note'
  | 'approval'
  | 'app';

export type FlightDeckPgIsoTimestamp = string;

export interface FlightDeckPgAgentChatConfig {
  enabled: boolean;
  context_prompt: string;
  activation: 'mention_then_continue';
}

export interface FlightDeckPgCommentMention {
  type: 'agent' | 'person';
  actor_id: string;
  npub: string;
  label?: string;
}

export interface FlightDeckPgAgentMention {
  type: 'agent';
  actor_id: string;
  npub: string;
  label?: string;
}

export interface FlightDeckPgMessageRevisionRequest {
  body: string;
  row_version: number;
  mentions?: Array<{ type: 'agent' | 'person'; npub: string; label?: string }>;
  metadata?: Record<string, unknown>;
  message_signature: Record<string, unknown>;
}

export interface FlightDeckPgMessageRevisionEventPayload {
  event_type: 'message.revised';
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  thread_id: string | null;
  entity_type: 'message';
  entity_id: string;
  message_id: string;
  revision: number;
  revision_idempotency_key: string;
  actor_id: string;
  actor_npub: string;
  mentions: FlightDeckPgAgentMention[];
  newly_added_mentions: FlightDeckPgAgentMention[];
  updated_at: Date;
}

export interface FlightDeckPgWorkroomRepoConfig {
  provider?: 'github' | string;
  owner?: string;
  name?: string;
  url?: string;
  [key: string]: unknown;
}

export interface FlightDeckPgWorkroomBranchConfig {
  integration?: string;
  production?: string;
  [key: string]: unknown;
}

export interface FlightDeckPgWorkroomAppTarget {
  autopilot_npub?: string;
  app_id?: string;
  label?: string;
  url_mode?: 'generated' | 'custom_domain' | 'manual' | string;
  url?: string;
  requires_human_approval?: boolean;
  [key: string]: unknown;
}

export interface FlightDeckPgWorkroomAppTargets {
  preview?: FlightDeckPgWorkroomAppTarget;
  production?: FlightDeckPgWorkroomAppTarget;
  [key: string]: unknown;
}

export interface FlightDeckPgWorkroomApprovalPolicy {
  merge_to_production_requires_human?: boolean;
  production_deploy_requires_human?: boolean;
  restart_production_requires_human?: boolean;
  human_approver_npubs?: string[];
  [key: string]: unknown;
}

export interface FlightDeckPgWorkroomArchivePolicy {
  retention?: 'keep' | string;
  [key: string]: unknown;
}

export interface FlightDeckPgProductionMergeApprovalMetadata {
  repo?: string | FlightDeckPgWorkroomRepoConfig;
  from_branch?: string;
  to_branch?: string;
  commit?: string;
  preview_url?: string;
  requested_by?: string;
  integration_autopilot_npub?: string;
  [key: string]: unknown;
}

export interface FlightDeckPgActor {
  id: string;
  npub: string;
  kind: FlightDeckPgActorKind;
  display_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface FlightDeckPgWorkspace {
  id: string;
  tower_service_npub: string;
  workspace_service_npub: string;
  workspace_owner_npub: string;
  app_npub: string;
  name: string;
  slug: string;
  description: string | null;
  avatar_url: string | null;
  metadata: Record<string, unknown>;
  v4_workspace_id: string | null;
  created_by_actor_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface FlightDeckPgWorkspaceMembership {
  workspace_id: string;
  actor_id: string;
  role: FlightDeckPgWorkspaceRole;
  created_by_actor_id: string | null;
  created_at: Date;
}

export interface FlightDeckPgCanvasViewport {
  x: number;
  y: number;
  scale: number;
}

export interface FlightDeckPgCanvasLayout {
  task_tree?: {root_task_id: string | null; collapsed: string[]; upstream: string[]; viewport: {x:number;y:number;scale:number}; instance_id: string | null};
  x: number;
  y: number;
  width: number;
  height: number;
  z: number;
}

export interface FlightDeckPgCanvas {
  id: string;
  workspace_id: string;
  title: string;
  position: number;
  visibility_mode: FlightDeckPgCanvasVisibilityMode;
  viewport: FlightDeckPgCanvasViewport;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgCanvasVisibilityPrincipal {
  workspace_id: string;
  canvas_id: string;
  principal_type: FlightDeckPgPrincipalType;
  principal_actor_id: string | null;
  principal_group_id: string | null;
  created_by_actor_id: string;
  created_at: Date;
}

export interface FlightDeckPgCanvasNaplet {
  id: string;
  workspace_id: string;
  canvas_id: string;
  source_type: FlightDeckPgCanvasSourceType;
  source_id: string;
  /** HTML only: NULL follows the File's current version; a version id pins it. */
  source_version_id?: string | null;
  display_title: string | null;
  layout: FlightDeckPgCanvasLayout;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgCanvasElement {
  id: string;
  workspace_id: string;
  canvas_id: string;
  kind: FlightDeckPgCanvasElementKind;
  layout: FlightDeckPgCanvasLayout;
  data: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgGroup {
  id: string;
  workspace_id: string;
  name: string;
  kind: FlightDeckPgGroupKind;
  created_by_actor_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface FlightDeckPgScope {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  kind: FlightDeckPgScopeKind;
  created_by_actor_id: string | null;
  owner_actor_id: string | null;
  owner_group_id: string | null;
  default_channel_id: string | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

export interface FlightDeckPgChannel {
  id: string;
  workspace_id: string;
  scope_id: string;
  name: string;
  description: string | null;
  metadata: Record<string, unknown>;
  kind: FlightDeckPgChannelKind;
  position: number | null;
  created_by_actor_id: string | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

export interface FlightDeckPgPermissionDefinition {
  permission: string;
  resource_type: FlightDeckPgPermissionResourceType;
  description: string | null;
  created_at: Date;
}

export interface FlightDeckPgPermissionGrant {
  id: string;
  workspace_id: string;
  principal_type: FlightDeckPgPrincipalType;
  principal_actor_id: string | null;
  principal_group_id: string | null;
  resource_type: FlightDeckPgGrantResourceType;
  resource_scope_id: string | null;
  resource_channel_id: string | null;
  permission: string;
  created_by_actor_id: string | null;
  created_at: Date;
  revoked_at: Date | null;
}

export interface FlightDeckPgAttention {
  policy_version: 1;
  last_activity_actor_id?: string;
  body_actor_id?: string;
  body_activity_version: number;
  mention_activity_versions: Record<string, number>;
  comment_activity_versions?: Record<string, number>;
}

export interface FlightDeckPgTask {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  thread_id: string | null;
  title: string;
  description: string | null;
  state: FlightDeckPgTaskState;
  priority: FlightDeckPgTaskPriority;
  /** assigned_to_npub is the canonical zero-or-one primary; null clears assignment. */
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  activity_version: number;
  attention?: FlightDeckPgAttention;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  deleted_at: Date | null;
}

/** PATCH of the canonical thread. Metadata is a full replacement, bounded to
 * 65536 UTF-8 JSON bytes / depth 32 / 8192 values, and requires row_version CAS.
 * Omitting title or metadata preserves it. Application keys grant no access. */
export interface FlightDeckPgThreadUpdate {
  title?: string;
  metadata?: Record<string, unknown>;
  row_version?: number;
}

/** Opt-in existing-channel-thread creation extension. Discover pg_thread_source_adoption_v1 before writing. */
export interface FlightDeckPgThreadSourceAdoptionRequest {
  title: string;
  source_message_id: string;
  adopt_source_message: true;
  source_row_version: number;
  metadata?: Record<string, unknown>;
}

export interface FlightDeckPgThread {
  attention?: FlightDeckPgAttention;
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  source_message_id: string | null;
  parent_thread_id: string | null;
  branch_point_message_id: string | null;
  client_request_id: string | null;
  client_request_hash: string | null;
  title: string;
  latest: string | null;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  activity_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgMessage {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  thread_id: string | null;
  body: string;
  client_request_id: string | null;
  client_request_hash: string | null;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

/** Wire response for the narrow authorized message reference lookup. Uses the
 * same serialized message/thread fields as existing typed PG endpoints. */
export interface FlightDeckPgMessageLookupResponse {
  identity: FlightDeckPgIdentityFields;
  channel_id: string;
  thread_id: string | null;
  message: FlightDeckPgMessageLookupWire<ReturnType<typeof import('./services/flightdeck-pg-api').serializeFlightDeckPgMessage>>;
  thread: FlightDeckPgMessageLookupWire<ReturnType<typeof import('./services/flightdeck-pg-api').serializeFlightDeckPgThread>> | null;
}

type FlightDeckPgMessageLookupWire<T> = {
  [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K];
};

export interface FlightDeckPgMessageAttachment {
  storage_object_id: string;
  kind?: string;
  filename?: string;
  content_type?: string;
  size_bytes?: number;
  [key: string]: unknown;
}

export interface FlightDeckPgDoc {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  storage_object_id: string;
  title: string;
  summary: string | null;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  activity_version: number;
  attention?: FlightDeckPgAttention;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  deleted_at: Date | null;
}

export type FlightDeckPgDocRecoveryReason =
  | 'base_unavailable'
  | 'stale_base'
  | 'base_version_mismatch'
  | 'base_body_mismatch'
  | 'head_body_unverifiable';

export type FlightDeckPgDocRecoveryState = 'open' | 'promoted' | 'discarded';

export interface FlightDeckPgDocVersionIdentity {
  version_id: string;
  row_version: number;
  storage_object_id: string;
  body_sha256_hex: string | null;
  size_bytes: number | null;
}

export interface FlightDeckPgDocRecoveryVersion {
  id: string;
  workspace_id: string;
  doc_id: string;
  scope_id: string;
  channel_id: string;
  storage_object_id: string;
  reason_code: FlightDeckPgDocRecoveryReason;
  base_row_version: number | null;
  base_version_id: string | null;
  base_body_sha256_hex: string | null;
  head_row_version: number;
  head_version_id: string;
  head_storage_object_id: string;
  head_body_sha256_hex: string | null;
  submitted_body_sha256_hex: string;
  submitted_patch: Record<string, unknown>;
  idempotency_key: string;
  resolution_state: FlightDeckPgDocRecoveryState;
  created_by_actor_id: string;
  created_by_signer_npub: string;
  resolved_by_actor_id: string | null;
  resolved_by_signer_npub: string | null;
  resolved_at: Date | null;
  resolution_head_row_version: number | null;
  resolution_metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export type FlightDeckPgResourceViewStateType = 'thread' | 'task' | 'document' | 'file';

export interface FlightDeckPgResourceViewState {
  /** Exact direct-human mention position, independent of ordinary activity and assignment attention. */
  mention_activity_version?: number;
  channel_mentions_only?: boolean;
  /** Derived attention fields; the stored viewed_activity_version remains authoritative. */
  attention_policy_version?: 1;
  attention_activity_version?: number;
  attention_unread?: boolean;
  activity_version?: number;
  workspace_id: string;
  viewer_actor_id: string;
  resource_type: FlightDeckPgResourceViewStateType;
  resource_id: string;
  scope_id: string;
  channel_id: string;
  viewed_activity_version: number;
  inbox_dismissed_activity_version?: number | null;
  inbox_unread_activity_version?: number | null;
  inbox_version?: number;
  row_version: number;
  created_at: Date;
  updated_at: Date;
}

/** Builtin rich File formats. Metadata is descriptive and grants no authority. */
export type FlightDeckPgArtefactType = 'html' | 'excalidraw';
export interface FlightDeckPgArtefactMetadata {
  schema_version: 1;
  type: FlightDeckPgArtefactType;
  format_version: 1;
  editor_id: 'builtin.html' | 'builtin.excalidraw';
  template_id?: string;
  style_id?: string;
}

export interface FlightDeckPgFile {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  folder_id: string | null;
  storage_object_id: string;
  current_version_id: string | null;
  display_name: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  deleted_at: Date | null;
  deleted_by_actor_id: string | null;
}

export interface FlightDeckPgFileVersion {
  id: string;
  workspace_id: string;
  file_id: string;
  version_number: number;
  storage_object_id: string;
  base_version_id: string | null;
  operation: 'created' | 'replaced' | 'deleted' | 'restored';
  created_by_actor_id: string;
  created_at: Date;
  /** Optional author note for this version (trimmed, at most 280 characters). */
  summary?: string | null;
}

export interface FlightDeckPgFileFolder {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  parent_folder_id: string | null;
  title: string;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  deleted_by_actor_id: string | null;
}

export interface FlightDeckPgAudioNote {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  thread_id: string | null;
  target_type: FlightDeckPgAudioNoteTargetType | null;
  target_id: string | null;
  storage_object_id: string;
  title: string | null;
  mime_type: string;
  duration_seconds: string | number | null;
  size_bytes: string | number | null;
  media_encryption: Record<string, unknown>;
  waveform_preview: unknown[];
  transcript_preview: string | null;
  transcript: string | null;
  transcript_status: string | null;
  summary: string | null;
  metadata: Record<string, unknown>;
  record_state: 'active' | 'archived';
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgDailyNote {
  id: string;
  workspace_id: string;
  owner_actor_id: string;
  scope_id: string | null;
  channel_id: string | null;
  note_date: string | Date;
  title: string;
  body: string | null;
  focus: string | null;
  items: unknown[];
  status: FlightDeckPgDailyNoteStatus;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgPersonalWapp {
  id: string;
  workspace_id: string;
  owner_actor_id: string;
  scope_id: string | null;
  channel_id: string | null;
  title: string;
  description: string | null;
  launch_url: string;
  icon_url: string | null;
  app_id: string | null;
  wapp_id: string | null;
  source_wingman_url: string | null;
  sort_order: number;
  status: FlightDeckPgPersonalWappStatus;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgTaskComment {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  task_id: string;
  thread_id: string | null;
  body: string;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgDocComment {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  doc_id: string;
  parent_comment_id: string | null;
  body: string;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgTaskAssignment {
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  task_id: string;
  actor_id: string;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgTaskWatcher extends FlightDeckPgTaskAssignment {}

export interface FlightDeckPgReaction {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  target_type: FlightDeckPgReactionTargetType;
  target_id: string;
  emoji: string;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgResponseActivity {
  id: string;
  workspace_id: string;
  scope_id: string | null;
  channel_id: string | null;
  target_type: FlightDeckPgResponseActivityTargetType;
  target_id: string;
  thread_id: string | null;
  task_id: string | null;
  doc_id: string | null;
  parent_comment_id: string | null;
  actor_id: string | null;
  actor_npub: string | null;
  activity_type: string;
  status: FlightDeckPgResponseActivityStatus;
  severity: FlightDeckPgResponseActivitySeverity;
  label: string | null;
  message: string | null;
  pipeline_run_id: string | null;
  source_message_id: string | null;
  metadata: Record<string, unknown>;
  row_version: number;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
  cleared_at: Date | null;
}

export interface FlightDeckPgAgentActivity {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  thread_id: string;
  trigger_message_id: string;
  turn_id: string | null;
  session_id: string;
  activity_id: string;
  agent_npub: string;
  publisher_actor_id: string;
  state: FlightDeckPgAgentActivityState;
  label: string | null;
  summary: string | null;
  body: string | null;
  visibility: 'user_visible';
  sequence: number;
  expires_at: Date;
  last_heartbeat_at: Date;
  lease_expires_at: Date;
  blocked_by_turn_id: string | null;
  queue_position: number | null;
  terminal_at: Date | null;
  /** Lease generation. Only an explicit challenged resume advances it (v1 revival also bumps it). */
  lease_epoch: number;
  /** Renewal order inside one epoch; independent of the canonical state/commentary sequence. */
  lease_sequence: number;
  /** Set once Tower observed the lease deadline pass for the current epoch. */
  expired_at: Date | null;
  /** 1 = legacy PUT renews the lease; 2 = only /lease renew/resume moves it. */
  contract_version: 1 | 2;
  /** Server-internal; never serialized. */
  lease_resume_challenge_sha256?: string | null;
  lease_resume_challenge_expires_at?: Date | null;
  lease_resume_last_challenge_sha256?: string | null;
  created_at: Date;
  updated_at: Date;
  commentary_history?: FlightDeckPgAgentActivityCommentary[];
  commentary_next_before_sequence?: number | null;
  commentary_next_after_sequence?: number | null;
  commentary_cursor?: string;
  commentary_next_cursor?: string | null;
  cursor_created_at?: string;
}

export interface FlightDeckPgAgentActivityCommentary {
  id: string;
  workspace_id: string;
  agent_activity_id: string;
  turn_id: string;
  activity_id: string;
  state: 'working';
  label: string | null;
  summary: string | null;
  body: string | null;
  visibility: 'user_visible';
  sequence: number;
  delivery_cursor: string;
  created_at: Date;
  updated_at: Date;
}

export interface FlightDeckPgInvocationRecipient {
  type: FlightDeckPgInvocationRecipientType;
  npub: string;
  actor_id: string | null;
  status: FlightDeckPgInvocationRecipientStatus;
  metadata?: Record<string, unknown>;
}

export interface FlightDeckPgInvocationTarget {
  type: FlightDeckPgInvocationTargetType;
  id: string;
  title?: string | null;
  metadata?: Record<string, unknown>;
}

export interface FlightDeckPgInvocation {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  created_by_actor_id: string;
  prompt: string;
  recipients: FlightDeckPgInvocationRecipient[];
  targets: FlightDeckPgInvocationTarget[];
  status: FlightDeckPgInvocationStatus;
  metadata: Record<string, unknown>;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}

export interface FlightDeckPgFullDocumentReviewRequest {
  scope_id: string;
  channel_id: string;
  prompt: string;
  trigger: 'full_document_review_requested';
  client_request_id: string;
  recipients: [FlightDeckPgInvocationRecipient];
  targets: [FlightDeckPgInvocationTarget];
  metadata?: Record<string, unknown>;
}

export interface FlightDeckPgWorkroom {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  thread_id: string | null;
  title: string;
  goal: string;
  status: FlightDeckPgWorkroomStatus;
  integration_autopilot_npub: string | null;
  repo: FlightDeckPgWorkroomRepoConfig;
  branches: FlightDeckPgWorkroomBranchConfig;
  app_targets: FlightDeckPgWorkroomAppTargets;
  approval_policy: FlightDeckPgWorkroomApprovalPolicy;
  archive_policy: FlightDeckPgWorkroomArchivePolicy;
  metadata: Record<string, unknown>;
  created_by_actor_id: string;
  updated_by_actor_id: string;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
  archived_at: Date | null;
  deleted_at: Date | null;
}

export interface FlightDeckPgSerializedWorkroom extends Omit<FlightDeckPgWorkroom, 'created_at' | 'updated_at' | 'completed_at' | 'archived_at' | 'deleted_at'> {
  created_at: FlightDeckPgIsoTimestamp;
  updated_at: FlightDeckPgIsoTimestamp;
  completed_at: FlightDeckPgIsoTimestamp | null;
  archived_at: FlightDeckPgIsoTimestamp | null;
  deleted_at: FlightDeckPgIsoTimestamp | null;
}

export interface FlightDeckPgWorkroomParticipant {
  id: string;
  workspace_id: string;
  workroom_id: string;
  actor_npub: string;
  actor_id: string | null;
  kind: FlightDeckPgWorkroomParticipantKind;
  role: FlightDeckPgWorkroomParticipantRole;
  label: string | null;
  status: FlightDeckPgWorkroomParticipantStatus;
  access_status: FlightDeckPgWorkroomAccessStatus;
  access_issue: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface FlightDeckPgSerializedWorkroomParticipant extends Omit<FlightDeckPgWorkroomParticipant, 'created_at' | 'updated_at'> {
  created_at: FlightDeckPgIsoTimestamp;
  updated_at: FlightDeckPgIsoTimestamp;
}

export interface FlightDeckPgWorkroomEvent {
  id: string;
  workspace_id: string;
  workroom_id: string;
  scope_id: string;
  channel_id: string;
  event_type: FlightDeckPgWorkroomEventType;
  actor_npub: string | null;
  actor_id: string | null;
  target_type: string | null;
  target_ref: string | null;
  title: string | null;
  body: string | null;
  payload: Record<string, unknown>;
  visibility: FlightDeckPgWorkroomEventVisibility;
  created_at: Date;
}

export interface FlightDeckPgSerializedWorkroomEvent extends Omit<FlightDeckPgWorkroomEvent, 'created_at'> {
  created_at: FlightDeckPgIsoTimestamp;
}

export interface FlightDeckPgTypedApproval {
  id: string;
  workspace_id: string;
  scope_id: string | null;
  channel_id: string | null;
  target_type: FlightDeckPgApprovalTargetType;
  target_id: string;
  action: FlightDeckPgApprovalAction;
  status: FlightDeckPgApprovalStatus;
  title: string | null;
  summary: string | null;
  requested_by_actor_id: string;
  requested_by_npub: string;
  reviewer_actor_id: string | null;
  reviewer_npub: string | null;
  approver_actor_id: string | null;
  approver_npub: string | null;
  decision_note: string | null;
  metadata: Record<string, unknown>;
  row_version: number;
  requested_at: Date;
  reviewed_at: Date | null;
  approved_at: Date | null;
  rejected_at: Date | null;
  superseded_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface FlightDeckPgSerializedTypedApproval extends Omit<
  FlightDeckPgTypedApproval,
  | 'requested_at'
  | 'reviewed_at'
  | 'approved_at'
  | 'rejected_at'
  | 'superseded_at'
  | 'cancelled_at'
  | 'created_at'
  | 'updated_at'
> {
  requested_at: FlightDeckPgIsoTimestamp;
  reviewed_at: FlightDeckPgIsoTimestamp | null;
  approved_at: FlightDeckPgIsoTimestamp | null;
  rejected_at: FlightDeckPgIsoTimestamp | null;
  superseded_at: FlightDeckPgIsoTimestamp | null;
  cancelled_at: FlightDeckPgIsoTimestamp | null;
  created_at: FlightDeckPgIsoTimestamp;
  updated_at: FlightDeckPgIsoTimestamp;
}

export interface FlightDeckPgWorkroomLink {
  id: string;
  workspace_id: string;
  workroom_id: string;
  scope_id: string;
  channel_id: string;
  link_type: FlightDeckPgWorkroomLinkType;
  target_type: string;
  target_id: string | null;
  external_url: string | null;
  label: string | null;
  status: string | null;
  metadata: Record<string, unknown>;
  created_by_actor_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface FlightDeckPgSerializedWorkroomLink extends Omit<FlightDeckPgWorkroomLink, 'created_at' | 'updated_at'> {
  created_at: FlightDeckPgIsoTimestamp;
  updated_at: FlightDeckPgIsoTimestamp;
}

export interface FlightDeckPgStorageLink {
  id: string;
  workspace_id: string;
  scope_id: string;
  channel_id: string;
  entity_type: FlightDeckPgStorageEntityType;
  entity_id: string | null;
  storage_object_id: string;
  metadata: Record<string, unknown>;
  created_by_actor_id: string | null;
  created_at: Date;
  deleted_at: Date | null;
}

export interface FlightDeckPgOutboxEvent {
  id: string;
  workspace_id: string;
  scope_id: string | null;
  channel_id: string | null;
  actor_id: string | null;
  event_type: string;
  entity_type: FlightDeckPgTaskEntityType | FlightDeckPgChatEntityType | string;
  entity_id: string | null;
  operation: FlightDeckPgOutboxOperation | string;
  entity_row_version: number | null;
  payload: Record<string, unknown>;
  status: FlightDeckPgOutboxStatus;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  processed_at: Date | null;
}

export type WorkspaceAppRowVisibility = 'private' | 'group' | 'workspace';

export interface WorkspaceAppRow {
  id: string;
  workspace_owner_npub: string;
  app_npub: string;
  collection: string;
  row_id: string;
  owner_npub: string;
  visibility: WorkspaceAppRowVisibility;
  group_id: string | null;
  data: unknown;
  metadata: Record<string, unknown>;
  created_by_npub: string;
  updated_by_npub: string;
  created_at: Date;
  updated_at: Date;
}

export interface WorkspaceAppRowResponse {
  id: string;
  workspace_owner_npub: string;
  app_npub: string;
  collection: string;
  row_id: string;
  owner_npub: string;
  visibility: WorkspaceAppRowVisibility;
  group_id: string | null;
  data: unknown;
  metadata: Record<string, unknown>;
  created_by_npub: string;
  updated_by_npub: string;
  created_at: string;
  updated_at: string;
}

export interface CreateWorkspaceAppRowInput {
  row_id?: string;
  owner_npub?: string;
  visibility?: WorkspaceAppRowVisibility;
  group_id?: string | null;
  data?: unknown;
  metadata?: Record<string, unknown>;
}

export interface UpdateWorkspaceAppRowInput {
  visibility?: WorkspaceAppRowVisibility;
  group_id?: string | null;
  data?: unknown;
  metadata?: Record<string, unknown>;
}

/** Workspace-UUID-bound envelope used by Flight Deck PG app-row routes. */
export interface FlightDeckPgWorkspaceAppRowsResponse {
  identity: FlightDeckPgIdentityFields;
  workspace_id: string;
  workspace_owner_npub: string;
  app_npub: string;
  collection: string;
  rows: WorkspaceAppRowResponse[];
}

/** Workspace-UUID-bound single-row envelope used by Flight Deck PG app-row routes. */
export interface FlightDeckPgWorkspaceAppRowResponse {
  identity: FlightDeckPgIdentityFields;
  workspace_id: string;
  workspace_owner_npub: string;
  app_npub: string;
  collection: string;
  row: WorkspaceAppRowResponse;
}

// ---- Graph Memory ----

export type GraphMemoryVisibility = 'personal' | 'agent' | 'group' | 'workspace';

export interface GraphMemoryEntityInput {
  entity_type: string;
  entity_key: string;
  display_name?: string;
  relation?: string;
  weight?: number;
  metadata?: Record<string, unknown>;
}

export interface GraphMemoryAclInput {
  principal_npub?: string;
  actor_npub?: string;
  group_id?: string;
  access: 'read' | 'write' | 'owner';
}

export interface CreateGraphMemoryInput {
  workspace_owner_npub?: string;
  visibility: GraphMemoryVisibility;
  owner_npub?: string;
  actor_npub?: string;
  source_app_npub?: string;
  group_id?: string;
  memory_type: string;
  title?: string | null;
  summary?: string | null;
  body_ciphertext: string;
  metadata?: Record<string, unknown>;
  entities?: GraphMemoryEntityInput[];
  acl?: GraphMemoryAclInput[];
}

export interface GraphMemory {
  id: string;
  workspace_owner_npub: string | null;
  owner_npub: string | null;
  actor_npub: string | null;
  source_app_npub: string | null;
  group_id: string | null;
  visibility: GraphMemoryVisibility;
  memory_type: string;
  title: string | null;
  summary: string | null;
  body_ciphertext: string;
  metadata: Record<string, unknown>;
  created_by_npub: string;
  updated_by_npub: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ListGraphMemoriesFilters {
  workspace_owner_npub?: string;
  visibility?: GraphMemoryVisibility;
  memory_type?: string;
  owner_npub?: string;
  actor_npub?: string;
  source_app_npub?: string;
  group_id?: string;
  limit?: number;
  offset?: number;
}

// ---- Native Graph ----

export type NativeGraphVisibility = 'personal' | 'agent' | 'group';

export interface NativeGraphScopeInput {
  workspace_owner_npub?: string;
  visibility: NativeGraphVisibility;
  owner_npub?: string;
  actor_npub?: string;
  source_app_npub?: string;
  group_id?: string;
}

export interface GraphNodeInput {
  external_id: string;
  labels?: string[];
  node_type?: string;
  properties?: Record<string, unknown>;
  property_mode?: 'merge' | 'replace';
}

export interface GraphEdgeInput {
  external_id?: string;
  from_external_id: string;
  to_external_id: string;
  relationship_type: string;
  properties?: Record<string, unknown>;
  property_mode?: 'merge' | 'replace';
}

export interface GraphSchemaSnapshotInput {
  schema_kind?: string;
  schema: Record<string, unknown>;
}

export interface GraphBulkImportInput extends NativeGraphScopeInput {
  run_id: string;
  source: string;
  metadata?: Record<string, unknown>;
  schema?: GraphSchemaSnapshotInput | Record<string, unknown>;
  nodes?: GraphNodeInput[];
  edges?: GraphEdgeInput[];
}

export interface GraphBulkNodesInput extends NativeGraphScopeInput {
  run_id?: string;
  source: string;
  nodes: GraphNodeInput[];
}

export interface GraphBulkEdgesInput extends NativeGraphScopeInput {
  run_id?: string;
  source: string;
  edges: GraphEdgeInput[];
}

export type GraphRepositoryDeltaMode = 'incremental' | 'full_rebuild';

export interface GraphRepositoryDeltaInput extends NativeGraphScopeInput {
  source: string;
  corpus_id: string;
  repository_id: string;
  base_sha?: string | null;
  head_sha: string;
  schema_version: string;
  mode: GraphRepositoryDeltaMode;
  parser_metadata?: Record<string, unknown>;
  index_metadata?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  schema?: GraphSchemaSnapshotInput | Record<string, unknown>;
  nodes?: GraphNodeInput[];
  edges?: GraphEdgeInput[];
  delete_node_external_ids?: string[];
  delete_edge_external_ids?: string[];
}

export interface NativeGraphRepositoryCheckpoint {
  source: string;
  corpus_id: string;
  repository_id: string;
  head_sha: string;
  schema_version: string;
  parser_metadata: Record<string, unknown>;
  index_metadata: Record<string, unknown>;
  updated_at: Date;
}

export interface ListNativeGraphRepositoryCheckpointsFilters {
  workspace_owner_npub?: string;
  visibility?: NativeGraphVisibility;
  owner_npub?: string;
  actor_npub?: string;
  source_app_npub?: string;
  group_id?: string;
  source: string;
  corpus_id?: string;
  repository_id?: string;
  limit?: number;
}

export interface NativeGraphNode {
  id: string;
  external_id: string;
  source: string;
  run_id: string | null;
  node_type: string | null;
  labels: string[];
  properties: Record<string, unknown>;
  workspace_owner_npub: string | null;
  owner_npub: string | null;
  actor_npub: string | null;
  source_app_npub: string | null;
  group_id: string | null;
  visibility: NativeGraphVisibility;
  created_by_npub: string;
  updated_by_npub: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface NativeGraphEdge {
  id: string;
  external_id: string;
  source: string;
  run_id: string | null;
  source_node_id: string;
  target_node_id: string;
  from_external_id?: string;
  to_external_id?: string;
  relationship_type: string;
  properties: Record<string, unknown>;
  workspace_owner_npub: string | null;
  owner_npub: string | null;
  actor_npub: string | null;
  source_app_npub: string | null;
  group_id: string | null;
  visibility: NativeGraphVisibility;
  created_by_npub: string;
  updated_by_npub: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface NativeGraphImportRun {
  id: string;
  run_id: string;
  source: string;
  workspace_owner_npub: string | null;
  owner_npub: string | null;
  actor_npub: string | null;
  source_app_npub: string | null;
  group_id: string | null;
  visibility: NativeGraphVisibility;
  status: 'pending' | 'running' | 'completed' | 'failed';
  nodes_upserted: number;
  edges_upserted: number;
  schema_upserted: number;
  metadata: Record<string, unknown>;
  created_by_npub: string;
  updated_by_npub: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ListNativeGraphFilters {
  workspace_owner_npub?: string;
  visibility?: NativeGraphVisibility;
  owner_npub?: string;
  actor_npub?: string;
  source_app_npub?: string;
  group_id?: string;
  source?: string;
  run_id?: string;
  label?: string;
  relationship_type?: string;
  limit?: number;
  offset?: number;
}

export interface SearchNativeGraphInput {
  q: string;
  workspace_owner_npub?: string;
  visibility?: NativeGraphVisibility | GraphMemoryVisibility;
  owner_npub?: string;
  actor_npub?: string;
  source_app_npub?: string;
  group_id?: string;
  source?: string;
  label?: string;
  relationship_type?: string;
  limit?: number;
}

export type GraphSearchResult =
  | {
      kind: 'node';
      score: number;
      id: string;
      external_id: string;
      source: string;
      labels: string[];
      title: string | null;
      summary: string | null;
      properties: Record<string, unknown>;
    }
  | {
      kind: 'edge';
      score: number;
      id: string;
      external_id: string;
      source: string;
      relationship_type: string;
      from_external_id: string;
      to_external_id: string;
      summary: string;
      properties: Record<string, unknown>;
    }
  | {
      kind: 'memory';
      score: number;
      id: string;
      memory_type: string;
      title: string | null;
      summary: string | null;
      properties: Record<string, unknown>;
    };

export interface GraphSearchResponse {
  query: string;
  results: GraphSearchResult[];
  total: number;
  limit: number;
}

export interface V4GroupMember {
  id: string;
  group_id: string;
  member_npub: string;
  created_at: Date;
}

export interface V4GroupMemberKey {
  id: string;
  group_id: string;
  member_npub: string;
  wrapped_group_nsec: string;
  wrapped_by_npub: string;
  approved_by_npub: string;
  key_version: number;
  created_at: Date;
  revoked_at: Date | null;
}

export interface MemberKeyInput {
  member_npub: string;
  wrapped_group_nsec: string;
  wrapped_by_npub: string;
}

export interface CreateGroupInput {
  owner_npub: string;
  workspace_service_npub?: string;
  name: string;
  group_npub: string;
  group_kind?: string;
  private_member_npub?: string | null;
  member_keys: MemberKeyInput[];
}

export interface CreateWorkspaceInput {
  workspace_owner_npub: string;
  workspace_service_npub?: string;
  name: string;
  description?: string;
  wrapped_workspace_nsec: string;
  wrapped_by_npub: string;
  default_group_npub: string;
  default_group_name?: string;
  default_group_member_keys: MemberKeyInput[];
  admin_group_npub: string;
  admin_group_name?: string;
  admin_group_member_keys: MemberKeyInput[];
  private_group_npub: string;
  private_group_name?: string;
  private_group_member_keys: MemberKeyInput[];
}

export interface UpdateWorkspaceInput {
  name?: string;
  slug?: string;
  description?: string;
  avatar_url?: string | null;
}

export interface AddMemberInput {
  member_npub: string;
  wrapped_group_nsec: string;
  wrapped_by_npub: string;
}

export interface WrappedGroupKeyEntry {
  group_id: string;
  group_npub: string;
  epoch: number;
  name: string;
  member_npub: string;
  wrapped_group_nsec: string;
  wrapped_by_npub: string;
  approved_by_npub: string;
  key_version: number;
}

export interface UpdateGroupInput {
  name: string;
}

export interface RotateGroupEpochInput {
  group_npub: string;
  member_keys: MemberKeyInput[];
  name?: string;
}

export type AgentChatErrorCode =
  | 'workspace_access_denied'
  | 'workspace_key_missing'
  | 'workspace_key_revoked'
  | 'workspace_key_invalid'
  | 'group_membership_revoked'
  | 'group_key_missing'
  | 'group_key_epoch_stale'
  | 'record_pull_forbidden'
  | 'record_pull_not_found'
  | 'record_decrypt_failed'
  | 'sse_stream_forbidden'
  | 'sse_stream_lost'
  | 'interrupt_failed'
  | 'thread_unresolved';

export interface AgentChatErrorResponse {
  error: string;
  code: AgentChatErrorCode;
  status: number;
  reason_code?: AgentChatErrorCode;
  workspace_owner_npub?: string | null;
  workspace_service_npub?: string | null;
  user_npub?: string | null;
  signer_npub?: string | null;
  actor_npub?: string | null;
  ws_key_npub?: string | null;
  workspace_user_key_npub?: string | null;
  details?: Record<string, unknown>;
}

export interface WorkspaceListEntry {
  workspace_id: string;
  workspace_owner_npub: string;
  creator_npub: string;
  name: string;
  slug: string;
  description: string;
  avatar_url: string | null;
  default_group_id: string | null;
  default_group_npub: string | null;
  admin_group_id: string | null;
  admin_group_npub: string | null;
  private_group_id: string | null;
  private_group_npub: string | null;
  wrapped_workspace_nsec: string | null;
  wrapped_by_npub: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface StorageBlossomMetadata {
  blossom_url: string | null;
  blossom_auth: 'public' | 'nostr';
}

// ---- Public Nstack service discovery ----

export type NstackServiceId = 'tower' | 'relay' | 'blossom' | 'autopilot' | 'grasp';
export type NstackServiceAvailability = 'available' | 'unavailable' | 'unknown';

export interface NstackServiceDescriptor {
  transports?: {https?:string;fips?:{endpoint:string;peer_npub:string;port:number}};
  /** Selected FIPS routes require endpoint-scoped native peer pinning; no HTTPS fallback. */
  transport?: {kind:'fips';peer_npub:string;port:number};
  id: NstackServiceId;
  kind: 'tower' | 'nostr_relay' | 'blossom' | 'autopilot' | 'grasp';
  endpoint: string;
  version: string;
  protocols: string[];
  capabilities: string[];
  features: {
    nips?: number[];
    buds?: number[];
    grasps?: number[];
    private?: boolean;
  };
  availability: {
    status: NstackServiceAvailability;
    checked_at: string | null;
  };
}

export interface NstackServiceDiscoveryV1 {
  schema: 'org.wingman.nstack.services';
  schema_version: 1;
  generated_at: string;
  cache_ttl_seconds: number;
  stack: {
    tower_npub: string | null;
    name: string | null;
  };
  services: NstackServiceDescriptor[];
}

export interface ResourceMultipartCreate {
  client_mutation_id: string;
  file_name: string;
  content_type: string;
  size_bytes: number | null;
  sha256_hex: string | null;
}
export interface ResourceMultipartIdentity {
  size_bytes: number;
  sha256_hex: string;
}
export interface ResourceMultipartPart extends ResourceMultipartIdentity {
  part_number: number;
}
export interface ResourceMultipartSession {
  object_id: string;
  state: 'uploading' | 'verifying' | 'completed' | 'aborted' | 'expired' | 'failed';
  part_bytes: number;
  max_bytes: number;
  size_bytes: number | null;
  sha256_hex: string | null;
  expires_at: string;
  parts: ResourceMultipartPart[];
  completed_at: string | null;
}
export interface ResourceMultipartAuthorization {
  url: string;
  headers: { 'x-amz-checksum-sha256': string };
  expires_at: string;
}

export interface V4StorageObject {
  pg_transfer_channel_id?: string | null;
  /** Resource-bound objects bypass legacy access and require their current resource ACL. */
  core_resource_bound?: boolean;
  registered_app_npub?: string | null;
  pg_workspace_id?: string | null;
  id: string;
  owner_npub: string;
  owner_group_id: string | null;
  created_by_npub: string;
  access_group_ids: string[];
  is_public: boolean;
  file_name: string | null;
  content_type: string;
  size_bytes: number;
  sha256_hex: string | null;
  sha256_verified_etag?: string | null;
  storage_path: string;
  created_at: Date;
  completed_at: Date | null;
}

export interface PrepareStorageInput {
  owner_npub: string;
  owner_group_id?: string | null;
  access_group_ids?: string[] | null;
  is_public?: boolean;
  metadata?: Record<string, unknown> | null;
  content_type: string;
  size_bytes?: number | null;
  file_name?: string | null;
}

/** Same-object upload recovery. Completed objects return integrity metadata and no write URL. */
export interface StorageUploadDescriptor {
  object_id: string;
  upload_url: string | null;
  completed_at: string | null;
  size_bytes: number | string;
  sha256_hex: string | null;
}

export interface CompleteStorageInput {
  sha256_hex?: string | null;
  size_bytes?: number | null;
}

// ---- User Profiles ----

export interface UserProfile {
  user_npub: string;
  display_name: string | null;
  avatar_url: string | null;
  credit_balance: number;
  created_at: Date;
}

// ---- User Workspace Keys ----

export interface UserWorkspaceKey {
  user_npub: string;
  workspace_owner_npub: string;
  ws_key_npub: string;
  ws_key_epoch: number;
  active: boolean;
  device_label: string | null;
  device_platform: string | null;
  device_policy: Record<string, unknown>;
  last_seen_at: Date | null;
  revoked_at: Date | null;
  registered_at: Date;
}

export interface RegisterWorkspaceKeyInput {
  workspace_owner_npub: string;
  workspace_service_npub?: string;
  ws_key_npub: string;
  workspace_user_key_npub?: string;
  label?: string;
  device_label?: string;
  platform?: string;
  device_platform?: string;
  policy?: Record<string, unknown>;
  device_policy?: Record<string, unknown>;
}

export interface RotateWorkspaceKeyInput {
  workspace_owner_npub: string;
  workspace_service_npub?: string;
  new_ws_key_npub: string;
  new_workspace_user_key_npub?: string;
  old_ws_key_npub: string;
  old_workspace_user_key_npub?: string;
}

export interface WorkspaceKeyEntry {
  user_npub: string;
  workspace_owner_npub: string;
  workspace_service_npub?: string;
  ws_key_npub: string;
  workspace_user_key_npub?: string;
  ws_key_epoch: number;
  active: boolean;
  device_label?: string | null;
  device_platform?: string | null;
  device_policy?: Record<string, unknown>;
  last_seen_at?: Date | null;
  revoked_at?: Date | null;
  registered_at?: Date;
}

// ---- Tower Profile ----

export interface TowerProfile {
  tower_name: string | null;
  tower_description: string | null;
  updated_at: Date | null;
}

export interface UpdateTowerProfileInput {
  tower_name?: string | null;
  tower_description?: string | null;
}

// ---- Records ----

/**
 * Encrypted group payload for a single record version.
 * Each entry delivers the record content encrypted for a specific group epoch.
 *
 * - group_id: stable group UUID (preferred, resolved by Tower)
 * - group_epoch: integer epoch of the group key used for encryption
 * - group_npub: rotating Nostr pubkey of the group at that epoch
 * - ciphertext: NIP-44 encrypted inner payload (opaque to Tower)
 * - write: whether this group can update the record
 */
export interface GroupPayloadInput {
  group_id?: string;
  group_epoch?: number;
  group_npub: string;
  ciphertext: string;
  write: boolean;
}

/**
 * Inbound record for sync.
 *
 * - signature_npub: the NIP-98 signer — may be a workspace session key,
 *   not necessarily the user's real npub. Tower resolves it to the real
 *   user identity for ownership and membership checks.
 * - write_group_id: stable UUID of the group authorizing a non-owner write
 *   (preferred over write_group_npub).
 * - write_group_npub: rotating npub of the write group (legacy compatibility
 *   only; rejected when strict_group_id_writes is enabled).
 * - owner_payload: encrypted by the workspace session key (or real user
 *   key as fallback).
 * - group_payloads: per-group encrypted delivery, each encrypted with the
 *   group's current epoch key.
 */
export interface SyncRecordInput {
  record_id: string;
  owner_npub: string;
  workspace_service_npub?: string;
  user_npub?: string;
  ws_key_npub?: string;
  workspace_user_key_npub?: string;
  record_family_hash: string;
  version: number;
  previous_version: number;
  signature_npub: string;
  write_group_id?: string;
  write_group_npub?: string;
  force_write?: boolean;
  checkout?: {
    checkout_id: string;
    consume_on_success?: boolean;
  };
  owner_payload: { ciphertext: string };
  group_payloads?: GroupPayloadInput[];
}

export interface SyncRequestBody {
  owner_npub?: string;
  workspace_service_npub?: string;
  user_npub?: string;
  actor_npub?: string;
  viewer_npub?: string;
  signer_npub?: string;
  ws_key_npub?: string;
  workspace_user_key_npub?: string;
  strict_group_id_writes?: boolean;
  records: SyncRecordInput[];
  group_write_tokens?: Record<string, string>;
}

export interface V4Record {
  id: string;
  record_id: string;
  owner_npub: string;
  record_family_hash: string;
  version: number;
  previous_version: number;
  signature_npub: string;
  owner_ciphertext: string;
  created_at: Date;
  updated_at: Date;
}

export interface V4RecordGroupPayload {
  id: string;
  record_row_id: string;
  group_id: string | null;
  group_epoch: number | null;
  group_npub: string;
  ciphertext: string;
  can_write: boolean;
}

export interface RecordResponse {
  record_id: string;
  owner_npub: string;
  record_family_hash: string;
  version: number;
  previous_version: number;
  signature_npub: string;
  owner_payload: { ciphertext: string };
  group_payloads: {
    group_id?: string;
    group_epoch?: number;
    group_npub: string;
    ciphertext: string;
    write: boolean;
  }[];
  updated_at: string;
}

export interface V4RecordCheckout {
  checkout_id: string;
  workspace_service_npub: string;
  record_id: string;
  record_family_hash: string;
  idempotency_key: string | null;
  checked_out_by_user_npub: string;
  checked_out_by_workspace_user_key_npub: string | null;
  checked_out_at: Date;
  lease_expires_at: Date;
  state: 'checked_in' | 'checked_out' | 'expired';
  released_at: Date | null;
}

export interface RecordCheckoutState {
  checkout_id: string;
  state: 'checked_in' | 'checked_out';
  checked_out_by_user_npub?: string;
  checked_out_by_workspace_user_key_npub?: string | null;
  checked_out_at?: string;
  lease_expires_at?: string;
}

export interface AcquireRecordCheckoutInput {
  workspace_service_npub: string;
  user_npub: string;
  workspace_user_key_npub: string;
  record_id: string;
  record_family_hash: string;
  lease_seconds?: number;
  idempotency_key?: string;
}

export interface ReleaseRecordCheckoutInput {
  workspace_service_npub: string;
  user_npub: string;
  workspace_user_key_npub: string;
  record_id: string;
  record_family_hash: string;
  checkout_id: string;
}

export interface RenewRecordCheckoutInput extends ReleaseRecordCheckoutInput {
  lease_seconds?: number;
}

export interface RecordCheckoutResponse {
  record_id: string;
  record_family_hash: string;
  checkout: RecordCheckoutState;
}

export interface FetchRecordsInput {
  owner_npub: string;
  viewer_npub?: string;
  record_family_hash: string;
  since?: string;
  limit?: number;
  offset?: number;
}

export interface RecordsAuditInfo {
  workspace_owner_npub: string;
  workspace_service_npub: string;
  signer_npub: string;
  user_npub: string;
  viewer_npub: string;
  actor_npub: string;
  ws_key_npub: string | null;
  workspace_user_key_npub: string | null;
}

export interface PaginatedRecordsResponse {
  audit: RecordsAuditInfo;
  records: RecordResponse[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}

export interface PaginatedRecordsResult {
  records: RecordResponse[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}

export interface FetchRecordsSummaryInput {
  owner_npub: string;
  viewer_npub?: string;
  record_family_hash?: string;
  since?: string;
}

export interface RecordFamilySummary {
  record_family_hash: string;
  latest_updated_at: string;
  latest_record_count: number;
  count_since: number | null;
}

export interface SyncRejectedRecord {
  error: string;
  code: string;
  status: number;
  record_id: string;
  record_family_hash: string;
  workspace_service_npub: string;
  user_npub: string;
  workspace_user_key_npub: string | null;
  tower_latest_version?: number;
  required_previous_version?: number;
  received_previous_version?: number;
  checkout?: RecordCheckoutState;
  reason?: string;
}

export interface RecordsSummaryResponse {
  audit: RecordsAuditInfo;
  families: RecordFamilySummary[];
}

export interface SyncResult {
  synced: number;
  created: number;
  updated: number;
  rejected: SyncRejectedRecord[];
  warnings: {
    code: 'legacy_write_group_npub';
    message: string;
    record_id: string;
    field: 'write_group_npub';
    write_group_id?: string | null;
    write_group_npub: string;
  }[];
}

export interface HeartbeatRequestBody {
  owner_npub?: string;
  workspace_service_npub?: string;
  ws_key_npub?: string;
  workspace_user_key_npub?: string;
  viewer_npub?: string;
  family_cursors: Record<string, string | null>;
}

export interface HeartbeatResponse {
  audit: RecordsAuditInfo;
  stale_families: string[];
  server_cursors: Record<string, string>;
}

export interface HeartbeatCheckResult {
  stale_families: string[];
  server_cursors: Record<string, string>;
}

export interface RecordHistoryResponse {
  audit: RecordsAuditInfo;
  versions: RecordResponse[];
}

// Deprecated audit-only Git authority v1 types. No runtime routes or permissions.
// These historical permissions and resources are deliberately
// separate from Flight Deck channel grants.
export const gitRepositoryPermissions = [
  'git.repo.read',
  'git.repo.write',
  'git.branch.create',
  'git.repo.admin',
] as const;

export const gitInternalPermissions = [
  'git.capability.introspect',
  'git.capability.revoke',
] as const;

export const gitCapabilityScopes = [
  'git.fetch',
  'git.push.unprotected',
  'git.push.branch_create',
] as const;

export type GitRepositoryPermission = typeof gitRepositoryPermissions[number];
export type GitInternalPermission = typeof gitInternalPermissions[number];
export type GitCapabilityScope = typeof gitCapabilityScopes[number];
export type GitPermission = GitRepositoryPermission | GitInternalPermission;
export type GitResourceType = 'git-workspace' | 'git-repository' | 'git-capability';
export type GitService = 'upload-pack' | 'receive-pack';
export type GitPrincipalType = 'actor' | 'group';

export interface GitSharingMutation {
  expected_policy_revision: number;
  principal_type: GitPrincipalType;
  principal_id: string;
  // Actor bindings are immutable provider IDs, never usernames supplied by a form.
  forgejo_user_id?: number;
  access: 'read' | 'write' | 'admin' | 'none';
}

export interface GitSharingState {
  repository_id: string;
  workspace_id: string;
  policy_revision: number;
  ready: boolean;
  principals: Array<{ principal_type: GitPrincipalType; principal_id: string; label: string; forgejo_user_id?: number }>;
  grants: GitRepositoryGrant[];
}

export interface GitRepository {
  repository_id: string;
  workspace_id: string;
  git_namespace: string;
  git_path: string;
  scope_id: string | null;
  slug: string;
  display_name: string;
  description: string;
  visibility: 'private';
  default_branch: 'main';
  state: 'registered' | 'provisioning' | 'active' | 'archived';
  policy_revision: number;
  created_by_actor_id: string;
  created_at: string;
  updated_at: string;
}

export interface GitIssueAuthor {
  username: string;
  display_name: string | null;
}

export interface GitIssueLabel {
  name: string;
  color: string | null;
}

export interface GitIssue {
  issue_number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  url: string;
  author: GitIssueAuthor;
  labels: GitIssueLabel[];
  comment_count: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface GitIssueComment {
  comment_id: number;
  issue_number: number;
  body: string;
  url: string;
  author: GitIssueAuthor;
  created_at: string;
  updated_at: string;
}

export interface CreateGitIssueRequest {
  title: string;
  body?: string;
  correlation_id?: string;
}

export interface CreateGitIssueCommentRequest {
  body: string;
  correlation_id?: string;
}

export interface CreateGitRepositoryRequest {
  slug: string;
  display_name: string;
  description?: string;
  scope_id?: string | null;
}

export interface ClaimGitWorkspaceNamespaceRequest {
  namespace: string;
}

export interface GitWorkspaceNamespace {
  workspace_id: string;
  namespace: string;
  locked: boolean;
  created_at: string;
  updated_at: string;
}

export interface GitBranchPolicy {
  policy_id: string;
  ref_name: string;
  branch_class: 'main' | 'staging' | 'deployed' | 'work';
  protected: boolean;
  service_managed: boolean;
  allow_direct_push: boolean;
  allow_force_push: boolean;
  allow_delete: boolean;
  required_approvals: number;
  required_checks: string[];
  merge_methods: Array<'squash' | 'merge' | 'rebase'>;
}

export interface GitRepositoryPolicy {
  repository_id: string;
  policy_revision: number;
  branch_rules: GitBranchPolicy[];
}

export interface UpdateGitRepositoryPolicyRequest {
  expected_policy_revision: number;
  branch_rules: Array<Omit<GitBranchPolicy, 'policy_id'>>;
}

export interface GitRepositoryGrant {
  grant_id: string;
  repository_id: string;
  principal_type: GitPrincipalType;
  principal_actor_id: string | null;
  principal_group_id: string | null;
  permission: GitRepositoryPermission;
  ref_constraints: { prefixes: string[] };
  created_by_actor_id: string;
  created_at: string;
  revoked_by_actor_id: string | null;
  revoked_at: string | null;
}

export interface CreateGitRepositoryGrantRequest {
  principal_type: GitPrincipalType;
  principal_id: string;
  permission: GitRepositoryPermission;
  ref_constraints?: { prefixes?: string[] };
}

export interface GitCredentialExchangeRequest {
  repository_id: string;
  audience: string;
  /** Restricted compatibility fields. When present, all three are required. */
  actor_id?: string;
  service?: GitService;
  requested_scopes?: GitCapabilityScope[];
  autopilot_instance_npub?: string;
  session_id?: string;
  task_id?: string;
  workroom_id?: string;
  correlation_id?: string;
}

export interface GitCredentialExchangeResponse {
  capability_id: string;
  username: 'nostr';
  capability: string;
  repository_id: string;
  actor_id: string;
  signer_npub: string;
  audience: string;
  service: GitService | null;
  scopes: GitCapabilityScope[];
  policy_revision: number;
  expires_at: string;
}

export interface GitCapabilityIntrospectionRequest {
  capability: string;
  repository_id: string;
  audience: string;
  service: GitService;
  required_scope: GitCapabilityScope;
  correlation_id?: string;
}

export interface GitCapabilityIntrospectionResponse {
  active: boolean;
  reason_code: string;
  capability_id?: string;
  repository_id?: string;
  actor_id?: string;
  actor_username?: string;
  actor_display_name?: string;
  signer_npub?: string;
  audience?: string;
  service?: GitService;
  scopes?: GitCapabilityScope[];
  ref_constraints?: { prefixes: string[] };
  policy_revision?: number;
  expires_at?: string;
}

export interface UpdateGitActorUsernameRequest {
  username: string;
}

export interface GitActorBootstrap {
  actor_id: string;
  workspace_id: string;
  state: 'not_requested' | 'pending' | 'ready' | 'error';
  account_state: 'not_requested' | 'pending' | 'ready' | 'error';
  organization_state: 'pending' | 'ready' | 'error';
  last_error_code: string | null;
  actor_username: GitActorUsername;
}

export interface GitActorUsername {
  actor_id: string;
  username: string;
  applied_username: string;
  state: 'pending' | 'ready' | 'error';
  last_error_code: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface GitForgejoRepositoryBinding {
  repository_id: string;
  workspace_id: string;
  forgejo_owner: string;
  forgejo_repository: string;
  desired_policy_revision: number;
  applied_policy_revision: number | null;
  state: 'pending' | 'ready' | 'error';
  reconciled_at: string | null;
}

export interface GitForgejoWorkspaceBinding {
  desired_generation: number;
  workspace_id: string;
  forgejo_owner: string;
  state: 'pending' | 'ready' | 'error';
  reconciled_at: string | null;
}

export interface GitForgejoOrganizationActorAccess {
  actor_id: string;
  username: string;
  organization_role: 'owner' | 'member';
}

export interface GitForgejoOrganizationDesiredState extends GitForgejoWorkspaceBinding {
  display_name: string;
  actor_access: GitForgejoOrganizationActorAccess[];
  managed_usernames: string[];
}

export interface GitForgejoActorAccess {
  actor_id: string;
  shadow_username: string;
  display_name: string | null;
  permission: 'read' | 'write' | 'admin';
  organization_role: 'owner' | 'member';
}

export interface GitForgejoBrowserRepositoryAccess {
  repository_id: string;
  workspace_id: string;
  forgejo_owner: string;
  forgejo_repository: string;
  permission: 'read' | 'write' | 'admin';
}

export interface GitForgejoBrowserActorValidation {
  active: boolean;
  reason_code: string;
  actor_id?: string;
  actor_npub?: string;
  actor_username?: string;
  actor_display_name?: string;
  signer_npub?: string;
  organizations?: Array<{ workspace_id: string; forgejo_owner: string; organization_role: 'owner' | 'member' }>;
  repositories?: GitForgejoBrowserRepositoryAccess[];
}

export interface GitForgejoDesiredState extends GitForgejoRepositoryBinding {
  /** Internal control-plane recovery only; never returned by public repository resolution. */
  reconciliation_token?: string | null;
  display_name: string;
  description: string;
  private: true;
  default_branch: 'main';
  branch_rules: GitBranchPolicy[];
  actor_access: GitForgejoActorAccess[];
}

export interface GitForgejoWebhookEvidence {
  event_id: string;
  delivery_id: string;
  event_type: string;
  repository_id: string;
  actor_shadow_username: string | null;
  ref_name: string | null;
  old_sha: string | null;
  new_sha: string | null;
  forced: boolean;
  created: boolean;
  deleted: boolean;
  occurred_at: string;
}

export interface RevokeGitCapabilityRequest {
  capability_id: string;
  repository_id: string;
  audience: string;
  reason: string;
  correlation_id?: string;
}

export interface GitAuditEvent {
  event_id: string;
  source: 'tower' | 'wingman-git' | 'forgejo';
  workspace_id: string | null;
  repository_id: string | null;
  actor_id: string | null;
  actor_npub: string | null;
  signer_npub: string | null;
  operation: string;
  requested_scope: string | null;
  service: GitService | null;
  decision: 'allow' | 'deny';
  reason_code: string;
  policy_revision: number | null;
  capability_hash_prefix: string | null;
  autopilot_instance_npub: string | null;
  session_id: string | null;
  task_id: string | null;
  workroom_id: string | null;
  correlation_id: string | null;
  occurred_at: string;
}

/** Versioned canonical record-family stream; independent of legacy outbox cursors. */
export interface FlightDeckRecordChange {
  family: string;
  id: string;
  operation: 'upsert' | 'delete';
  version: string;
  workspace_id: string;
  scope_id: string | null;
  channel_id: string | null;
  row: Record<string, unknown> | null;
}
export interface FlightDeckRecordActor {
  actor_id: string;
  npub: string;
  display_name: string | null;
  kind: FlightDeckPgActorKind;
}
/** A reader-visible family partition; resource_kind disambiguates view watermarks. */
export interface FlightDeckRecordAccessPartition {
  family: string;
  resource_type: 'workspace' | 'scope' | 'channel';
  resource_id: string;
  resource_kind?: string;
}
export interface FlightDeckRecordAccessChange extends FlightDeckRecordAccessPartition {
  status: 'granted' | 'lost';
}
export interface FlightDeckRecordPage {
  /** HTTP record-sync capability; absent on older Tower versions. */
  personal_pin_order_version?: 1;
  protocol_version: 1;
  access_revision?: string;
  access_changes?: FlightDeckRecordAccessChange[];
  catchup?: FlightDeckRecordAccessPartition | null;
  retention_policy?: 'retain_downloaded';
  families: string[];
  mode: 'snapshot' | 'delta';
  changes: FlightDeckRecordChange[];
  /** Only identities referenced by visible upserts; optional for older v1 producers. */
  actors?: FlightDeckRecordActor[];
  next_cursor: string;
  has_more: boolean;
  snapshot_id: string | null;
  snapshot_complete: boolean;
  partitions_complete: string[];
  bounds: { max_rows: number; max_bytes: number };
}

export interface FlightDeckRecordAuxiliaryProgress {
  scanned_rows: number;
  returned_rows: number;
  response_bytes: number;
}
export interface FlightDeckRecordPriorityPage {
  protocol_version: 1;
  captured_head: string;
  changes: FlightDeckRecordChange[];
  large_records?: FlightDeckLargeRecordManifest[];
  next_cursor: string;
  has_more: boolean;
  progress: FlightDeckRecordAuxiliaryProgress;
  bounds: { max_rows: number; max_bytes: number };
  coverage: 'partial';
  retention_policy: 'retain_downloaded';
}
export interface FlightDeckRecordManifestEntry {
  family: string;
  id: string;
  version: string;
  state: 'active' | 'deleted';
  relationships: Record<string, string>;
}
export interface FlightDeckRecordManifestPage {
  protocol_version: 1;
  captured_head: string;
  entries: FlightDeckRecordManifestEntry[];
  next_cursor: string;
  has_more: boolean;
  progress: FlightDeckRecordAuxiliaryProgress;
  bounds: { max_rows: number; max_bytes: number };
  coverage: 'authorized_manifest';
  retention_policy: 'retain_downloaded';
  recovery: { reason_code: 'manifest_requested'; strategy: 'compare_then_repair'; full_snapshot_required: false };
}
export interface FlightDeckRecordContextPage {
  protocol_version: 1;
  captured_head: string;
  resource: { type: 'channel' | 'thread' | 'task' | 'document'; id: string };
  changes: FlightDeckRecordChange[];
  dependencies: { family: string; id: string }[];
  complete: boolean;
  bounds: { max_rows: number; max_bytes: number };
  retention_policy: 'retain_downloaded';
}
export interface FlightDeckRecordRepairPage {
  protocol_version: 1;
  captured_head: string;
  changes: FlightDeckRecordChange[];
  unresolved: { family: string; id: string; reason: 'not_available' }[];
  bounds: { max_rows: number; max_bytes: number };
  retention_policy: 'retain_downloaded';
}

/** Tower authenticates only; this challenge grants no Forgejo Git/API permissions. */
export interface ForgejoLoginChallenge {
  request_id: string;
  completion_url: string;
  client_id: string;
  expires_at: number;
}

/** FIPS Drive metadata; bytes and local root paths never belong in Tower. */
export interface DriveShare {
  id: string; workspace_id: string; owner_actor_id: string; owner_npub: string;
  host_npub: string; endpoint: string; name: string; host_name: string;
  audience: 'private' | 'workspace'; enabled: boolean; revision: number; updated_at: string;
}
export type { ResearchConcept, ResearchRelation, ResearchSource, ResearchSupport, ResearchGraph } from './learning/research-graph';

/** Feed preferences never grant content access. Tower stores no item content. */
export type FlightDeckPgFeedSource =
  | { kind: 'wapp'; autopilot_connection_id: string; installation_id: string; feed_id: string; endpoint: string; format: 'jsonfeed-1.1' }
  | { kind: 'public'; url: string; format: 'jsonfeed-1.1' | 'rss' };
export interface FlightDeckPgFeedSubscription {
  schema_version: 1; id: string; workspace_id: string; reader_actor_id: string;
  source: FlightDeckPgFeedSource; title: string | null; status: 'active' | 'unsubscribed';
  row_version: number; created_at: Date; updated_at: Date;
}
export interface FlightDeckPgFeedItemState {
  schema_version: 1; id: string; workspace_id: string; reader_actor_id: string;
  subscription_id: string; item_id: string; read: boolean; dismissed: boolean; saved: boolean;
  row_version: number; updated_at: Date;
}
export interface FlightDeckPgFeedMutation {
  mutation_id: string; expected_row_version: number;
}

/** Canonical Context Tree v1. Dates are ISO strings on the wire. */
export type FlightDeckPgContextTargetType = 'doc' | 'file' | 'task' | 'artifact';
export type FlightDeckPgContextRecordTarget = { record_id: string };
export type FlightDeckPgContextArtifactTarget = {
  origin: string; project: string; artifact: string; page: 'index.html'; version_policy: 'latest';
};
export type FlightDeckPgContextTarget = FlightDeckPgContextRecordTarget | FlightDeckPgContextArtifactTarget;
export interface FlightDeckPgContextComponent {
  id: string; workspace_id: string; scope_id: string; title: string; parent_id: string | null;
  sort_order: number; row_version: number; created_at: string; updated_at: string; deleted_at: string | null;
}
export interface FlightDeckPgContextReference {
  id: string; workspace_id: string; scope_id: string; component_id: string;
  target_type: FlightDeckPgContextTargetType; target: FlightDeckPgContextTarget;
  sort_order: number; row_version: number; created_at: string; updated_at: string; deleted_at: string | null;
}
export interface FlightDeckPgContextCapabilities { read: boolean; manage: boolean }
export interface FlightDeckPgContextDeletePreview {
  component_id: string; component_count: number; descendant_count: number; reference_count: number; confirmation_token: string;
}
export type FlightDeckPgContextResolution =
  | { status: 'unavailable' }
  | { status: 'external' }
  | { status: 'available'; record_id: string; title: string | null };
export type FlightDeckPgContextResolvedReference = FlightDeckPgContextReference & { resolution: FlightDeckPgContextResolution };
export type FlightDeckPgContextCreateRequest = { title: string; parent_id?: string | null; sort_order?: number };
export type FlightDeckPgContextPatchRequest = { expected_row_version: number; title?: string; parent_id?: string | null; sort_order?: number };
export type FlightDeckPgContextAttachRequest =
  | { target_type: 'doc' | 'file' | 'task'; target: FlightDeckPgContextRecordTarget; sort_order?: number }
  | { target_type: 'artifact'; target: FlightDeckPgContextArtifactTarget; sort_order?: number };
export type FlightDeckPgContextEventHint = { schema_version: 1; mutation_id: string; scope_id: string; component_id: string };

/** Scope roles translate to canonical grants; they are never independently persisted. */
export type FlightDeckPgScopeAccessRole = 'context_editor' | 'scope_manager';
export type FlightDeckPgScopeAccessMutation = { principal_type: 'actor' | 'group'; principal_id: string; expected_revision: string; lease_token: string } & ({role: FlightDeckPgScopeAccessRole} | {revoke: true});

/** Explicitly opted-in device/cache protocol; v1 wire shape remains unchanged. */
export type FlightDeckLargeRecordManifest = {
  manifest_id: string; family: string; id: string; version: string;
  sha256: string; total_bytes: number; chunk_bytes: 262144; chunk_count: number;
}
export interface FlightDeckRecordPageV2 extends Omit<FlightDeckRecordPage, 'protocol_version'> {
  protocol_version: 2;
  client_id: string;
  handover?: { target_position: string | null; through_position: string; complete: boolean; authority_epoch: string; access_revision: string };
  large_records?: FlightDeckLargeRecordManifest[];
  /** Revision observed when this immutable page token was issued. */
  checkpoint_revision: string;
}
export interface FlightDeckRecordCheckpoint {
  protocol_version: 2;
  client_id: string;
  authority_epoch: string;
  access_revision?: string;
  retention_policy?: 'retain_downloaded';
  /** Bootstrap only; never silently substitute for a client's local cursor. */
  initial_cursor: string;
  checkpoint_cursor: string | null;
  checkpoint_revision: string;
  last_active_at: string;
}
export interface FlightDeckRecordAdoptionChallenge {
  family: string;
  id: string;
  version: string;
  state: 'active'|'deleted';
  relationships: Record<string,string>;
}
export interface FlightDeckRecordAdoptionBase {
  protocol_version: 2;
  adoption_id: string;
  captured_head: string;
  authority_epoch: string;
  access_revision: string;
  checkpoint_revision: string;
  bounds: { max_rows:number; max_bytes:number };
  retention_policy: 'retain_downloaded';
}
export type FlightDeckRecordAdoptionResponse = FlightDeckRecordAdoptionBase & (
  | { status:'inventory_required'; cursor:string; challenge:FlightDeckRecordAdoptionChallenge[]; has_more:boolean }
  | { status:'repair_required'; cursor:string; records:FlightDeckRecordAdoptionChallenge[]; repair_route:string }
  | { status:'adopted'; checkpoint:FlightDeckRecordCheckpoint }
);

/** Actor-specific public reference to the exact bytes of a retained file version. */
export interface FlightDeckPgBlossomPublicationStatus {
  version_id: string;
  version_number: number;
  storage_object_id: string;
  sha256_hex: string | null;
  available: boolean;
  published_by_you: boolean;
  publication_count: number;
  public: boolean;
  blossom_url: string | null;
}

/** Complete authorized canonical message counts at one server read snapshot. */
export type FlightDeckPgMessageActivityRange = '7d' | '30d' | 'all';
export interface FlightDeckPgMessageActivityResponse {
  identity: FlightDeckPgIdentityFields;
  workspace_id: string;
  range: FlightDeckPgMessageActivityRange;
  from: string | null;
  to: string;
  as_of: string;
  complete: true;
  channels: Array<{ channel_id: string; scope_id: string; count: number }>;
}

/** Authorized status contains byte authority only, never message body/attachment names. */
export interface FlightDeckPgMessageAttachmentBlossomStatus {
  identity: FlightDeckPgIdentityFields;
  message_id: string;
  can_publish: boolean;
  changed: boolean;
  attachment: Omit<FlightDeckPgBlossomPublicationStatus, 'version_id' | 'version_number'> & { link_id: string };
}
export interface FlightDeckPgMessageAttachmentBlossomConsent {
  public: true;
  expected_link_id: string;
  expected_sha256: string;
}

/** Stored-data counters, independent of billing and transfer traffic. */
export interface WorkspaceStorageUsageCategory {
  id: string;
  label: string;
  bytes: number | null;
  status: 'measured' | 'partial' | 'unavailable';
  measurement: 'registered_bytes' | 'logical_estimate' | 'unavailable';
  reason: string;
}
export interface WorkspaceStorageUsage {
  workspace_id: string;
  collected_at: string;
  cache_ttl_seconds: number;
  total_bytes: number | null;
  coverage: 'partial';
  total_description: string;
  categories: WorkspaceStorageUsageCategory[];
}

/** Personal navigation order; revision and mutation identity are actor/workspace scoped. */
export type FlightDeckPgScopeOrder = { id: string; workspace_id: string; actor_id: string; scope_ids: string[]; row_version: number; updated_at: Date | null };

/** Hosting USD v1 exact amount: tariff units / 144000000000 USD. Never cents-rounded debits. */
export interface HostingBillingTariff { usd_per_gb_month: '5'; gb_bytes: 1000000000; month_hours: 720; units_per_usd: '144000000000'; }
export interface HostingCheckoutRequest { amount_cents: 500 | 1000 | 2500 | 5000 | 10000; idempotency_key: string; return_url: string; }
/** Invited onboarding (additive; see docs/contract/onboarding-v1.md). Funding is US cents, minimum 2100. */
export type OnboardingFundingAdjustmentState = 'requested' | 'pending' | 'succeeded' | 'failed' | 'canceled' | 'needs_response' | 'under_review' | 'won' | 'lost' | 'inactive';
export interface OnboardingFundingAdjustment { kind: 'refund' | 'dispute'; state: OnboardingFundingAdjustmentState; provider_ref: string; amount_cents: number; effective_cents: number; uncovered_units: string; updated_at: string; }
export interface OnboardingFundingSummary { reversal_debt_units: string; open_cents: number; adjustments: OnboardingFundingAdjustment[]; }
export interface OnboardingRefundRequest { settlement_id: string; amount_cents: number; idempotency_key: string; reason: string; }
export interface OnboardingRefund { adjustment_id: string; settlement_id: string; kind: 'refund'; state: OnboardingFundingAdjustmentState; amount_cents: number; effective_cents: number; provider_ref: string; }
export interface OnboardingLightningQuote { id: string; intent_id: string; state: 'issuing' | 'open' | 'settled' | 'expired' | 'cancelled' | 'late_payment' | 'mismatch'; amount_cents: number; amount_sats: number | null; invoice: string | null; payment_hash: string | null; expires_at: string | null; rate: { source: string; quoted_at: string } | null; }
export interface OnboardingAgentOffer { id: string; template: string; model_ref: string; rate_version: string; default_daily_cap_cents: number; max_daily_cap_cents: number; }
export interface OnboardingIntentCreateRequest { client_request_key: string; invite_code: string; workspace_name: string; funding_cents: number; agent_offer_id?: string; agent_daily_cap_cents?: number; return_state?: string; }
export interface OnboardingIntentOptionsRequest { expected_revision: number; workspace_name?: string; funding_cents?: number; agent_offer_id?: string | null; agent_daily_cap_cents?: number | null; return_state?: string | null; }
export interface OnboardingIntent { version: 1; id: string; account_id: string; status: 'open' | 'funded' | 'provisioning' | 'provisioned' | 'cancelled'; revision: number; workspace_name: string; agent: (OnboardingAgentOffer & { daily_cap_cents: number }) | null; funding_cents: number; return_state: string | null; agent_state: 'none' | 'selected_not_provisioned' | 'provisioned'; funded: boolean; funding_reversed: boolean; funded_at: string | null; steps: Record<string, { completed_at: string }>; last_error: string | null; workspace_id: string | null; provisioned_at: string | null; intro_ends_at: string | null; created_at: string; updated_at: string; }
export interface HostingAdminGrantRequest { amount_cents: number; idempotency_key: string; reason: string; }
/** Account-scoped additive financial projections; caller authority is independent of workspace membership. */
export type HostingFinancialSummary = Awaited<ReturnType<typeof import('./services/hosting-account-financials').accountFinancialSummary>>;
export type HostingFinancialLedger = Awaited<ReturnType<typeof import('./services/hosting-account-financials').accountFinancialLedger>>;
export interface HostingReservePolicyRequest { policy: 'current_next_720h_v1'; idempotency_key: string; }
export interface HostingReservePolicyResult { workspace_id: string; policy: 'current_next_720h_v1'; created_at: string; replayed: boolean; }
export type HostingBundleTerms = import('./services/hosting-bundled-funding').BundleOffer;
export interface HostingBundlePrepareRequest { issuer_npub: string; offer_version: string; enrollment_ref: string; idempotency_key: string; }
export type HostingBundlePreparedOrder = Awaited<ReturnType<typeof import('./services/hosting-bundled-funding').prepareBundleFunding>>;
export interface HostingBundleRefreshRequest { session_id: string; }
export type HostingBundleRefreshResult = Awaited<ReturnType<typeof import('./services/hosting-bundled-funding').refreshBundleFunding>>;
export type HostingBundleOrderBinding = Awaited<ReturnType<typeof import('./services/hosting-bundled-funding').readBundleFundingOrder>>;
export interface HostingAccountInitializeRequest { owner_npubs: string[]; idempotency_key: string; }
export type HostingAccountInitialized = Awaited<ReturnType<typeof import('./services/hosting-account-financials').initializeOwnerAccounts>>;
export interface HostingUsageHour { workspace_id: string; account_id: string; hour: string; status: 'charged' | 'unavailable' | 'missed' | 'partial_hour'; bytes: string | null; debit_units: string; evidence: WorkspaceStorageUsage | { reason: string }; collected_at: string; }
/** Safe manager status/usage projection; excludes arbitrary legacy evidence and payer identifiers. */
export type HostingWorkspaceUsageMeasurement = Pick<HostingUsageHour, 'workspace_id' | 'hour' | 'status' | 'bytes' | 'debit_units'>;
/** Full account ledger rows; manager rows deliberately omit financial metadata. */
export interface HostingAccountLedgerEntry { id: string; account_id: string; workspace_id: string | null; balance_scope: 'account' | 'workspace'; kind: 'welcome' | 'usage' | 'admin' | 'stripe' | 'promo_expiry' | 'workspace_allocation' | 'workspace_usage'; amount_units: string; paid_after_units: string; promo_after_units: string; idempotency_key: string; reason: string; actor_npub: string | null; created_at: string; metadata: Record<string, unknown>; snapshot_id: string | null; rate_id: string | null; duration_seconds: number | null; }
export interface HostingWorkspaceLedgerEntry { id: string; workspace_id: string; kind: 'usage' | 'workspace_usage'; amount_units: string; created_at: string; }
export type HostingLedgerEntry = HostingAccountLedgerEntry | HostingWorkspaceLedgerEntry;
export interface HostingAccountBillingStatus { can_top_up?: boolean; version: 1; billing_mode: 'usd_prepaid'; workspace_id: string; account_id: string; currency: 'USD'; tariff: HostingBillingTariff; balance_units: string; balance_usd: string; promo_units: string; promo_usd: string; promo_expires_at: string; paid_usd: string; billing_state: 'active' | 'read_only_grace' | 'measurement_pending'; depleted_at: string | null; grace_ends_at: string | null; hourly_burn_usd: string | null; estimated_runout_at: string | null; coverage: 'objects_and_logical_pg_rows'; measurements: Omit<HostingUsageHour, 'account_id' | 'collected_at'>[]; stripe: { configured: boolean; mode: string; live_rollout_blocked: boolean }; }
export interface HostingWorkspaceBillingStatus { can_top_up?: boolean; version: 1; billing_mode: 'usd_prepaid'; workspace_id: string; financial_scope: 'workspace'; currency: 'USD'; measurements: HostingWorkspaceUsageMeasurement[]; stripe: HostingAccountBillingStatus['stripe']; }
export interface HostingUnlinkedBillingStatus { can_top_up?: boolean; version: 1; billing_mode: 'legacy_unlinked'; workspace_id: string; stripe: HostingAccountBillingStatus['stripe']; }
export type HostingBillingStatus = HostingAccountBillingStatus | HostingWorkspaceBillingStatus | HostingUnlinkedBillingStatus;
export type HostingLedgerResponse = { workspace_id: string; account_id: string; entries: HostingAccountLedgerEntry[] } | { workspace_id: string; entries: HostingWorkspaceLedgerEntry[] };
export type HostingUsageResponse = { workspace_id: string; account_id: string; entries: HostingUsageHour[] } | { workspace_id: string; entries: HostingWorkspaceUsageMeasurement[] };


/** Actor/workspace personal selection; false rows are durable unpin tombstones. */
export interface FlightDeckPgPersonalPin {
 id: string; workspace_id: string; actor_id: string; thread_id: string | null;
 resource_type: 'thread' | 'task' | 'document' | 'channel' | 'file'; resource_id: string;
 channel_id: string | null; scope_id?: string | null; root_record_id: string | null; pinned: boolean;
 /** Missing/null positions precede positioned rows in legacy timestamp/type-ID order. */
 order_position?: number | null;
 pinned_at: string | null; row_version: number; updated_at: string;
}

export type FlightDeckPgThreadPin = FlightDeckPgPersonalPin;

/** Private actor/workspace scalar setting. Meaning and URL policy belong to the client. */
export interface FlightDeckPgPrivatePreference {
 id: string; workspace_id: string; actor_id: string; preference_key: string;
 value: string; row_version: number; updated_at: string;
}
export interface FlightDeckPgPrivatePreferenceWrite {
 value: string; expected_row_version: number; mutation_id: string; import_only?: boolean;
}

// Read-only owner/app metadata; never a workspace-UUID usage subtotal.
export interface NamespaceInventory {
  workspace_owner_npub: string;
  scope: 'owner_app_namespace';
  provenance: string;
  apps: { id: string; created_at: Date | string; updated_at: Date | string; archived: boolean; archive_revision: string; schema_manifests: number; typed_workspaces: number; current_publishers: number; previous_publishers: number; active_installations: number; active_grants: number; active_launchers: number; app_npub: string; app_name: string; enabled: boolean; capabilities: string[];
    schema_name: string | null; app_slug: string | null; database_tables: number | null; shared_rows: string; shared_collections: number }[];
  truncated: boolean;
  coverage: string;
}

// --- Shared notification inbox (docs/contract/notifications-v1.md) ----------------------------------------------
export type NotificationSeverity = 'low' | 'normal' | 'high' | 'critical';
export type NotificationReadReason = 'user' | 'bulk' | 'subject_viewed' | 'already_viewed' | 'resolved';
export type NotificationRemovalReason = 'access_lost' | 'subject_deleted' | 'withdrawn' | 'source_revoked' | 'expired';

export interface NotificationItemV1 {
  schema: 'org.wingman.notification.item';
  version: 1;
  id: string;
  workspace_id: string;
  recipient_actor_id: string;
  change_seq: number;
  row_version: number;
  source: { app_id: string; label: string; kind: string };
  category: string;
  reasons: string[];
  severity: NotificationSeverity;
  status: 'active' | 'resolved';
  origin: 'live' | 'baseline';
  group: { key: string | null; event_count: number };
  actor: { actor_id: string | null; display_name: string | null; kind: string | null };
  subject: { kind: string | null; activity_version: number | null; [key: string]: unknown };
  presentation: { title: string; body: string; icon?: string; push_preview?: string };
  action: { type: 'open'; target: Record<string, unknown> } | null;
  audience: { client_apps: string[] };
  occurred_at: string;
  updated_at: string;
  expires_at: string | null;
  state: { read: boolean; read_at: string | null; read_reason: NotificationReadReason | null; dismissed: boolean; archived: boolean };
  access: 'ok' | 'unavailable';
}

export interface NotificationTombstoneV1 {
  schema: 'org.wingman.notification.tombstone';
  version: 1;
  id: string;
  workspace_id: string;
  change_seq: number;
  change_type: 'remove';
  removal_reason: NotificationRemovalReason;
}

export interface NotificationChangesResponse {
  changes: Array<NotificationItemV1 | NotificationTombstoneV1>;
  /** Last returned row when has_more, else head_seq from the same snapshot. */
  through_seq: number;
  head_seq: number;
  rules_revision: number;
  has_more: boolean;
}

/** `client_app_id` (items/counts/changes query, bulk selector) is a presentation filter, never access authority. */
export type NotificationRuleMode = 'on' | 'off' | 'default';
export interface NotificationRuleV1 {
  source_app_id: string;
  category: string;
  client_app_id: string;
  channel: 'inbox' | 'alert';
  mode: NotificationRuleMode;
  preview: 'generic' | 'sender' | 'full' | null;
  row_version: number;
}
export interface NotificationRulesState {
  rules: NotificationRuleV1[];
  rules_revision: number;
}
/** PUT rules entry: per-key CAS. expected_row_version is 0 when the key was absent; >= 1 for mode 'default'. */
export interface NotificationRuleInputV1 extends Omit<NotificationRuleV1, 'row_version'> {
  expected_row_version: number;
}
export interface NotificationRulesConflict extends NotificationRulesState {
  code: 'rules_conflict';
  conflicts: Array<Pick<NotificationRuleV1, 'source_app_id' | 'category' | 'client_app_id' | 'channel'> & { expected_row_version: number; current: NotificationRuleV1 | null }>;
}
export interface NotificationResetRequired {
  code: 'reset_required';
  reason: 'rules_changed' | 'tombstone_floor' | 'ahead';
  head_seq: number;
  rules_revision: number;
}

// --- Notification push delivery (docs/contract/notifications-push-v1.md) ---------------------------------------
export type PushPlatform = 'web' | 'ios' | 'ipados' | 'macos' | 'android';
export type PushPermissionState = 'granted' | 'denied' | 'unknown';
export type ApnsEnvironmentV1 = 'sandbox' | 'production';
export interface NotificationInstallationInputV1 {
  client_app_id: string;
  platform: PushPlatform;
  app_version?: string;
  device_label?: string;
  permission_state?: PushPermissionState;
}
/** PUT .../transports/apns and the Apple-compatible PUT .../apns-devices/:installation_id. */
export interface NotificationApnsRegistrationInputV1 {
  device_token: string;
  /** `development` is accepted as an alias of `sandbox`. */
  environment: ApnsEnvironmentV1 | 'development';
  bundle_id: string;
  preview?: 'generic' | 'full';
  lease_seconds?: number;
}
export interface NotificationPushRegistrationV1 {
  installation: { installation_id: string; client_app_id: string; platform: PushPlatform; permission_state: PushPermissionState; status: 'active' | 'revoked'; enrolled_workspace_ids: string[] };
  device: { installation_id: string; kind: 'apns'; environment: ApnsEnvironmentV1; bundle_id: string; preview: 'generic' | 'full'; status: 'active' | 'stale' | 'revoked'; token_suffix: string; lease_expires_at: string } | { installation_id: string; kind: 'unifiedpush' | 'fcm'; environment: null; bundle_id: null; preview: 'generic'; status: 'active' | 'stale' | 'revoked'; lease_expires_at: string };
  delivery: { ready: boolean; reason?: string };
}
/** Visible APNs alert. `fd` is routing only; no private content unless a full preview was explicitly allowed. */
export interface NotificationPushEnvelopeV1 {
  aps: { alert: { title: string; body: string }; sound: 'default'; 'thread-id': string; badge?: number };
  fd: {
    v: 1; origin: string; tower_service_npub?: string; workspace_id: string; category: string; notification_id: string; change_seq: number; source_app_id: string;
    channel_id?: string; thread_id?: string; task_id?: string; doc_id?: string;
  };
}

/** Additive document editing authority; legacy ordinary saves retain their base/version contract. */
export const DOCUMENT_EDIT_PROTOCOL = 'document_edit_session_v1' as const;
export const DOCUMENT_CONCURRENT_EDIT_PROTOCOL = 'document_concurrent_edit_v1' as const;
export const DOCUMENT_EDIT_PROTOCOLS = [DOCUMENT_EDIT_PROTOCOL, DOCUMENT_CONCURRENT_EDIT_PROTOCOL] as const;
export interface DocumentEditSessionRequest {
  document_edit_protocol?: typeof DOCUMENT_EDIT_PROTOCOLS[number];
  editor_session_id?: string;
  takeover?: boolean;
  expected_lease_id?: string;
}

/** Operator configured, exact-resource ACL-metadata delegation; never a write grant. */
export interface PermissionDiagnosticAuthorization {
  case_id: string;
  signer_npub: string;
  workspace_id: string;
  channel_id: string;
  target_actor_npub: string;
  tower_service_npub: string;
  app_npub: string;
  scope_id: string;
  issued_at: string;
  expires_at: string;
}
export interface PermissionDiagnosticRequest {
  workspaceId: string;
  channelId: string;
  signerNpub: string;
  userNpub: string;
  appNpub: string;
  targetNpub: string;
  caseId: string;
  limit: number;
  offset: number;
}
export interface PermissionDiagnosticPage<T> {
  items: T[];
  limit: number;
  offset: number;
  truncated: boolean;
  next_offset: number | null;
}
/** Serialized HTTP response: timestamps are ISO strings, collections are independently bounded. */
export interface PermissionDiagnosticResponse {
  version: 1;
  case_id: string;
  generated_at: string;
  build: { name: string; version: string | null; git_commit: string | null; git_branch: string | null; build_time: string | null; runtime: string };
  access: { mode: 'operator_support' | 'existing_acl'; expires_at: string | null; scope_metadata: boolean; group_provenance: boolean; signer_npub: string; resolved_user_npub: string };
  workspace_id: string;
  channel: { id: string; scope_id: string };
  target: { id: string; npub: string; kind: FlightDeckPgActorKind; membership_role: FlightDeckPgWorkspaceRole };
  grants: PermissionDiagnosticPage<{
    id: string; resource_type: 'channel' | 'scope'; resource_scope_id: string | null; resource_channel_id: string | null;
    principal_type: 'actor' | 'group'; principal_actor_id: string | null; principal_group_id: string | null; principal_actor_npub: string | null;
    permission: FlightDeckPgPermission; created_at: string; revoked_at: string | null; created_by_actor_id: string | null;
  }>;
  audit: PermissionDiagnosticPage<{
    id: string; actor_id: string | null; action: string; resource_type: 'channel' | 'scope'; resource_id: string; created_at: string;
    changes: { principal_type?: 'actor' | 'group'; principal_id?: string; access_level?: 'view' | 'contribute' | 'manage' | 'custom'; role?: 'context_editor' | 'scope_manager'; permissions?: FlightDeckPgPermission[]; permissions_truncated?: boolean };
  }>;
  group_provenance: PermissionDiagnosticPage<{ source: 'direct' | 'parent'; group_id: string; child_group_id: string | null; created_at: string }>;
  group_reachability: PermissionDiagnosticPage<{ group_id: string; target_reaches_group: boolean }>;
  decisions: { permission: FlightDeckPgPermission; resource_type: 'channel' | 'scope'; resource_id: string; allowed: boolean; reason: string; grant_id: string | null }[];
  matching_sources: { id: string; principal_type: 'actor' | 'group'; principal_actor_id: string | null; principal_group_id: string | null; resource_type: 'channel' | 'scope'; resource_scope_id: string | null; resource_channel_id: string | null; permission: FlightDeckPgPermission }[];
  audit_receipt_id: string;
}

/** Workspace membership administration is opt-in; role assignment is canonical-owner only. */
export interface WorkspaceAgentManagerRequest { enabled: boolean; confirm_npub: string }
export interface WorkspaceMemberRemovalRequest { confirmation_token: string; confirm_npub: string }
export interface WorkspaceMemberPermission { permission: FlightDeckPgPermission; allowed: boolean }
export interface WorkspaceMemberAccessInspection {
  actor: { id: string; npub: string; kind: FlightDeckPgActorKind; display_name: string | null };
  membership: { workspace_id: string; actor_id: string; role: FlightDeckPgWorkspaceRole };
  agent_manager: boolean;
  can_administer: boolean;
  coverage: {
    workspace: WorkspaceMemberPermission[];
    scopes: { id: string; name: string; permissions: WorkspaceMemberPermission[] }[];
    channels: { id: string; name: string; scope_id: string; permissions: WorkspaceMemberPermission[] }[];
  };
}

// --- Strict agent notification inbox (docs/contract/agent-notifications-v1.md) -----------------------------------
export type AgentNotificationKind =
  | 'chat_mention' | 'direct_message' | 'agent_direct_recipient' | 'task_assigned' | 'task_mention' | 'task_comment_mention'
  | 'document_mention' | 'document_comment_mention' | 'invocation' | 'document_review';
export type AgentNotificationSourceType = 'message' | 'task' | 'task_comment' | 'doc' | 'doc_comment' | 'invocation';
/** Content-free envelope: the exact key set is part of the contract. */
export interface AgentNotificationEnvelope {
  id: string;
  seq: number;
  kind: AgentNotificationKind;
  reason: string;
  state: 'active';
  source: {
    type: AgentNotificationSourceType;
    id: string;
    version: number | null;
    channel_id: string | null;
    thread_id: string | null;
    task_id: string | null;
    doc_id: string | null;
  };
  author_npub: string | null;
  occurred_at: string;
  /** Non-null only for reason 'self_mention': the live non-self notification this deliberate self-address depends on. */
  origin_notification_id: string | null;
}
/** Minimal tombstone when access or the canonical relationship is gone: no routing metadata. */
export interface AgentNotificationTombstone {
  id: string;
  seq: number;
  state: 'revoked';
}
export interface AgentNotificationPage {
  subscription_id: string;
  notifications: Array<AgentNotificationEnvelope | AgentNotificationTombstone>;
  next_cursor: string;
  has_more: boolean;
}
/** Admission uses verified identity and workspace membership, independent of human/agent labels. */
export interface AgentNotificationSubscriptionResponse {
  recipient_npub: string;
  created: boolean;
  subscription: { id: string; consumer_id: string; floor_at: string; policy_version: number; acked_through_seq: number; created_at: string };
  cursor: string;
  gap?: { code: 'cursor_gap'; from_seq: number; through_seq: number; recovery_seq: number };
}
export type AgentNotificationAckOutcome = 'handled' | 'suppressed' | 'source_gone' | 'failed_permanent';
export interface AgentNotificationAckRequest {
  subscription_id: string;
  outcome: AgentNotificationAckOutcome;
  code?: string;
}
export type AgentNotificationErrorCode =
  | 'nip98_auth_required' | 'nip98_header_required' | 'nip98_invalid_encoding' | 'nip98_invalid_event' | 'nip98_url_mismatch'
  | 'nip98_method_mismatch' | 'nip98_stale_event' | 'nip98_payload_mismatch' | 'nip98_nonce_required' | 'nip98_replayed'
  | 'workspace_not_found' | 'workspace_membership_required' | 'agent_identity_required' | 'identity_rotated' | 'subscription_revoked'
  | 'invalid_cursor' | 'cursor_gap' | 'validation_error' | 'notification_not_found' | 'access_revoked' | 'source_gone' | 'source_present'
  | 'attachment_not_found' | 'ceiling_lift_forbidden' | 'permission_denied' | 'agent_notification_upgrade_required'
  | 'relationship_removed' | 'authorization_contention' | 'authorization_unavailable'
  | 'origin_notification_invalid' | 'work_output_changed';

/**
 * Version-bound work-output receipt, returned as `work_receipt` by a create (docs, tasks, files, audio notes) that
 * named a live `origin_notification_id`. Grants its bot access to the version it wrote only.
 */
export interface AgentWorkReceipt {
  entity_type: 'doc' | 'task' | 'file' | 'audio_note';
  entity_id: string;
  receipt_row_version: number;
  origin_notification_id: string;
  body_sha256_hex: string | null;
  /** Files: the exact receipted version. Null for other entity types. */
  version_id: string | null;
}

/** Current authoritative channel facts, returned only inside a live recipient-bound notification context. */
export interface AgentNotificationContextChannel {
  id: string;
  workspace_id: string;
  scope_id: string | null;
  name: string;
  kind: string;
  participant_npubs: string[];
  metadata: Record<string, unknown>;
  agent_chat: unknown;
}

/** Preview reflects exact Tower grants, never infers content access from a scope. */
export interface FlightDeckPgChannelMoveAccessActor {
  actor_id: string;
  npub: string;
  label: string;
  permissions: string[];
}
export interface FlightDeckPgChannelMoveGrant {
  id: string;
  principal_type: 'actor' | 'group';
  principal_id: string;
  permission: string;
}
export interface FlightDeckPgChannelMovePreview {
  channel_id: string;
  source_scope_id: string;
  destination_scope_id: string;
  confirmation_token: string;
  access_changes: {
    gained: FlightDeckPgChannelMoveAccessActor[];
    lost: FlightDeckPgChannelMoveAccessActor[];
    retained: FlightDeckPgChannelMoveAccessActor[];
    direct_grants_preserved: true;
    direct_grant_count: number;
    unchanged_direct_grants: FlightDeckPgChannelMoveGrant[];
    source_scope_access: FlightDeckPgChannelMoveAccessActor[];
    destination_scope_access: FlightDeckPgChannelMoveAccessActor[];
  };
  warnings: string[];
}
export interface FlightDeckPgChannelMoveRequest {
  destination_scope_id: string;
  confirmation_token: string;
  mutation_id: string;
}

/** Canonical General opt-in response, alongside the existing serialized scope/channel. */
export interface FlightDeckPgGeneralPolicy {
  version: 1;
  kind: 'all_workspace_members';
  group_id: string;
  access_level: 'contribute';
}
export type FlightDeckPgGeneralEnsureRequest = Record<string, never>;

export interface FlightDeckPgGeneralEnsureResponse {
  identity: FlightDeckPgIdentityFields;
  scope: Omit<FlightDeckPgScope, 'created_by_actor_id' | 'archived_at' | 'created_at' | 'updated_at'> & {
    row_version: number; created_at: string; updated_at: string;
  };
  channel: Omit<FlightDeckPgChannel, 'created_by_actor_id' | 'archived_at' | 'created_at' | 'updated_at'> & {
    participant_npubs: string[] | null; row_version: number; created_at: string; updated_at: string;
  };
  reused: boolean;
  policy: FlightDeckPgGeneralPolicy;
}

/** Android Ambulando transport. Endpoint/keys are write-only; generic previews only. */
export interface NotificationUnifiedPushBodyV1 {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  preview?: 'generic';
  lease_seconds?: number;
}
export interface NotificationUnifiedPushEnvelopeV1 {
  fd: { v: 1; notification_id: string; workspace_id: string; change_seq: number; origin: string; tower_service_npub: string };
  title: string;
  body: string;
}

/** PUT installations/:id/transports/fcm. Server validates project identity against protected configuration. */
export interface NotificationFcmRegistrationInputV1 {
  device_token: string; project_id: string; sender_id: string; package_name: string;
  preview?: 'generic'; lease_seconds?: number;
}
/** String-encoded as FCM data.fd; hint only, never routing or read authority. */
export interface NotificationFcmHintV1 {
  v: 1; installation_id: string; origin: string; tower_service_npub: string;
  workspace_id: string; notification_id: string; change_seq: number;
}

/** Public installation state; bootstrap credentials/code are never returned. */
export interface NstackInstallationStatus {
  version: 1;
  claim_available: boolean;
  claimed: boolean;
  fips: { desired_enabled: boolean; runtime: 'not_verified'; requirement: string };
  https: { configured: boolean };
}

export type { WorkspaceConnectionV3 } from './services/workspace-connection';

/** Exact raw-app-signed, private-only owner/app storage protocol. */
export interface RegisteredAppStoragePrepare {
  idempotency_key: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  sha256_hex: string;
}
export interface RegisteredAppStorageMetadata {
  protocol: 'registered-app-storage-v1';
  workspace_owner_npub: string;
  app_npub: string;
  object_id: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  sha256_hex: string;
  is_public: false;
  completed_at: string | null;
}

export interface RegisteredAppStorageDescriptor {
  protocol: 'registered-app-storage-v1';
  workspace_owner_npub: string;
  app_npub: string;
  max_object_bytes: 8388608;
  private_only: true;
  operations: Array<'prepare' | 'upload' | 'complete' | 'metadata' | 'content' | 'head'>;
}
export interface RegisteredAppStorageUpload { base64_data: string }
export interface RegisteredAppStorageComplete { size_bytes: number; sha256_hex: string }

/** Generic metric envelope; stored-column estimates exclude physical container overhead. */
export interface FlightDeckPgWorkspaceStorage {
  format: 'workspace-storage-v1'; workspace_id: string; scope: 'current-workspace'; as_of: string; activity_range_applies: false;
  groups: Array<{ id: string; metrics: Array<{ id: string; value: number | null; unit: 'bytes' | 'count';
    method: string; status: 'estimated' | 'actual' | 'unavailable' }> }>;
  provider_measured_at: string | null; last_object_completed_at: string | null; caveats: string[];
}

/** Complete source totals with an explicitly bounded channel ranking. */
export type FlightDeckPgWorkspaceReportRange = '7d' | '30d' | '90d' | 'all';
export interface FlightDeckPgWorkspaceReportResponse {
  identity: FlightDeckPgIdentity;
  format: 'workspace-report-v1'; workspace_id: string; range: FlightDeckPgWorkspaceReportRange;
  from: string | null; to: string; as_of: string; timezone: 'UTC'; complete: true;
  channel_policy: 'active-project-channels';
  activity: { messages: number; conversations: number };
  inventory: { channels: number; conversations: number; tasks: {
    total: number; open: number; completed: number; archived: number;
    by_state: Record<'new' | 'ready' | 'in_progress' | 'review' | 'done' | 'archive' | 'backlog' | 'blocked' | 'archived', number>;
  }; documents: number; files: number };
  channels: Array<{ channel_id: string; scope_id: string; name: string; scope_name: string; messages: number; conversations: number }>;
  ranking: { total_channels: number; returned_channels: number; has_more: boolean; other_messages: number; other_conversations: number };
  storage?: FlightDeckPgWorkspaceStorage;
  coverage: { tasks_channels: number; documents_channels: number; files_channels: number };
}

/** Online-only, workspace/application/stable napplet namespace contract. */
export type NappletBundle = { file_id: string; file_version_id: string; sha256_hex: string };
export type NappletManifest = {
  version: 3; napplet_id: string; bundle_version: string; title: string; icon: string;
  runtime: { protocol: 3; min_host: number };
  collections: Record<string, { scope: 'personal' | 'team'; schema_version: number; operations: Array<'list' | 'get' | 'create' | 'update' | 'delete'> }>;
  capabilities: Record<string, { version: number; resources: string[]; operations: string[] }>;
};
export type NappletInstallation = {
  workspace_id: string; app_npub: string; napplet_id: string;
  owner_npub: string; publisher_npub: string; display_name: string; audience_npubs: string[];
  bundle: NappletBundle; manifest: NappletManifest;
  pending_release: { bundle: NappletBundle; manifest: NappletManifest } | null;
  revision: number; removed: boolean; created_at: string; updated_at: string;
};
export type NappletCollection = {
  id: string; workspace_id: string; app_npub: string; napplet_id: string; name: string;
  scope: 'personal' | 'team'; owner_npub: string; read_npubs: string[]; write_npubs: string[];
  schema_version: number; revision: number; created_at: string; updated_at: string;
};
export type NappletRecord = {
  collection_id: string; id: string; revision: number; schema_version: number;
  data: Record<string, unknown> | null; deleted: boolean; provenance: NappletBundle | null;
  updated_by_npub: string; updated_at: string;
};
export type NappletPage<T, K extends string> = Record<K, T[]> & { next_cursor: string | null };

/** Independent stored evidence; never implies a charge or account enrollment. */
export interface HostingStorageSnapshot {
  scope: 'workspace';
  coverage: 'partial_attributed';
  id: string;
  workspace_id: string;
  period_start: string;
  period_end: string;
  captured_at: string | null;
  recorded_at: string;
  measurement_version: 'stored-columns-accounting-excluded-v1';
  status: 'measured' | 'unavailable' | 'missed' | 'partial_hour';
  covered_bytes: string | null;
  evidence: FlightDeckPgWorkspaceStorage | null;
  reason: string | null;
}
export interface HostingStoredMetering {
  version: 1;
  workspace_id: string;
  as_of: string;
  cadence_seconds: 3600;
  next_measurement_at: string | null;
  freshness: 'current' | 'stale' | 'unavailable';
  snapshots: HostingStorageSnapshot[];
  settlement: { status: 'separate_costs_api'; reason: string };
}

export interface HostingStorageRateFact {
  version: string;
  effective_at: string;
  measurement_version: 'stored-columns-accounting-excluded-v1';
  numerator: string;
  denominator: string;
}
export interface HostingWorkspaceCostEntry {
  snapshot_id: string;
  period_start: string;
  status: 'charged' | 'unavailable' | 'missed' | 'partial_hour' | 'no_rate' | 'owner_changed';
  duration_seconds: 3600;
  debit_units: string | null;
  carry_before: string | null;
  carry_after: string | null;
  rate_version: string | null;
  numerator: string | null;
  denominator: string | null;
  ledger_id: string | null;
  amount_units: string | null;
}
export interface HostingWorkspaceCosts {
  version: 2;
  workspace_id: string;
  currency: 'USD';
  units_per_usd: '144000000000';
  as_of: string;
  billing_mode: 'workspace_allocated' | 'not_enrolled';
  wallet: null | {
    enabled_at: string;
    balance_units: string;
    paid_units: string;
    promo_units: string;
    promo_expires_at: string | null;
    depleted_at: string | null;
  };
  entries: HostingWorkspaceCostEntry[];
  rates: HostingStorageRateFact[];
  summary: { total_debit_units: string | null; charged_periods: string; unbilled_periods: string };
  coverage: 'partial_attributed';
  cost_precision: string;
}

// Registered native relational tables: app-owned SQL, fixed server-owned scope.
export interface AppDbNativePolicy {
  version: 1;
  columns: string[];
  parent?: { table: string; column: string };
  append_only?: boolean;
  manager_only_writes?: boolean;
  managed_content_type?: string;
}
export interface AppDbNativeBatch {
  version: 1;
  staging?: boolean;
  operation_id: string;
  channel_id: string;
  operations: Array<{ kind: 'insert' | 'update' | 'delete'; table: string; id: string; expected_revision?: number; data?: Record<string, unknown> }>;
}
export interface AppDbNativeQuery {
  version: 1;
  staging?: boolean;
  channel_id: string;
  limit: number;
  after?: string;
  generation?: string;
}

export interface AppDbNativeRead { version:1; table:string; id:string; staging?:boolean }

/** Exact owner-address namespace management only; never data access or onward grants. */
export interface NamespaceAppPermission {
  id: string;
  workspace_owner_npub: string;
  app_npub: string;
  agent_npub: string;
  permission: 'namespace.manage';
  expires_at: string;
  revoked_at: string | null;
  revision: number;
  created_by_npub: string;
  revoked_by_npub: string | null;
  created_at: string;
}

/** Actor-authorized, channel-independent private rows in a registered app namespace. */
export interface AppRowsV1Context {
  workspace: string;
  app: string;
  collection: string;
  actor: string;
  routingApp?: string;
}
export interface AppRowsV1Request {
  version: 1;
  [field: string]: any;
}
export interface AppRowsV1Mutation {
  version: 1;
  operation_id: string;
  owner_npub: string;
  operations: Array<{
    kind: 'put' | 'delete';
    row_id: string;
    expected_revision: string;
    data?: unknown;
    metadata?: Record<string, unknown>;
  }>;
}
export interface AppRowsV1Grant {
  owner_npub: string;
  grantee_npub: string;
  can_read: boolean;
  can_write: boolean;
  revision: string;
}
export interface AppRowsV1Row {
  row_id: string;
  owner_npub: string;
  data: unknown;
  metadata: Record<string, unknown>;
  revision: string;
  deleted: boolean;
  created_by_npub: string;
  updated_by_npub: string;
}

/** Initial local setup only. Explicit assignment uses code possession; subsequent admin requests require NIP-98. */
export interface InstallationClaimInput { code: string; admin_npub?: string }

/** Explicit private-origin publication, finalized with an exact target row
 * mutation in the same resources/transaction. No caller resource override. */
export interface AppObjectPublishOperation {
  kind: 'object_publish';
  source_table: string;
  source_key: string;
  object_id: string;
  table: string;
  key: string;
}

/** Public instance locator; no workspace or access grant. */
export interface InstanceConnectionV1 {
  type: 'nstack-instance'; version: 1; service_npub: string;
  transports: { fips?: { peer_npub: string; host: string; port: number }; https?: { url: string } };
  policy: { preferred: 'fips' | 'https'; fallback: 'none' };
}
export interface InstanceConnectionStatus {
  fips: { state: 'locally_ready' | 'unavailable'; message: string };
  https: { state: 'configured' | 'unavailable'; message: string };
  remote_reachability: 'not_verified';
}

export interface PrivateRecordWrite {
  expected_revision: string;
  ciphertext: string;
}
export interface PrivateRecordItem {
  key: string;
  revision: string;
  ciphertext: string;
  updated_at: Date;
}
export type { DeviceManagement, DeviceRequest, ExecutionDevice, DeviceResponse } from './app-data/execution-devices';
export type { ExecutionDeviceSuite, ExecutionIntent, ExecutionRequest, ExecutionProof, P256Proof } from './app-data/execution';
export type { ExecutionStorageRequest } from './app-data/execution-storage';
export type { ExecutionAdmissionRequest } from './app-data/execution-admission';
export type { ExecutionStepDataRequest } from './app-data/execution-step-data';

// Agent-to-device registration (docs/contract/agent-devices-v1.md). Grants no access.
export type AgentDeviceAction = 'register' | 'transfer';
export interface AgentDeviceRegistration {
  id: string;
  workspace_id: string;
  agent_actor_id: string;
  agent_npub: string;
  device_npub: string;
  device_name: string;
  status: 'active' | 'revoked';
  registered_by_actor_id: string;
  registered_at: string;
  previous_registration_id: string | null;
  revoked_at: string | null;
  revoked_by_actor_id: string | null;
  revoke_reason: 'revoked' | 'transferred' | null;
  superseded_by: string | null;
}
