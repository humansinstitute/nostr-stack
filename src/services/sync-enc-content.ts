import { SYNC_ENC_PLACEHOLDER, SyncEncError, isLowerUuid, parseSyncEnvelope, type SyncEnvelope } from '../crypto/sync-encryption';

// Sync-encryption (nstack-sync-v1) content surfaces: tasks, comments, docs, file library, threads, reactions.
// The route guard validates the allowed field set for each surface and rewrites the client body into the
// shape the existing typed handler already understands, with placeholders in every plaintext column and the
// opaque envelope in metadata.sync_enc. Handlers therefore keep their structural behaviour (ACLs, row
// versions, mentions, notifications, outbox) without ever seeing content.
// Contract: docs/contract/workspace-sync-encryption-v1.md section 4.7.

export type SyncRewrite = {
  /** Client-allocated record id (creates only). */
  recordId: string | null;
  envelope: SyncEnvelope | null;
  /** Body to hand to the existing handler. */
  body: Record<string, unknown>;
  surface: string;
};

type Rule = {
  surface: string;
  method: 'POST' | 'PATCH';
  re: RegExp;
  allowed: readonly string[];
  create: boolean;
  /** enc is mandatory on creates; patches may be structural only. */
  encOptional?: boolean;
  /** Plaintext column the placeholder goes into. */
  column: 'title' | 'body' | 'display_name' | 'emoji' | 'none';
  /** Structural keys copied to the handler body unchanged. */
  pass: readonly string[];
  /** Structural keys moved into handler metadata. */
  intoMetadata?: readonly string[];
};

const ID = '[^/]+';
const COMMON_PASS = ['row_version', 'mentions', 'thread_id', 'client_request_id', 'origin_notification_id'] as const;

