/**
 * Classification of every workspace-scoped table for a full Flight Deck PG workspace copy.
 *
 * The copy is fail-closed: a table that holds rows for the source workspace and appears in neither list aborts the run, so
 * a future schema addition can never be silently dropped or silently copied.
 */

const P = 'public.flightdeck_pg_';

/** Customer content, relationships, history and authority that make up the workspace. Copied with id remapping. */
export const COPIED_TABLES: readonly string[] = [
  'scopes', 'channels', 'groups', 'group_edges', 'group_memberships', 'workspace_memberships', 'permission_grants',
  'workspace_general', 'threads', 'messages', 'reactions', 'tasks', 'task_assignments', 'task_comments', 'task_watchers',
  'docs', 'doc_versions', 'doc_comments', 'doc_recovery_versions',
  'files', 'file_folders', 'file_versions', 'file_comments', 'audio_notes', 'storage_links',
  'canvases', 'canvas_elements', 'canvas_naplets', 'canvas_visibility_principals', 'canvas_orders',
  'context_components', 'context_references', 'daily_notes', 'daily_note_versions', 'daily_scope_agent_access',
  'org_data_types', 'org_data_records',
  'napplets', 'napplet_bundles', 'napplet_collections', 'napplet_releases', 'napplet_installations',
  'scope_orders', 'thread_pins', 'private_preferences', 'resource_view_states', 'resource_view_state_rollouts',
  'feed_subscriptions', 'feed_item_states', 'personal_wapps', 'workrooms', 'workroom_participants', 'workroom_events', 'workroom_links', 'approvals',
].map((name) => P + name).concat([
  // Ambulando Goals native-v1 policy configuration and fences (keyed by workspace id + channel).
  'public.app_db_native_authorities', 'public.app_db_native_policies', 'public.app_db_content_fences',
]);

/** Schemas owned by the Ambulando relational Goals family: every table that carries workspace_id is copied. */
export const COPIED_SCHEMA_PREFIXES: readonly string[] = ['wapp_ambulando_'];

/** Tables with no workspace_id that are children of copied tables, copied by parent membership. */
export const CHILD_TABLES: ReadonlyArray<{ table: string; parent: string; fk: string; parentKey: string }> = [
  { table: P + 'napplet_records', parent: P + 'napplet_collections', fk: 'collection_id', parentKey: 'id' },
];

/** Tables rebuilt by the copy itself or by the server; never copied row-for-row. */
const DERIVED = 'derived or per-device sync state; the destination record projection is rebuilt from the copied typed rows';
const TELEMETRY = 'operational telemetry, queues or leases; copying would replay side effects or imply running work';
const AGENTS = 'binds Autopilot/agents to the workspace; excluded so no background agent can act in the test workspace';
const NOTIFY = 'notification delivery/intake/preferences; excluded so the copy cannot notify anyone';
const EXTERNAL = 'external publication, share or repository binding that must stay owned by the original workspace';
const RECEIPT = 'idempotency/mutation receipt tied to original client retries';
const OWNER_NAMESPACE = 'keyed by owner npub rather than workspace id; shared namespace of the owner, not workspace data';

export const EXCLUDED_TABLES: Readonly<Record<string, string>> = {
  [P + 'record_current']: DERIVED, [P + 'record_heads']: DERIVED, [P + 'record_journal']: DERIVED, [P + 'record_clock']: DERIVED,
  [P + 'record_cursors']: DERIVED, [P + 'record_clients']: DERIVED, [P + 'record_page_tokens']: DERIVED,
  [P + 'record_adoptions']: DERIVED, [P + 'record_aux_cursors']: DERIVED,
  [P + 'agent_activities']: TELEMETRY, [P + 'agent_activity_commentary']: TELEMETRY, [P + 'agent_session_health']: TELEMETRY,
  [P + 'agent_work_receipts']: TELEMETRY, [P + 'response_activities']: TELEMETRY, [P + 'invocations']: TELEMETRY,
  [P + 'edit_leases']: TELEMETRY, [P + 'outbox_events']: TELEMETRY, [P + 'audit_events']: TELEMETRY, [P + 'org_data_audit']: TELEMETRY,
  [P + 'agent_access_profiles']: AGENTS, [P + 'personal_agent_settings']: AGENTS, [P + 'autopilot_connections']: AGENTS,
  [P + 'workspace_agents']: AGENTS, [P + 'workspace_agent_managers']: AGENTS, [P + 'event_subscription_agents']: AGENTS,
  [P + 'agent_delegations']: AGENTS, [P + 'agent_delegation_storage_tickets']: AGENTS, [P + 'agent_pairings']: AGENTS,
  [P + 'agent_pairing_outbox']: AGENTS, [P + 'agent_pairing_audit_events']: AGENTS,
  [P + 'agent_notifications']: NOTIFY, [P + 'agent_notification_audit']: NOTIFY, [P + 'agent_notification_counters']: NOTIFY,
  [P + 'agent_notification_intake']: NOTIFY, [P + 'agent_notification_subscriptions']: NOTIFY,
  [P + 'notification_alerts']: NOTIFY, [P + 'notification_audit']: NOTIFY, [P + 'notification_categories']: NOTIFY,
  [P + 'notification_channel_preferences']: NOTIFY, [P + 'notification_cursors']: NOTIFY, [P + 'notification_deliveries']: NOTIFY,
  [P + 'notification_events']: NOTIFY, [P + 'notification_intake']: NOTIFY, [P + 'notification_items']: NOTIFY,
  [P + 'notification_mutations']: RECEIPT, [P + 'notification_preferences']: NOTIFY, [P + 'notification_rules']: NOTIFY,
  [P + 'notification_sources']: NOTIFY,
  [P + 'wapp_activity_items']: EXTERNAL, [P + 'wapp_activity_mutes']: EXTERNAL, [P + 'wapp_activity_user_state']: EXTERNAL,
  [P + 'wapp_delegations']: EXTERNAL, [P + 'wapp_install_intents']: EXTERNAL, [P + 'wapp_origin_transitions']: EXTERNAL,
  [P + 'wapp_publishing_audit']: EXTERNAL, [P + 'wapp_publishing_destinations']: EXTERNAL, [P + 'wapp_publishing_grants']: EXTERNAL,
  [P + 'blossom_message_publications']: EXTERNAL, [P + 'blossom_publications']: EXTERNAL,
  [P + 'app_blossom_publications']: EXTERNAL, [P + 'app_storage_objects']: EXTERNAL, [P + 'drive_shares']: EXTERNAL,
  [P + 'feed_cursors']: EXTERNAL, [P + 'feed_mutations']: RECEIPT,
  [P + 'hosted_signups']: EXTERNAL,
  // Destination-owned activation record that names which family is generic-authoritative there; never inherited from a source.
  [P + 'family_authority']: 'destination-owned activation record for a generic-authoritative family; set only by the operator in the destination',
  [P + 'thread_pin_mutations']: RECEIPT, [P + 'private_preference_mutations']: RECEIPT, [P + 'scope_order_mutations']: RECEIPT,
  [P + 'channel_move_previews']: RECEIPT, [P + 'channel_move_receipts']: RECEIPT,
  [P + 'member_removal_previews']: RECEIPT, [P + 'workspace_member_removals']: RECEIPT,
  'public.app_db_native_receipts': RECEIPT,
  'public.workspace_app_row_policies': OWNER_NAMESPACE + ' (unique per owner/app/collection, so a same-owner copy would collide)',
  'public.git_audit_events': EXTERNAL, 'public.git_branch_policies': EXTERNAL, 'public.git_capabilities': EXTERNAL,
  'public.git_credential_exchange_events': EXTERNAL, 'public.git_forgejo_repository_bindings': EXTERNAL,
  'public.git_forgejo_workspace_bindings': EXTERNAL, 'public.git_nip98_mutation_events': EXTERNAL,
  'public.git_repositories': EXTERNAL, 'public.git_repository_grants': EXTERNAL, 'public.git_workspace_namespaces': EXTERNAL,
};