export const SYNC_CONTENT_RULES: readonly Rule[] = [
  { surface: 'task.create', method: 'POST', re: new RegExp(`^/channels/${ID}/tasks$`), create: true, column: 'title',
    allowed: ['id', 'enc', 'state', 'priority', 'thread_id', 'mentions', 'assigned_to_npub', 'assigned_to_npubs', 'parent_task_id', 'predecessor_task_ids', 'client_request_id', 'origin_notification_id'],
    pass: ['state', 'priority', 'thread_id', 'mentions', 'assigned_to_npub', 'assigned_to_npubs', 'client_request_id', 'origin_notification_id'],
    intoMetadata: ['parent_task_id', 'predecessor_task_ids'] },
  { surface: 'task.update', method: 'PATCH', re: new RegExp(`^/tasks/${ID}$`), create: false, encOptional: true, column: 'title',
    allowed: ['enc', 'row_version', 'expected_row_version', 'priority', 'thread_id', 'mentions', 'assigned_to_npub', 'assigned_to_npubs', 'parent_task_id', 'predecessor_task_ids', 'origin_notification_id'],
    pass: ['row_version', 'priority', 'thread_id', 'mentions', 'assigned_to_npub', 'assigned_to_npubs', 'origin_notification_id'],
    intoMetadata: ['parent_task_id', 'predecessor_task_ids'] },
  { surface: 'task.comment.create', method: 'POST', re: new RegExp(`^/tasks/${ID}/comments$`), create: true, column: 'body',
    allowed: ['id', 'enc', 'thread_id', 'mentions', 'origin_notification_id'], pass: ['thread_id', 'mentions', 'origin_notification_id'] },
  { surface: 'doc.comment.create', method: 'POST', re: new RegExp(`^/docs/${ID}/comments$`), create: true, column: 'body',
    allowed: ['id', 'enc', 'parent_comment_id', 'mentions', 'origin_notification_id'], pass: ['parent_comment_id', 'mentions', 'origin_notification_id'] },
  // Comment text is immutable; PATCH only resolves/reopens, so there is no ciphertext to replace.
  { surface: 'doc.comment.update', method: 'PATCH', re: new RegExp(`^/docs/${ID}/comments/${ID}$`), create: false, column: 'none', encOptional: true,
    allowed: ['comment_status', 'row_version', 'expected_row_version'], pass: ['comment_status', 'row_version'] },
  { surface: 'file.comment.create', method: 'POST', re: new RegExp(`^/files/${ID}/comments$`), create: true, column: 'body',
    allowed: ['id', 'enc', 'parent_comment_id', 'mentions', 'origin_notification_id'], pass: ['parent_comment_id', 'mentions', 'origin_notification_id'] },
  // Comment text is immutable; PATCH only resolves/reopens, so there is no ciphertext to replace.
  { surface: 'file.comment.update', method: 'PATCH', re: new RegExp(`^/files/${ID}/comments/${ID}$`), create: false, column: 'none', encOptional: true,
    allowed: ['comment_status', 'row_version', 'expected_row_version'], pass: ['comment_status', 'row_version'] },
  { surface: 'doc.create', method: 'POST', re: new RegExp(`^/channels/${ID}/docs$`), create: true, column: 'title',
    allowed: ['id', 'enc', 'storage_object_id', 'mentions', 'origin_notification_id'], pass: ['storage_object_id', 'mentions', 'origin_notification_id'] },
  { surface: 'doc.update', method: 'PATCH', re: new RegExp(`^/docs/${ID}$`), create: false, encOptional: true, column: 'title',
    allowed: ['enc', 'storage_object_id', 'row_version', 'expected_row_version', 'base_version_id', 'base_body_sha256_hex', 'base_available', 'lease_token', 'editor_session_id', 'mentions', 'archived', 'origin_notification_id'],
    pass: ['storage_object_id', 'row_version', 'base_version_id', 'base_body_sha256_hex', 'base_available', 'lease_token', 'editor_session_id', 'mentions', 'archived', 'origin_notification_id'] },
  { surface: 'file.create', method: 'POST', re: new RegExp(`^/channels/${ID}/files$`), create: true, column: 'display_name',
    allowed: ['id', 'enc', 'storage_object_id', 'folder_id', 'origin_notification_id'], pass: ['storage_object_id', 'folder_id', 'origin_notification_id'] },
  { surface: 'file.update', method: 'PATCH', re: new RegExp(`^/files/${ID}$`), create: false, encOptional: true, column: 'display_name',
    allowed: ['enc', 'row_version', 'expected_row_version', 'folder_id', 'archived', 'origin_notification_id'], pass: ['row_version', 'folder_id', 'archived', 'origin_notification_id'] },
  // New file version: only the new opaque blob and the base identity. A clear version summary is refused.
  { surface: 'file.version', method: 'POST', re: new RegExp(`^/files/${ID}/versions$`), create: false, column: 'none', encOptional: true,
    allowed: ['base_version_id', 'storage_object_id', 'client_mutation_id'], pass: ['base_version_id', 'storage_object_id', 'client_mutation_id'] },
  { surface: 'folder.create', method: 'POST', re: new RegExp(`^/channels/${ID}/file-folders$`), create: true, column: 'title',
    allowed: ['id', 'enc', 'parent_folder_id'], pass: ['parent_folder_id'] },
  { surface: 'folder.update', method: 'PATCH', re: new RegExp(`^/file-folders/${ID}$`), create: false, encOptional: true, column: 'title',
    allowed: ['enc', 'row_version', 'expected_row_version', 'parent_folder_id'], pass: ['row_version', 'parent_folder_id'] },
  { surface: 'thread.create', method: 'POST', re: new RegExp(`^/channels/${ID}/threads$`), create: true, column: 'title',
    allowed: ['id', 'enc', 'source_message_id'], pass: ['source_message_id'] },
  { surface: 'thread.branch', method: 'POST', re: new RegExp(`^/channels/${ID}/threads/${ID}/branches$`), create: true, column: 'title',
    allowed: ['id', 'enc', 'branch_point_message_id', 'client_request_id'], pass: ['branch_point_message_id', 'client_request_id'] },
  { surface: 'thread.update', method: 'PATCH', re: new RegExp(`^/threads/${ID}$`), create: false, column: 'title',
    allowed: ['enc', 'row_version', 'expected_row_version'], pass: ['row_version'] },
  { surface: 'reaction.create', method: 'POST', re: /^\/reactions$/, create: true, column: 'emoji',
    allowed: ['id', 'enc', 'target_type', 'target_id'], pass: ['target_type', 'target_id'] },
];