/** Other apps' schemas hold their own per-workspace data; they are not Ambulando families and are never copied. */
export function exclusionFor(table: string): string | null {
  if (EXCLUDED_TABLES[table]) return EXCLUDED_TABLES[table];
  if (table.startsWith('public.workspace_app_') || table.startsWith('public.registered_app_')) return OWNER_NAMESPACE;
  const schema = table.split('.')[0];
  if (schema.startsWith('wapp_') && !isCopiedSchema(table)) return 'another application\'s own database; not an Ambulando family';
  return null;
}

export function isCopiedSchema(table: string): boolean {
  const schema = table.split('.')[0];
  return COPIED_SCHEMA_PREFIXES.some((prefix) => schema.startsWith(prefix));
}

export function isCopied(table: string): boolean {
  return COPIED_TABLES.includes(table) || isCopiedSchema(table);
}

/** Text columns that can never contain a workspace-local uuid reference worth rewriting. */
export const NO_REMAP_TEXT_COLUMNS = new Set(['storage_path', 'sha256_hex', 'sha256_verified_etag', 'content_hash', 'body_sha256']);

/** A row whose metadata carries this key holds a signed instruction bound to its original workspace, channel and body. */
export const SIGNED_ROW_MARKER = 'agent_instruction_signature';

/** Immutable code/release artefacts: only workspace_id is re-addressed; hashed payloads are copied byte-identical. */
export const VERBATIM_TABLES: ReadonlySet<string> = new Set(
  ['napplets', 'napplet_bundles', 'napplet_releases', 'napplet_installations'].map((t) => P + t),
);

/**
 * Parent rows (no workspace_id) that copied rows reference by foreign key; the referenced rows are copied too, with their ids.
 * Wapp installations are inert descriptive metadata here (app id, publisher/owner npub, display name): everything that could act
 * through one (publishing grants/destinations, intents, origin transitions, activity) stays excluded.
 */
export const COPIED_GLOBAL_PARENTS: ReadonlySet<string> = new Set(['public.workspace_app_db_namespaces', 'public.flightdeck_pg_wapp_installations']);

/** Parents whose rows are guaranteed present by the copy itself; a missing one is a defect, never a reason to drop rows. */
export const GUARANTEED_PARENTS: ReadonlySet<string> = new Set([
  'public.flightdeck_pg_actors', 'public.v4_storage_objects', 'public.flightdeck_pg_permission_definitions',
  'public.flightdeck_pg_workspaces', 'public.workspace_app_db_namespaces', 'public.workspace_apps',
]);

/**
 * Document-like object content whose embedded workspace ids (mentions, channel/task/doc references, goal and ontology
 * associations) are re-addressed so the copy is navigable. Everything else (signed json, napplet html, binaries) is copied
 * byte-identical; references left inside it are counted in the report.
 */
export const REWRITE_CONTENT_TYPES: readonly RegExp[] = [
  /^application\/vnd\.wingman\.flightdeck\.document-content\+json/i,
  /^application\/vnd\.ambulando\.(goal|chief-of-staff-ontology|chief-of-staff-job-status|chief-of-staff-assignment)\+json/i,
  /^application\/vnd\.excalidraw\+json/i,
  /^text\/markdown/i,
];