/** Surfaces whose existing handlers carry no client text and are only reachable by structural keys. */
export const SYNC_STRUCTURAL_WRITES: ReadonlyArray<readonly [string, RegExp]> = [
  ['DELETE', new RegExp(`^/messages/${ID}$`)],
  ['DELETE', new RegExp(`^/tasks/${ID}$`)],
  ['POST', new RegExp(`^/tasks/${ID}/(move|state|assignments)$`)],
  ['DELETE', new RegExp(`^/tasks/${ID}/assignments/${ID}$`)],
  ['DELETE', new RegExp(`^/docs/${ID}$`)],
  ['POST', new RegExp(`^/docs/${ID}/move$`)],
  ['DELETE', new RegExp(`^/docs/${ID}/comments/${ID}$`)],
  ['POST', new RegExp(`^/docs/${ID}/recoveries/${ID}/(promote|discard)$`)],
  ['DELETE', new RegExp(`^/files/${ID}$`)],
  ['DELETE', new RegExp(`^/files/${ID}/comments/${ID}$`)],
  ['DELETE', new RegExp(`^/file-folders/${ID}$`)],
  ['DELETE', new RegExp(`^/threads/${ID}$`)],
  ['PATCH', new RegExp(`^/threads/${ID}/archive$`)],
  ['DELETE', new RegExp(`^/reactions/${ID}$`)],
  ['POST', /^\/edit-leases\/acquire$/],
  ['POST', new RegExp(`^/edit-leases/${ID}/(renew|release)$`)],
];

export function matchSyncContentRule(method: string, relPath: string): Rule | null {
  const m = method.toUpperCase();
  return SYNC_CONTENT_RULES.find((rule) => rule.method === m && rule.re.test(relPath)) ?? null;
}

function rejectExtra(body: Record<string, unknown>, allowed: readonly string[]) {
  const extra = Object.keys(body).filter((key) => !allowed.includes(key));
  if (extra.length) throw new SyncEncError(422, 'plaintext_write_rejected', `encrypted workspaces reject plaintext/unknown fields: ${extra.sort().join(', ')}`);
}

/**
 * Validates the content body for a sync-encrypted workspace and returns the rewritten handler body.
 * Throws SyncEncError for plaintext, unknown fields, malformed envelopes and conflicting version keys.
 */
export function rewriteSyncContentBody(rule: Rule, body: Record<string, unknown> | null): SyncRewrite {
  if (!body) throw new SyncEncError(400, 'validation_error', 'body must be valid JSON');
  rejectExtra(body, rule.allowed);
  const out: Record<string, unknown> = {};

  // `expected_row_version` is an accepted alias for `row_version`; both must agree when both are sent.
  const rv = body.row_version;
  const erv = body.expected_row_version;
  if (rv !== undefined && erv !== undefined && rv !== erv) {
    throw new SyncEncError(422, 'validation_error', 'row_version and expected_row_version must match when both are sent');
  }
  const rowVersion = rv ?? erv;
  if (rule.allowed.includes('row_version') && rowVersion !== undefined) out.row_version = rowVersion;

  for (const key of rule.pass) {
    if (key === 'row_version') continue;
    if (body[key] !== undefined) out[key] = body[key];
  }

  let envelope: SyncEnvelope | null = null;
  if (body.enc !== undefined && body.enc !== null) envelope = parseSyncEnvelope(body.enc);
  else if (!rule.encOptional) throw new SyncEncError(422, 'plaintext_write_rejected', 'encrypted workspaces require an enc envelope');

  if (!rule.create && envelope && rowVersion === undefined) {
    throw new SyncEncError(422, 'validation_error', 'row_version (or expected_row_version) is required for encrypted edits');
  }
  if (rowVersion !== undefined && (typeof rowVersion !== 'number' || !Number.isInteger(rowVersion) || rowVersion < 1)) {
    throw new SyncEncError(422, 'validation_error', 'row_version must be a positive integer');
  }

  let recordId: string | null = null;
  if (rule.create) {
    if (!isLowerUuid(body.id)) throw new SyncEncError(422, 'validation_error', 'id must be a client-allocated lowercase UUID');
    recordId = body.id;
    out.id = body.id;
  }

  const metadata: Record<string, unknown> = {};
  for (const key of rule.intoMetadata ?? []) if (body[key] !== undefined) metadata[key] = body[key];
  if (envelope) {
    metadata.sync_enc = envelope;
    if (rule.column === 'title') out.title = SYNC_ENC_PLACEHOLDER;
    else if (rule.column === 'body') out.body = SYNC_ENC_PLACEHOLDER;
    else if (rule.column === 'display_name') out.display_name = SYNC_ENC_PLACEHOLDER;
    else if (rule.column === 'emoji') out.emoji = 'eyes';
  } else if (rule.column === 'emoji') {
    out.emoji = 'eyes';
  }
  if (Object.keys(metadata).length) out.metadata = metadata;
  return { recordId, envelope, body: out, surface: rule.surface };
}
