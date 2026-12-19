import { adoptFlightDeckPgThreadSource, ThreadAdoptionError } from '../services/flightdeck-pg-thread-adoption';
import { isE1EncryptedWorkspace } from '../services/workspace-e1-presence';
import { SYNC_ENC_PLACEHOLDER, SYNC_ENC_STORAGE_CONTENT_TYPE, SYNC_ENC_STORAGE_FILE_NAME, SyncEncError, isLowerUuid as isSyncLowerUuid, syncSignedBody, type SyncEnvelope } from '../crypto/sync-encryption';
import { getSyncRewrite } from './workspace-sync-encryption';
import { assertSyncEncWriteAllowed, rejectSyncPlaintextFields, requireSyncEnvelope, resolveSyncEncState } from '../services/workspace-sync-encryption';
import { readWorkspaceStorage } from '../services/flightdeck-pg-workspace-storage';
import { validateFlightDeckPgThreadUpdate } from '../services/flightdeck-pg-thread-update';
import { readFlightDeckPgWorkspaceReport, parseWorkspaceReportQuery, WorkspaceReportError } from '../services/flightdeck-pg-workspace-report';
import QRCode from 'qrcode';
import { readFipsIngressConfig } from '../fips-ingress';
import { signWorkspaceConnection, signConnectionChallenge, WORKSPACE_QR_MAX_BYTES, type WorkspaceConnectionV3 } from '../services/workspace-connection';
import { inlineContentDisposition } from '../content-disposition';
import { ensureWorkspaceGeneral } from '../services/flightdeck-pg-general';
import { runFlightDeckPgChannelMove, ChannelMoveError } from '../services/flightdeck-pg-channel-move';
import { ensureWorkspaceAppRegistration, getWorkspaceApp } from '../services/workspace-apps';
import { MembershipAdminError, previewWorkspaceMemberRemoval, removeWorkspaceMember, setWorkspaceAgentManager, inspectWorkspaceMemberAccess } from '../services/flightdeck-pg-membership-admin';
import { registerPermissionDiagnosticRoutes } from './permission-diagnostics';
import {
  FlightDeckPgEnrollmentError,
  isEnrollmentNpub,
  enrollFlightDeckPgGroupMember,
  createFlightDeckPgEnrollmentOutbox,
} from '../services/flightdeck-pg-enrollment';
import { DOCUMENT_EDIT_PROTOCOL, DOCUMENT_CONCURRENT_EDIT_PROTOCOL, DOCUMENT_EDIT_PROTOCOLS } from '../types';
import { lockDocumentEditAuthority, lockDocumentLeaseAuthority } from '../services/document-edit-session';
import { applyLegacyPreferencePatch } from '../services/notification-inbox';
import { registerNotificationRoutes } from './notifications';
import { inboxApiEnabled } from '../services/notification-core';
import { agentNotificationApiEnabled, classifiedInWorkspace } from '../services/agent-notifications';
import {
  ORIGIN_INVALID, RECEIPT_NOT_LIVE, WORK_OUTPUT_CHANGED, WorkReceiptRefusal, advanceWorkReceipt, activeWorkReceipt, assertReceiptedVersion, liveOrigin, lockReceiptForUpdate, matchingOwnReceipt, mintWorkReceipt,
  originValidationError, parseOriginNotificationId, receiptAdmission, serializeWorkReceipt, type ReceiptEntityType,
} from '../services/agent-work-receipts';
import type { Sql as NotificationSql } from '../services/notification-core';
import { taskRequestIdentity, taskRequestHash, hasTaskRelationships, validateTaskRelationships } from '../services/task-relationships';
import { movePersonalPin } from '../services/personal-pin-order';
import { readPrivatePreference, writePrivatePreference, PrivatePreferenceError } from '../services/private-preferences';
import { canvasSpatialContext } from '../services/canvas-spatial-context';
import { mutateThreadPin, mutatePersonalPin, ThreadPinError } from '../services/thread-pins';
import { traceFlightDeckRecordPage } from '../services/flightdeck-record-trace';
import { readLargeRecordChunk, readPriorityLargeRecordChunk } from '../services/flightdeck-record-large';
import { readScopeOrder, writeScopeOrder } from '../services/scope-order';
import { registerOrgDataRoutes } from './org-data';
import { getWorkspaceStorageUsage } from '../services/workspace-storage-usage';
import { readFlightDeckPgMessageActivity, parseMessageActivityRange } from '../services/flightdeck-pg-message-activity';
import { blossomPublicOrigin } from '../services/blossom-origin';
import { messageAttachmentSource, messageAttachmentBlossom, mutateMessageAttachmentBlossom, BlossomPublicationError, fileBlossomPublications, mutateBlossomPublication, prepareAppStorageObject, appObjectBlossom, mutateAppObjectBlossom } from '../services/blossom-publications';
import { resolveFlightDeckPgMessageLookup } from '../services/flightdeck-pg-message-lookup';
import { registerScopeAccessRoutes } from './scope-access';
import { registerContextTreeRoutes } from './context-tree';
import { registerFeedReaderRoutes } from './feed-reader';
import { registerRecordClient, readRecordCheckpoint, retireRecordClient, acknowledgeRecordCheckpoint, recordSyncDiscovery } from '../services/flightdeck-record-checkpoints';
import { readFlightDeckRecordPage, RecordSyncError } from '../services/flightdeck-record-delta';
import { normalizePriorityFilters, prioritySyncDiscovery, readContextClosure, readPriorityRecords, readRepairManifest, repairRecords } from '../services/flightdeck-record-priority';
import { adoptRecordCache, recordAdoptionDiscovery } from '../services/flightdeck-record-adoption';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { createHash } from 'crypto';
import { nip19 } from 'nostr-tools';
import { getEffectiveRequestUrl, isResolvedAuthCurrent, requireNip98AuthResolved, resolveNip98AuthHeader } from '../auth';
import { getTowerBuildInfo } from '../build-info';
import { config } from '../config';
import { getDb } from '../db';
import { getTowerProfile } from '../services/tower-profile';
import { createHostedSignup, HostedSignupError } from '../services/flightdeck-pg-hosted-signup';
import {
  E1_CAPABILITY_TOKEN,
  E1HttpError,
  E1_PLACEHOLDER,
  checkE1WriteState,
  e1StorageObjectAllowed,
  isUuid as isE1Uuid,
  npubToHex,
  parseExpectedIntField,
  persistE1Write,
  rejectE1PlaintextFields,
  resolveE1DocRevisionStorageObject,
  lockWorkspaceE1,
  resolveWorkspaceE1State,
  serializeWorkspaceE1Summary,
  validateE1NeutralChannelName,
  validateE1NeutralScopeName,
  verifyE1ContentAdmission,
} from '../services/workspace-e1-store';
import { evaluateWappManagement, WappManagementError } from '../services/wapp-management';
import {
  getStorageDownloadUrl,
  getStorageObject,
  getStorageObjectContent,
  getStorageUploadUrl,
  prepareStorageObjectForAuthorizedOwner,
} from '../services/storage';
import {
  AppDbError,
  createWorkspaceAppRow,
  deleteWorkspaceAppRow,
  getWorkspaceAppRow,
  listWorkspaceAppRows,
  updateWorkspaceAppRow,
  type WorkspaceAppRowAccess,
} from '../services/app-db';
import {
  authorizeFlightDeckPgOperation,
  listFlightDeckPgActorsWithWorkspacePermission,
  createFlightDeckPgNestedGroupEdge,
  getFlightDeckPgWorkspaceMembership,
  resolveFlightDeckPgActorByNpub,
  updateFlightDeckPgActorDisplayName,
  type FlightDeckPgActor,
  type FlightDeckPgAuthorizationDecision,
} from '../services/flightdeck-pg-authorization';
import {
  authorizeFlightDeckPgStorageAttach,
  authorizeFlightDeckPgStorageRead,
  createFlightDeckPgStorageLink,
  resolveFlightDeckPgStorageLink,
  syncFlightDeckPgMessageAttachmentLinks,
  validateFlightDeckPgMessageAttachmentObjects,
  resolveReadableFlightDeckPgStorageObject,
  tombstoneFlightDeckPgStorageLinksForEntity,
} from '../services/flightdeck-pg-storage-access';
import {
  FlightDeckPgCanvasConflictError,
  FlightDeckPgCanvasValidationError,
  createFlightDeckPgCanvas,
  createFlightDeckPgCanvasElement,
  createFlightDeckPgCanvasNaplet,
  createFlightDeckPgCanvasOutboxEvent,
  deleteFlightDeckPgCanvasElement,
  deleteFlightDeckPgCanvasNaplet,
  listFlightDeckPgCanvasElements,
  listFlightDeckPgCanvasNaplets,
  listVisibleFlightDeckPgCanvases,
  normalizeFlightDeckPgCanvasLayout,
  normalizeFlightDeckPgCanvasElementLayout,
  normalizeFlightDeckPgCanvasViewport,
  reorderVisibleFlightDeckPgCanvases,
  resolveFlightDeckPgCanvasSource,
  resolveVisibleFlightDeckPgCanvas,
  serializeAuthorizedFlightDeckPgCanvasNaplet,
  serializeFlightDeckPgCanvasElement,
  serializeFlightDeckPgCanvas,
  updateFlightDeckPgCanvas,
  updateFlightDeckPgCanvasElement,
  updateFlightDeckPgCanvasNaplet,
} from '../services/flightdeck-pg-canvases';
import { htmlArtifactDigestMatches, resolveFlightDeckPgFileVersionObject, resolveFlightDeckPgHtmlArtifact } from '../services/flightdeck-pg-html-artifacts';
import {
  createFlightDeckPgFileComment,
  deleteFlightDeckPgFileComment,
  findSpoofedFileCommentAuthorFields,
  listFlightDeckPgFileComments,
  resolveFlightDeckPgFileComment,
  serializeFlightDeckPgFileComment,
  updateFlightDeckPgFileComment,
  type FileCommentStatus,
  type FileCommentViewerCapabilities,
} from '../services/flightdeck-pg-file-comments';
import {
  AGENT_INSTRUCTION_SIGNATURE_METADATA_KEY,
  AGENT_ORIGIN_METADATA_KEY,
  validateFlightDeckPgMessageInstructionSignature,
} from '../services/flightdeck-pg-message-signatures';
import {
  archiveAutopilotConnection,
  archiveWorkspaceAgent,
  createAutopilotConnection,
  createAutopilotRecordOutboxEvent,
  createWorkspaceAgent,
  listAutopilotConnections,
  listWorkspaceAgents,
  resolveAutopilotConnection,
  resolveWorkspaceAgent,
  serializeAutopilotConnection,
  serializeWorkspaceAgent,
  updateAutopilotConnection,
  updateWorkspaceAgent,
} from '../services/flightdeck-pg-autopilot-connections';
import {
  AgentIdentityRotationError,
  rotateFlightDeckPgAgentIdentity,
  type AgentIdentityRotationProof,
} from '../services/flightdeck-pg-identity-rotation';
import {
  deriveFlightDeckPgThreadTitle,
  validateFlightDeckPgThreadTitle,
} from '../services/flightdeck-pg-thread-titles';
import {
  evaluateFlightDeckPgNotificationOutboxEvent,
  getFlightDeckPgNotificationPreferences,
  getFlightDeckPgVapidPublicKey,
  listFlightDeckPgNotificationDeliveries,
  listFlightDeckPgPushSubscriptionsForActor,
  revokeFlightDeckPgPushSubscription,
  updateFlightDeckPgNotificationPreferences,
  upsertFlightDeckPgPushSubscription,
  FlightDeckPgTransportOwnedError,
} from '../services/flightdeck-pg-notifications';
import {
  type FlightDeckPgChannelRow,
  buildFlightDeckPgIdentity,
  acquireFlightDeckPgEditLease,
  archiveFlightDeckPgChannel,
  archiveFlightDeckPgScope,
  actorCanAccessFlightDeckPgDailyScope,
  advanceFlightDeckPgResourceActivity,
  assignFlightDeckPgTask,
  addFlightDeckPgGroupMember,
  attachFlightDeckPgThreadSourceMessage,
  createFlightDeckPgChannel,
  createFlightDeckPgChannelGrants,
  createFlightDeckPgChannelOutboxEvent,
  createFlightDeckPgChatOutboxEvent,
  createFlightDeckPgDoc,
  createFlightDeckPgDocComment,
  createFlightDeckPgDocOutboxEvent,
  decideFlightDeckPgDocBodySave,
  discardFlightDeckPgDocRecoveryVersion,
  createFlightDeckPgDailyNoteOutboxEvent,
  createFlightDeckPgPersonalWappOutboxEvent,
  createFlightDeckPgFile,
  lockAndFindTextLineageFile,
  resolveFlightDeckPgFileVersion,
  createFlightDeckPgFileFolder,
  createFlightDeckPgFileFolderOutboxEvent,
  createFlightDeckPgFileOutboxEvent,
  createFlightDeckPgInvocation,
  createFlightDeckPgInvocationOutboxEvent,
  createFlightDeckPgAudioNote,
  createFlightDeckPgAudioNoteOutboxEvent,
  createFlightDeckPgActorProfileOutboxEvent,
  createFlightDeckPgPersonalAgentSettingsOutboxEvent,
  createFlightDeckPgMessage,
  createFlightDeckPgReaction,
  createFlightDeckPgReactionOutboxEvent,
  createFlightDeckPgResponseActivityOutboxEvent,
  createFlightDeckPgResourceViewStateOutboxEvent,
  createFlightDeckPgAgentActivityOutboxEvent,
  createFlightDeckPgGroup,
  createFlightDeckPgScope,
  createFlightDeckPgTask,
  createFlightDeckPgTaskComment,
  createFlightDeckPgTaskOutboxEvent,
  createFlightDeckPgThread,
  createFlightDeckPgThreadBranch,
  createFlightDeckPgTypedApproval,
  createFlightDeckPgWorkroom,
  createFlightDeckPgWorkroomEvent,
  createFlightDeckPgWorkroomLink,
  createFlightDeckPgWorkroomOutboxEvent,
  createFlightDeckPgWorkroomParticipant,
  createFlightDeckPgWorkspaceMember,
  decideFlightDeckPgTypedApproval,
  deleteFlightDeckPgDoc,
  deleteFlightDeckPgDocComment,
  deleteFlightDeckPgFile,
  deleteFlightDeckPgFileFolder,
  deleteFlightDeckPgMessage,
  deleteFlightDeckPgTask,
  deleteFlightDeckPgThread,
  deleteFlightDeckPgReaction,
  decodeFlightDeckPgEventCursor,
  encodeFlightDeckPgEventCursor,
  flightDeckPgCapabilities,
  flightDeckPgCanonicalDocVersionId,
  flightDeckPgManagePermissions,
  flightDeckPgPermissionsForAccessLevel,
  flightDeckPgWorkspaceCapabilities,
  getActiveFlightDeckPgEditLease,
  getFlightDeckPgPersonalAgentSettings,
  listEffectiveFlightDeckPgGroupMembers,
  listFlightDeckPgGroupMembers,
  listFlightDeckPgGroups,
  listFlightDeckPgDailyScopeAgentAccess,
  listFlightDeckPgPersonalWapps,
  listFlightDeckPgWorkspaceMembers,
  normalizeFlightDeckPgPersonalWappSignerMetadata,
  listFlightDeckPgChannelTasks,
  listFlightDeckPgDailyNotes,
  listFlightDeckPgDailyNoteVersions,
  listFlightDeckPgChannelAudioNotes,
  listFlightDeckPgChannelDocs,
  listFlightDeckPgChannelFiles,
  listFlightDeckPgChannelFileFolders,
  listFlightDeckPgFileVersions,
  listFlightDeckPgDriveTree,
  listFlightDeckPgChannelMessages,
  listEffectiveFlightDeckPgThreadMessages,
  listFlightDeckPgChannelThreads,
  listFlightDeckPgDocVersions,
  listFlightDeckPgDocRecoveryVersions,
  listFlightDeckPgDocComments,
  listVisibleFlightDeckPgInvocations,
  listVisibleFlightDeckPgResourceViewStates,
  listFlightDeckPgReactionsForTarget,
  listFlightDeckPgResponseActivities,
  listFlightDeckPgAgentActivities,
  listVisibleFlightDeckPgEvents,
  listVisibleFlightDeckPgEventsForAudience,
  listFlightDeckPgEventSubscriptionAgents,
  listVisibleFlightDeckPgDriveEvents,
  listFlightDeckPgWorkspacesForActor,
  isFlightDeckPgChannelPermission,
  isFlightDeckPgThreadParticipant,
  isFlightDeckPgStandardAccessLevel,
  listFlightDeckPgChannelGrants,
  listFlightDeckPgTaskComments,
  listFlightDeckPgTypedApprovals,
  listFlightDeckPgWorkroomEvents,
  listFlightDeckPgWorkroomLinks,
  listFlightDeckPgWorkroomParticipants,
  listVisibleFlightDeckPgScopeTasks,
  listVisibleFlightDeckPgWorkrooms,
  listVisibleFlightDeckPgChannels,
  listVisibleFlightDeckPgScopes,
  moveFlightDeckPgDoc,
  promoteFlightDeckPgDocRecoveryVersion,
  moveFlightDeckPgTask,
  searchVisibleFlightDeckPgRecords,
  resolveFlightDeckPgAudioNote,
  resolveFlightDeckPgChannel,
  resolveFlightDeckPgDailyNote,
  resolveFlightDeckPgDailyNoteForOwnerDate,
  resolveFlightDeckPgPersonalWapp,
  resolveFlightDeckPgPersonalWappOriginPolicy,
  resolveFlightDeckPgDoc,
  resolveFlightDeckPgDocRecoveryVersion,
  resolveFlightDeckPgDocVersionIdentity,
  resolveFlightDeckPgDocComment,
  resolveFlightDeckPgFile,
  resolveFlightDeckPgFileFolder,
  replaceFlightDeckPgFileContent,
  resolveFlightDeckPgReaction,
  resolveFlightDeckPgReactionTarget,
  resolveFlightDeckPgResponseActivityTarget,
  resolveFlightDeckPgResourceActivity,
  resolveFlightDeckPgRequestContext,
  replaceFlightDeckPgEventSubscriptionAgents,
  resolveFlightDeckPgMessage,
  resolveFlightDeckPgMessageByClientRequestId,
  resolveFlightDeckPgTask,
  resolveFlightDeckPgThread,
  resolveFlightDeckPgThreadByClientRequestId,
  resolveFlightDeckPgTypedApproval,
  resolveFlightDeckPgWorkroom,
  resolveFlightDeckPgWorkroomByThread,
  releaseFlightDeckPgEditLease,
  reorderFlightDeckPgChannel,
  replaceFlightDeckPgChannelGrantBundle,
  renewFlightDeckPgEditLease,
  removeFlightDeckPgGroupMember,
  removeFlightDeckPgNestedGroupEdge,
  revokeFlightDeckPgDailyScopeAgentAccess,
  revokeFlightDeckPgChannelGrantBundle,
  serializeFlightDeckPgActor,
  serializeFlightDeckPgGroup,
  serializeFlightDeckPgWorkspaceMembership,
  serializeFlightDeckPgWorkspaceDescriptor,
  serializeFlightDeckPgWorkspaceSummary,
  serializeFlightDeckPgAudioNote,
  serializeFlightDeckPgChannel,
  serializeFlightDeckPgDailyNote,
  serializeFlightDeckPgDailyNoteVersion,
  serializeFlightDeckPgPersonalWapp,
  serializeFlightDeckPgDocComment,
  serializeFlightDeckPgDoc,
  serializeFlightDeckPgDocRecoveryVersion,
  serializeFlightDeckPgDocVersion,
  serializeFlightDeckPgDocVersionIdentity,
  serializeFlightDeckPgFile,
  serializeFlightDeckPgFileVersion,
  serializeFlightDeckPgFileFolder,
  serializeFlightDeckPgInvocation,
  serializeFlightDeckPgGrant,
  serializeFlightDeckPgGrantBundles,
  serializeFlightDeckPgMessage,
  serializeFlightDeckPgEffectiveMessage,
  serializeFlightDeckPgReaction,
  serializeFlightDeckPgResponseActivity,
  serializeFlightDeckPgResourceViewState,
  serializeFlightDeckPgAgentActivity,
  serializeFlightDeckPgScope,
  serializeFlightDeckPgStorageObjectMetadata,
  serializeFlightDeckPgTask,
  serializeFlightDeckPgTaskAssignment,
  serializeFlightDeckPgTaskComment,
  serializeFlightDeckPgThread,
  serializeFlightDeckPgTypedApproval,
  serializeFlightDeckPgWorkroom,
  serializeFlightDeckPgWorkroomEvent,
  serializeFlightDeckPgWorkroomLink,
  serializeFlightDeckPgWorkroomParticipant,
  setFlightDeckPgThreadArchived,
  touchFlightDeckPgThreadAfterMessage,
  lockFlightDeckPgMessageIdempotencyKey,
  lockFlightDeckPgThreadIdempotencyKey,
  serializeFlightDeckPgEvent,
  serializeFlightDeckPgEditLease,
  dailyNoteVersionContentFingerprint,
  snapshotFlightDeckPgDocVersion,
  snapshotFlightDeckPgDailyNoteVersion,
  unassignFlightDeckPgTask,
  updateFlightDeckPgChannel,
  lockFlightDeckPgChannelForUpdate,
  updateFlightDeckPgScope,
  updateFlightDeckPgWorkspaceProfile,
  updateFlightDeckPgPersonalAgentSettings,
  updateFlightDeckPgDoc,
  updateFlightDeckPgDocComment,
  updateFlightDeckPgFile,
  updateFlightDeckPgFileFolder,
  updateFlightDeckPgTask,
  updateFlightDeckPgMessage,
  updateFlightDeckPgThread,
  updateFlightDeckPgTaskState,
  updateFlightDeckPgWorkroom,
  markFlightDeckPgResourceViewed,
  mutateFlightDeckPgResourceInbox,
  resolveFlightDeckPgViewStateProjection,
  hasApprovedFlightDeckPgProductionMergeApproval,
  withFlightDeckPgTaskAssignments,
  archiveFlightDeckPgWorkroom,
  archiveFlightDeckPgPersonalWapp,
  reorderFlightDeckPgPersonalWapps,
  upsertFlightDeckPgDailyScopeAgentAccess,
  upsertFlightDeckPgDailyNote,
  upsertFlightDeckPgPersonalWapp,
  upsertFlightDeckPgResponseActivity,
  upsertFlightDeckPgAgentActivity,
  applyFlightDeckPgAgentActivityLease,
  buildFlightDeckPgAgentActivityLeaseEventPayload,
  clampAgentActivityLeaseTtl,
  type FlightDeckPgAgentActivityLeaseAction,
  validateFlightDeckPgEditLease,
  clearFlightDeckPgResponseActivity,
  type FlightDeckPgEditLeaseEntityType,
  type FlightDeckPgIdentity,
  type FlightDeckPgInvocationRow,
} from '../services/flightdeck-pg-api';
import {
  MESSAGE_CLIENT_REQUEST_ID_MAX_LENGTH,
  parseAgentMentionInputs,
  parseActorMentionInputs,
  validateFlightDeckPgChannelMetadata,
} from '../services/flightdeck-pg-agent-direct';
import type {
  CreateWorkspaceAppRowInput,
  WorkspaceApp,
  WorkspaceAppNamespaceRegistration,
  FlightDeckPgActorKind,
  FlightDeckPgCommentMention,
  FlightDeckPgApprovalStatus,
  FlightDeckPgChannelKind,
  FlightDeckPgCanvasSourceType,
  FlightDeckPgCanvasElementKind,
  FlightDeckPgCanvasVisibilityMode,
  FlightDeckPgGroupKind,
  FlightDeckPgInvocationRecipient,
  FlightDeckPgInvocationStatus,
  FlightDeckPgInvocationTarget,
  FlightDeckPgInvocationTargetType,
  FlightDeckPgPermission,
  FlightDeckPgPrincipalType,
  FlightDeckPgReactionEmoji,
  FlightDeckPgReactionTargetType,
  FlightDeckPgResourceViewStateType,
  FlightDeckPgResponseActivitySeverity,
  FlightDeckPgResponseActivityStatus,
  FlightDeckPgResponseActivityTargetType,
  FlightDeckPgAgentActivityState,
  FlightDeckPgScopeKind,
  FlightDeckPgTaskPriority,
  FlightDeckPgTask,
  FlightDeckPgTaskState,
  FlightDeckPgWorkroomAccessStatus,
  FlightDeckPgWorkroomEventType,
  FlightDeckPgWorkroomEventVisibility,
  FlightDeckPgWorkroomLinkType,
  FlightDeckPgWorkroomParticipantKind,
  FlightDeckPgWorkroomParticipantRole,
  FlightDeckPgWorkroomParticipantStatus,
  FlightDeckPgWorkroomStatus,
  FlightDeckPgWorkspaceRole,
  PrepareStorageInput,
  UpdateWorkspaceAppRowInput,
  WorkspaceAppRowVisibility,
} from '../types';

/** Advertised on channel GET/PATCH so clients can refuse unconditional fallbacks against older servers. */
const CHANNEL_CONCURRENCY_CAPABILITY = { conditional_patch: 'expected_row_version' } as const;

import { multipart, multipartCapability } from '../app-data/multipart';
import { channelAdapter, readChannelTransfer, streamChannelTransfer } from '../services/flightdeck-pg-transfers';

export const flightDeckPgRouter = new Hono();
registerOrgDataRoutes(flightDeckPgRouter);
registerFeedReaderRoutes(flightDeckPgRouter);
registerNotificationRoutes(flightDeckPgRouter);
registerContextTreeRoutes(flightDeckPgRouter);
registerScopeAccessRoutes(flightDeckPgRouter);
registerPermissionDiagnosticRoutes(flightDeckPgRouter);

const scopeKinds = new Set<FlightDeckPgScopeKind>([
  'business_unit',
  'department',
  'project',
  'customer',
  'dm',
  'temporary',
  'custom',
]);
const channelKinds = new Set<FlightDeckPgChannelKind>(['channel', 'dm', 'system']);
const channelCreatorPermissions: FlightDeckPgPermission[] = [
  'channel.read',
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
];
const dmParticipantPermissions: FlightDeckPgPermission[] = [...flightDeckPgManagePermissions];
const groupKinds = new Set<FlightDeckPgGroupKind>(['workspace', 'scope', 'channel', 'dm', 'agent', 'app', 'custom']);
const workspaceRoles = new Set<FlightDeckPgWorkspaceRole>(['owner', 'admin', 'member', 'guest', 'agent', 'app']);
const actorKinds = new Set<FlightDeckPgActorKind>(['human', 'agent', 'app', 'service']);
const principalTypes = new Set(['actor', 'person', 'group']);
const taskStates = new Set<FlightDeckPgTaskState>(['new', 'ready', 'in_progress', 'review', 'done', 'archive', 'backlog', 'blocked', 'archived']);
const taskPriorities = new Set<FlightDeckPgTaskPriority>(['rock', 'pebble', 'sand', 'low', 'normal', 'high', 'urgent']);
const workroomStatuses = new Set<FlightDeckPgWorkroomStatus>(['draft', 'active', 'waiting_review', 'waiting_approval', 'integrating', 'deploying', 'blocked', 'complete', 'archived']);
const workroomParticipantKinds = new Set<FlightDeckPgWorkroomParticipantKind>(['human', 'agent', 'autopilot', 'app', 'service']);
const workroomParticipantRoles = new Set<FlightDeckPgWorkroomParticipantRole>(['integration', 'contributor', 'reviewer', 'human_approver', 'observer']);
const workroomParticipantStatuses = new Set<FlightDeckPgWorkroomParticipantStatus>(['invited', 'active', 'inactive', 'removed']);
const workroomAccessStatuses = new Set<FlightDeckPgWorkroomAccessStatus>(['pending', 'granted', 'failed', 'not_required']);
const workroomEventTypes = new Set<FlightDeckPgWorkroomEventType>(['created', 'started', 'status_changed', 'participant_invited', 'access_grant_failed', 'artifact_added', 'link_added', 'pr_opened', 'pr_ready', 'review_requested', 'review_complete', 'approval_requested', 'approval_decided', 'merge_started', 'merge_complete', 'deploy_started', 'deploy_complete', 'blocker_added', 'blocker_cleared', 'completed', 'archived', 'note']);
const workroomEventVisibilities = new Set<FlightDeckPgWorkroomEventVisibility>(['room', 'workspace', 'private']);
const workroomLinkTypes = new Set<FlightDeckPgWorkroomLinkType>(['pull_request', 'file', 'doc', 'task', 'artifact', 'app_target', 'preview_url', 'production_url', 'approval', 'deployment', 'thread', 'message', 'external_url']);
const typedApprovalStatuses = new Set<FlightDeckPgApprovalStatus>(['requested', 'in_review', 'approved', 'rejected', 'superseded', 'cancelled']);
const typedApprovalDecisionStatuses = new Set<FlightDeckPgApprovalStatus>(['approved', 'rejected', 'superseded', 'cancelled']);
const reactionTargetTypes = new Set<FlightDeckPgReactionTargetType>(['message', 'task_comment', 'task', 'doc', 'file', 'audio_note']);
const reactionTargetTypesMessage = 'target_type must be one of message, task, task_comment, doc, file, or audio_note';
const reactionEmojis = new Set<FlightDeckPgReactionEmoji>(['thumbs_up', 'smile', 'heart', 'eyes', 'party', 'white_check_mark']);
const reactionEmojiShortcodes: Record<FlightDeckPgReactionEmoji, string> = {
  thumbs_up: ':thumbs_up:',
  smile: ':smile:',
  heart: ':heart:',
  eyes: ':eyes:',
  party: ':party:',
  white_check_mark: ':white_check_mark:',
};
const responseActivityTargetTypes = new Set<FlightDeckPgResponseActivityTargetType>(['chat_thread', 'task_comment', 'doc_comment']);
const responseActivityStatuses = new Set<FlightDeckPgResponseActivityStatus>(['queued', 'thinking', 'drafting', 'publishing', 'failed', 'cleared']);
const responseActivitySeverities = new Set<FlightDeckPgResponseActivitySeverity>(['info', 'warning', 'error']);
const agentActivityStates = new Set<FlightDeckPgAgentActivityState>(['accepted', 'queued', 'working', 'waiting', 'completed', 'failed', 'cancelled']);
const invocationRecipientTypes = new Set(['person', 'agent']);
const invocationTargetTypes = new Set<FlightDeckPgInvocationTargetType>(['document', 'task', 'file']);
const invocationStatuses = new Set<FlightDeckPgInvocationStatus>(['open', 'closed']);
const canvasSourceTypes = new Set<FlightDeckPgCanvasSourceType>(['document', 'task_list', 'task_tree', 'chat_thread', 'html', 'excalidraw', 'canvas']);
const canvasElementKinds = new Set<FlightDeckPgCanvasElementKind>(['text', 'rectangle', 'diamond', 'ellipse', 'arrow', 'line', 'draw', 'frame']);

function canvasVisibilityFromBody(value: unknown) {
  const object = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!object) return { value: null, fields: [{ path: 'visibility', code: 'invalid', message: 'visibility must be an object' }] };
  const mode = String(object.mode || '').trim() as FlightDeckPgCanvasVisibilityMode;
  const actorIds = Array.isArray(object.actor_ids) ? object.actor_ids.map((id) => String(id || '').trim()) : [];
  const groupIds = Array.isArray(object.group_ids) ? object.group_ids.map((id) => String(id || '').trim()) : [];
  const fields: { path: string; code: string; message: string }[] = [];
  if (!['workspace', 'restricted'].includes(mode)) fields.push({ path: 'visibility.mode', code: 'invalid', message: 'visibility.mode must be workspace or restricted' });
  if (object.actor_ids !== undefined && !Array.isArray(object.actor_ids)) fields.push({ path: 'visibility.actor_ids', code: 'invalid', message: 'visibility.actor_ids must be an array' });
  if (object.group_ids !== undefined && !Array.isArray(object.group_ids)) fields.push({ path: 'visibility.group_ids', code: 'invalid', message: 'visibility.group_ids must be an array' });
  if (actorIds.some((id) => !isUuid(id))) fields.push({ path: 'visibility.actor_ids', code: 'invalid', message: 'visibility.actor_ids must contain workspace actor UUIDs' });
  if (groupIds.some((id) => !isUuid(id))) fields.push({ path: 'visibility.group_ids', code: 'invalid', message: 'visibility.group_ids must contain stable group UUIDs' });
  if (new Set(actorIds).size !== actorIds.length) fields.push({ path: 'visibility.actor_ids', code: 'duplicate', message: 'visibility.actor_ids must be unique' });
  if (new Set(groupIds).size !== groupIds.length) fields.push({ path: 'visibility.group_ids', code: 'duplicate', message: 'visibility.group_ids must be unique' });
  if (actorIds.length + groupIds.length > 200) fields.push({ path: 'visibility', code: 'too_many', message: 'visibility supports at most 200 principals' });
  return { value: fields.length ? null : { mode, actor_ids: actorIds, group_ids: groupIds }, fields };
}

async function canvasWorkspaceManageAllowed(
  context: FlightDeckPgRequiredRequestContext,
  actorNpub: string,
  sql: DbClient = getDb(),
) {
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.manage',
    resource: { type: 'workspace' },
  }, sql);
  return decision.allowed;
}

async function canvasViewerInput(
  context: FlightDeckPgRequiredRequestContext,
  actorNpub: string,
  sql: DbClient = getDb(),
) {
  return {
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    workspaceRole: context.membership.role,
    canManageWorkspace: await canvasWorkspaceManageAllowed(context, actorNpub, sql),
  };
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function typedParticipantMetadata(participant: any) {
  const metadata = objectValue(participant?.metadata);
  const hasMetadata = Object.keys(metadata).length > 0;
  const capabilities = metadata.capabilities;
  const localWorkspace = objectValue(metadata.localWorkspace ?? metadata.local_workspace);
  const constraints = objectValue(metadata.constraints);
  const invalid = (capabilities !== undefined && !Array.isArray(capabilities))
    || (metadata.localWorkspace !== undefined && (typeof metadata.localWorkspace !== 'object' || Array.isArray(metadata.localWorkspace)))
    || (metadata.local_workspace !== undefined && (typeof metadata.local_workspace !== 'object' || Array.isArray(metadata.local_workspace)))
    || (metadata.constraints !== undefined && (typeof metadata.constraints !== 'object' || Array.isArray(metadata.constraints)))
    || (localWorkspace.repoPath !== undefined && typeof localWorkspace.repoPath !== 'string')
    || (localWorkspace.defaultBranch !== undefined && typeof localWorkspace.defaultBranch !== 'string')
    || (localWorkspace.canRunTests !== undefined && typeof localWorkspace.canRunTests !== 'boolean');
  return {
    npub: participant.actor_npub,
    role: participant.role === 'human_approver' ? 'approver' : participant.role,
    metadataStatus: !hasMetadata ? 'missing' : invalid ? 'invalid' : 'valid',
    capabilities: Array.isArray(capabilities) ? capabilities.filter((value) => typeof value === 'string') : [],
    localWorkspace: {
      repoPath: typeof localWorkspace.repoPath === 'string' ? localWorkspace.repoPath : null,
      defaultBranch: typeof localWorkspace.defaultBranch === 'string' ? localWorkspace.defaultBranch : null,
      canRunTests: typeof localWorkspace.canRunTests === 'boolean' ? localWorkspace.canRunTests : false,
    },
    constraints: {
      canMergeIntegration: constraints.canMergeIntegration === true,
      canMergeProduction: constraints.canMergeProduction === true,
      canRestartManagedApps: constraints.canRestartManagedApps === true,
    },
  };
}

function typedAppTargets(value: unknown, branches: Record<string, unknown>) {
  const targets = objectValue(value);
  return Object.entries(targets).flatMap(([kind, raw]) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const target = raw as Record<string, unknown>;
    const runbook = objectValue(target.runbook ?? target.run_book);
    return [{
      ...target,
      id: target.id ?? target.app_id ?? `${kind}`,
      kind,
      label: target.label ?? kind,
      url: target.url ?? null,
      autopilotAppId: target.autopilotAppId ?? target.app_id ?? null,
      branch: target.branch ?? branches[kind] ?? null,
      runbook,
    }];
  });
}

function typedWorkroomState(status: string) {
  if (status === 'archived') return 'archived';
  if (status === 'complete') return 'completed';
  if (status === 'blocked') return 'blocked';
  return 'active';
}

function dailyScopePermissionDenied(
  c: Context,
  identity: FlightDeckPgIdentity,
  requiredPermission: 'daily_note.read' | 'daily_note.write',
) {
  return authorizationError(c, {
    allowed: false,
    reason: 'permission-grant-required',
    category: 'permission-denied',
  }, identity, requiredPermission);
}

function normalizeDailyScopeItems(items: unknown): unknown[] {
  if (items === undefined) return [];
  if (!Array.isArray(items)) throw new Error('items must be an array when provided');
  if (items.length > 5) throw new Error('items cannot contain more than five entries');
  return items.map((item, index) => {
    const raw = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : { text: item };
    const text = String(raw.text ?? raw.label ?? '').trim();
    if (!text) throw new Error(`items.${index}.text is required`);
    return {
      id: String(raw.id || `item-${index + 1}`).trim(),
      text,
      completed: Boolean(raw.completed),
      source: typeof raw.source === 'string' ? raw.source : undefined,
      created_at: typeof raw.created_at === 'string' ? raw.created_at : undefined,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
    };
  });
}

async function resolveDailyScopeOwnerActor(context: FlightDeckPgRequiredRequestContext, body: Record<string, unknown>) {
  const ownerActorId = String(body.owner_actor_id || '').trim();
  if (ownerActorId) {
    const membership = await getFlightDeckPgWorkspaceMembership(context.workspace.id, ownerActorId);
    return membership ? ownerActorId : null;
  }
  const ownerNpub = String(body.owner_npub || body.owner_actor_npub || '').trim();
  if (ownerNpub) {
    const actor = await resolveFlightDeckPgActorByNpub(ownerNpub);
    if (!actor) return null;
    const membership = await getFlightDeckPgWorkspaceMembership(context.workspace.id, actor.id);
    return membership ? actor.id : null;
  }
  return context.actor.id;
}

function normalizeOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text || null;
}

function resolveLinkedUrl(baseUrl: string, href: string | null): string | null {
  const value = String(href || '').trim();
  if (!value) return null;
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return null;
  }
}

function parseIconSize(value: unknown): number {
  const sizes = String(value || '').match(/\d+/g) || [];
  return sizes.map((entry) => Number(entry)).filter(Number.isFinite).sort((a, b) => b - a)[0] || 0;
}

async function resolveInheritedPersonalWappIcon(launchUrl: string): Promise<string | null> {
  if (!isHttpUrl(launchUrl)) return null;
  try {
    const response = await fetch(launchUrl, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) return resolveLinkedUrl(launchUrl, '/favicon.ico');
    const html = await response.text();
    const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((match) => match[0]);
    const parsedLinks = links.map((tag) => {
      const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1]?.toLowerCase() || '';
      const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] || '';
      const sizes = tag.match(/\bsizes=["']([^"']+)["']/i)?.[1] || '';
      return { rel, href: resolveLinkedUrl(launchUrl, href), sizes };
    });
    const manifestLink = parsedLinks.find((link) => link.href && link.rel.split(/\s+/).includes('manifest'))?.href || null;
    if (manifestLink) {
      try {
        const manifestResponse = await fetch(manifestLink, { signal: AbortSignal.timeout(4000) });
        if (manifestResponse.ok) {
          const manifest = await manifestResponse.json() as { icons?: unknown[] };
          const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
          const best = icons
            .map((icon) => icon && typeof icon === 'object' ? icon as Record<string, unknown> : null)
            .map((icon) => ({
              src: resolveLinkedUrl(manifestLink, String(icon?.src || '')),
              size: parseIconSize(icon?.sizes),
            }))
            .filter((icon) => icon.src)
            .sort((a, b) => b.size - a.size)[0]?.src || null;
          if (best) return best;
        }
      } catch {
        // Fall through to link icon and favicon fallback.
      }
    }
    const linkedIcon = parsedLinks
      .filter((link) => link.href && /\b(icon|apple-touch-icon)\b/.test(link.rel))
      .sort((a, b) => parseIconSize(b.sizes) - parseIconSize(a.sizes))[0]?.href || null;
    return linkedIcon || resolveLinkedUrl(launchUrl, '/favicon.ico');
  } catch {
    return resolveLinkedUrl(launchUrl, '/favicon.ico');
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function personalWappPermissionDenied(
  c: Context,
  identity: FlightDeckPgIdentity,
  requiredPermission: 'personal_wapp.read' | 'personal_wapp.write',
) {
  return authorizationError(c, {
    allowed: false,
    reason: 'permission-grant-required',
    category: 'permission-denied',
  }, identity, requiredPermission);
}

function parsePersonalWappSortOrder(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const numberValue = Number(value);
  if (!Number.isInteger(numberValue) || numberValue < 0) return null;
  return numberValue;
}
type DbClient = ReturnType<typeof getDb>;
type DbJsonValue = Parameters<DbClient['json']>[0];
type FlightDeckPgPrincipalRequestType = FlightDeckPgPrincipalType | 'person';
type ChannelGrantRequest = {
  principalType: FlightDeckPgPrincipalType;
  principalId: string;
  permissions: FlightDeckPgPermission[];
  accessLevel?: 'view' | 'contribute' | 'manage';
};
type FlightDeckPgNullableRequestContext = Awaited<ReturnType<typeof resolveFlightDeckPgRequestContext>>;
type FlightDeckPgRequiredRequestContext = {
  workspace: NonNullable<FlightDeckPgNullableRequestContext['workspace']>;
  actor: NonNullable<FlightDeckPgNullableRequestContext['actor']>;
  membership: NonNullable<FlightDeckPgNullableRequestContext['membership']>;
  groupIds: string[];
};
type FlightDeckPgContextResult =
  | { response: Response }
  | { context: FlightDeckPgRequiredRequestContext; identity: FlightDeckPgIdentity };

function asDbClient(sql: unknown): DbClient {
  return sql as DbClient;
}

function asDbJson(value: Record<string, unknown>): DbJsonValue {
  return value as DbJsonValue;
}

function normalizeGrantPrincipalType(value: string): FlightDeckPgPrincipalType | null {
  const principalType = value.trim() as FlightDeckPgPrincipalRequestType;
  if (principalType === 'person') return 'actor';
  if (principalType === 'actor' || principalType === 'group') return principalType;
  return null;
}

function parseChannelGrantRequest(body: Record<string, unknown>, fields: { path: string; code: string; message: string }[]): ChannelGrantRequest | null {
  const requestedPrincipalType = String(body.principal_type || '').trim();
  const principalType = normalizeGrantPrincipalType(requestedPrincipalType);
  const principalId = String(body.principal_id || '').trim();
  const accessLevel = String(body.access_level || '').trim().toLowerCase();
  const rawPermissions = Array.isArray(body.permissions)
    ? body.permissions.map((permission) => String(permission).trim()).filter(Boolean)
    : [];

  if (!principalType || !principalTypes.has(requestedPrincipalType)) {
    fields.push({ path: 'principal_type', code: 'invalid', message: 'principal_type must be person or group' });
  }
  if (!principalId) fields.push({ path: 'principal_id', code: 'required', message: 'principal_id must be a non-empty UUID string' });
  if (accessLevel && !isFlightDeckPgStandardAccessLevel(accessLevel)) {
    fields.push({ path: 'access_level', code: 'invalid', message: 'access_level must be view, contribute, or manage' });
  }
  if (!accessLevel && rawPermissions.length === 0) {
    fields.push({ path: 'access_level', code: 'required', message: 'access_level is required unless permissions are provided for a custom grant' });
  }
  for (const permission of rawPermissions) {
    if (!isFlightDeckPgChannelPermission(permission)) {
      fields.push({ path: 'permissions', code: 'invalid', message: `${permission} is not a channel-anchored Flight Deck PG permission` });
    }
  }
  if (fields.length || !principalType) return null;
  const permissions = isFlightDeckPgStandardAccessLevel(accessLevel)
    ? flightDeckPgPermissionsForAccessLevel(accessLevel)
    : rawPermissions as FlightDeckPgPermission[];
  return {
    principalType,
    principalId,
    permissions,
    accessLevel: isFlightDeckPgStandardAccessLevel(accessLevel) ? accessLevel : undefined,
  };
}

function parseInitialChannelGrants(body: Record<string, unknown>, fields: { path: string; code: string; message: string }[]): ChannelGrantRequest[] {
  const grants = body.grants ?? body.access_grants ?? body.channel_grants;
  if (grants === undefined) return [];
  if (!Array.isArray(grants)) {
    fields.push({ path: 'grants', code: 'invalid', message: 'grants must be an array when provided' });
    return [];
  }
  return grants.map((grant, index) => {
    if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
      fields.push({ path: `grants.${index}`, code: 'invalid', message: 'grant must be an object' });
      return null;
    }
    return parseChannelGrantRequest(grant as Record<string, unknown>, fields);
  }).filter((grant): grant is ChannelGrantRequest => Boolean(grant));
}

function parseInvocationRecipients(value: unknown, fields: { path: string; code: string; message: string }[]): Array<{
  type: 'person' | 'agent';
  npub: string;
  actorId: string | null;
  metadata: Record<string, unknown>;
}> {
  if (!Array.isArray(value) || value.length === 0) {
    fields.push({ path: 'recipients', code: 'required', message: 'recipients must be a non-empty array' });
    return [];
  }
  return value.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fields.push({ path: `recipients.${index}`, code: 'invalid', message: 'recipient must be an object' });
      return [];
    }
    const row = entry as Record<string, unknown>;
    const type = String(row.type || '').trim();
    const npub = String(row.npub || '').trim();
    const actorId = String(row.actor_id || '').trim() || null;
    const metadata = optionalObject(row.metadata);
    if (!invocationRecipientTypes.has(type)) {
      fields.push({ path: `recipients.${index}.type`, code: 'invalid', message: 'recipient type must be person or agent' });
    }
    if (!npub) fields.push({ path: `recipients.${index}.npub`, code: 'required', message: 'recipient npub is required' });
    if (metadata === null) fields.push({ path: `recipients.${index}.metadata`, code: 'invalid', message: 'recipient metadata must be an object when provided' });
    if (!invocationRecipientTypes.has(type) || !npub || metadata === null) return [];
    return [{ type: type as 'person' | 'agent', npub, actorId, metadata: metadata ?? {} }];
  });
}

function parseInvocationTargets(value: unknown, fields: { path: string; code: string; message: string }[]): FlightDeckPgInvocationTarget[] {
  if (!Array.isArray(value) || value.length === 0) {
    fields.push({ path: 'targets', code: 'required', message: 'targets must be a non-empty array' });
    return [];
  }
  return value.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fields.push({ path: `targets.${index}`, code: 'invalid', message: 'target must be an object' });
      return [];
    }
    const row = entry as Record<string, unknown>;
    const rawType = String(row.type || '').trim();
    const type = rawType === 'doc' ? 'document' : rawType;
    const id = String(row.id || row.target_id || '').trim();
    const metadata = optionalObject(row.metadata);
    if (!invocationTargetTypes.has(type as FlightDeckPgInvocationTargetType)) {
      fields.push({ path: `targets.${index}.type`, code: 'invalid', message: 'target type must be document, task, or file' });
    }
    if (!id) fields.push({ path: `targets.${index}.id`, code: 'required', message: 'target id is required' });
    if (metadata === null) fields.push({ path: `targets.${index}.metadata`, code: 'invalid', message: 'target metadata must be an object when provided' });
    if (!invocationTargetTypes.has(type as FlightDeckPgInvocationTargetType) || !id || metadata === null) return [];
    return [{ type: type as FlightDeckPgInvocationTargetType, id, metadata: metadata ?? {} }];
  });
}

function invocationReadPermissionForTarget(targetType: FlightDeckPgInvocationTargetType): FlightDeckPgPermission {
  if (targetType === 'task') return 'task.read';
  if (targetType === 'file') return 'file.read';
  return 'doc.read';
}

async function resolveInvocationTargetContext(
  workspaceId: string,
  target: FlightDeckPgInvocationTarget,
): Promise<{ scopeId: string; channelId: string; title: string | null } | null> {
  if (target.type === 'document') {
    const doc = await resolveFlightDeckPgDoc(workspaceId, target.id);
    return doc ? { scopeId: doc.scope_id, channelId: doc.channel_id, title: doc.title } : null;
  }
  if (target.type === 'task') {
    const task = await resolveFlightDeckPgTask(workspaceId, target.id);
    return task ? { scopeId: task.scope_id, channelId: task.channel_id, title: task.title } : null;
  }
  const file = await resolveFlightDeckPgFile(workspaceId, target.id);
  return file ? { scopeId: file.scope_id, channelId: file.channel_id, title: file.display_name ?? null } : null;
}

function appNpubFromRequest(c: Context, fallback = config.flightDeck.appNpub) {
  return String(c.req.header('x-flightdeck-pg-app-npub') || c.req.query('app_npub') || fallback).trim();
}

type ParsedByteRange =
  | { ok: true; start: number; end: number }
  | { ok: false; reason: 'malformed' | 'unsatisfiable' };

function parseSingleByteRange(rangeHeader: string | undefined, size: number): ParsedByteRange | null {
  const header = String(rangeHeader || '').trim();
  if (!header) return null;
  if (!header.startsWith('bytes=')) return { ok: false, reason: 'malformed' };

  const spec = header.slice('bytes='.length).trim();
  if (!spec || spec.includes(',')) return { ok: false, reason: 'malformed' };

  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match) return { ok: false, reason: 'malformed' };

  const [, startText, endText] = match;
  if (!startText && !endText) return { ok: false, reason: 'malformed' };
  if (size <= 0) return { ok: false, reason: 'unsatisfiable' };

  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { ok: false, reason: 'unsatisfiable' };
    return {
      ok: true,
      start: Math.max(size - suffixLength, 0),
      end: size - 1,
    };
  }

  const start = Number(startText);
  const requestedEnd = endText ? Number(endText) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd)) return { ok: false, reason: 'malformed' };
  if (start >= size || requestedEnd < start) return { ok: false, reason: 'unsatisfiable' };

  return {
    ok: true,
    start,
    end: Math.min(requestedEnd, size - 1),
  };
}

function storageObjectEtag(sha256Hex: string | null | undefined): string | null {
  const hash = String(sha256Hex || '').trim();
  return hash ? `"${hash}"` : null;
}

function optionalAppNpubFromRequest(c: Context) {
  const raw = c.req.header('x-flightdeck-pg-app-npub') || c.req.query('app_npub');
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function jsonError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 416,
  code: string,
  error: string,
  identity: FlightDeckPgIdentity,
  extra: Record<string, unknown> = {},
) {
  return c.json({ error, code, status, identity, ...extra }, status);
}

/** A work-receipt refusal as the route response: status and minimal body only, never entity content. */
function workReceiptResponse(c: Context, identity: FlightDeckPgIdentity, error: unknown): Response | null {
  return error instanceof WorkReceiptRefusal ? c.json({ identity, ...error.body }, error.status) : null;
}

const receiptSql = (sql: DbClient = getDb()) => sql as unknown as NotificationSql;

/**
 * Read guard for a request the ceiling admitted through a work receipt: the LOADED version must be the receipted one.
 * Returns the refusal response, or null when the handler may serve what it loaded.
 */
async function receiptReadGuard(c: Context, identity: FlightDeckPgIdentity, entityType: ReceiptEntityType, entityId: string, loaded: { rowVersion?: number; versionId?: string | null }) {
  const admitted = receiptAdmission(c.req.raw, entityType, entityId);
  if (!admitted) return null;
  try {
    await assertReceiptedVersion(receiptSql(), admitted, loaded);
    return null;
  } catch (error) {
    const refusal = workReceiptResponse(c, identity, error);
    if (refusal) return refusal;
    throw error;
  }
}

/** Current row_version of a receiptable entity, read inside the caller's transaction (FOR UPDATE when locking). */
async function receiptEntityRowVersion(sql: DbClient, entityType: ReceiptEntityType, workspaceId: string, entityId: string, lock = false): Promise<number | null> {
  const rows = entityType === 'doc'
    ? lock ? await sql<{ row_version: number }[]>`SELECT row_version FROM flightdeck_pg_docs WHERE workspace_id = ${workspaceId} AND id = ${entityId} FOR UPDATE`
      : await sql<{ row_version: number }[]>`SELECT row_version FROM flightdeck_pg_docs WHERE workspace_id = ${workspaceId} AND id = ${entityId}`
    : entityType === 'task'
      ? lock ? await sql<{ row_version: number }[]>`SELECT row_version FROM flightdeck_pg_tasks WHERE workspace_id = ${workspaceId} AND id = ${entityId} FOR UPDATE`
        : await sql<{ row_version: number }[]>`SELECT row_version FROM flightdeck_pg_tasks WHERE workspace_id = ${workspaceId} AND id = ${entityId}`
      : entityType === 'file'
        ? await sql<{ row_version: number }[]>`SELECT row_version FROM flightdeck_pg_files WHERE workspace_id = ${workspaceId} AND id = ${entityId}`
        : await sql<{ row_version: number }[]>`SELECT row_version FROM flightdeck_pg_audio_notes WHERE workspace_id = ${workspaceId} AND id = ${entityId}`;
  return rows[0] ? Number(rows[0].row_version) : null;
}

/**
 * The receipt an update follows, inside the update transaction: the admitting receipt (strict: current, base and body
 * must be the receipted version, else 409), or for an unrestricted caller its own receipt when it still matches.
 */
async function receiptForUpdate(c: Context, sql: DbClient, input: { workspaceId: string; actorId: string; actorKind: string | null; entityType: ReceiptEntityType; entityId: string },
  current: { rowVersion: number; baseRowVersion?: number | null; bodySha256Hex?: string | null }) {
  const admitted = receiptAdmission(c.req.raw, input.entityType, input.entityId);
  if (admitted) return lockReceiptForUpdate(receiptSql(sql), admitted, current);
  // Receipts are minted only from agent notifications: the human update path never reads them.
  if (input.actorKind !== 'agent') return null;
  return matchingOwnReceipt(receiptSql(sql), { workspaceId: input.workspaceId, actorId: input.actorId, entityType: input.entityType, entityId: input.entityId }, current);
}

/**
 * Through a receipt the bot sees the version it wrote, not the entity's live activity: `attention` (last activity actor,
 * comment and mention activity ids) and `activity_version` move with human activity, so they are omitted.
 */
function receiptView<T extends object>(c: Context, entityType: ReceiptEntityType, entityId: string, serialized: T): T {
  if (!receiptAdmission(c.req.raw, entityType, entityId)) return serialized;
  const { attention: _attention, activity_version: _activityVersion, ...rest } = serialized as Record<string, unknown>;
  return rest as T;
}

/**
 * Write-response bookkeeping (outbox echoes carry the workspace-wide event sequence; activity counters): returned on
 * ordinary paths, omitted through a receipt, where it would expose activity outside the receipted version.
 */
function receiptBookkeeping(c: Context, entityType: ReceiptEntityType, entityId: string, fields: Record<string, unknown>) {
  return receiptAdmission(c.req.raw, entityType, entityId) ? {} : fields;
}

/** Mint the receipt for a just-created entity when the request named an origin (inside the create transaction). */
async function mintNamedReceipt(sql: DbClient, input: {
  originNotificationId: string | undefined; workspaceId: string; actorId: string; channelId: string; entityType: ReceiptEntityType; entityId: string;
  versionId?: string | null; bodySha256Hex?: string | null;
}) {
  if (!input.originNotificationId) return null;
  const rowVersion = await receiptEntityRowVersion(sql, input.entityType, input.workspaceId, input.entityId);
  return mintWorkReceipt(receiptSql(sql), { ...input, originNotificationId: input.originNotificationId, rowVersion: rowVersion ?? 0 });
}

/** Sync-encryption (nstack-sync-v1) error mapping for typed routes; null when not a sync error. */
function syncEncJsonError(c: Context, error: unknown, identity: FlightDeckPgIdentity): Response | null {
  if (!(error instanceof SyncEncError)) return null;
  return c.json({ error: error.message, code: error.code, status: error.status, identity, ...error.extra }, error.status as 400);
}

function validationError(
  c: Context,
  identity: FlightDeckPgIdentity,
  fields: { path: string; code: string; message: string }[],
) {
  return jsonError(c, 400, 'validation_error', 'Request body failed validation', identity, {
    details: { fields },
  });
}

function authorizationError(
  c: Context,
  decision: FlightDeckPgAuthorizationDecision,
  identity: FlightDeckPgIdentity,
  requiredPermission: string,
) {
  if (decision.category === 'auth-error') {
    return jsonError(c, 401, decision.reason, 'Flight Deck PG authentication failed', identity, {
      required_permission: requiredPermission,
    });
  }
  if (decision.category === 'validation-error') {
    return jsonError(c, 400, decision.reason, 'Flight Deck PG authorization request is invalid', identity, {
      required_permission: requiredPermission,
    });
  }
  return jsonError(c, 403, 'permission_denied', 'Actor does not have the required Flight Deck PG permission', identity, {
    reason: decision.reason,
    required_permission: requiredPermission,
  });
}

function storageAuthorizationError(
  c: Context,
  access: Extract<Awaited<ReturnType<typeof authorizeFlightDeckPgStorageRead>>, { allowed: false }>,
  identity: FlightDeckPgIdentity,
  requiredPermission: string,
) {
  return authorizationError(c, access.decision, identity, requiredPermission);
}

async function requireFlightDeckPgContext(
  c: Context,
  actorNpub: string,
  sql: DbClient = getDb(),
): Promise<FlightDeckPgContextResult> {
  const workspaceId = c.req.param('workspaceId') ?? '';
  const context = await resolveFlightDeckPgRequestContext({ workspaceId, actorNpub }, sql);
  const identity = buildFlightDeckPgIdentity(context.workspace, context.workspace?.app_npub ?? appNpubFromRequest(c));
  if (!context.workspace) {
    return { response: jsonError(c, 404, 'workspace_not_found', 'Flight Deck PG workspace not found', identity) };
  }
  if (!context.actor || !context.membership) {
    return {
      response: jsonError(c, 403, 'workspace_membership_required', 'Actor is not a member of this Flight Deck PG workspace', identity),
    };
  }
  return {
    context: {
      workspace: context.workspace,
      actor: context.actor,
      membership: context.membership,
      groupIds: context.groupIds,
    },
    identity,
  };
}

function flightDeckPgAppRowAccess(context: FlightDeckPgRequiredRequestContext): WorkspaceAppRowAccess {
  return {
    authority: 'flightdeck_pg_membership',
    flightdeckPgWorkspaceId: context.workspace.id,
    actorId: context.actor.id,
  };
}

function flightDeckPgAppRowError(c: Context, error: unknown, identity: FlightDeckPgIdentity) {
  if (error instanceof AppDbError) {
    return jsonError(c, error.status as 400 | 403 | 404 | 409, error.code, error.message, identity);
  }
  return c.json({
    error: error instanceof Error ? error.message : 'Workspace app row request failed',
    code: 'workspace_app_row_failed',
    status: 500,
    identity,
  }, 500);
}

function parseWorkspaceAppRowLimit(value: string | undefined): number | undefined {
  const parsed = Number.parseInt(String(value || ''), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseLimit(c: Context) {
  const raw = Number(c.req.query('limit') || 50);
  if (!Number.isFinite(raw)) return 50;
  return Math.max(1, Math.min(200, Math.floor(raw)));
}

function encodeFlightDeckPgMessageCursor(message: { created_at: Date; id: string; cursor_created_at?: string }) {
  return Buffer.from(JSON.stringify({ version: 1, created_at: message.cursor_created_at ?? message.created_at.toISOString(), id: message.id }), 'utf8').toString('base64url');
}

function decodeFlightDeckPgMessageCursor(raw: string | null | undefined): { createdAt: string | null; id: string | null } | null {
  if (!raw) return { createdAt: null, id: null };
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    const createdAt = typeof value.created_at === 'string' ? new Date(value.created_at) : null;
    if (value.version !== 1 || !createdAt || Number.isNaN(createdAt.getTime()) || typeof value.id !== 'string' || !isUuid(value.id)) return null;
    return { createdAt: value.created_at as string, id: value.id };
  } catch {
    return null;
  }
}

function parseFlightDeckPgMessageAttachmentStorageObjectIds(
  value: unknown,
  path = 'metadata.attachments',
): { storageObjectIds: string[]; errors: Array<{ path: string; code: string; message: string }> } {
  if (value === undefined) return { storageObjectIds: [], errors: [] };
  if (!Array.isArray(value)) {
    return { storageObjectIds: [], errors: [{ path, code: 'invalid', message: 'attachments must be an array' }] };
  }

  const storageObjectIds: string[] = [];
  const errors: Array<{ path: string; code: string; message: string }> = [];
  for (const [index, attachment] of value.entries()) {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
      errors.push({ path: `${path}.${index}`, code: 'invalid', message: 'attachment must be an object' });
      continue;
    }
    const storageObjectId = String((attachment as Record<string, unknown>).storage_object_id || '').trim();
    if (!isUuid(storageObjectId)) {
      errors.push({ path: `${path}.${index}.storage_object_id`, code: 'invalid', message: 'storage_object_id must be a UUID' });
      continue;
    }
    if (storageObjectIds.includes(storageObjectId)) {
      errors.push({ path: `${path}.${index}.storage_object_id`, code: 'duplicate', message: 'storage_object_id must be unique within a message' });
      continue;
    }
    storageObjectIds.push(storageObjectId);
  }
  return { storageObjectIds, errors };
}

const FLIGHT_DECK_PG_EVENT_STREAM_POLL_MS = 1_000;
const FLIGHT_DECK_PG_EVENT_STREAM_HEARTBEAT_MS = 25_000;

function encodeSseFrame(input: { id?: string | number | null; event: string; data: unknown }): Uint8Array {
  const lines = [
    input.id !== undefined && input.id !== null ? `id: ${input.id}` : null,
    `event: ${input.event}`,
    `data: ${JSON.stringify(input.data)}`,
    '',
    '',
  ].filter((line): line is string => line !== null);
  return new TextEncoder().encode(lines.join('\n'));
}

function encodeSseComment(comment: string): Uint8Array {
  return new TextEncoder().encode(`: ${comment}\n\n`);
}

async function readJsonBody(c: Context) {
  // Sync-encrypted workspaces: the route guard has already validated the body and rewritten it to placeholders
  // plus metadata.sync_enc, so the handler never sees client plaintext.
  const syncRewrite = getSyncRewrite(c);
  if (syncRewrite) return syncRewrite.body;
  try {
    return await c.req.json<Record<string, unknown>>();
  } catch {
    return null;
  }
}

function optionalRowVersion(body: Record<string, unknown>) {
  if (body.row_version === undefined || body.row_version === null) return null;
  const rowVersion = Number(body.row_version);
  if (!Number.isInteger(rowVersion) || rowVersion < 1) return NaN;
  return rowVersion;
}

function encodeFlightDeckPgDriveTreeCursor(sortKey: string) {
  return Buffer.from(JSON.stringify({ version: 1, sortKey }), 'utf8').toString('base64url');
}

function decodeFlightDeckPgDriveTreeCursor(raw: string | null | undefined): { sortKey: string } | null {
  if (!raw) return { sortKey: '' };
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { version?: unknown; sortKey?: unknown };
    if (parsed.version !== 1 || typeof parsed.sortKey !== 'string') return null;
    return { sortKey: parsed.sortKey };
  } catch {
    return null;
  }
}

function encodeFlightDeckPgResourceViewStateCursor(state: { resource_type: FlightDeckPgResourceViewStateType; resource_id: string }) {
  return Buffer.from(JSON.stringify({ version: 1, resource_type: state.resource_type, resource_id: state.resource_id }), 'utf8').toString('base64url');
}

function decodeFlightDeckPgResourceViewStateCursor(raw: string | null | undefined): { resourceType: FlightDeckPgResourceViewStateType; resourceId: string } | null {
  if (!raw) return { resourceType: 'thread', resourceId: '00000000-0000-0000-0000-000000000000' };
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed.version !== 1 || !['thread', 'task', 'document', 'file'].includes(String(parsed.resource_type)) || typeof parsed.resource_id !== 'string' || !isUuid(parsed.resource_id)) return null;
    return { resourceType: parsed.resource_type as FlightDeckPgResourceViewStateType, resourceId: parsed.resource_id };
  } catch {
    return null;
  }
}

function flightDeckPgDriveRefetchRoute(workspaceId: string, type: 'file' | 'folder', id: string) {
  const encodedWorkspaceId = encodeURIComponent(workspaceId);
  const encodedId = encodeURIComponent(id);
  if (type === 'folder') return `/api/v4/flightdeck-pg/workspaces/${encodedWorkspaceId}/file-folders/${encodedId}`;
  return `/api/v4/flightdeck-pg/workspaces/${encodedWorkspaceId}/files/${encodedId}`;
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function optionalObject(value: unknown) {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

/** Validates metadata.text_attachment_lineage; shape only, origin existence is checked against the channel. */
function parseTextAttachmentLineage(value: unknown, fields: { path: string; code: string; message: string }[]) {
  const path = 'metadata.text_attachment_lineage';
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fields.push({ path, code: 'invalid', message: 'text_attachment_lineage must be an object' });
    return null;
  }
  const record = value as Record<string, unknown>;
  // UUIDs are lowercased so case variants cannot dodge the lock or the lookup.
  const originMessageId = String(record.origin_message_id || '').trim().toLowerCase();
  const originStorageObjectId = String(record.origin_storage_object_id || '').trim().toLowerCase();
  if (record.v !== 1) fields.push({ path: `${path}.v`, code: 'invalid', message: 'v must be 1' });
  if (!isUuid(originMessageId)) fields.push({ path: `${path}.origin_message_id`, code: 'invalid', message: 'origin_message_id must be a UUID' });
  if (!isUuid(originStorageObjectId)) fields.push({ path: `${path}.origin_storage_object_id`, code: 'invalid', message: 'origin_storage_object_id must be a UUID' });
  if (record.origin_filename !== undefined && typeof record.origin_filename !== 'string') {
    fields.push({ path: `${path}.origin_filename`, code: 'invalid', message: 'origin_filename must be a string when provided' });
  }
  return fields.some((field) => field.path.startsWith(path))
    ? null
    : {
      origin_message_id: originMessageId,
      origin_storage_object_id: originStorageObjectId,
      // Stored form: only known keys, canonical ids.
      stored: {
        v: 1,
        origin_message_id: originMessageId,
        origin_storage_object_id: originStorageObjectId,
        ...(typeof record.origin_filename === 'string' ? { origin_filename: record.origin_filename.slice(0, 255) } : {}),
      },
    };
}

const FILE_VERSION_SUMMARY_MAX_CHARS = 280;

/** Optional File version summary: trimmed; blank means none; at most 280 characters (code points, as Postgres counts). */
function fileVersionSummaryField(body: Record<string, unknown>, fields: { path: string; code: string; message: string }[]) {
  if (body.summary === undefined || body.summary === null) return null;
  if (typeof body.summary !== 'string') {
    fields.push({ path: 'summary', code: 'invalid', message: 'summary must be a string when provided' });
    return null;
  }
  const summary = body.summary.trim();
  if ([...summary].length > FILE_VERSION_SUMMARY_MAX_CHARS) {
    fields.push({ path: 'summary', code: 'too_long', message: `summary must be at most ${FILE_VERSION_SUMMARY_MAX_CHARS} characters` });
    return null;
  }
  return summary || null;
}

const forbiddenConnectionKeys = /(^|_)(nsec|private_key|secret|token|credential|password|bearer|bunker_uri)($|_)/i;
function containsForbiddenConnectionMaterial(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsForbiddenConnectionMaterial);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value as Record<string, unknown>).some(([key, nested]) => forbiddenConnectionKeys.test(key) || containsForbiddenConnectionMaterial(nested));
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) return null;
  return [...new Set(value.map((item) => String(item).trim()))].sort();
}

function publicEndpoint(value: unknown, schemes: string[]): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!schemes.includes(url.protocol) || url.username || url.password || url.hash
      || url.hostname === 'localhost' || url.hostname.endsWith('.localhost')
      || /^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname) || url.hostname === '[::1]'
      || [...url.searchParams.keys()].some((key) => forbiddenConnectionKeys.test(key))) return null;
    return url.toString();
  } catch { return null; }
}

function exactFipsHttpOrigin(value: unknown): { endpoint: string; transportNpub: string } | null {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  const match = /^http:\/\/(npub1[023456789acdefghjklmnpqrstuvwxyz]{58})\.fips:([0-9]{1,5})$/.exec(value);
  if (!match || !validNpub(match[1])) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535 || String(port) !== match[2]) return null;
  return { endpoint: value, transportNpub: match[1] };
}

function connectionFipsEndpoint(value: unknown): { endpoint: string; transportNpub: string | null } | null {
  const exact = exactFipsHttpOrigin(value);
  if (exact) return exact;
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.search || parsed.hash) return null;
  } catch { return null; }
  const legacy = publicEndpoint(value, ['fips:', 'https:']);
  return legacy ? { endpoint: legacy, transportNpub: null } : null;
}

function validNpub(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try { return nip19.decode(value.trim()).type === 'npub'; } catch { return false; }
}

async function resolveFileFolderPlacement(input: {
  workspaceId: string;
  scopeId: string;
  channelId: string;
  folderId: string | null | undefined;
}) {
  const folderId = typeof input.folderId === 'string' ? input.folderId.trim() : input.folderId;
  if (!folderId) return { folderId: null, folder: null };
  const folder = await resolveFlightDeckPgFileFolder(input.workspaceId, folderId);
  if (!folder || folder.scope_id !== input.scopeId || folder.channel_id !== input.channelId) {
    return { folderId, folder: null, invalid: true };
  }
  return { folderId, folder };
}

function taskMetadataFromBody(body: Record<string, unknown>, baseMetadata: Record<string, unknown> | undefined) {
  const hasAssignedToNpub = Object.prototype.hasOwnProperty.call(body, 'assigned_to_npub');
  const hasAssignedToNpubs = Object.prototype.hasOwnProperty.call(body, 'assigned_to_npubs');
  if (baseMetadata === undefined && !hasAssignedToNpub && !hasAssignedToNpubs) return undefined;
  const metadata = { ...(baseMetadata ?? {}) };
  if (hasAssignedToNpub) {
    const npub = String(body.assigned_to_npub ?? '').trim();
    metadata.assigned_to_npub = npub || null;
  } else if (hasAssignedToNpubs) {
    const raw = Array.isArray(body.assigned_to_npubs) ? body.assigned_to_npubs : [];
    const npub = raw.map((value) => String(value ?? '').trim()).find(Boolean) || '';
    metadata.assigned_to_npub = npub || null;
  }
  if (!hasAssignedToNpub && !hasAssignedToNpubs && Object.prototype.hasOwnProperty.call(metadata, 'assigned_to_npubs')) {
    const raw = Array.isArray(metadata.assigned_to_npubs) ? metadata.assigned_to_npubs : [];
    metadata.assigned_to_npub = raw.map(value => String(value || '').trim()).find(Boolean) || null;
  }
  delete metadata.assigned_to_npubs;
  if(typeof metadata.parent_task_id === 'string')metadata.parent_task_id=metadata.parent_task_id.trim().toLowerCase()||null;
  if(Array.isArray(metadata.predecessor_task_ids))metadata.predecessor_task_ids=metadata.predecessor_task_ids.map(value=>typeof value==='string'?value.trim().toLowerCase():value);
  return metadata;
}

async function taskAssigneeErrors(body: Record<string, unknown>, metadata: Record<string, unknown> | undefined, workspaceId: string) {
  const errors: { path: string; code: string; message: string }[] = [];
  for (const [path, raw] of [['assigned_to_npubs', body.assigned_to_npubs], ['metadata.assigned_to_npubs', (body.metadata as any)?.assigned_to_npubs]] as const) {
    if (raw !== undefined && (!Array.isArray(raw) || new Set(raw.map(v => String(v || '').trim()).filter(Boolean)).size > 1))
      errors.push({ path, code: 'single_assignee_required', message: 'Tasks accept zero or one assignee' });
  }
  const primary = metadata?.assigned_to_npub;
  if (primary && !await resolveFlightDeckPgWorkspaceActorId(workspaceId, { actorNpub: primary }))
    errors.push({ path: 'assigned_to_npub', code: 'invalid_assignee', message: 'Task assignee must be a workspace actor' });
  return errors;
}

async function canonicalTaskMentions(input: {
  value: unknown;
  path: string;
  workspaceId: string;
  appNpub: string;
  channelId: string;
}) {
  const parsed = parseAgentMentionInputs(input.value, input.path);
  if (parsed.errors.length) return { mentions: [], errors: parsed.errors };
  const mentions: Array<{ type: 'agent'; actor_id: string; npub: string; label?: string }> = [];
  for (const mention of parsed.mentions) {
    const actor = await resolveFlightDeckPgActorByNpub(mention.npub);
    if (!actor) return { mentions: [], errors: [{ path: input.path, code: 'unknown_actor', message: 'mentioned identity is not a workspace actor' }] };
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: actor.npub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      permission: 'task.read',
      resource: { type: 'channel', channelId: input.channelId },
    });
    if (!decision.allowed) return { mentions: [], errors: [{ path: input.path, code: 'inaccessible_actor', message: 'mentioned actor cannot read this task' }] };
    mentions.push({ type: 'agent', actor_id: actor.id, npub: actor.npub, ...(mention.label ? { label: mention.label } : actor.display_name ? { label: actor.display_name } : {}) });
  }
  return { mentions, errors: [] };
}

async function canonicalDocMentions(input: {
  value: unknown;
  path: string;
  workspaceId: string;
  appNpub: string;
  channelId: string;
}) {
  const parsed = parseAgentMentionInputs(input.value, input.path);
  if (parsed.errors.length) return { mentions: [], errors: parsed.errors };
  const mentions: Array<{ type: 'agent'; actor_id: string; npub: string; label?: string }> = [];
  for (const mention of parsed.mentions) {
    const actor = await resolveFlightDeckPgActorByNpub(mention.npub);
    if (!actor) return { mentions: [], errors: [{ path: input.path, code: 'unknown_actor', message: 'mentioned identity is not a workspace actor' }] };
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: actor.npub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      permission: 'doc.read',
      resource: { type: 'channel', channelId: input.channelId },
    });
    if (!decision.allowed) return { mentions: [], errors: [{ path: input.path, code: 'inaccessible_actor', message: 'mentioned actor cannot read this document' }] };
    mentions.push({ type: 'agent', actor_id: actor.id, npub: actor.npub, ...(mention.label ? { label: mention.label } : actor.display_name ? { label: actor.display_name } : {}) });
  }
  return { mentions, errors: [] };
}

async function canonicalCommentMentions(input: {
  value: unknown;
  path: string;
  workspaceId: string;
  appNpub: string;
  channelId: string;
  permission: 'task.read' | 'doc.read' | 'file.read';
}) {
  const parsed = parseActorMentionInputs(input.value, input.path);
  if (parsed.errors.length) return { mentions: [], errors: parsed.errors };
  const mentions: FlightDeckPgCommentMention[] = [];
  for (const mention of parsed.mentions) {
    const actor = await resolveFlightDeckPgActorByNpub(mention.npub);
    if (!actor) return { mentions: [], errors: [{ path: input.path, code: 'unknown_actor', message: 'mentioned identity is not a workspace actor' }] };
    const allowed = input.permission === 'file.read'
      ? (await authorizeFlightDeckPgStorageRead({
          actorNpub: actor.npub,
          appNpub: input.appNpub,
          workspaceId: input.workspaceId,
          entityType: 'file',
          channelId: input.channelId,
        })).allowed
      : (await authorizeFlightDeckPgOperation({
          actorNpub: actor.npub,
          appNpub: input.appNpub,
          workspaceId: input.workspaceId,
          permission: input.permission,
          resource: { type: 'channel', channelId: input.channelId },
        })).allowed;
    if (!allowed) return { mentions: [], errors: [{ path: input.path, code: 'inaccessible_actor', message: 'mentioned actor cannot read this comment target' }] };
    mentions.push({ type: mention.type, actor_id: actor.id, npub: actor.npub, ...(mention.label ? { label: mention.label } : actor.display_name ? { label: actor.display_name } : {}) });
  }
  return { mentions, errors: [] };
}

function addedAgentMentions(previous: unknown, current: Array<{ actor_id: string }>) {
  const previousActorIds = new Set((Array.isArray(previous) ? previous : []).flatMap((mention) => {
    if (!mention || typeof mention !== 'object' || Array.isArray(mention)) return [];
    const actorId = (mention as Record<string, unknown>).actor_id;
    return typeof actorId === 'string' ? [actorId] : [];
  }));
  return current.filter((mention) => !previousActorIds.has(mention.actor_id));
}

async function documentBodyVersionInfo(storageObjectId: string | null | undefined) {
  if (!storageObjectId) return { storage_object_id: null, sha256_hex: null, size_bytes: null };
  const object = await getStorageObject(storageObjectId);
  return {
    storage_object_id: storageObjectId,
    sha256_hex: object?.sha256_hex ?? null,
    size_bytes: object ? Number(object.size_bytes) : null,
  };
}

function optionalSha256Hex(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  const normalized = String(value).trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(normalized) ? normalized : '';
}

async function ensureFlightDeckPgDocStorageLink(input: {
  workspaceId: string;
  channelId: string;
  docId: string;
  storageObjectId: string;
  actorId: string;
  metadata: Record<string, unknown>;
}, sql: DbClient) {
  const existing = await resolveFlightDeckPgStorageLink({ workspaceId: input.workspaceId, storageObjectId: input.storageObjectId }, sql);
  if (existing) {
    if (existing.entity_type !== 'doc' || existing.entity_id !== input.docId) {
      throw new Error('storage object is already attached to another active Flight Deck PG entity');
    }
    return { link: existing, created: false };
  }
  const link = await createFlightDeckPgStorageLink({
    workspaceId: input.workspaceId,
    channelId: input.channelId,
    entityType: 'doc',
    entityId: input.docId,
    storageObjectId: input.storageObjectId,
    metadata: input.metadata,
    createdByActorId: input.actorId,
  }, sql);
  return { link, created: true };
}

function serializeFlightDeckPgNotificationPreferences(preferences: Awaited<ReturnType<typeof getFlightDeckPgNotificationPreferences>>) {
  return {
    workspace_id: preferences.workspace_id,
    actor_id: preferences.actor_id,
    chat_threads_enabled: preferences.chat_threads_enabled,
    mentions_enabled: preferences.mentions_enabled,
    dms_enabled: preferences.dms_enabled,
    comment_tags_enabled: preferences.comment_tags_enabled,
    task_assignments_enabled: preferences.task_assignments_enabled,
    created_at: preferences.created_at,
    updated_at: preferences.updated_at,
  };
}

function serializeFlightDeckPgPushSubscription(subscription: Awaited<ReturnType<typeof listFlightDeckPgPushSubscriptionsForActor>>[number]) {
  return {
    id: subscription.id,
    actor_id: subscription.actor_id,
    endpoint: subscription.endpoint,
    device_label: subscription.device_label,
    platform: subscription.platform,
    user_agent: subscription.user_agent,
    app_version: subscription.app_version,
    last_seen_workspace_id: subscription.last_seen_workspace_id,
    status: subscription.status,
    failure_count: subscription.failure_count,
    last_success_at: subscription.last_success_at,
    last_failure_at: subscription.last_failure_at,
    revoked_at: subscription.revoked_at,
    stale_at: subscription.stale_at,
    created_at: subscription.created_at,
    updated_at: subscription.updated_at,
  };
}

function parseFlightDeckPgStoredDocumentContent(bytes: Uint8Array) {
  const raw = new TextDecoder().decode(bytes);
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const model = parsed?.content_model && typeof parsed.content_model === 'object' && !Array.isArray(parsed.content_model)
      ? parsed.content_model as Record<string, unknown>
      : parsed;
    return {
      content: typeof model.content === 'string' ? model.content : raw,
      content_format: typeof model.content_format === 'string' ? model.content_format : null,
      content_blocks: Array.isArray(model.content_blocks) ? model.content_blocks : [],
      raw,
    };
  } catch {
    return {
      content: raw,
      content_format: null,
      content_blocks: [],
      raw,
    };
  }
}

function normalizeEditLeaseEntityType(value: unknown): FlightDeckPgEditLeaseEntityType | null {
  const raw = String(value || '').trim();
  if (raw === 'scope') return 'scope';
  if (raw === 'task') return 'task';
  if (raw === 'document' || raw === 'doc') return 'document';
  return null;
}

function requiredLeaseToken(body: Record<string, unknown>) {
  return String(body.lease_token || '').trim();
}

async function requireValidFlightDeckPgEditLeaseForSave(
  c: Context,
  input: {
    identity: FlightDeckPgIdentity;
    workspaceId: string;
    actorId: string;
    entityType: FlightDeckPgEditLeaseEntityType;
    entityId: string;
    rowVersion: number | null;
    leaseToken: string;
  },
): Promise<Response | null> {
  const fields: { path: string; code: string; message: string }[] = [];
  if (!input.rowVersion) {
    fields.push({ path: 'row_version', code: 'required', message: 'row_version is required for PG edit saves' });
  }
  if (!input.leaseToken) {
    fields.push({ path: 'lease_token', code: 'required', message: 'lease_token is required for PG edit saves' });
  }
  if (fields.length) return validationError(c, input.identity, fields);

  const lease = await validateFlightDeckPgEditLease({
    workspaceId: input.workspaceId,
    entityType: input.entityType,
    entityId: input.entityId,
    actorId: input.actorId,
    leaseToken: input.leaseToken,
  });
  if (lease.ok) return null;

  return jsonError(c, 409, lease.reason, 'A valid PG edit lease is required to update this record', input.identity);
}

function optionalNonNegativeNumber(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return NaN;
  return parsed;
}

async function writeFlightDeckPgAudit(
  input: {
    workspaceId: string;
    actorId: string | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    metadata?: Record<string, unknown>;
  },
  sql: DbClient = getDb(),
) {
  const [event] = await sql<{ id: string }[]>`
    INSERT INTO flightdeck_pg_audit_events (
      workspace_id,
      actor_id,
      action,
      resource_type,
      resource_id,
      metadata
    )
    VALUES (
      ${input.workspaceId},
      ${input.actorId},
      ${input.action},
      ${input.resourceType},
      ${input.resourceId ?? null},
      ${sql.json(asDbJson(input.metadata ?? {}))}
    )
    RETURNING id
  `;
  return event.id;
}

async function requireFlightDeckPgWorkspaceManage(
  c: Context,
  actorNpub: string,
  context: FlightDeckPgRequiredRequestContext,
  identity: FlightDeckPgIdentity,
) {
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.manage',
    resource: { type: 'workspace' },
  });
  return decision.allowed ? null : authorizationError(c, decision, identity, 'workspace.manage');
}

async function resolveFlightDeckPgWorkspaceActorId(
  workspaceId: string,
  input: { actorId?: unknown; actorNpub?: unknown },
  sql: DbClient = getDb(),
): Promise<string | null> {
  const actorId = String(input.actorId || '').trim();
  if (actorId) {
    const [membership] = await sql<{ actor_id: string }[]>`
      SELECT actor_id
      FROM flightdeck_pg_workspace_memberships
      WHERE workspace_id = ${workspaceId}
        AND actor_id = ${actorId}
      LIMIT 1
    `;
    return membership?.actor_id ?? null;
  }

  const actorNpub = String(input.actorNpub || '').trim();
  if (!actorNpub) return null;
  const [membership] = await sql<{ actor_id: string }[]>`
    SELECT m.actor_id
    FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id = m.actor_id
    WHERE m.workspace_id = ${workspaceId}
      AND a.npub = ${actorNpub}
    LIMIT 1
  `;
  return membership?.actor_id ?? null;
}

async function flightDeckPgGroupExists(
  workspaceId: string,
  groupId: string,
  sql: DbClient = getDb(),
): Promise<boolean> {
  const [group] = await sql<{ id: string }[]>`
    SELECT id
    FROM flightdeck_pg_groups
    WHERE workspace_id = ${workspaceId}
      AND id = ${groupId}
    LIMIT 1
  `;
  return Boolean(group);
}

function e1JsonError(c: Context, error: unknown, identity: FlightDeckPgIdentity): Response {
  if (error instanceof E1HttpError) {
    return c.json({
      error: error.message,
      code: error.code,
      status: error.status,
      identity,
      ...error.extra,
    }, error.status);
  }
  throw error;
}

flightDeckPgRouter.get('/service', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const towerProfile = await getTowerProfile();
  const appNpub = appNpubFromRequest(c);
  return c.json({
    identity: buildFlightDeckPgIdentity(null, appNpub),
    service: {
      name: towerProfile.tower_name,
      description: towerProfile.tower_description,
      base_url: getEffectiveRequestUrl(c.req.raw).origin,
      service_npub: config.service.npub || null,
      version: getTowerBuildInfo().version,
      schema_version: 1,
    },
    capabilities: [
      ...flightDeckPgCapabilities,
      E1_CAPABILITY_TOKEN,
      ...(inboxApiEnabled() ? ['notifications_inbox_v1'] : []),
      ...(agentNotificationApiEnabled() ? ['agent_notifications_v1'] : []),
    ],
    record_sync: {...recordSyncDiscovery,...prioritySyncDiscovery,cache_adoption:recordAdoptionDiscovery},
    links: {
      workspace_descriptor_template: '/api/v4/flightdeck-pg/workspaces/{workspaceId}/descriptor',
      me_template: '/api/v4/flightdeck-pg/workspaces/{workspaceId}/me',
      scopes_template: '/api/v4/flightdeck-pg/workspaces/{workspaceId}/scopes',
      events_template: '/api/v4/flightdeck-pg/workspaces/{workspaceId}/events',
      sync_template: '/api/v4/flightdeck-pg/workspaces/{workspaceId}/sync',
      openapi: '/openapi.json',
    },
  });
});

flightDeckPgRouter.get('/workspaces', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const appNpub = optionalAppNpubFromRequest(c);
  const towerBaseUrl = getEffectiveRequestUrl(c.req.raw).origin;
  const workspaces = await listFlightDeckPgWorkspacesForActor({
    actorNpub: auth.userNpub,
    appNpub,
    limit: parseLimit(c),
  });
  const summaries = await Promise.all(workspaces.map(async (workspace) => {
    const base = serializeFlightDeckPgWorkspaceSummary(workspace, { towerBaseUrl });
    const e1State = await resolveWorkspaceE1State(workspace.workspace.id);
    const e1Summary = serializeWorkspaceE1Summary(e1State);
    const caps = base.capabilities.includes(E1_CAPABILITY_TOKEN)
      ? base.capabilities
      : [...base.capabilities, E1_CAPABILITY_TOKEN];
    return {
      ...base,
      capabilities: caps,
      e1: e1Summary,
      encryption: e1Summary,
    };
  }));

  return c.json({
    identity: buildFlightDeckPgIdentity(null, appNpub ?? appNpubFromRequest(c)),
    workspaces: summaries,
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/hosted/workspaces', async (c) => {
  const bodyBytes = new Uint8Array(await c.req.raw.arrayBuffer());
  if (bodyBytes.length > 4096) return c.json({ error: 'invalid_body', code: 'invalid_body' }, 400);
  let rawBody: string;
  try { rawBody = new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes); }
  catch { return c.json({ error: 'invalid_json', code: 'invalid_json' }, 400); }
  try {
    const result = await createHostedSignup(c.req.raw, rawBody);
    return c.json(result, result.replayed ? 200 : 201);
  } catch (error) {
    if (error instanceof HostedSignupError) return c.json({ error: error.code, code: error.code }, error.status as 400);
    throw error;
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/app-registration', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const requestedApp = c.req.header('x-flightdeck-pg-app-npub') || c.req.query('app_npub');
  if ((requestedApp && requestedApp !== context.workspace.app_npub)
    || (c.req.query('app_npub') && c.req.query('app_npub') !== context.workspace.app_npub)
    || (c.req.query('owner_npub') && c.req.query('owner_npub') !== context.workspace.workspace_owner_npub)) {
    return c.json({ error: 'workspace_app_identity_mismatch' }, 403);
  }
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub, workspaceId: context.workspace.id,
    permission: 'workspace.read', resource: { type: 'workspace' } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');
  // The selected UUID resolves owner and app; caller-supplied labels never select a namespace.
  const registration = await getWorkspaceApp(context.workspace.workspace_owner_npub, context.workspace.app_npub);
  return c.json({ identity, registration: {
    installed: Boolean(registration), enabled: registration?.enabled === true,
    app_npub: context.workspace.app_npub, app_name: registration?.app_name ?? null,
  } });
});

const APP_NAMESPACE_CAPABILITY_PATTERN = /^[a-z][a-z0-9_.:-]*$/;
const APP_NAMESPACE_MAX_CAPABILITIES = 32;
const APP_NAMESPACE_MAX_NAME_LENGTH = 128;

function isCanonicalNpub(value: string) {
  try {
    const decoded = nip19.decode(value);
    return decoded.type === 'npub' && nip19.npubEncode(decoded.data) === value;
  } catch {
    return false;
  }
}

function serializeAppNamespaceRegistration(appNpub: string, app: WorkspaceApp | null): WorkspaceAppNamespaceRegistration {
  return {
    installed: Boolean(app),
    enabled: app?.enabled === true,
    app_npub: appNpub,
    app_name: app?.app_name ?? null,
    capabilities: Array.isArray(app?.capabilities) ? app.capabilities.filter((item): item is string => typeof item === 'string') : [],
  };
}

/**
 * Shared guard for the per-app registration route: canonical path npub, and any caller-supplied app or owner label
 * must name either the path app or the selected workspace's own app/owner. Labels never select the namespace.
 */
async function resolveAppNamespaceRequest(c: Context) {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return { response: auth };
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return { response: result.response };
  const { context, identity } = result;
  const appNpub = String(c.req.param('appNpub') || '');
  if (!isCanonicalNpub(appNpub)) {
    return { response: validationError(c, identity, [{ path: 'app_npub', code: 'invalid', message: 'app_npub must be a canonical bech32 npub' }]) };
  }
  const allowedApps = new Set([appNpub, context.workspace.app_npub]);
  const headerApp = c.req.header('x-flightdeck-pg-app-npub');
  const queryApp = c.req.query('app_npub');
  const queryOwner = c.req.query('owner_npub');
  if ((headerApp && !allowedApps.has(headerApp))
    || (queryApp && !allowedApps.has(queryApp))
    || (queryOwner && queryOwner !== context.workspace.workspace_owner_npub)) {
    return { response: jsonError(c, 403, 'workspace_app_identity_mismatch', 'Request app or owner does not match the selected workspace app namespace', identity) };
  }
  return { auth, context, identity, appNpub };
}

flightDeckPgRouter.get('/workspaces/:workspaceId/apps/:appNpub/registration', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const resolved = await resolveAppNamespaceRequest(c);
  if ('response' in resolved) return resolved.response;
  const { auth, context, identity, appNpub } = resolved;
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub, workspaceId: context.workspace.id,
    permission: 'workspace.read', resource: { type: 'workspace' } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');
  // Same namespace owner the app-row facade uses: resolved from the workspace UUID, never from the request.
  const registration = await getWorkspaceApp(context.workspace.workspace_owner_npub, appNpub);
  return c.json({ identity, registration: serializeAppNamespaceRegistration(appNpub, registration) });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/apps/:appNpub/registration', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const resolved = await resolveAppNamespaceRequest(c);
  if ('response' in resolved) return resolved.response;
  const { auth, context, identity, appNpub } = resolved;
  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  const body = await readJsonBody(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be a JSON object' }]);
  }
  const fields: { path: string; code: string; message: string }[] = [];
  const appName = typeof body.app_name === 'string' ? body.app_name.trim() : '';
  if (body.app_name === undefined || body.app_name === null || (typeof body.app_name === 'string' && !appName)) {
    fields.push({ path: 'app_name', code: 'required', message: 'app_name must be a non-empty string' });
  } else if (typeof body.app_name !== 'string' || appName.length > APP_NAMESPACE_MAX_NAME_LENGTH) {
    fields.push({ path: 'app_name', code: 'invalid', message: `app_name must be a string of at most ${APP_NAMESPACE_MAX_NAME_LENGTH} characters` });
  }
  const capabilities: string[] = [];
  if (body.capabilities !== undefined) {
    const raw = body.capabilities;
    if (!Array.isArray(raw) || raw.length > APP_NAMESPACE_MAX_CAPABILITIES
      || raw.some((item) => typeof item !== 'string' || item.length > 128 || !APP_NAMESPACE_CAPABILITY_PATTERN.test(item))) {
      fields.push({ path: 'capabilities', code: 'invalid', message: `capabilities must be an array of at most ${APP_NAMESPACE_MAX_CAPABILITIES} lowercase capability names` });
    } else {
      for (const item of raw as string[]) if (!capabilities.includes(item)) capabilities.push(item);
    }
  }
  if (fields.length) return validationError(c, identity, fields);

  const { app, created } = await getDb().begin(async (tx) => {
    const ensured = await ensureWorkspaceAppRegistration(context.workspace.workspace_owner_npub, appNpub, {
      appName, capabilities, createdByNpub: auth.userNpub,
    }, tx);
    if (ensured.created) {
      await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'workspace_app_registration.create',
        resourceType: 'workspace_app',
        resourceId: ensured.app.id,
        metadata: { app_npub: appNpub, app_name: appName, capabilities },
      }, tx);
    }
    return ensured;
  });
  const registration = serializeAppNamespaceRegistration(appNpub, app);
  if (!app.enabled) {
    // A disabled registration is a deliberate operator decision: report it, never reactivate it.
    return jsonError(c, 409, 'workspace_app_disabled', 'Workspace app registration exists but is disabled', identity, { registration });
  }
  return c.json({ identity, created, registration }, created ? 201 : 200);
});

/** Namespace guard plus workspace.read; app-scoped storage additionally requires the enabled registration unless revoking. */
async function resolveAppStorageRequest(c: Context, requireEnabledApp: boolean) {
  const resolved = await resolveAppNamespaceRequest(c);
  if ('response' in resolved) return resolved;
  const { auth, context, identity, appNpub } = resolved;
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub, workspaceId: context.workspace.id,
    permission: 'workspace.read', resource: { type: 'workspace' } });
  if (!decision.allowed) return { response: authorizationError(c, decision, identity, 'workspace.read') };
  const app = await getWorkspaceApp(context.workspace.workspace_owner_npub, appNpub);
  if (requireEnabledApp && !app) return { response: jsonError(c, 404, 'app_not_found', 'Workspace app is not registered', identity) };
  if (requireEnabledApp && !app!.enabled) return { response: jsonError(c, 409, 'workspace_app_disabled', 'Workspace app registration is disabled', identity) };
  return { ...resolved, appEnabled: app?.enabled === true };
}

// Private standalone upload bound to this workspace, app and creator; the only source for app Blossom publication.
flightDeckPgRouter.post('/workspaces/:workspaceId/apps/:appNpub/storage/prepare', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const resolved = await resolveAppStorageRequest(c, true);
  if ('response' in resolved) return resolved.response;
  const { auth, context, identity, appNpub } = resolved;
  const body = await readJsonBody(c) as PrepareStorageInput | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be a JSON object' }]);
  if (!body.content_type) return validationError(c, identity, [{ path: 'content_type', code: 'required', message: 'content_type required' }]);
  if (optionalObject(body.metadata) === null) return validationError(c, identity, [{ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' }]);
  if (body.is_public !== undefined && body.is_public !== false) {
    return validationError(c, identity, [{ path: 'is_public', code: 'invalid', message: 'app storage is private; publish explicitly through the blossom route' }]);
  }
  try {
    const row = await prepareAppStorageObject({ workspaceId: context.workspace.id,
      workspaceOwnerNpub: context.workspace.workspace_owner_npub, appNpub, actorId: context.actor.id,
      actorNpub: auth.userNpub, body });
    const origin = getEffectiveRequestUrl(c.req.raw).origin;
    const uploadUrl = await getStorageUploadUrl(row.id);
    const downloadUrl = await getStorageDownloadUrl(row.id);
    return c.json({
      identity,
      app_npub: appNpub,
      object_id: row.id,
      owner_npub: row.owner_npub,
      owner_group_id: row.owner_group_id,
      access_group_ids: row.access_group_ids,
      is_public: row.is_public,
      file_name: row.file_name,
      content_type: row.content_type,
      size_bytes: row.size_bytes,
      upload_url: uploadUrl || `${origin}/api/v4/storage/${row.id}`,
      complete_url: `${origin}/api/v4/storage/${row.id}/complete`,
      content_url: `${origin}/api/v4/storage/${row.id}/content`,
      download_url: downloadUrl || `${origin}/api/v4/storage/${row.id}/content`,
      completed_at: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
    }, 201);
  } catch (error) {
    return jsonError(c, 500, 'storage_prepare_failed', error instanceof Error ? error.message : 'Failed to prepare app storage object', identity);
  }
});

// Explicit, hash-pinned public byte authority for the caller's own app object; storage ACLs stay private.
flightDeckPgRouter.on(['GET', 'PUT', 'DELETE'], '/workspaces/:workspaceId/apps/:appNpub/storage/:storageObjectId/blossom', async (c) => {
  c.header('Cache-Control', 'no-store');
  // Revocation stays available after the app is disabled.
  const resolved = await resolveAppStorageRequest(c, c.req.method === 'PUT');
  if ('response' in resolved) return resolved.response;
  const { auth, context, identity, appNpub, appEnabled } = resolved;
  const storageObjectId = c.req.param('storageObjectId');
  if (!isUuid(storageObjectId)) return jsonError(c, 400, 'invalid_id', 'Storage object id must be a UUID', identity);
  const body = c.req.method === 'PUT' ? await readJsonBody(c) : null;
  if (c.req.method === 'PUT' && (!body || body.public !== true || !/^[0-9a-f]{64}$/.test(String(body.expected_sha256 ?? ''))))
    return jsonError(c, 400, 'public_consent_required', 'Explicit public consent and the reviewed SHA-256 are required', identity);
  const input = { workspaceId: context.workspace.id, workspaceOwnerNpub: context.workspace.workspace_owner_npub,
    appNpub, storageObjectId, actorId: context.actor.id, actorNpub: auth.userNpub };
  try {
    let changed = false;
    if (c.req.method !== 'GET') changed = await getDb().begin(async tx => {
      const sql = asDbClient(tx);
      const changed = await mutateAppObjectBlossom({ ...input, publish: c.req.method === 'PUT',
        expectedSha256: body?.expected_sha256 as string | undefined }, sql);
      if (changed) await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id,
        action: c.req.method === 'PUT' ? 'app_storage.blossom.publish' : 'app_storage.blossom.unpublish',
        resourceType: 'storage_object', resourceId: storageObjectId, metadata: { app_npub: appNpub } }, sql);
      return changed;
    });
    const status = await appObjectBlossom({ ...input, origin: blossomPublicOrigin(c.req.raw) });
    return c.json({ identity, changed, can_publish: appEnabled && status.available && !status.linked, ...status });
  } catch (error) {
    if (error instanceof BlossomPublicationError) return jsonError(c, error.status, error.code, error.message, identity);
    throw error;
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/descriptor', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  const e1Summary = serializeWorkspaceE1Summary(e1State);
  const descriptor = serializeFlightDeckPgWorkspaceDescriptor(context.workspace, {
    towerBaseUrl: getEffectiveRequestUrl(c.req.raw).origin,
  });
  const caps = descriptor.capabilities.includes(E1_CAPABILITY_TOKEN)
    ? descriptor.capabilities
    : [...descriptor.capabilities, E1_CAPABILITY_TOKEN];
  return c.json({
    ...descriptor,
    capabilities: caps,
    e1: e1Summary,
    encryption: e1Summary,
    links: {
      ...descriptor.links,
      encryption_state: `/api/v4/flightdeck-pg/workspaces/${encodeURIComponent(context.workspace.id)}/encryption/state`,
    },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/connection-envelope', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  const {context, identity} = result;
  const denied = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity); if (denied) return denied;
  const transports: WorkspaceConnectionV3['transports'] = {};
  if (config.directHttpsUrl) {
    try { const url = new URL(config.directHttpsUrl); if (url.protocol === 'https:') transports.https = {url:url.origin}; } catch {}
  }
  try {
    const fips=readFipsIngressConfig(process.env);
    if(fips)transports.fips={peer_npub:fips.nodeNpub,host:`${fips.nodeNpub}.fips`,port:fips.port};
  } catch {}
  if(!transports.https&&!transports.fips)return c.json({error:'connection_transport_unavailable'},409);
  const envelope=signWorkspaceConnection({type:'nstack-workspace',version:3,service_npub:config.service.npub,
    workspace_id:context.workspace.id,workspace_service_npub:context.workspace.workspace_service_npub,
    name:context.workspace.name.slice(0,128),transports,policy:{preferred:transports.fips?'fips':'https',fallback:'none'}},config.service.nsec);
  c.header('Cache-Control','no-store');
  const qr_available=Buffer.byteLength(envelope)<=WORKSPACE_QR_MAX_BYTES;
  const qr_svg=qr_available ? await QRCode.toString(envelope,{type:'svg',errorCorrectionLevel:'M'}) : null;
  return c.json({envelope,qr_available,qr_svg,qr_error:qr_available?null:'qr_payload_too_large'});
});

flightDeckPgRouter.get('/workspaces/:workspaceId/connection-proof', async (c) => {
  const nonce=c.req.query('nonce')||'';
  if(!/^[a-f0-9]{64}$/.test(nonce))return c.json({error:'invalid_nonce'},400);
  const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub);if('response' in result)return result.response;
  const {context,identity}=result;
  const decision=await authorizeFlightDeckPgOperation({actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,
    workspaceId:context.workspace.id,permission:'workspace.read',resource:{type:'workspace'}});
  if(!decision.allowed)return authorizationError(c,decision,identity,'workspace.read');
  const proof=signConnectionChallenge({nonce,service_npub:config.service.npub,workspace_id:context.workspace.id,
    workspace_service_npub:context.workspace.workspace_service_npub,request_url:getEffectiveRequestUrl(c.req.raw).href,
    expires_at:Math.floor(Date.now()/1000)+60},config.service.nsec);
  c.header('Cache-Control','no-store');return c.json({proof});
});

flightDeckPgRouter.patch('/workspaces/:workspaceId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  const body = await readJsonBody(c) as Record<string, unknown> | null;
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const fields: { path: string; code: string; message: string }[] = [];
  const name = String(body.name || '').trim();
  if (!name) fields.push({ path: 'name', code: 'required', message: 'name must be a non-empty string' });
  if (body.description !== undefined && body.description !== null && typeof body.description !== 'string') {
    fields.push({ path: 'description', code: 'invalid', message: 'description must be a string when provided' });
  }
  if (body.slug !== undefined && body.slug !== null && typeof body.slug !== 'string') {
    fields.push({ path: 'slug', code: 'invalid', message: 'slug must be a string when provided' });
  }
  if (body.avatar_url !== undefined && body.avatar_url !== null && typeof body.avatar_url !== 'string') {
    fields.push({ path: 'avatar_url', code: 'invalid', message: 'avatar_url must be a string or null when provided' });
  }
  const metadata = body.metadata !== undefined && body.metadata !== null && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
    ? body.metadata as Record<string, unknown>
    : {};
  if (body.metadata !== undefined && body.metadata !== null && (typeof body.metadata !== 'object' || Array.isArray(body.metadata))) {
    fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const description = String(body.description ?? '').trim() || null;
  const slug = String(body.slug || '').trim();
  const avatarUrl = body.avatar_url === null ? null : String(body.avatar_url || '').trim() || null;
  const workspace = await updateFlightDeckPgWorkspaceProfile({
    workspaceId: context.workspace.id,
    name,
    slug,
    description,
    avatarUrl,
    metadata,
  });
  await writeFlightDeckPgAudit({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    action: 'workspace_profile.update',
    resourceType: 'workspace',
    resourceId: context.workspace.id,
    metadata: {
      name,
      slug,
      description,
      avatar_url: avatarUrl,
      metadata,
    },
  });

  return c.json({
    identity: buildFlightDeckPgIdentity(workspace, workspace.app_npub),
    workspace: serializeFlightDeckPgWorkspaceDescriptor(workspace, {
      towerBaseUrl: getEffectiveRequestUrl(c.req.raw).origin,
    }),
    name: workspace.name,
    description: workspace.description ?? '',
    slug: workspace.slug,
    avatar_url: workspace.avatar_url,
    metadata: workspace.metadata ?? {},
    updated_at: workspace.updated_at,
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  const body = await readJsonBody(c) as Record<string, unknown> | null;
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const confirmation = String(body.confirmation || '').trim();
  if (confirmation !== context.workspace.id) {
    return validationError(c, identity, [{
      path: 'confirmation',
      code: 'confirmation_mismatch',
      message: 'confirmation must match the workspace id',
    }]);
  }

  const sql = getDb();
  const deletion = await sql.begin(async (tx) => {
    const members = await listFlightDeckPgWorkspaceMembers(context.workspace.id, tx);
    const rows = await tx<{ id: string }[]>`
      DELETE FROM flightdeck_pg_workspaces
      WHERE id = ${context.workspace.id}
      RETURNING id
    `;
    return {
      deleted: rows.length === 1,
      revokedMemberNpubs: members.map((member) => member.actor.npub),
    };
  });
  if (!deletion.deleted) return jsonError(c, 404, 'workspace_not_found', 'Flight Deck PG workspace not found', identity);

  return c.json({
    identity,
    workspace_id: context.workspace.id,
    workspace_name: context.workspace.name,
    deleted: true,
    revoked_member_npubs: deletion.revokedMemberNpubs,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/storage-usage', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  // Workspace-wide counts include private scopes: require management authority,
  // even on a cache hit. Never authorize by owner npub supplied by the client.
  const denied = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (denied) return denied;
  c.header('Cache-Control', 'private, no-store');
  try {
    return c.json({ identity, ...await getWorkspaceStorageUsage(context.workspace.id) });
  } catch {
    return jsonError(c, 503, 'storage_usage_unavailable', 'Usage collection is temporarily unavailable. Try again shortly.', identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/me', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');

  const sql = getDb();
  const effectiveGroupIds = context.groupIds.length ? context.groupIds : ['00000000-0000-0000-0000-000000000000'];
  const [scopes, channels, permissionRows] = await Promise.all([
    listVisibleFlightDeckPgScopes({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      groupIds: context.groupIds,
      limit: 200,
    }),
    sql<any[]>`
      SELECT DISTINCT c.*
      FROM flightdeck_pg_channels c
      JOIN flightdeck_pg_permission_grants pg
        ON pg.workspace_id = c.workspace_id
        AND pg.resource_type = 'channel'
        AND pg.resource_channel_id = c.id
        AND pg.permission = 'channel.read'
        AND pg.revoked_at IS NULL
        AND (
          (pg.principal_type = 'actor' AND pg.principal_actor_id = ${context.actor.id})
          OR (pg.principal_type = 'group' AND pg.principal_group_id IN ${sql(effectiveGroupIds)})
        )
      WHERE c.workspace_id = ${context.workspace.id}
        AND c.archived_at IS NULL
      ORDER BY c.name ASC, c.id ASC
      LIMIT 200
    `,
    sql<{ permission: FlightDeckPgPermission }[]>`
      SELECT DISTINCT permission
      FROM flightdeck_pg_permission_grants
      WHERE workspace_id = ${context.workspace.id}
        AND revoked_at IS NULL
        AND (
          (principal_type = 'actor' AND principal_actor_id = ${context.actor.id})
          OR (principal_type = 'group' AND principal_group_id IN ${sql(effectiveGroupIds)})
        )
      ORDER BY permission ASC
    `,
  ]);

  return c.json({
    identity,
    actor: {
      actor_id: context.actor.id,
      npub: context.actor.npub,
      kind: context.actor.kind,
      display_name: context.actor.display_name,
    },
    membership: {
      role: context.membership.role,
      joined_at: context.membership.created_at,
    },
    permissions: permissionRows.map((row) => row.permission),
    visible: {
      scopes: scopes.map(serializeFlightDeckPgScope),
      channels: channels.map(serializeFlightDeckPgChannel),
    },
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/me/pin-order', async (c) => {
  c.header('Cache-Control','private, no-store');
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  try {
    const raw = await c.req.text();
    if (Buffer.byteLength(raw)>4096) throw new ThreadPinError(400,'invalid_pin_order');
    const pins = await movePersonalPin(result.context.workspace.id,result.context.actor.id,JSON.parse(raw));
    return c.json({identity:result.identity,pins});
  } catch (error) {
    if (error instanceof ThreadPinError) return jsonError(c,error.status,error.code,error.code,result.identity);
    if (error instanceof SyntaxError) return jsonError(c,400,'invalid_pin_order','Invalid JSON',result.identity);
    throw error;
  }
});

flightDeckPgRouter.put('/workspaces/:workspaceId/me/thread-pins/:threadId', async (c) => {
  c.header('Cache-Control','private, no-store');
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  try {
    const raw = await c.req.text();
    if (Buffer.byteLength(raw)>4096) throw new ThreadPinError(400,'invalid_thread_pin');
    const pin = await mutateThreadPin(result.context.workspace.id,result.context.actor.id,c.req.param('threadId'),JSON.parse(raw));
    return c.json({identity:result.identity,pin});
  } catch (error) {
    if (error instanceof ThreadPinError) return jsonError(c,error.status,error.code,error.code,result.identity);
    if (error instanceof SyntaxError) return jsonError(c,400,'invalid_thread_pin','Invalid JSON',result.identity);
    throw error;
  }
});

flightDeckPgRouter.put('/workspaces/:workspaceId/me/pins/:resourceType/:resourceId', async (c) => {
  c.header('Cache-Control','private, no-store');
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  try {
    const raw = await c.req.text();
    if (Buffer.byteLength(raw)>4096) throw new ThreadPinError(400,'invalid_thread_pin');
    const pin = await mutatePersonalPin(result.context.workspace.id,result.context.actor.id,c.req.param('resourceType'),c.req.param('resourceId'),JSON.parse(raw));
    return c.json({identity:result.identity,pin});
  } catch (error) {
    if (error instanceof ThreadPinError) return jsonError(c,error.status,error.code,error.code,result.identity);
    if (error instanceof SyntaxError) return jsonError(c,400,'invalid_thread_pin','Invalid JSON',result.identity);
    throw error;
  }
});

for (const method of ['get','put'] as const) {
 flightDeckPgRouter[method]('/workspaces/:workspaceId/me/preferences/:preferenceKey', async c => {
  c.header('Cache-Control','private, no-store');
  const auth=await requireNip98AuthResolved(c); if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub); if('response' in result)return result.response;
  try {
   let body;
   if(method==='put') { const raw=await c.req.text(); if(Buffer.byteLength(raw)>8192)throw new PrivatePreferenceError(400,'invalid_preference'); body=JSON.parse(raw); }
   const args=[result.context.workspace.id,result.context.actor.id,c.req.param('preferenceKey')] as const;
   const preference=method==='get'?await readPrivatePreference(...args):await writePrivatePreference(...args,body);
   return c.json({identity:result.identity,preference});
  } catch(error) {
   if(error instanceof PrivatePreferenceError)return jsonError(c,error.status,error.code,error.code,result.identity);
   if(error instanceof SyntaxError)return jsonError(c,400,'invalid_preference','Invalid JSON',result.identity);
   throw error;
  }
 });
}

flightDeckPgRouter.get('/workspaces/:workspaceId/me/scope-order', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  return c.json({ identity: result.identity, scope_order: await readScopeOrder(result.context.workspace.id, result.context.actor.id) });
});
flightDeckPgRouter.put('/workspaces/:workspaceId/me/scope-order', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  try { return c.json({ identity: result.identity, scope_order: await writeScopeOrder(result.context.workspace.id, result.context.actor.id, await c.req.json()) }); }
  catch (error) { if (error instanceof RecordSyncError) return jsonError(c, error.status, error.code, error.code, result.identity); if (error instanceof SyntaxError) return jsonError(c, 400, 'invalid_body', 'Invalid JSON', result.identity); throw error; }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/me/autopilot-agents', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');
  const settings = await getFlightDeckPgPersonalAgentSettings(context.workspace.id, context.actor.id);
  return c.json({
    identity,
    settings: settings ? {
      autopilot_agents: settings.autopilot_agents,
      row_version: settings.row_version,
      updated_at: settings.updated_at,
    } : {
      autopilot_agents: [],
      row_version: 0,
      updated_at: null,
    },
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/agents/:actorId/rotate-identity', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const body = await readJsonBody(c) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'invalid_proof', message: 'body must be valid JSON' }, 400);
  if (Object.keys(body).some((key) => !['rotation_id', 'old_npub', 'new_npub', 'proof'].includes(key))) return c.json({ error: 'invalid_proof', message: 'body contains unsupported fields' }, 400);
  const rotationId = String(body.rotation_id || '').trim();
  const oldNpub = String(body.old_npub || '').trim();
  const newNpub = String(body.new_npub || '').trim();
  if (!rotationId || !oldNpub || !newNpub || !body.proof || typeof body.proof !== 'object') {
    return c.json({ error: 'invalid_proof', message: 'rotation_id, old_npub, new_npub, and proof are required' }, 400);
  }
  if (auth.signerNpub !== oldNpub || auth.userNpub !== oldNpub) return c.json({ error: 'stale_identity', message: 'NIP-98 must be signed directly by old_npub' }, 409);
  try {
    const result = await rotateFlightDeckPgAgentIdentity({
      towerOrigin: getEffectiveRequestUrl(c.req.raw).origin,
      workspaceId: c.req.param('workspaceId'),
      actorId: c.req.param('actorId'),
      requesterNpub: auth.signerNpub,
      rotation_id: rotationId,
      old_npub: oldNpub,
      new_npub: newNpub,
      proof: body.proof as AgentIdentityRotationProof,
    });
    return c.json(result, 200);
  } catch (error) {
    if (error instanceof AgentIdentityRotationError) return c.json({ error: error.code, message: error.message }, error.status);
    console.error('Flight Deck PG actor identity rotation failed', { actor_id: c.req.param('actorId'), rotation_id: rotationId, error: error instanceof Error ? error.message : 'unknown error' });
    return c.json({ error: 'unsupported_records', message: 'Atomic identity rotation failed' }, 422);
  }
});

flightDeckPgRouter.put('/workspaces/:workspaceId/me/autopilot-agents', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');
  const body = await readJsonBody(c) as Record<string, unknown> | null;
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const expectedRowVersion = Number(body.expected_row_version);
  const sourceAgents = body.autopilot_agents;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!Number.isInteger(expectedRowVersion) || expectedRowVersion < 0) {
    fields.push({ path: 'expected_row_version', code: 'invalid', message: 'expected_row_version must be a non-negative integer' });
  }
  if (!Array.isArray(sourceAgents) || sourceAgents.length > 50) {
    fields.push({ path: 'autopilot_agents', code: 'invalid', message: 'autopilot_agents must be an array with at most 50 entries' });
  }
  const autopilotAgents: Array<{ agent_npub: string; url: string }> = [];
  const seen = new Set<string>();
  if (Array.isArray(sourceAgents)) {
    for (const [index, value] of sourceAgents.entries()) {
      const entry = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
      const agentNpub = String(entry.agent_npub || '').trim();
      const rawUrl = String(entry.url || '').trim();
      let validUrl = false;
      try {
        const parsed = new URL(rawUrl);
        validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {}
      if (!agentNpub) fields.push({ path: `autopilot_agents.${index}.agent_npub`, code: 'required', message: 'agent_npub is required' });
      if (!validUrl) fields.push({ path: `autopilot_agents.${index}.url`, code: 'invalid', message: 'url must be an http(s) URL' });
      if (agentNpub && seen.has(agentNpub)) fields.push({ path: `autopilot_agents.${index}.agent_npub`, code: 'duplicate', message: 'agent_npub entries must be unique' });
      if (agentNpub) seen.add(agentNpub);
      if (agentNpub && validUrl) autopilotAgents.push({ agent_npub: agentNpub, url: rawUrl });
    }
  }
  if (fields.length) return validationError(c, identity, fields);

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const settings = await updateFlightDeckPgPersonalAgentSettings({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      autopilotAgents,
      expectedRowVersion,
    }, sql);
    if (!settings) return null;
    const outbox = await createFlightDeckPgPersonalAgentSettingsOutboxEvent({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      rowVersion: settings.row_version,
    }, sql);
    return { settings, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Personal agent settings row_version is stale', identity);
  return c.json({
    identity,
    settings: {
      autopilot_agents: payload.settings.autopilot_agents,
      row_version: payload.settings.row_version,
      updated_at: payload.settings.updated_at,
    },
    outbox: payload.outbox,
  });
});

async function updateFlightDeckPgMemberProfile(c: Context, selfService: boolean) {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : '';
  if (!displayName) return validationError(c, identity, [{ path: 'display_name', code: 'required', message: 'display_name must be a non-empty string' }]);
  if (displayName.length > 120) return validationError(c, identity, [{ path: 'display_name', code: 'too_long', message: 'display_name must be at most 120 characters' }]);

  const targetActorId = selfService ? context.actor.id : c.req.param('actorId');
  if (!selfService && targetActorId !== context.actor.id) {
    const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
    if (manageError) return manageError;
  }

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const [target] = await sql<Array<FlightDeckPgActor & { membership_role: FlightDeckPgWorkspaceRole; membership_created_at: Date }>>`
      SELECT a.id, a.npub, a.kind, a.display_name,
             m.role AS membership_role, m.created_at AS membership_created_at
      FROM flightdeck_pg_workspace_memberships m
      JOIN flightdeck_pg_actors a ON a.id = m.actor_id
      WHERE m.workspace_id = ${context.workspace.id}
        AND a.id = ${targetActorId}
      LIMIT 1
    `;
    if (!target) return null;
    const actor = await updateFlightDeckPgActorDisplayName(target.id, displayName, sql);
    if (!actor) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'actor_profile.update',
      resourceType: 'actor',
      resourceId: actor.id,
      metadata: { display_name: displayName, self_service: actor.id === context.actor.id },
    }, sql);
    const outbox = await createFlightDeckPgActorProfileOutboxEvent({
      workspaceId: context.workspace.id,
      changedActorId: actor.id,
      actorId: context.actor.id,
      actorNpub: actor.npub,
      displayName,
    }, sql);
    return { actor, target, auditId, outbox };
  });
  if (!payload) return jsonError(c, 404, 'workspace_member_not_found', 'Workspace member not found', identity);
  return c.json({
    identity,
    actor: serializeFlightDeckPgActor(payload.actor),
    membership: {
      workspace_id: context.workspace.id,
      actor_id: payload.actor.id,
      role: payload.target.membership_role,
      joined_at: payload.target.membership_created_at,
    },
    audit: { event_id: payload.auditId, operation: 'actor_profile.update', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
}

flightDeckPgRouter.patch('/workspaces/:workspaceId/me', async (c) => updateFlightDeckPgMemberProfile(c, true));

flightDeckPgRouter.patch('/workspaces/:workspaceId/members/:actorId/profile', async (c) => updateFlightDeckPgMemberProfile(c, false));

flightDeckPgRouter.post('/workspaces/:workspaceId/storage/prepare', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c) as PrepareStorageInput | null;
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (e1State && !e1StorageObjectAllowed(body as unknown as Record<string, unknown>)) {
    return c.json({
      error: 'encrypted workspaces require private storage objects with file_name=nstack-e1.bin, content_type=application/octet-stream, and empty metadata',
      code: 'plaintext_write_rejected',
      status: 422,
      identity,
    }, 422);
  }
  const syncStorageState = await resolveSyncEncState(context.workspace.id);
  if (syncStorageState) {
    try {
      rejectSyncPlaintextFields(body as unknown as Record<string, unknown>, ['file_name', 'content_type', 'size_bytes', 'is_public', 'metadata', 'owner_npub']);
      const meta = (body as { metadata?: unknown }).metadata;
      const emptyMeta = meta === undefined || meta === null || (typeof meta === 'object' && !Array.isArray(meta) && Object.keys(meta as object).length === 0);
      if (body.file_name !== SYNC_ENC_STORAGE_FILE_NAME || body.content_type !== SYNC_ENC_STORAGE_CONTENT_TYPE || body.is_public === true || !emptyMeta) {
        throw new SyncEncError(422, 'plaintext_write_rejected', `encrypted workspaces require private storage objects with file_name=${SYNC_ENC_STORAGE_FILE_NAME}, content_type=${SYNC_ENC_STORAGE_CONTENT_TYPE} and empty metadata`);
      }
      if (syncStorageState.rotation_required) {
        throw new SyncEncError(409, 'encryption_rotation_required', 'a member was removed; rotate the workspace key before writing', { current_epoch: syncStorageState.epoch });
      }
    } catch (error) {
      const mapped = syncEncJsonError(c, error, identity);
      if (mapped) return mapped;
      throw error;
    }
  }
  if (!body?.content_type) return validationError(c, identity, [{ path: 'content_type', code: 'required', message: 'content_type required' }]);
  const metadata = optionalObject(body.metadata);
  if (metadata === null) return validationError(c, identity, [{ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' }]);
  const storagePurpose = String(metadata?.purpose || '').trim();
  const isWorkspaceProfileAvatar = storagePurpose === 'workspace-profile/avatar'
    && String(body.content_type || '').trim().toLowerCase().startsWith('image/');
  if (body.is_public === true && !isWorkspaceProfileAvatar) {
    return validationError(c, identity, [{
      path: 'is_public',
      code: 'invalid',
      message: 'public PG storage prepares are only allowed for workspace profile avatar images',
    }]);
  }

  try {
    const row = await prepareStorageObjectForAuthorizedOwner({
      ...body,
      owner_npub: context.workspace.workspace_owner_npub,
      owner_group_id: null,
      access_group_ids: [],
      is_public: body.is_public === true && isWorkspaceProfileAvatar,
    }, auth.userNpub, { workspaceId: context.workspace.id });
    const origin = getEffectiveRequestUrl(c.req.raw).origin;
    const uploadUrl = await getStorageUploadUrl(row.id);
    const downloadUrl = await getStorageDownloadUrl(row.id);
    return c.json({
      identity,
      object_id: row.id,
      owner_npub: row.owner_npub,
      owner_group_id: row.owner_group_id,
      access_group_ids: row.access_group_ids,
      is_public: row.is_public,
      file_name: row.file_name,
      content_type: row.content_type,
      size_bytes: row.size_bytes,
      upload_url: uploadUrl || `${origin}/api/v4/storage/${row.id}`,
      complete_url: `${origin}/api/v4/storage/${row.id}/complete`,
      content_url: `${origin}/api/v4/storage/${row.id}/content`,
      download_url: downloadUrl || `${origin}/api/v4/storage/${row.id}/content`,
      completed_at: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
    }, 201);
  } catch (error) {
    return jsonError(c, 500, 'storage_prepare_failed', error instanceof Error ? error.message : 'Failed to prepare PG storage object', identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/apps/:appNpub/db/:collection/rows', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const appNpub = String(c.req.param('appNpub') || '').trim();
  const collection = String(c.req.param('collection') || '').trim();

  try {
    const rows = await listWorkspaceAppRows(
      context.workspace.workspace_owner_npub,
      appNpub,
      collection,
      auth.userNpub,
      {
        limit: parseWorkspaceAppRowLimit(c.req.query('limit')),
        offset: parseWorkspaceAppRowLimit(c.req.query('offset')),
        owner_npub: c.req.query('owner_npub'),
        visibility: c.req.query('visibility') as WorkspaceAppRowVisibility | undefined,
        group_id: c.req.query('group_id'),
      },
      flightDeckPgAppRowAccess(context),
    );
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      workspace_owner_npub: context.workspace.workspace_owner_npub,
      app_npub: appNpub,
      collection,
      rows,
    });
  } catch (error) {
    return flightDeckPgAppRowError(c, error, identity);
  }
});

flightDeckPgRouter.post('/workspaces/:workspaceId/apps/:appNpub/db/:collection/rows', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const appNpub = String(c.req.param('appNpub') || '').trim();
  const collection = String(c.req.param('collection') || '').trim();
  const body = await readJsonBody(c) as CreateWorkspaceAppRowInput | null;
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  try {
    const row = await createWorkspaceAppRow(
      context.workspace.workspace_owner_npub,
      appNpub,
      collection,
      body,
      auth.userNpub,
      flightDeckPgAppRowAccess(context),
    );
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      workspace_owner_npub: context.workspace.workspace_owner_npub,
      app_npub: appNpub,
      collection,
      row,
    }, 201);
  } catch (error) {
    return flightDeckPgAppRowError(c, error, identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/apps/:appNpub/db/:collection/rows/:rowId', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const appNpub = String(c.req.param('appNpub') || '').trim();
  const collection = String(c.req.param('collection') || '').trim();
  const rowId = String(c.req.param('rowId') || '').trim();

  try {
    const row = await getWorkspaceAppRow(
      context.workspace.workspace_owner_npub,
      appNpub,
      collection,
      rowId,
      auth.userNpub,
      flightDeckPgAppRowAccess(context),
    );
    if (!row) return jsonError(c, 404, 'row_not_found', 'row not found', identity);
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      workspace_owner_npub: context.workspace.workspace_owner_npub,
      app_npub: appNpub,
      collection,
      row,
    });
  } catch (error) {
    return flightDeckPgAppRowError(c, error, identity);
  }
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/apps/:appNpub/db/:collection/rows/:rowId', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const appNpub = String(c.req.param('appNpub') || '').trim();
  const collection = String(c.req.param('collection') || '').trim();
  const rowId = String(c.req.param('rowId') || '').trim();
  const body = await readJsonBody(c) as UpdateWorkspaceAppRowInput | null;
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  try {
    const row = await updateWorkspaceAppRow(
      context.workspace.workspace_owner_npub,
      appNpub,
      collection,
      rowId,
      body,
      auth.userNpub,
      flightDeckPgAppRowAccess(context),
    );
    if (!row) return jsonError(c, 404, 'row_not_found', 'row not found', identity);
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      workspace_owner_npub: context.workspace.workspace_owner_npub,
      app_npub: appNpub,
      collection,
      row,
    });
  } catch (error) {
    return flightDeckPgAppRowError(c, error, identity);
  }
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/apps/:appNpub/db/:collection/rows/:rowId', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const appNpub = String(c.req.param('appNpub') || '').trim();
  const collection = String(c.req.param('collection') || '').trim();
  const rowId = String(c.req.param('rowId') || '').trim();

  try {
    const deleted = await deleteWorkspaceAppRow(
      context.workspace.workspace_owner_npub,
      appNpub,
      collection,
      rowId,
      auth.userNpub,
      flightDeckPgAppRowAccess(context),
    );
    if (!deleted) return jsonError(c, 404, 'row_not_found', 'row not found', identity);
    return c.json({
      identity,
      workspace_id: context.workspace.id,
      workspace_owner_npub: context.workspace.workspace_owner_npub,
      app_npub: appNpub,
      collection,
      row_id: rowId,
      deleted: true,
    });
  } catch (error) {
    return flightDeckPgAppRowError(c, error, identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/drive/tree', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const scopeId = String(c.req.query('scope_id') || '').trim() || null;
  const channelId = String(c.req.query('channel_id') || '').trim() || null;
  const parentFolderIdSpecified = c.req.query('parent_folder_id') !== undefined;
  const parentFolderId = parentFolderIdSpecified
    ? String(c.req.query('parent_folder_id') || '').trim() || null
    : null;
  const cursorRaw = c.req.query('cursor') || null;
  const cursor = decodeFlightDeckPgDriveTreeCursor(cursorRaw);
  const fields: { path: string; code: string; message: string }[] = [];
  if (scopeId && !isUuid(scopeId)) fields.push({ path: 'scope_id', code: 'invalid', message: 'scope_id must be a UUID when provided' });
  if (channelId && !isUuid(channelId)) fields.push({ path: 'channel_id', code: 'invalid', message: 'channel_id must be a UUID when provided' });
  if (parentFolderId && !isUuid(parentFolderId)) fields.push({ path: 'parent_folder_id', code: 'invalid', message: 'parent_folder_id must be a UUID or empty root marker when provided' });
  if (!cursor) fields.push({ path: 'cursor', code: 'invalid', message: 'cursor must be an opaque Drive tree cursor returned by this endpoint' });
  if (fields.length) return validationError(c, identity, fields);

  if (channelId) {
    const access = await authorizeFlightDeckPgStorageRead({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'file',
      channelId,
    });
    if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.read or channel.read');
  }

  if (parentFolderId) {
    const parentFolder = await resolveFlightDeckPgFileFolder(context.workspace.id, parentFolderId);
    if (!parentFolder) return jsonError(c, 404, 'folder_not_found', 'Drive parent folder not found', identity);
    if ((scopeId && parentFolder.scope_id !== scopeId) || (channelId && parentFolder.channel_id !== channelId)) {
      return jsonError(c, 400, 'folder_scope_mismatch', 'Parent folder must match supplied scope_id and channel_id filters', identity);
    }
    const access = await authorizeFlightDeckPgStorageRead({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'file',
      channelId: parentFolder.channel_id,
    });
    if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.read or channel.read');
  }

  const items = await listFlightDeckPgDriveTree({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    scopeId,
    channelId,
    parentFolderId,
    parentFolderIdSpecified,
    afterSortKey: cursor.sortKey || null,
    limit: parseLimit(c),
  });

  return c.json({
    identity,
    items: items.map((item) => ({
      type: item.type,
      id: item.id,
      workspace_id: item.workspace_id,
      scope_id: item.scope_id,
      channel_id: item.channel_id,
      parent_folder_id: item.parent_folder_id,
      name: item.name,
      row_version: item.row_version,
      current_version_id: item.current_version_id,
      storage_object_id: item.storage_object_id,
      updated_at: item.updated_at,
      refetch: flightDeckPgDriveRefetchRoute(context.workspace.id, item.type, item.id),
    })),
    next_cursor: items.length > 0 ? encodeFlightDeckPgDriveTreeCursor(items.at(-1)!.sort_key) : null,
    cursor_semantics: {
      version: 1,
      order: 'Drive active file/folder items by stable type:id sort key',
      since: 'returns visible Drive tree items with sort key greater than the decoded cursor sortKey',
    },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/drive/delta', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const scopeId = String(c.req.query('scope_id') || '').trim() || null;
  const channelId = String(c.req.query('channel_id') || '').trim() || null;
  const cursorRaw = c.req.query('cursor') || c.req.query('since') || null;
  const cursor = decodeFlightDeckPgEventCursor(cursorRaw);
  const fields: { path: string; code: string; message: string }[] = [];
  if (scopeId && !isUuid(scopeId)) fields.push({ path: 'scope_id', code: 'invalid', message: 'scope_id must be a UUID when provided' });
  if (channelId && !isUuid(channelId)) fields.push({ path: 'channel_id', code: 'invalid', message: 'channel_id must be a UUID when provided' });
  if (!cursor) {
    fields.push({
      path: c.req.query('cursor') ? 'cursor' : 'since',
      code: 'invalid',
      message: 'cursor must be an opaque Flight Deck PG event cursor returned by this endpoint',
    });
  }
  if (fields.length) return validationError(c, identity, fields);

  if (channelId) {
    const access = await authorizeFlightDeckPgStorageRead({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'file',
      channelId,
    });
    if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.read or channel.read');
  }

  const events = await listVisibleFlightDeckPgDriveEvents({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    afterRowVersion: cursor.rowVersion,
    limit: parseLimit(c),
    scopeId,
    channelId,
  });
  const serializedEvents = events.map(serializeFlightDeckPgEvent);

  return c.json({
    identity,
    changes: serializedEvents.map((event) => {
      const type = event.entity_type === 'file_folder' ? 'folder' : 'file';
      return {
        type,
        id: event.entity_id,
        operation: event.operation,
        row_version: event.entity_row_version,
        event_row_version: event.row_version,
        cursor: event.cursor,
        scope_id: event.scope_id,
        channel_id: event.channel_id,
        timestamp: event.timestamp,
        tombstone: event.operation === 'deleted' ? event.payload?.tombstone ?? null : null,
        refetch: event.refetch.route || (event.entity_id ? flightDeckPgDriveRefetchRoute(context.workspace.id, type, event.entity_id) : null),
      };
    }),
    next_cursor: serializedEvents.at(-1)?.cursor ?? (cursor.rowVersion > 0 ? encodeFlightDeckPgEventCursor(cursor.rowVersion) : null),
    has_more: events.length >= parseLimit(c),
    cursor_semantics: {
      version: 1,
      order: 'flightdeck_pg_outbox_events.row_version ASC, created_at ASC, id ASC',
      since: 'returns visible file and folder events with row_version greater than the decoded cursor rowVersion',
    },
  });
});

function recordSyncErrorResponse(c: Context, error: unknown, protocol: 1 | 2) {
  if (!(error instanceof RecordSyncError)) throw error;
  const discard = ['reset_required', 'history_pruned', 'client_expired', 'client_not_registered'].includes(error.code);
  const repairable = [...(discard ? [error.code] : []), 'page_token_invalid', 'auxiliary_cursor_invalid'].includes(error.code);
  const adoption = error.code.startsWith('adoption_') || error.code === 'client_already_checkpointed';
  return c.json({ error: error.code, protocol_version: protocol,
    ...(discard ? { reset: { discard_authoritative: false, preserve_pending: true, preserve_downloaded: true } } : {}),
    ...(repairable ? { recovery: { reason_code: error.code, strategy: 'repair_manifest', full_snapshot_required: false,
      manifest_route: '/api/v4/flightdeck-pg/workspaces/{workspaceId}/record-sync/repair-manifest' } } : {}),
    ...(adoption ? { recovery: { reason_code:error.code, strategy:'restart_cache_adoption', full_snapshot_required:false,
      preserve_pending:true,preserve_downloaded:true,
      adoption_route:'/api/v4/flightdeck-pg/workspaces/{workspaceId}/record-sync/clients/{clientId}/adoption' } } : {}) }, error.status);
}

function priorityFiltersFromRequest(c: Context) {
  const url=new URL(c.req.url);
  return normalizePriorityFilters({families:url.searchParams.getAll('family'),scopeId:c.req.query('scope_id'),channelId:c.req.query('channel_id'),
    threadId:c.req.query('thread_id'),taskId:c.req.query('task_id'),documentId:c.req.query('document_id')});
}

flightDeckPgRouter.get('/workspaces/:workspaceId/record-sync/priority',async c=>{
  const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub);if('response' in result)return result.response;
  try{return c.json(await readPriorityRecords({workspaceId:result.context.workspace.id,actorId:result.context.actor.id,
    appNpub:result.context.workspace.app_npub,cursor:c.req.query('cursor'),limit:c.req.query('limit')===undefined?undefined:Number(c.req.query('limit')),
    largeRecords:c.req.query('large_records'),filters:priorityFiltersFromRequest(c)}));}
  catch(error){return recordSyncErrorResponse(c,error,1);}
});

flightDeckPgRouter.get('/workspaces/:workspaceId/record-sync/priority/pages/:cursor/large-records/:manifestId/chunks/:index',async c=>{
  const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub);if('response' in result)return result.response;
  try{const raw=c.req.param('index');if(!/^(0|[1-9][0-9]*)$/.test(raw))throw new RecordSyncError(400,'invalid_chunk');
    const bytes=await readPriorityLargeRecordChunk({workspaceId:result.context.workspace.id,actorId:result.context.actor.id,
      appNpub:result.context.workspace.app_npub,cursor:c.req.param('cursor'),manifestId:c.req.param('manifestId'),index:Number(raw)});
    return new Response(bytes as BodyInit,{headers:{'content-type':'application/octet-stream','cache-control':'no-store'}});}
  catch(error){return recordSyncErrorResponse(c,error,1);}
});

flightDeckPgRouter.get('/workspaces/:workspaceId/record-sync/repair-manifest',async c=>{
  const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub);if('response' in result)return result.response;
  try{return c.json(await readRepairManifest({workspaceId:result.context.workspace.id,actorId:result.context.actor.id,
    appNpub:result.context.workspace.app_npub,cursor:c.req.query('cursor'),limit:c.req.query('limit')===undefined?undefined:Number(c.req.query('limit')),filters:priorityFiltersFromRequest(c)}));}
  catch(error){return recordSyncErrorResponse(c,error,1);}
});

flightDeckPgRouter.get('/workspaces/:workspaceId/record-sync/context',async c=>{
  const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub);if('response' in result)return result.response;
  const resourceType=c.req.query('resource_type');
  if(!['channel','thread','task','document'].includes(resourceType??''))return c.json({error:'invalid_context',protocol_version:1},400);
  try{return c.json(await readContextClosure({workspaceId:result.context.workspace.id,actorId:result.context.actor.id,
    appNpub:result.context.workspace.app_npub,resourceType:resourceType as 'channel'|'thread'|'task'|'document',resourceId:c.req.query('resource_id')??''}));}
  catch(error){return recordSyncErrorResponse(c,error,1);}
});

flightDeckPgRouter.post('/workspaces/:workspaceId/record-sync/repair',async c=>{
  const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub);if('response' in result)return result.response;
  try{let body:any;try{body=await c.req.json();}catch{throw new RecordSyncError(400,'invalid_body');}
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>key!=='records'))throw new RecordSyncError(400,'invalid_body');
    // E1: repair items carry only family/id/version; anything else could be stray client text.
    if(Array.isArray(body.records)&&await isE1EncryptedWorkspace(result.context.workspace.id)
      &&body.records.some((item:any)=>!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(key=>!['family','id','version'].includes(key))))
      throw new RecordSyncError(400,'invalid_repair_request');
    return c.json(await repairRecords({workspaceId:result.context.workspace.id,actorId:result.context.actor.id,
      appNpub:result.context.workspace.app_npub,records:body.records}));}
  catch(error){return recordSyncErrorResponse(c,error,1);}
});

flightDeckPgRouter.get('/workspaces/:workspaceId/record-sync', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const version = c.req.query('protocol_version');
  if (version !== '1' && version !== '2') return c.json({ error: 'unsupported_protocol_version' }, 400);
  try {
    const input = { workspaceId: result.context.workspace.id, actorId: result.context.actor.id,
      extension:c.req.query('extension'), largeRecords:c.req.query('large_records'), cursor: c.req.query('cursor'), limit: c.req.query('limit') === undefined ? undefined : Number(c.req.query('limit')) };
    const page = version === '2'
      ? await readFlightDeckRecordPage({ ...input, protocolVersion: 2, clientId: c.req.query('client_id')! })
      : await readFlightDeckRecordPage(input);
    traceFlightDeckRecordPage({ requestUrl: getEffectiveRequestUrl(c.req.raw).toString(),
      signerNpub: auth.signerNpub, actorNpub: auth.userNpub, actorId: result.context.actor.id,
      workspaceId: result.context.workspace.id, page });
    return c.json(page);
  } catch (error) { return recordSyncErrorResponse(c, error, version === '2' ? 2 : 1); }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/record-sync/clients/:clientId/pages/:cursor/large-records/:manifestId/chunks/:index', async c => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  if (c.req.query('protocol_version') !== '2') return c.json({error:'unsupported_protocol_version'},400);
  try {
    const raw=c.req.param('index');
    if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new RecordSyncError(400,'invalid_chunk');
    const bytes=await readLargeRecordChunk({workspaceId:result.context.workspace.id,actorId:result.context.actor.id,
      clientId:c.req.param('clientId'),cursor:c.req.param('cursor'),manifestId:c.req.param('manifestId'),index:Number(raw)});
    return new Response(bytes as BodyInit,{headers:{'content-type':'application/octet-stream','cache-control':'no-store'}});
  } catch(error) { return recordSyncErrorResponse(c,error,2); }
});

flightDeckPgRouter.post('/workspaces/:workspaceId/record-sync/clients/:clientId/adoption',async c=>{
  const auth=await requireNip98AuthResolved(c);if(auth instanceof Response)return auth;
  const result=await requireFlightDeckPgContext(c,auth.userNpub);if('response' in result)return result.response;
  if(c.req.query('protocol_version')!=='2')return c.json({error:'unsupported_protocol_version'},400);
  try{let body:any;try{body=await c.req.json();}catch{throw new RecordSyncError(400,'invalid_body');}
    return c.json(await adoptRecordCache({workspaceId:result.context.workspace.id,actorId:result.context.actor.id,
      appNpub:result.context.workspace.app_npub,clientId:c.req.param('clientId')},body));}
  catch(error){return recordSyncErrorResponse(c,error,2);}
});

// NIP-98 signs the exact URL; POST additionally verifies the exact body hash.
for (const operation of ['register', 'read', 'ack', 'retire'] as const) {
  const path = '/workspaces/:workspaceId/record-sync/clients/:clientId' + (operation === 'ack' ? '/ack' : '');
  flightDeckPgRouter.on(operation === 'read' ? 'GET' : operation === 'retire' ? 'DELETE' : 'POST', path, async c => {
    const auth = await requireNip98AuthResolved(c);
    if (auth instanceof Response) return auth;
    const result = await requireFlightDeckPgContext(c, auth.userNpub);
    if ('response' in result) return result.response;
    if (c.req.query('protocol_version') !== '2') return c.json({ error: 'unsupported_protocol_version' }, 400);
    const input = { workspaceId: result.context.workspace.id, actorId: result.context.actor.id, clientId: c.req.param('clientId')! };
    try {
      // E1: register and retire are bodyless metadata operations; refuse any request body.
      if ((operation === 'register' || operation === 'retire') && (await c.req.text()).length
        && await isE1EncryptedWorkspace(result.context.workspace.id)) throw new RecordSyncError(400, 'invalid_body');
      if (operation === 'retire') return c.json(await retireRecordClient(input));
      if (operation === 'read') return c.json(await readRecordCheckpoint(input));
      if (operation === 'register') return c.json(await registerRecordClient(input));
      let body: any;
      try { body = await c.req.json(); } catch { throw new RecordSyncError(400, 'invalid_body'); }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['cursor','expected_revision','large_record_receipts'].includes(key))) {
        throw new RecordSyncError(400, 'invalid_body');
      }
      return c.json(await acknowledgeRecordCheckpoint({ ...input, cursor: body.cursor, expectedRevision: body.expected_revision, largeRecordReceipts:body.large_record_receipts }));
    } catch (error) { return recordSyncErrorResponse(c, error, 2); }
  });
}

flightDeckPgRouter.get('/workspaces/:workspaceId/sync', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const workspaceReadDecision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  const cursorRaw = c.req.query('cursor') || null;
  type SnapshotCursor = {
    version: 2;
    kind: 'workspace_snapshot';
    throughRowVersion: number;
    channelId: string | null;
    messageCreatedAt: string | null;
    messageId: string | null;
  };
  const decodeSnapshotCursor = (raw: string | null): SnapshotCursor | null => {
    if (!raw) return null;
    try {
      const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<SnapshotCursor>;
      if (value.version !== 2 || value.kind !== 'workspace_snapshot') return null;
      if (!Number.isInteger(value.throughRowVersion) || Number(value.throughRowVersion) < 0) return null;
      if (value.channelId !== null && (typeof value.channelId !== 'string' || !isUuid(value.channelId))) return null;
      if ((value.messageCreatedAt === null) !== (value.messageId === null)) return null;
      if (value.messageId !== null && (typeof value.messageId !== 'string' || !isUuid(value.messageId))) return null;
      if (value.messageCreatedAt !== null && typeof value.messageCreatedAt !== 'string') return null;
      return value as SnapshotCursor;
    } catch {
      return null;
    }
  };
  const encodeSnapshotCursor = (value: SnapshotCursor) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const snapshotCursor = decodeSnapshotCursor(cursorRaw);
  const cursor = snapshotCursor ? null : (cursorRaw ? decodeFlightDeckPgEventCursor(cursorRaw) : { version: 1, rowVersion: 0 });
  if (!snapshotCursor && !cursor) {
    return validationError(c, identity, [{
      path: 'query.cursor',
      code: 'invalid',
      message: 'cursor must be an opaque Flight Deck PG sync cursor returned by this endpoint',
    }]);
  }

  const requestedLimit = Number(c.req.query('limit') || 500);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 2_000)
    : 500;
  const fullSnapshot = !cursorRaw || Boolean(snapshotCursor);
  const sql = getDb();
  const events = fullSnapshot
    ? []
    : await listVisibleFlightDeckPgEvents({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      groupIds: context.groupIds,
      afterRowVersion: cursor!.rowVersion,
      limit,
      includeWorkspaceEvents: workspaceReadDecision.allowed,
    });

  const [highWater] = await sql<{ row_version: number }[]>`
    SELECT COALESCE(MAX(row_version), 0)::integer AS row_version
    FROM flightdeck_pg_outbox_events
    WHERE workspace_id = ${context.workspace.id}
  `;
  const throughRowVersion = fullSnapshot
    ? Number(snapshotCursor?.throughRowVersion ?? highWater?.row_version ?? 0)
    : Number(events.at(-1)?.row_version || cursor!.rowVersion || 0);

  const scopes = await listVisibleFlightDeckPgScopes({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    limit: 10_000,
  });
  const channels = (await Promise.all(scopes.map((scope) => listVisibleFlightDeckPgChannels({
    workspaceId: context.workspace.id,
    scopeId: scope.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    limit: 10_000,
  })))).flat();
  const visibleChannelIds = new Set(channels.map((channel) => channel.id));
  const orderedVisibleChannelIds = [...visibleChannelIds].sort();
  const snapshotChannelId = fullSnapshot
    ? (snapshotCursor?.channelId ?? orderedVisibleChannelIds[0] ?? null)
    : null;
  if (snapshotChannelId && !visibleChannelIds.has(snapshotChannelId)) {
    return validationError(c, identity, [{
      path: 'query.cursor', code: 'invalid', message: 'snapshot cursor is no longer visible to this actor',
    }]);
  }
  const targetChannelIds = fullSnapshot
    ? (snapshotChannelId ? [snapshotChannelId] : [])
    : [...new Set(events.map((event) => event.channel_id).filter((channelId): channelId is string => Boolean(channelId && visibleChannelIds.has(channelId))))];

  const loadChannelBundle = async (channelId: string) => {
    const includeChannelCollections = !fullSnapshot || !snapshotCursor?.messageId;
    const [threads, messages, baseTasks, activeDocs, archivedDocs, activeFiles, archivedFiles, fileFolders, audioNotes] = await Promise.all([
      includeChannelCollections ? listFlightDeckPgChannelThreads({ workspaceId: context.workspace.id, channelId, limit: 10_000, includeArchived: true }) : Promise.resolve([]),
      listFlightDeckPgChannelMessages({
        workspaceId: context.workspace.id,
        channelId,
        limit: fullSnapshot ? limit + 1 : 10_000,
        afterCreatedAt: fullSnapshot && snapshotCursor?.channelId === channelId ? snapshotCursor.messageCreatedAt : null,
        afterId: fullSnapshot && snapshotCursor?.channelId === channelId ? snapshotCursor.messageId : null,
      }),
      includeChannelCollections ? listFlightDeckPgChannelTasks({ workspaceId: context.workspace.id, channelId, limit: 10_000 }) : Promise.resolve([]),
      includeChannelCollections ? listFlightDeckPgChannelDocs({ workspaceId: context.workspace.id, channelId, limit: 10_000 }) : Promise.resolve([]),
      includeChannelCollections ? listFlightDeckPgChannelDocs({ workspaceId: context.workspace.id, channelId, limit: 10_000, archived: true }) : Promise.resolve([]),
      includeChannelCollections ? listFlightDeckPgChannelFiles({ workspaceId: context.workspace.id, channelId, limit: 10_000 }) : Promise.resolve([]),
      includeChannelCollections ? listFlightDeckPgChannelFiles({ workspaceId: context.workspace.id, channelId, limit: 10_000, archived: true }) : Promise.resolve([]),
      includeChannelCollections ? listFlightDeckPgChannelFileFolders({ workspaceId: context.workspace.id, channelId, limit: 10_000 }) : Promise.resolve([]),
      includeChannelCollections ? listFlightDeckPgChannelAudioNotes({ workspaceId: context.workspace.id, channelId, limit: 10_000 }) : Promise.resolve([]),
    ]);
    const tasks = await withFlightDeckPgTaskAssignments(context.workspace.id, baseTasks);
    const taskComments = [];
    for (const task of tasks) taskComments.push(await listFlightDeckPgTaskComments({ workspaceId: context.workspace.id, taskId: task.id, limit: 10_000 }));
    const docComments = [];
    for (const doc of [...activeDocs, ...archivedDocs]) docComments.push(await listFlightDeckPgDocComments({ workspaceId: context.workspace.id, docId: doc.id, limit: 10_000 }));
    const pageMessages = fullSnapshot ? messages.slice(0, limit) : messages;
    return {
      channel_id: channelId,
      threads: includeChannelCollections ? threads.map(serializeFlightDeckPgThread) : [],
      messages: pageMessages.map(serializeFlightDeckPgMessage),
      tasks: includeChannelCollections ? tasks.map(serializeFlightDeckPgTask) : [],
      task_comments: includeChannelCollections ? taskComments.flat().map(serializeFlightDeckPgTaskComment) : [],
      docs: includeChannelCollections ? [...activeDocs, ...archivedDocs].map((doc) => serializeFlightDeckPgDoc(doc)) : [],
      doc_comments: includeChannelCollections ? docComments.flat().map(serializeFlightDeckPgDocComment) : [],
      files: includeChannelCollections ? [...activeFiles, ...archivedFiles].map((file) => serializeFlightDeckPgFile(file)) : [],
      file_folders: includeChannelCollections ? fileFolders.map(serializeFlightDeckPgFileFolder) : [],
      audio_notes: includeChannelCollections ? audioNotes.map((note) => serializeFlightDeckPgAudioNote(note)) : [],
      _message_has_more: fullSnapshot && messages.length > limit,
    };
  };
  const channelBundles = [];
  for (const channelId of targetChannelIds) channelBundles.push(await loadChannelBundle(channelId));

  const snapshotBundle = channelBundles[0];
  const snapshotMessages = snapshotBundle?.messages || [];
  const snapshotMessageHasMore = snapshotBundle?._message_has_more === true;
  const currentChannelIndex = snapshotChannelId ? orderedVisibleChannelIds.indexOf(snapshotChannelId) : -1;
  const nextSnapshotChannelId = currentChannelIndex >= 0 ? (orderedVisibleChannelIds[currentChannelIndex + 1] ?? null) : null;
  const snapshotHasMore = fullSnapshot && (snapshotMessageHasMore || Boolean(nextSnapshotChannelId));
  const nextSnapshotCursor = snapshotHasMore ? encodeSnapshotCursor({
    version: 2,
    kind: 'workspace_snapshot',
    throughRowVersion,
    channelId: snapshotMessageHasMore ? snapshotChannelId : nextSnapshotChannelId,
    messageCreatedAt: snapshotMessageHasMore ? String(snapshotMessages.at(-1)?.created_at || '') : null,
    messageId: snapshotMessageHasMore ? String(snapshotMessages.at(-1)?.id || '') : null,
  }) : null;
  for (const bundle of channelBundles) delete (bundle as Record<string, unknown>)._message_has_more;

  const changedEntityTypes = new Set(events.map((event) => event.entity_type));
  const refreshDirectory = workspaceReadDecision.allowed && (fullSnapshot || [...changedEntityTypes].some((type) => (
    ['actor', 'workspace_member', 'workspace_member_profile', 'group'].includes(type)
  )));
  const refreshDailyNotes = fullSnapshot || changedEntityTypes.has('daily_note');
  const refreshPersonalWapps = fullSnapshot || changedEntityTypes.has('personal_wapp');
  const refreshAutopilotRecords = workspaceReadDecision.allowed && (fullSnapshot
    || changedEntityTypes.has('autopilot_connection') || changedEntityTypes.has('workspace_agent'));
  const manageDecision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.manage',
    resource: { type: 'workspace' },
  });
  const [members, groups, dailyNotes, personalWapps, autopilotConnections, workspaceAgents] = await Promise.all([
    refreshDirectory ? listFlightDeckPgWorkspaceMembers(context.workspace.id) : Promise.resolve([]),
    refreshDirectory && manageDecision.allowed ? listFlightDeckPgGroups(context.workspace.id) : Promise.resolve([]),
    refreshDailyNotes
      ? listFlightDeckPgDailyNotes({ workspaceId: context.workspace.id, actorId: context.actor.id, limit: 10_000 })
      : Promise.resolve([]),
    refreshPersonalWapps
      ? listFlightDeckPgPersonalWapps({ workspaceId: context.workspace.id, actorId: context.actor.id, limit: 10_000 })
      : Promise.resolve([]),
    refreshAutopilotRecords ? listAutopilotConnections(context.workspace.id) : Promise.resolve([]),
    refreshAutopilotRecords ? listWorkspaceAgents(context.workspace.id) : Promise.resolve([]),
  ]);

  return c.json({
    identity,
    mode: fullSnapshot ? 'snapshot' : 'delta',
    from_cursor: cursorRaw,
    through_cursor: encodeFlightDeckPgEventCursor(throughRowVersion),
    next_cursor: nextSnapshotCursor || encodeFlightDeckPgEventCursor(throughRowVersion),
    has_more: fullSnapshot ? snapshotHasMore : events.length >= limit,
    full_snapshot: fullSnapshot,
    snapshot_complete: fullSnapshot ? !snapshotHasMore : undefined,
    changed_event_count: events.length,
    refreshed: {
      directory: refreshDirectory,
      daily_notes: refreshDailyNotes,
      personal_wapps: refreshPersonalWapps,
      autopilot_records: refreshAutopilotRecords,
    },
    scopes: scopes.map(serializeFlightDeckPgScope),
    channels: channels.map(serializeFlightDeckPgChannel),
    channel_bundles: channelBundles,
    members: members.map((member) => ({
      actor: serializeFlightDeckPgActor(member.actor),
      ...(manageDecision.allowed ? { membership: serializeFlightDeckPgWorkspaceMembership(member.membership) } : {}),
    })),
    groups: groups.map(serializeFlightDeckPgGroup),
    daily_notes: dailyNotes.map(serializeFlightDeckPgDailyNote),
    personal_wapps: personalWapps.map(serializeFlightDeckPgPersonalWapp),
    autopilot_connections: autopilotConnections.map(serializeAutopilotConnection),
    workspace_agents: workspaceAgents.map(serializeWorkspaceAgent),
    tombstones: events
      .filter((event) => event.operation === 'deleted')
      .map((event) => ({
        entity_type: event.entity_type,
        entity_id: event.entity_id,
        scope_id: event.scope_id,
        channel_id: event.channel_id,
        row_version: event.row_version,
      })),
  });
});

const FLIGHT_DECK_PG_EVENT_AUDIENCE_MAX = 32;

function parseFlightDeckPgEventAudienceNpubs(c: Context): string[] {
  const values = new URL(c.req.url).searchParams.getAll('audience_npub')
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  return [...new Set(values)].sort();
}

async function resolveFlightDeckPgEventAudience(input: {
  workspaceId: string;
  managerActorId: string;
  requestedNpubs: string[];
}) {
  if (input.requestedNpubs.length === 0) return { audience: [], rejectedNpubs: [] };
  const authorized = await listFlightDeckPgEventSubscriptionAgents({
    workspaceId: input.workspaceId,
    managerActorId: input.managerActorId,
  });
  const authorizedNpubs = new Set(authorized.map((agent) => agent.npub));
  const audience = [];
  const rejectedNpubs: string[] = [];
  for (const npub of input.requestedNpubs) {
    if (!authorizedNpubs.has(npub)) {
      rejectedNpubs.push(npub);
      continue;
    }
    const member = await resolveFlightDeckPgRequestContext({ workspaceId: input.workspaceId, actorNpub: npub });
    if (!member.workspace || !member.actor || !member.membership) {
      rejectedNpubs.push(npub);
      continue;
    }
    const workspaceReadDecision = await authorizeFlightDeckPgOperation({
      actorNpub: npub,
      appNpub: member.workspace.app_npub,
      workspaceId: member.workspace.id,
      permission: 'workspace.read',
      resource: { type: 'workspace' },
    });
    audience.push({
      actorId: member.actor.id,
      npub,
      groupIds: member.groupIds,
      includeWorkspaceEvents: workspaceReadDecision.allowed,
    });
  }
  return { audience, rejectedNpubs };
}

flightDeckPgRouter.get('/workspaces/:workspaceId/event-subscription-agents', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'event_subscription.manage', resource: { type: 'workspace' } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'event_subscription.manage');
  const agents = await listFlightDeckPgEventSubscriptionAgents({ workspaceId: context.workspace.id, managerActorId: context.actor.id });
  const audienceNpubs = agents.map((agent) => agent.npub);
  return c.json({ identity, manager_npub: auth.userNpub, agent_npubs: audienceNpubs, audience_npubs: audienceNpubs, rejected_audience: [] });
});

flightDeckPgRouter.put('/workspaces/:workspaceId/event-subscription-agents', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'event_subscription.manage', resource: { type: 'workspace' } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'event_subscription.manage');
  const body = await readJsonBody(c);
  const rawAudience = body && (Array.isArray(body.audience_npubs) ? body.audience_npubs : body.agent_npubs);
  if (!body || !Array.isArray(rawAudience)) return validationError(c, identity, [{ path: 'agent_npubs', code: 'required', message: 'agent_npubs or audience_npubs must be an array' }]);
  const rawNpubs = rawAudience.map((value: unknown) => String(value || '').trim());
  const agentNpubs = [...new Set(rawNpubs)].sort();
  if (rawNpubs.some((npub: string) => !npub) || agentNpubs.length !== rawNpubs.length || agentNpubs.length > FLIGHT_DECK_PG_EVENT_AUDIENCE_MAX) {
    return validationError(c, identity, [{ path: 'agent_npubs', code: 'invalid', message: `agent_npubs must contain at most ${FLIGHT_DECK_PG_EVENT_AUDIENCE_MAX} distinct non-empty npubs` }]);
  }
  try {
    // Idempotent reconciliation: this manager's existing registrations in this workspace (unchanged or a subset) are
    // kept without new consent, so old Autopilots reconnect unharmed. Any ADDITION needs explicit consent in this
    // payload-signed request. Notification-only agents are always rejected. There is no switch to disable this.
    const reconciliation = await replaceFlightDeckPgEventSubscriptionAgents({
      workspaceId: context.workspace.id, managerActorId: context.actor.id, authorizedByActorId: context.actor.id, agentNpubs,
      allowNewRegistrations: body.legacy_broad_feed_consent === true,
    });
    const audienceNpubs = reconciliation.audience.map((member) => member.npub);
    return c.json({
      identity,
      manager_npub: auth.userNpub,
      agent_npubs: audienceNpubs,
      audience_npubs: audienceNpubs,
      rejected_audience: reconciliation.rejectedAudience,
    });
  } catch (error) {
    return validationError(c, identity, [{ path: 'agent_npubs', code: 'invalid', message: error instanceof Error ? error.message : 'invalid agent_npubs' }]);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/events', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const cursorRaw = c.req.query('cursor') || c.req.query('since') || null;
  const cursor = decodeFlightDeckPgEventCursor(cursorRaw);
  if (!cursor) {
    return validationError(c, identity, [{
      path: c.req.query('cursor') ? 'query.cursor' : 'query.since',
      code: 'invalid',
      message: 'cursor must be an opaque Flight Deck PG event cursor returned by this endpoint',
    }]);
  }

  const workspaceReadDecision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  const requestedNpubs = parseFlightDeckPgEventAudienceNpubs(c);
  if (requestedNpubs.length > FLIGHT_DECK_PG_EVENT_AUDIENCE_MAX) return validationError(c, identity, [{ path: 'query.audience_npub', code: 'invalid', message: `at most ${FLIGHT_DECK_PG_EVENT_AUDIENCE_MAX} audience npubs may be requested` }]);
  if (requestedNpubs.length > 0) {
    const manageDecision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'event_subscription.manage', resource: { type: 'workspace' } });
    if (!manageDecision.allowed) return authorizationError(c, manageDecision, identity, 'event_subscription.manage');
  }
  const resolvedAudience = requestedNpubs.length > 0
    ? await resolveFlightDeckPgEventAudience({ workspaceId: context.workspace.id, managerActorId: context.actor.id, requestedNpubs })
    : null;
  const limit = parseLimit(c);
  const unionPage = resolvedAudience
    ? await listVisibleFlightDeckPgEventsForAudience({ workspaceId: context.workspace.id, audience: resolvedAudience.audience, afterRowVersion: cursor.rowVersion, limit })
    : null;
  const visibleEvents = unionPage?.events ?? (await listVisibleFlightDeckPgEvents({ workspaceId: context.workspace.id, actorId: context.actor.id, groupIds: context.groupIds, afterRowVersion: cursor.rowVersion, limit, includeWorkspaceEvents: workspaceReadDecision.allowed }))
    .map((event) => ({ event, visibleToAgentNpubs: [] }));
  const serializedEvents = visibleEvents.map(({ event, visibleToAgentNpubs }) => ({
    ...serializeFlightDeckPgEvent(event),
    ...(resolvedAudience ? {
      visible_to_agent_npubs: visibleToAgentNpubs,
      visible_to_audience_npubs: visibleToAgentNpubs,
    } : {}),
  }));

  return c.json({
    identity,
    events: serializedEvents,
    ...(resolvedAudience ? {
      subscription_audience_npubs: resolvedAudience.audience.map((member) => member.npub),
      rejected_audience_npubs: resolvedAudience.rejectedNpubs,
    } : {}),
    next_cursor: unionPage ? encodeFlightDeckPgEventCursor(unionPage.throughRowVersion) : (serializedEvents.at(-1)?.cursor ?? (cursor.rowVersion > 0 ? encodeFlightDeckPgEventCursor(cursor.rowVersion) : null)),
    ...(unionPage ? { through_cursor: encodeFlightDeckPgEventCursor(unionPage.throughRowVersion) } : {}),
    cursor_semantics: {
      version: 1,
      order: 'flightdeck_pg_outbox_events.row_version ASC, created_at ASC, id ASC',
      since: 'returns only visible events with row_version greater than the decoded cursor row_version',
    },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/invocations', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const roleRaw = String(c.req.query('role') || 'visible').trim();
  const role = roleRaw === 'recipient' || roleRaw === 'created_by' || roleRaw === 'all_visible' ? roleRaw : 'visible';
  const statusRaw = String(c.req.query('status') || '').trim();
  const status = statusRaw ? statusRaw as FlightDeckPgInvocationStatus : null;
  const targetTypeRaw = String(c.req.query('target_type') || '').trim();
  const targetType = targetTypeRaw === 'doc' ? 'document' : targetTypeRaw;
  const updatedSinceRaw = String(c.req.query('updated_since') || '').trim();
  const updatedSince = updatedSinceRaw ? new Date(updatedSinceRaw) : null;
  const fields: { path: string; code: string; message: string }[] = [];
  if (statusRaw && !invocationStatuses.has(statusRaw as FlightDeckPgInvocationStatus)) {
    fields.push({ path: 'status', code: 'invalid', message: 'status must be open or closed' });
  }
  if (targetType && !invocationTargetTypes.has(targetType as FlightDeckPgInvocationTargetType)) {
    fields.push({ path: 'target_type', code: 'invalid', message: 'target_type must be document, task, or file' });
  }
  if (updatedSinceRaw && (!updatedSince || Number.isNaN(updatedSince.getTime()))) {
    fields.push({ path: 'updated_since', code: 'invalid', message: 'updated_since must be an ISO timestamp' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const invocations = await listVisibleFlightDeckPgInvocations({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
    groupIds: context.groupIds,
    role,
    status,
    invocationId: String(c.req.query('invocation_id') || '').trim() || null,
    recipientNpub: String(c.req.query('recipient_npub') || '').trim() || null,
    createdByNpub: String(c.req.query('created_by_npub') || '').trim() || null,
    targetType: targetType ? targetType as FlightDeckPgInvocationTargetType : null,
    targetId: String(c.req.query('target_id') || '').trim() || null,
    scopeId: String(c.req.query('scope_id') || '').trim() || null,
    channelId: String(c.req.query('channel_id') || '').trim() || null,
    updatedSince,
    limit: parseLimit(c),
  });

  const serialized = await Promise.all(invocations.map((invocation) => serializeFlightDeckPgInvocation(invocation)));
  return c.json({ identity, invocations: serialized, next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/invocations', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const scopeId = String(body.scope_id || '').trim();
  const channelId = String(body.channel_id || '').trim();
  const prompt = String(body.prompt || '').trim();
  const metadata = optionalObject(body.metadata);
  const trigger = String(body.trigger || metadata?.trigger || '').trim();
  const clientRequestId = String(body.client_request_id || metadata?.client_request_id || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!scopeId) fields.push({ path: 'scope_id', code: 'required', message: 'scope_id is required' });
  if (!channelId) fields.push({ path: 'channel_id', code: 'required', message: 'channel_id is required' });
  if (!prompt) fields.push({ path: 'prompt', code: 'required', message: 'prompt is required' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (trigger && trigger !== 'full_document_review_requested') fields.push({ path: 'trigger', code: 'invalid', message: 'trigger must be full_document_review_requested when provided' });
  if (trigger === 'full_document_review_requested' && !clientRequestId) fields.push({ path: 'client_request_id', code: 'required', message: 'client_request_id is required for deterministic full-document review dispatch' });
  const recipientRequests = parseInvocationRecipients(body.recipients, fields);
  const targets = parseInvocationTargets(body.targets, fields);
  if (fields.length) return validationError(c, identity, fields);

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel || channel.scope_id !== scopeId) {
    return validationError(c, identity, [{ path: 'channel_id', code: 'invalid', message: 'channel_id must belong to scope_id in this workspace' }]);
  }

  const creatorChannelDecision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId },
  });
  if (!creatorChannelDecision.allowed) return authorizationError(c, creatorChannelDecision, identity, 'channel.read');

  const normalizedTargets: FlightDeckPgInvocationTarget[] = [];
  for (const [index, target] of targets.entries()) {
    const targetContext = await resolveInvocationTargetContext(context.workspace.id, target);
    if (!targetContext) {
      return validationError(c, identity, [{ path: `targets.${index}.id`, code: 'not_found', message: 'target was not found in this workspace' }]);
    }
    if (targetContext.scopeId !== scopeId || targetContext.channelId !== channelId) {
      return validationError(c, identity, [{ path: `targets.${index}.id`, code: 'invalid_channel', message: 'target must belong to the invocation scope and channel' }]);
    }
    const permission = invocationReadPermissionForTarget(target.type);
    const creatorTargetDecision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission,
      resource: { type: 'channel', channelId },
    });
    if (!creatorTargetDecision.allowed) return authorizationError(c, creatorTargetDecision, identity, permission);
    normalizedTargets.push({ ...target, title: targetContext.title });
  }

  const recipients: FlightDeckPgInvocationRecipient[] = [];
  for (const [index, recipient] of recipientRequests.entries()) {
    const actor = recipient.actorId
      ? await getFlightDeckPgWorkspaceMembership(context.workspace.id, recipient.actorId).then(async (membership) => {
          if (!membership) return null;
          const resolved = await resolveFlightDeckPgActorByNpub(recipient.npub);
          return resolved?.id === recipient.actorId ? resolved : null;
        })
      : await resolveFlightDeckPgActorByNpub(recipient.npub);
    if (!actor) {
      return validationError(c, identity, [{ path: `recipients.${index}.npub`, code: 'not_found', message: 'recipient is not a workspace actor' }]);
    }
    const membership = await getFlightDeckPgWorkspaceMembership(context.workspace.id, actor.id);
    if (!membership) {
      return validationError(c, identity, [{ path: `recipients.${index}.npub`, code: 'not_member', message: 'recipient is not a member of this workspace' }]);
    }
    const channelDecision = await authorizeFlightDeckPgOperation({
      actorNpub: actor.npub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.read',
      resource: { type: 'channel', channelId },
    });
    if (!channelDecision.allowed) {
      return validationError(c, identity, [{ path: `recipients.${index}.npub`, code: 'permission_denied', message: 'recipient cannot read the invocation channel' }]);
    }
    for (const target of normalizedTargets) {
      const permission = invocationReadPermissionForTarget(target.type);
      const targetDecision = await authorizeFlightDeckPgOperation({
        actorNpub: actor.npub,
        appNpub: context.workspace.app_npub,
        workspaceId: context.workspace.id,
        permission,
        resource: { type: 'channel', channelId },
      });
      if (!targetDecision.allowed) {
        return validationError(c, identity, [{ path: `recipients.${index}.npub`, code: 'permission_denied', message: `recipient cannot read ${target.type} target ${target.id}` }]);
      }
    }
    recipients.push({
      type: recipient.type,
      npub: actor.npub,
      actor_id: actor.id,
      status: 'pending',
      metadata: recipient.metadata,
    });
  }

  if (trigger === 'full_document_review_requested') {
    if (normalizedTargets.length !== 1 || normalizedTargets[0]?.type !== 'document') {
      return validationError(c, identity, [{ path: 'targets', code: 'invalid', message: 'full_document_review_requested requires exactly one document target' }]);
    }
    if (recipients.length !== 1 || recipients[0]?.type !== 'agent') {
      return validationError(c, identity, [{ path: 'recipients', code: 'invalid', message: 'full_document_review_requested requires exactly one agent recipient' }]);
    }
  }

  const requestHash = createHash('sha256').update(JSON.stringify({ scope_id: scopeId, channel_id: channelId, prompt, recipients, targets: normalizedTargets, trigger })).digest('hex');
  if (clientRequestId) {
    const [existingInvocation] = await getDb()<FlightDeckPgInvocationRow[]>`
      SELECT i.*, creator.npub AS created_by_actor_npub
      FROM flightdeck_pg_invocations i
      LEFT JOIN flightdeck_pg_actors creator ON creator.id = i.created_by_actor_id
      WHERE i.workspace_id = ${context.workspace.id}
        AND i.metadata->>'client_request_id' = ${clientRequestId}
      LIMIT 1
    `;
    if (existingInvocation) {
      if (existingInvocation.metadata?.request_hash !== requestHash) {
        return jsonError(c, 409, 'client_request_conflict', 'client_request_id was already used with a different invocation request', identity);
      }
      return c.json({ identity, invocation: await serializeFlightDeckPgInvocation(existingInvocation), replayed: true }, 200);
    }
  }

  const canonicalInvocationMetadata = { ...(metadata ?? {}), ...(trigger ? { trigger } : {}), ...(clientRequestId ? { client_request_id: clientRequestId, request_hash: requestHash } : {}), author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } };
  const invocation = await createFlightDeckPgInvocation({
    workspaceId: context.workspace.id,
    scopeId,
    channelId,
    actorId: context.actor.id,
    prompt,
    recipients,
    targets: normalizedTargets,
    metadata: canonicalInvocationMetadata,
  });
  const outbox = await createFlightDeckPgInvocationOutboxEvent({
    workspaceId: context.workspace.id,
    scopeId,
    channelId,
    actorId: context.actor.id,
    invocation,
    createdByNpub: auth.userNpub,
  });

  let triggerOutbox = null;
  if (trigger === 'full_document_review_requested') {
    const document = await resolveFlightDeckPgDoc(context.workspace.id, normalizedTargets[0]!.id);
    const bodyVersion = await documentBodyVersionInfo(document?.storage_object_id);
    triggerOutbox = await createFlightDeckPgDocOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId,
      channelId,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.full_document_review_requested',
      entityType: 'doc',
      entityId: document!.id,
      operation: 'updated',
      entityRowVersion: document!.row_version,
      payload: { trigger, invocation_id: invocation.id, client_request_id: clientRequestId, document_id: document!.id, doc_id: document!.id, workspace_id: context.workspace.id, scope_id: scopeId, channel_id: channelId, document_row_version: document!.row_version, body_version: bodyVersion, current_body_hash: bodyVersion.sha256_hex, agent: recipients[0], prompt, author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
    });
  }

  return c.json({ identity, invocation: await serializeFlightDeckPgInvocation(invocation), outbox, trigger_outbox: triggerOutbox, replayed: false }, 201);
});

async function readFlightDeckPgNotificationConfig(c: Context) {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { identity } = result;
  return c.json({
    identity,
    vapid_public_key: getFlightDeckPgVapidPublicKey(),
    subscription_scope: 'browser_install',
    preferences_scope: 'workspace_actor',
    categories: ['chat_thread', 'mention', 'dm', 'comment_tag', 'task_assignment'],
  });
}

flightDeckPgRouter.get('/workspaces/:workspaceId/notifications/config', readFlightDeckPgNotificationConfig);
flightDeckPgRouter.get('/workspaces/:workspaceId/notifications/settings', readFlightDeckPgNotificationConfig);

flightDeckPgRouter.get('/workspaces/:workspaceId/notifications/preferences', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const preferences = await getFlightDeckPgNotificationPreferences(context.workspace.id, context.actor.id);
  return c.json({ identity, preferences: serializeFlightDeckPgNotificationPreferences(preferences) });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/notifications/preferences', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const allowed = ['chat_threads_enabled', 'mentions_enabled', 'dms_enabled', 'comment_tags_enabled', 'task_assignments_enabled'] as const;
  const patch: Partial<Record<typeof allowed[number], boolean>> = {};
  const fields: { path: string; code: string; message: string }[] = [];
  for (const key of allowed) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') {
      fields.push({ path: key, code: 'invalid', message: `${key} must be a boolean` });
    } else {
      patch[key] = body[key];
    }
  }
  if (fields.length) return validationError(c, identity, fields);
  // One transaction: legacy booleans + alert-rule mirror (row_version bumps) + rules_revision. A failed mirror fails the write.
  const preferences = await applyLegacyPreferencePatch(getDb(), { workspaceId: context.workspace.id, actorId: context.actor.id }, patch);
  return c.json({ identity, preferences: serializeFlightDeckPgNotificationPreferences(preferences) });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/notifications/subscriptions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const subscriptions = await listFlightDeckPgPushSubscriptionsForActor(context.actor.id);
  return c.json({ identity, subscriptions: subscriptions.map(serializeFlightDeckPgPushSubscription) });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/notifications/subscriptions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const keys = body.keys && typeof body.keys === 'object' && !Array.isArray(body.keys) ? body.keys as Record<string, unknown> : {};
  const endpoint = String(body.endpoint || '').trim();
  const p256dh = String(body.p256dh || keys.p256dh || '').trim();
  const authKey = String(body.auth || keys.auth || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!endpoint || !/^https:\/\//i.test(endpoint)) fields.push({ path: 'endpoint', code: 'invalid', message: 'endpoint must be an HTTPS Web Push endpoint' });
  if (!p256dh) fields.push({ path: 'keys.p256dh', code: 'required', message: 'p256dh key is required' });
  if (!authKey) fields.push({ path: 'keys.auth', code: 'required', message: 'auth key is required' });
  if (fields.length) return validationError(c, identity, fields);
  let subscription;
  try {
    subscription = await upsertFlightDeckPgPushSubscription({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    endpoint,
    p256dh,
    auth: authKey,
    deviceLabel: typeof body.device_label === 'string' ? body.device_label : null,
    platform: typeof body.platform === 'string' ? body.platform : null,
    userAgent: c.req.header('user-agent') || null,
    appVersion: typeof body.app_version === 'string' ? body.app_version : null,
    });
  } catch (error) {
    if (error instanceof FlightDeckPgTransportOwnedError) return jsonError(c, 409, 'transport_owned', 'This push endpoint is registered to another actor', identity);
    throw error;
  }
  const preferences = await getFlightDeckPgNotificationPreferences(context.workspace.id, context.actor.id);
  const subscriptions = await listFlightDeckPgPushSubscriptionsForActor(context.actor.id);
  return c.json({
    identity,
    subscription: serializeFlightDeckPgPushSubscription(subscription),
    preferences: serializeFlightDeckPgNotificationPreferences(preferences),
    subscriptions: subscriptions.map(serializeFlightDeckPgPushSubscription),
  }, 201);
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/notifications/subscriptions/:subscriptionId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const subscription = await revokeFlightDeckPgPushSubscription({ actorId: context.actor.id, subscriptionId: c.req.param('subscriptionId') });
  if (!subscription) return jsonError(c, 404, 'subscription_not_found', 'Push subscription not found for this actor', identity);
  return c.json({ identity, subscription: serializeFlightDeckPgPushSubscription(subscription) });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/notifications/deliveries', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const deliveries = await listFlightDeckPgNotificationDeliveries({ workspaceId: context.workspace.id, actorId: context.actor.id, limit: parseLimit(c) });
  return c.json({ identity, deliveries, next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/notifications/evaluate', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  // Manual evaluation can trigger sends: effective workspace.manage only (not role-only admin), and only for events of THIS workspace.
  const manage = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.manage',
    resource: { type: 'workspace' },
  });
  if (!manage.allowed) return authorizationError(c, manage, identity, 'workspace.manage');
  const body = await readJsonBody(c);
  const outboxEventId = body ? String(body.outbox_event_id || '').trim() : '';
  if (!outboxEventId) return validationError(c, identity, [{ path: 'outbox_event_id', code: 'required', message: 'outbox_event_id is required' }]);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(outboxEventId)) return validationError(c, identity, [{ path: 'outbox_event_id', code: 'invalid', message: 'outbox_event_id must be a UUID' }]);
  const evaluation = await evaluateFlightDeckPgNotificationOutboxEvent(outboxEventId, undefined, context.workspace.id);
  if (!evaluation.evaluated) return jsonError(c, 404, 'event_not_found', 'Outbox event not found in this workspace', identity);
  return c.json({ identity, evaluation });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/events/stream', async (c) => {
  const queryTokens = new URL(c.req.raw.url).searchParams.getAll('token');
  const queryToken = queryTokens[0];
  const auth = queryTokens.length > 0
    ? queryTokens.length === 1 && queryToken
      ? await resolveNip98AuthHeader(`Nostr ${queryToken}`, c.req.raw, {
          excludedQueryParams: ['token'],
        })
      : null
    : await requireNip98AuthResolved(c);
  if (!auth) return c.json({ error: 'nip98 auth required' }, 401);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const cursorRaw = c.req.query('cursor') || c.req.query('since') || null;
  const cursor = decodeFlightDeckPgEventCursor(cursorRaw);
  if (!cursor) {
    return validationError(c, identity, [{
      path: c.req.query('cursor') ? 'query.cursor' : 'query.since',
      code: 'invalid',
      message: 'cursor must be an opaque Flight Deck PG event cursor returned by this endpoint',
    }]);
  }

  const workspaceReadDecision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  const requestedNpubs = parseFlightDeckPgEventAudienceNpubs(c);
  if (requestedNpubs.length > FLIGHT_DECK_PG_EVENT_AUDIENCE_MAX) return validationError(c, identity, [{ path: 'query.audience_npub', code: 'invalid', message: `at most ${FLIGHT_DECK_PG_EVENT_AUDIENCE_MAX} audience npubs may be requested` }]);
  if (requestedNpubs.length > 0) {
    const manageDecision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'event_subscription.manage', resource: { type: 'workspace' } });
    if (!manageDecision.allowed) return authorizationError(c, manageDecision, identity, 'event_subscription.manage');
  }
  const initialAudience = requestedNpubs.length > 0
    ? await resolveFlightDeckPgEventAudience({ workspaceId: context.workspace.id, managerActorId: context.actor.id, requestedNpubs })
    : null;
  const limit = parseLimit(c);
  const streamSignal = c.req.raw.signal;

  let afterRowVersion = cursor.rowVersion;
  let closed = false;
  let inFlight = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let activeAudienceNpubs = initialAudience?.audience.map((member) => member.npub) ?? [];
  let rejectedAudienceNpubs = initialAudience?.rejectedNpubs ?? [];
  // Re-check delivery classification before the first frame: an audience member classified meanwhile is reported as
  // rejected (notification-only agents never join a visibility audience).
  const classifiedAtSetup: string[] = [];
  for (const npub of activeAudienceNpubs) {
    if (await classifiedInWorkspace(c.req.raw, npub, context.workspace.id)) classifiedAtSetup.push(npub);
  }
  if (classifiedAtSetup.length) {
    activeAudienceNpubs = activeAudienceNpubs.filter((npub) => !classifiedAtSetup.includes(npub));
    rejectedAudienceNpubs = [...rejectedAudienceNpubs, ...classifiedAtSetup].sort();
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        closed = true;
        if (pollTimer) clearInterval(pollTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      };
      streamSignal.addEventListener('abort', close, { once: true });
      const poll = async () => {
        if (closed || inFlight) return;
        inFlight = true;
        try {
          // The transport key itself must still act for this user (ws_key revocation/rotation).
          if (!await isResolvedAuthCurrent(auth)) {
            controller.enqueue(encodeSseFrame({ event: 'flightdeck_pg.error', data: { error: 'workspace_access_revoked' } }));
            close();
            controller.close();
            return;
          }
          // A connection is not an authority snapshot. Group edges, membership
          // and login grants can change while this stream remains open.
          const currentContext = await resolveFlightDeckPgRequestContext({
            workspaceId: context.workspace.id, actorNpub: auth.userNpub,
          });
          const currentRead = await authorizeFlightDeckPgOperation({
            actorNpub: auth.userNpub, appNpub: context.workspace.app_npub,
            workspaceId: context.workspace.id, permission: 'workspace.read', resource: { type: 'workspace' },
          });
          if (!currentContext.membership || (workspaceReadDecision.allowed && !currentRead.allowed)) {
            controller.enqueue(encodeSseFrame({ event: 'flightdeck_pg.error', data: { error: 'workspace_access_revoked' } }));
            close();
            controller.close();
            return;
          }
          if (initialAudience) {
            const manageDecision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'event_subscription.manage', resource: { type: 'workspace' } });
            if (!manageDecision.allowed) {
              controller.enqueue(encodeSseFrame({ event: 'flightdeck_pg.error', data: { error: 'event_subscription_manager_revoked' } }));
              close();
              controller.close();
              return;
            }
          }
          const currentAudience = initialAudience
            ? await resolveFlightDeckPgEventAudience({ workspaceId: context.workspace.id, managerActorId: context.actor.id, requestedNpubs })
            : null;
          const nextActiveAudienceNpubs = currentAudience?.audience.map((member) => member.npub) ?? [];
          const nextRejectedAudienceNpubs = currentAudience?.rejectedNpubs ?? [];
          // Emitted together with the batch, after the final authorization checks below.
          const audienceChanged = Boolean(initialAudience
            && (nextActiveAudienceNpubs.join('\n') !== activeAudienceNpubs.join('\n')
              || nextRejectedAudienceNpubs.join('\n') !== rejectedAudienceNpubs.join('\n')));
          const unionPage = currentAudience
            ? await listVisibleFlightDeckPgEventsForAudience({ workspaceId: context.workspace.id, audience: currentAudience.audience, afterRowVersion, limit })
            : null;
          const events = unionPage
            ? unionPage.events
            : (await listVisibleFlightDeckPgEvents({ workspaceId: context.workspace.id, actorId: context.actor.id, groupIds: currentContext.groupIds, afterRowVersion, limit, includeWorkspaceEvents: currentRead.allowed }))
              .map((event) => ({ event, visibleToAgentNpubs: [] }));
          // A removal may commit while event bodies are being loaded. Do not
          // emit a batch using the membership/group snapshot from before it.
          const afterLoadContext = await resolveFlightDeckPgRequestContext({
            workspaceId: context.workspace.id, actorNpub: auth.userNpub,
          });
          if (!afterLoadContext.membership || !await isResolvedAuthCurrent(auth)) {
            controller.enqueue(encodeSseFrame({ event: 'flightdeck_pg.error', data: { error: 'workspace_access_revoked' } }));
            close();
            controller.close();
            return;
          }
          // An audience member classified mid-load: drop the batch (and any audience change) without advancing; the
          // next poll re-resolves the audience without it.
          for (const npub of nextActiveAudienceNpubs) {
            if (await classifiedInWorkspace(c.req.raw, npub, context.workspace.id)) return;
          }
          if (audienceChanged) {
            activeAudienceNpubs = nextActiveAudienceNpubs;
            rejectedAudienceNpubs = nextRejectedAudienceNpubs;
            controller.enqueue(encodeSseFrame({
              event: 'flightdeck_pg.audience_changed',
              data: {
                subscription_audience_npubs: activeAudienceNpubs,
                rejected_audience_npubs: rejectedAudienceNpubs,
              },
            }));
          }
          for (const { event: row, visibleToAgentNpubs } of events) {
            if (closed) return;
            const event = {
              ...serializeFlightDeckPgEvent(row),
              ...(initialAudience ? {
                visible_to_agent_npubs: visibleToAgentNpubs,
                visible_to_audience_npubs: visibleToAgentNpubs,
              } : {}),
            };
            afterRowVersion = Math.max(afterRowVersion, row.row_version);
            controller.enqueue(encodeSseFrame({
              id: row.row_version,
              event: 'flightdeck_pg.event',
              data: event,
            }));
          }
          if (unionPage) afterRowVersion = Math.max(afterRowVersion, unionPage.throughRowVersion);
        } catch (error) {
          if (!closed) {
            controller.enqueue(encodeSseFrame({
              event: 'flightdeck_pg.error',
              data: {
                error: error instanceof Error ? error.message : 'Failed to read Flight Deck PG events',
              },
            }));
          }
        } finally {
          inFlight = false;
        }
      };

      controller.enqueue(encodeSseFrame({
        event: 'connected',
        data: {
          cursor: encodeFlightDeckPgEventCursor(afterRowVersion),
          poll_ms: FLIGHT_DECK_PG_EVENT_STREAM_POLL_MS,
          server_time: new Date().toISOString(),
          ...(initialAudience ? {
            subscription_audience_npubs: activeAudienceNpubs,
            rejected_audience_npubs: rejectedAudienceNpubs,
          } : {}),
        },
      }));
      void poll();
      pollTimer = setInterval(() => { void poll(); }, FLIGHT_DECK_PG_EVENT_STREAM_POLL_MS);
      heartbeatTimer = setInterval(() => {
        if (!closed) {
          controller.enqueue(encodeSseComment('heartbeat'));
        }
      }, FLIGHT_DECK_PG_EVENT_STREAM_HEARTBEAT_MS);
    },
    cancel() {
      closed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    },
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/general/ensure', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const {context,identity} = result;
  const body = await readJsonBody(c);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) return jsonError(c,400,'invalid_body','Expected an empty JSON object',identity);
  try {
    const payload = await ensureWorkspaceGeneral(context.workspace.id,auth.userNpub);
    return c.json({identity,scope:serializeFlightDeckPgScope(payload.scope),channel:serializeFlightDeckPgChannel(payload.channel),reused:payload.reused,policy:payload.policy},payload.reused ? 200 : 201);
  } catch (error) {
    if (error instanceof MembershipAdminError) return jsonError(c,error.status,error.code,error.message,identity);
    throw error;
  }
});

flightDeckPgRouter.post('/workspaces/:workspaceId/members', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const memberNpub = String(body.npub || body.actor_npub || body.member_npub || '').trim();
  const role = String(body.role || 'member').trim() as FlightDeckPgWorkspaceRole;
  const kind = String(body.kind || 'human').trim() as FlightDeckPgActorKind;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!memberNpub) fields.push({ path: 'member_npub', code: 'required', message: 'member_npub must be a non-empty string' });
  if (!workspaceRoles.has(role)) fields.push({ path: 'role', code: 'invalid', message: 'role is not a valid workspace role' });
  if (!actorKinds.has(kind)) fields.push({ path: 'kind', code: 'invalid', message: 'kind is not a valid actor kind' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.invite',
    resource: { type: 'workspace' },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.invite');

  const existingMember = await resolveFlightDeckPgActorByNpub(memberNpub);
  const existingRole = existingMember ? await getFlightDeckPgWorkspaceMembership(context.workspace.id,existingMember.id) : null;
  if ((role === 'owner' || role === 'admin' || existingRole?.role === 'owner' || existingRole?.role === 'admin') && auth.userNpub !== context.workspace.workspace_owner_npub) {
    return jsonError(c,403,'workspace_owner_required','Only the canonical workspace owner may assign or change owner/admin roles',identity);
  }
  if (existingRole?.role === 'owner' && role !== 'owner') return jsonError(c,403,'cannot_demote_owner','Owner role changes require a separate ownership transfer flow',identity);
  // E1: membership is structure, not content. A caller-chosen label would be stored in clear
  // on the global actor row; encrypted workspaces keep the member's existing public identity.
  const encryptedWorkspace = await isE1EncryptedWorkspace(context.workspace.id);
  if (encryptedWorkspace && typeof body.display_name === 'string' && body.display_name.trim()) {
    return c.json({
      error: 'encrypted workspaces do not accept display_name on membership writes',
      code: 'plaintext_write_rejected',
      status: 422,
      identity,
    }, 422);
  }

  let payload;
  try { payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const member = await createFlightDeckPgWorkspaceMember({
      workspaceId: context.workspace.id,
      actorNpub: memberNpub,
      kind,
      displayName: !encryptedWorkspace && typeof body.display_name === 'string' ? body.display_name : null,
      role,
      createdByActorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'workspace_member.create',
      resourceType: 'actor',
      resourceId: member.actor.id,
      metadata: { role },
    }, sql);
    return { ...member, auditId };
  });
  } catch (error) {
    if (error instanceof MembershipAdminError) return jsonError(c,error.status,error.code,error.message,identity);
    throw error;
  }

  return c.json({
    identity,
    actor: {
      actor_id: payload.actor.id,
      npub: payload.actor.npub,
      kind: payload.actor.kind,
      display_name: payload.actor.display_name,
    },
    membership: {
      workspace_id: payload.membership.workspace_id,
      actor_id: payload.membership.actor_id,
      role: payload.membership.role,
      joined_at: payload.membership.created_at,
    },
    audit: {
      event_id: payload.auditId,
      operation: 'workspace_member.create',
      actor_npub: auth.userNpub,
    },
  }, 201);
});

// Exact actor UUIDs and canonical owner identity are the administration boundary.
for (const [method, suffix] of [['get','access'],['post','removal-preview'],['post','remove'],['put','agent-manager']] as const) {
  flightDeckPgRouter[method](`/workspaces/:workspaceId/members/:actorId/${suffix}`, async (c) => {
    const auth = await requireNip98AuthResolved(c);
    if (auth instanceof Response) return auth;
    const result = await requireFlightDeckPgContext(c,auth.userNpub);
    if ('response' in result) return result.response;
    const {context,identity} = result;
    const actorId = c.req.param('actorId');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)) return jsonError(c,400,'invalid_actor_id','actorId must be a UUID',identity);
    try {
      const body = method === 'get' ? {} : await readJsonBody(c);
      if (!body) return jsonError(c,400,'invalid_json','body must be valid JSON',identity);
      if (suffix === 'access') return c.json({identity,...await inspectWorkspaceMemberAccess(context.workspace.id,actorId,auth.userNpub)});
      if (suffix === 'removal-preview') return c.json({identity,preview:await previewWorkspaceMemberRemoval(context.workspace.id,actorId,auth.userNpub)});
      if (suffix === 'remove') return c.json({identity,...await removeWorkspaceMember(context.workspace.id,actorId,auth.userNpub,body)});
      return c.json({identity,...await setWorkspaceAgentManager(context.workspace.id,actorId,auth.userNpub,body)});
    } catch (error) {
      if (error instanceof MembershipAdminError) return jsonError(c,error.status,error.code,error.message,identity);
      throw error;
    }
  });
}

flightDeckPgRouter.get('/workspaces/:workspaceId/members', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  // Every workspace member may read the slim directory (actor identity only);
  // membership management fields stay behind workspace.manage.
  const readDecision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.read',
    resource: { type: 'workspace' },
  });
  if (!readDecision.allowed) return authorizationError(c, readDecision, identity, 'workspace.read');

  const manageDecision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.manage',
    resource: { type: 'workspace' },
  });

  const members = await listFlightDeckPgWorkspaceMembers(context.workspace.id);
  // Current effective workspace.manage per listed actor, from the same grant engine; a boolean
  // only, never roles, groups or grants. Not a historical write-time attestation.
  const managerIds = await listFlightDeckPgActorsWithWorkspacePermission({
    workspaceId: context.workspace.id,
    appNpub: context.workspace.app_npub,
    permission: 'workspace.manage',
    actorIds: members.map((member) => member.actor.id),
  });
  return c.json({
    identity,
    members: members.map((member) => ({
      actor: serializeFlightDeckPgActor(member.actor),
      authority: { can_manage_workspace: managerIds.has(member.actor.id) },
      ...(manageDecision.allowed
        ? { membership: serializeFlightDeckPgWorkspaceMembership(member.membership) }
        : {}),
    })),
    next_cursor: null,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/groups', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  const groups = await listFlightDeckPgGroups(context.workspace.id);
  return c.json({
    identity,
    groups: groups.map(serializeFlightDeckPgGroup),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/groups', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const name = String(body.name || '').trim();
  const kind = String(body.kind || 'custom').trim() as FlightDeckPgGroupKind;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!name) fields.push({ path: 'name', code: 'required', message: 'name must be a non-empty string' });
  if (!groupKinds.has(kind)) fields.push({ path: 'kind', code: 'invalid', message: 'kind is not a valid editable group kind' });
  if (fields.length) return validationError(c, identity, fields);

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  let payload;
  try {
    payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const group = await createFlightDeckPgGroup({
        workspaceId: context.workspace.id,
        name,
        kind,
        createdByActorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'workspace_group.create',
        resourceType: 'group',
        resourceId: group.id,
        metadata: { name, kind },
      }, sql);
      return { group, auditId };
    });
  } catch (error) {
    if (error instanceof Error && /duplicate key value/i.test(error.message)) {
      return jsonError(c, 409, 'duplicate_group', 'Group name already exists in this workspace', identity);
    }
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Group could not be created', identity);
  }

  const groups = await listFlightDeckPgGroups(context.workspace.id);
  const group = groups.find((item) => item.id === payload.group.id) ?? payload.group;
  return c.json({
    identity,
    group: serializeFlightDeckPgGroup(group),
    audit: {
      event_id: payload.auditId,
      operation: 'workspace_group.create',
      actor_npub: auth.userNpub,
    },
  }, 201);
});

async function isManagedGroup(workspaceId: string, groupId: string) {
  const [group] = await getDb()`SELECT kind FROM flightdeck_pg_groups
    WHERE workspace_id=${workspaceId} AND id=${groupId}`;
  return group?.kind === 'system';
}

flightDeckPgRouter.post('/workspaces/:workspaceId/groups/:groupId/members', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const groupId = String(c.req.param('groupId') || '').trim();
  const actorNpub = String(body.npub || body.actor_npub || body.member_npub || '').trim();
  const actorId = String(body.actor_id || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!groupId) fields.push({ path: 'group_id', code: 'required', message: 'group_id is required' });
  if (!actorId && !actorNpub) fields.push({ path: 'actor_id', code: 'required', message: 'actor_id or member_npub is required' });
  if (body.ensure_workspace_member !== undefined && typeof body.ensure_workspace_member !== 'boolean') {
    fields.push({ path: 'ensure_workspace_member', code: 'invalid', message: 'ensure_workspace_member must be a boolean' });
  }
  const ensureMember = body.ensure_workspace_member === true;
  if (ensureMember) {
    if (!isEnrollmentNpub(body.member_npub)) fields.push({ path: 'member_npub', code: 'invalid', message: 'member_npub must be a full valid npub' });
    if (body.kind !== 'human' && body.kind !== 'agent') fields.push({ path: 'kind', code: 'invalid', message: 'kind must be human or agent when ensuring workspace membership' });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId)) fields.push({ path: 'group_id', code: 'invalid', message: 'group_id must be a UUID' });
    for (const key of Object.keys(body)) {
      if (!['member_npub', 'ensure_workspace_member', 'kind'].includes(key)) fields.push({ path: key, code: 'invalid', message: `${key} is not supported with ensure_workspace_member` });
    }
  }
  if (fields.length) return validationError(c, identity, fields);

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  if (await isManagedGroup(context.workspace.id, groupId)) return jsonError(c, 409, 'system_group_managed', 'System group membership follows actor kind and workspace role', identity);
  if (ensureMember) {
    let payload;
    try {
      payload = await getDb().begin(async (tx) => {
        const txSql = asDbClient(tx);
        const enrolled = await enrollFlightDeckPgGroupMember({
          workspaceId: context.workspace.id, groupId, memberNpub: body.member_npub as string,
          kind: body.kind as 'human' | 'agent', createdByActorId: context.actor.id,
        }, txSql);
        if (enrolled.workspaceMemberCreated) {
          await writeFlightDeckPgAudit({
            workspaceId: context.workspace.id, actorId: context.actor.id,
            action: 'workspace_member.create', resourceType: 'actor', resourceId: enrolled.actor.id,
            metadata: { role: 'member', source: 'group_member_enrollment' },
          }, txSql);
        }
        const auditId = await writeFlightDeckPgAudit({
          workspaceId: context.workspace.id, actorId: context.actor.id,
          action: 'workspace_group_member.add', resourceType: 'group', resourceId: groupId,
          metadata: { actor_id: enrolled.actor.id },
        }, txSql);
        if (enrolled.workspaceMemberCreated || enrolled.groupMemberCreated) {
          await createFlightDeckPgEnrollmentOutbox({
            workspaceId: context.workspace.id, actorId: context.actor.id, changedActorId: enrolled.actor.id,
          }, txSql);
        }
        return { membership: enrolled.membership, auditId };
      });
    } catch (error) {
      if (error instanceof FlightDeckPgEnrollmentError) {
        return jsonError(c, error.code === 'group_not_found' ? 404 : 409, error.code, error.message, identity);
      }
      throw error;
    }
    const members = await listFlightDeckPgGroupMembers(context.workspace.id, groupId);
    const effectiveMembers = await listEffectiveFlightDeckPgGroupMembers(context.workspace.id, groupId);
    return c.json({
      identity, membership: payload.membership,
      members: members.map(serializeFlightDeckPgActor), effective_members: effectiveMembers.map(serializeFlightDeckPgActor),
      audit: { event_id: payload.auditId, operation: 'workspace_group_member.add', actor_npub: auth.userNpub },
    }, 201);
  }

  const sql = getDb();
  if (!(await flightDeckPgGroupExists(context.workspace.id, groupId, sql))) {
    return jsonError(c, 404, 'group_not_found', 'Flight Deck PG group not found', identity);
  }
  const resolvedActorId = await resolveFlightDeckPgWorkspaceActorId(context.workspace.id, { actorId, actorNpub }, sql);
  if (!resolvedActorId) {
    return jsonError(c, 404, 'workspace_member_not_found', 'Actor is not a member of this Flight Deck PG workspace', identity);
  }

  const payload = await getDb().begin(async (tx) => {
    const txSql = asDbClient(tx);
    const membership = await addFlightDeckPgGroupMember({
      workspaceId: context.workspace.id,
      groupId,
      actorId: resolvedActorId,
      createdByActorId: context.actor.id,
    }, txSql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'workspace_group_member.add',
      resourceType: 'group',
      resourceId: groupId,
      metadata: { actor_id: resolvedActorId },
    }, txSql);
    return { membership, auditId };
  });

  const members = await listFlightDeckPgGroupMembers(context.workspace.id, groupId);
  const effectiveMembers = await listEffectiveFlightDeckPgGroupMembers(context.workspace.id, groupId);
  return c.json({
    identity,
    membership: payload.membership,
    members: members.map(serializeFlightDeckPgActor),
    effective_members: effectiveMembers.map(serializeFlightDeckPgActor),
    audit: {
      event_id: payload.auditId,
      operation: 'workspace_group_member.add',
      actor_npub: auth.userNpub,
    },
  }, 201);
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/groups/:groupId/members/:actorId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  const groupId = String(c.req.param('groupId') || '').trim();
  const actorId = String(c.req.param('actorId') || '').trim();
  if (await isManagedGroup(context.workspace.id, groupId)) return jsonError(c, 409, 'system_group_managed', 'System group membership follows actor kind and workspace role', identity);
  const removed = await removeFlightDeckPgGroupMember(context.workspace.id, groupId, actorId);
  if (!removed) return jsonError(c, 404, 'group_member_not_found', 'Flight Deck PG group member not found', identity);
  const auditId = await writeFlightDeckPgAudit({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    action: 'workspace_group_member.remove',
    resourceType: 'group',
    resourceId: groupId,
    metadata: { actor_id: actorId },
  });
  return c.json({
    identity,
    removed: true,
    audit: {
      event_id: auditId,
      operation: 'workspace_group_member.remove',
      actor_npub: auth.userNpub,
    },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/groups/:groupId/effective-members', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  const groupId = String(c.req.param('groupId') || '').trim();
  if (!(await flightDeckPgGroupExists(context.workspace.id, groupId))) {
    return jsonError(c, 404, 'group_not_found', 'Flight Deck PG group not found', identity);
  }
  const members = await listEffectiveFlightDeckPgGroupMembers(context.workspace.id, groupId);
  return c.json({
    identity,
    group_id: groupId,
    effective_members: members.map(serializeFlightDeckPgActor),
    effective_member_npubs: members.map((member) => member.npub),
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/groups/:groupId/child-groups', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const parentGroupId = String(c.req.param('groupId') || '').trim();
  const childGroupId = String(body.child_group_id || body.group_id || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!parentGroupId) fields.push({ path: 'group_id', code: 'required', message: 'group_id is required' });
  if (!childGroupId) fields.push({ path: 'child_group_id', code: 'required', message: 'child_group_id must be a non-empty string' });
  if (fields.length) return validationError(c, identity, fields);

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  if (await isManagedGroup(context.workspace.id, parentGroupId)) return jsonError(c, 409, 'system_group_managed', 'System group membership follows actor kind and workspace role', identity);
  const edgeResult = await createFlightDeckPgNestedGroupEdge({
    workspaceId: context.workspace.id,
    parentGroupId,
    childGroupId,
    createdByActorId: context.actor.id,
  });
  if (!edgeResult.ok) return authorizationError(c, edgeResult.decision, identity, 'workspace.manage');
  const auditId = await writeFlightDeckPgAudit({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    action: 'workspace_group_edge.add',
    resourceType: 'group',
    resourceId: parentGroupId,
    metadata: { child_group_id: childGroupId },
  });
  return c.json({
    identity,
    edge: edgeResult.edge,
    audit: {
      event_id: auditId,
      operation: 'workspace_group_edge.add',
      actor_npub: auth.userNpub,
    },
  }, 201);
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/groups/:groupId/child-groups/:childGroupId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const manageError = await requireFlightDeckPgWorkspaceManage(c, auth.userNpub, context, identity);
  if (manageError) return manageError;

  const parentGroupId = String(c.req.param('groupId') || '').trim();
  const childGroupId = String(c.req.param('childGroupId') || '').trim();
  if (await isManagedGroup(context.workspace.id, parentGroupId)) return jsonError(c, 409, 'system_group_managed', 'System group membership follows actor kind and workspace role', identity);
  const removed = await removeFlightDeckPgNestedGroupEdge(context.workspace.id, parentGroupId, childGroupId);
  if (!removed) return jsonError(c, 404, 'group_edge_not_found', 'Flight Deck PG group edge not found', identity);
  const auditId = await writeFlightDeckPgAudit({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    action: 'workspace_group_edge.remove',
    resourceType: 'group',
    resourceId: parentGroupId,
    metadata: { child_group_id: childGroupId },
  });
  return c.json({
    identity,
    removed: true,
    audit: {
      event_id: auditId,
      operation: 'workspace_group_edge.remove',
      actor_npub: auth.userNpub,
    },
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/invites', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const memberNpub = String(body.npub || body.actor_npub || body.member_npub || body.invitee_npub || '').trim();
  const role = String(body.role || 'member').trim() as FlightDeckPgWorkspaceRole;
  const kind = String(body.kind || 'human').trim() as FlightDeckPgActorKind;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!memberNpub) fields.push({ path: 'invitee_npub', code: 'required', message: 'invitee_npub must be a non-empty string' });
  if (!workspaceRoles.has(role)) fields.push({ path: 'role', code: 'invalid', message: 'role is not a valid workspace role' });
  if (!actorKinds.has(kind)) fields.push({ path: 'kind', code: 'invalid', message: 'kind is not a valid actor kind' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'workspace.invite',
    resource: { type: 'workspace' },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.invite');

  const existingMember = await resolveFlightDeckPgActorByNpub(memberNpub);
  const existingRole = existingMember ? await getFlightDeckPgWorkspaceMembership(context.workspace.id, existingMember.id) : null;
  if ((role === 'owner' || role === 'admin' || existingRole?.role === 'owner' || existingRole?.role === 'admin') && auth.userNpub !== context.workspace.workspace_owner_npub) {
    return jsonError(c, 403, 'workspace_owner_required', 'Only the canonical workspace owner may assign or change owner/admin roles', identity);
  }
  if (existingRole?.role === 'owner' && role !== 'owner') return jsonError(c, 403, 'cannot_demote_owner', 'Owner role changes require a separate ownership transfer flow', identity);

  let payload;
  try { payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const member = await createFlightDeckPgWorkspaceMember({
      workspaceId: context.workspace.id,
      actorNpub: memberNpub,
      kind,
      displayName: typeof body.display_name === 'string' ? body.display_name : null,
      role,
      createdByActorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'workspace_invite.create',
      resourceType: 'actor',
      resourceId: member.actor.id,
      metadata: {
        role,
        invitee_npub: memberNpub,
        status: 'membership_recorded',
      },
    }, sql);
    return { ...member, auditId };
  });
  } catch (error) {
    if (error instanceof MembershipAdminError) return jsonError(c,error.status,error.code,error.message,identity);
    throw error;
  }

  return c.json({
    identity,
    invite: {
      workspace_id: payload.membership.workspace_id,
      actor_id: payload.membership.actor_id,
      npub: payload.actor.npub,
      role: payload.membership.role,
      status: 'membership_recorded',
      created_at: payload.membership.created_at,
    },
    actor: {
      actor_id: payload.actor.id,
      npub: payload.actor.npub,
      kind: payload.actor.kind,
      display_name: payload.actor.display_name,
    },
    membership: {
      workspace_id: payload.membership.workspace_id,
      actor_id: payload.membership.actor_id,
      role: payload.membership.role,
      joined_at: payload.membership.created_at,
    },
    audit: {
      event_id: payload.auditId,
      operation: 'workspace_invite.create',
      actor_npub: auth.userNpub,
    },
  }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/scopes', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const scopes = await listVisibleFlightDeckPgScopes({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    limit: parseLimit(c),
  });
  const scopeManageDecisions = await Promise.all(scopes.map((scope) => authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'scope.manage',
    resource: { type: 'scope', scopeId: scope.id },
  })));
  return c.json({
    identity,
    scopes: scopes.map((scope, index) => ({
      ...serializeFlightDeckPgScope(scope),
      can_manage: scopeManageDecisions[index]?.allowed === true,
    })),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/scopes', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const name = String(body.name || '').trim();
  const kind = String(body.kind || '').trim() as FlightDeckPgScopeKind;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!name) fields.push({ path: 'name', code: 'required', message: 'name must be a non-empty string' });
  if (!scopeKinds.has(kind)) fields.push({ path: 'kind', code: 'invalid', message: 'kind is not a valid scope kind' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'scope.create',
    resource: { type: 'workspace' },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'scope.create');

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (e1State) {
    if (body.description !== undefined && body.description !== null && String(body.description).trim() !== '') {
      return c.json({
        error: 'encrypted workspaces forbid clear scope descriptions (must be null or omitted)',
        code: 'plaintext_write_rejected',
        status: 422,
        identity,
      }, 422);
    }
    try {
      validateE1NeutralScopeName(name);
    } catch (error) {
      return e1JsonError(c, error, identity);
    }
  }

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const scope = await createFlightDeckPgScope({
        workspaceId: context.workspace.id,
        name,
        description: typeof body.description === 'string' ? body.description : null,
        kind,
        ownerGroupId: typeof body.owner_group_id === 'string' ? body.owner_group_id : null,
        createdByActorId: context.actor.id,
      }, sql);
      await sql`
        INSERT INTO flightdeck_pg_permission_grants (
          workspace_id,
          principal_type,
          principal_actor_id,
          resource_type,
          resource_scope_id,
          permission,
          created_by_actor_id
        )
        VALUES
          (${context.workspace.id}, 'actor', ${context.actor.id}, 'scope', ${scope.id}, 'scope.read', ${context.actor.id}),
          (${context.workspace.id}, 'actor', ${context.actor.id}, 'scope', ${scope.id}, 'scope.manage', ${context.actor.id}),
          (${context.workspace.id}, 'actor', ${context.actor.id}, 'scope', ${scope.id}, 'channel.create', ${context.actor.id})
        ON CONFLICT DO NOTHING
      `;
      await sql`
        INSERT INTO flightdeck_pg_permission_grants (
          workspace_id,
          principal_type,
          principal_group_id,
          resource_type,
          resource_scope_id,
          permission,
          created_by_actor_id
        )
        SELECT ${context.workspace.id}, 'group', g.id, 'scope', ${scope.id}, 'channel.create', ${context.actor.id}
        FROM flightdeck_pg_groups g
        WHERE g.workspace_id = ${context.workspace.id}
          AND g.name = 'Admins'
      `;
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'scope.create',
        resourceType: 'scope',
        resourceId: scope.id,
      }, sql);
      return { scope, auditId };
    });

    return c.json({
      identity,
      scope: serializeFlightDeckPgScope(payload.scope),
      audit: {
        event_id: payload.auditId,
        operation: 'scope.create',
        actor_npub: auth.userNpub,
      },
    }, 201);
  } catch (error) {
    if (error instanceof Error && /duplicate key value/i.test(error.message)) {
      return jsonError(c, 409, 'duplicate_scope', 'Scope name already exists in this workspace', identity);
    }
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Scope could not be created', identity);
  }
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/scopes/:scopeId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const scopeId = c.req.param('scopeId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const fields: { path: string; code: string; message: string }[] = [];
  const patch: { name?: string; description?: string | null } = {};
  if (Object.prototype.hasOwnProperty.call(body, 'name')) {
    const name = String(body.name || '').trim();
    if (!name) fields.push({ path: 'name', code: 'required', message: 'name must be a non-empty string' });
    patch.name = name;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'description')) {
    patch.description = typeof body.description === 'string' ? body.description : null;
  }
  if (Object.keys(patch).length === 0) fields.push({ path: 'body', code: 'required', message: 'name or description is required' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'scope.manage',
    resource: { type: 'scope', scopeId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'scope.manage');

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const scope = await updateFlightDeckPgScope({ workspaceId: context.workspace.id, scopeId, patch }, sql);
      if (!scope) return null;
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'scope.update',
        resourceType: 'scope',
        resourceId: scope.id,
        metadata: { fields: Object.keys(patch) },
      }, sql);
      return { scope, auditId };
    });
    if (!payload) return jsonError(c, 404, 'scope_not_found', 'Flight Deck PG scope not found', identity);
    return c.json({
      identity,
      scope: serializeFlightDeckPgScope(payload.scope),
      audit: { event_id: payload.auditId, operation: 'scope.update', actor_npub: auth.userNpub },
    });
  } catch (error) {
    if (error instanceof Error && /duplicate key value/i.test(error.message)) {
      return jsonError(c, 409, 'duplicate_scope', 'Scope name already exists in this workspace', identity);
    }
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Scope could not be updated', identity);
  }
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/scopes/:scopeId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const scopeId = c.req.param('scopeId');

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'scope.manage',
    resource: { type: 'scope', scopeId },
  }, undefined, { archivedLifecycle: true });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'scope.manage');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    await sql`SELECT epoch FROM flightdeck_pg_record_clock WHERE workspace_id=${context.workspace.id} FOR UPDATE`;
    const current = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id, permission: 'scope.manage', resource: { type: 'scope', scopeId } }, sql, { archivedLifecycle: true });
    if (!current.allowed) return { denied: current };
    const [existing] = await sql`SELECT * FROM flightdeck_pg_scopes WHERE workspace_id=${context.workspace.id} AND id=${scopeId} FOR UPDATE`;
    if (existing?.archived_at) return { scope: existing as any, auditId: null };

    const scope = await archiveFlightDeckPgScope({
      workspaceId: context.workspace.id,
      scopeId,
    }, sql);
    if (!scope) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'scope.delete',
      resourceType: 'scope',
      resourceId: scope.id,
    }, sql);
    await sql`INSERT INTO flightdeck_pg_outbox_events(workspace_id,scope_id,actor_id,event_type,entity_type,entity_id,operation,payload) VALUES(${context.workspace.id},${scope.id},${context.actor.id},'scope.archived','scope',${scope.id},'archived','{}'::jsonb)`;
    return { scope, auditId };
  });

  if (payload?.denied) return authorizationError(c, payload.denied, identity, 'scope.manage');
  if (!payload) return jsonError(c, 404, 'scope_not_found', 'Flight Deck PG scope not found', identity);
  return c.json({
    identity,
    scope: serializeFlightDeckPgScope(payload.scope),
    audit: { event_id: payload.auditId, operation: 'scope.delete', actor_npub: auth.userNpub },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/scopes/:scopeId/channels', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const channels = await listVisibleFlightDeckPgChannels({
    workspaceId: context.workspace.id,
    scopeId: c.req.param('scopeId'),
    actorId: context.actor.id,
    groupIds: context.groupIds,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    scope_id: c.req.param('scopeId'),
    channels: channels.map(serializeFlightDeckPgChannel),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/scopes/:scopeId/channels', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const scopeId = c.req.param('scopeId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const name = String(body.name || '').trim();
  const kind = String(body.kind || 'channel').trim() as FlightDeckPgChannelKind;
  const metadata = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
    ? body.metadata as Record<string, unknown>
    : {};
  const rawParticipantNpubs = Array.isArray(body.participant_npubs)
    ? body.participant_npubs
    : [body.participant_npub];
  const participantNpubs = [...new Set(rawParticipantNpubs.map((value: unknown) => String(value || '').trim()).filter(Boolean))];
  const fields: { path: string; code: string; message: string }[] = [];
  if (body.metadata !== undefined && (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata))) {
    fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  }
  if (!name) fields.push({ path: 'name', code: 'required', message: 'name must be a non-empty string' });
  if (!channelKinds.has(kind)) fields.push({ path: 'kind', code: 'invalid', message: 'kind is not a valid channel kind' });
  if (kind !== 'dm' && participantNpubs.length > 0) fields.push({ path: 'participant_npubs', code: 'invalid', message: 'participant_npubs is only supported for DM channels' });
  if (kind === 'dm' && !participantNpubs.includes(auth.userNpub)) participantNpubs.unshift(auth.userNpub);
  if (kind === 'dm' && (participantNpubs.length < 1 || participantNpubs.length > 2)) {
    fields.push({ path: 'participant_npubs', code: 'invalid', message: 'DM channels require one self participant or two distinct participants' });
  }
  const normalizedChannelMetadata = validateFlightDeckPgChannelMetadata(metadata);
  fields.push(...normalizedChannelMetadata.errors);
  const initialGrants = parseInitialChannelGrants(body, fields);
  const selfDm = kind === 'dm' && participantNpubs.length === 1;
  if (selfDm && initialGrants.length) fields.push({ path: 'grants', code: 'invalid', message: 'Note to self cannot be shared' });
  if (fields.length) return validationError(c, identity, fields);

  // DMs are member-to-member: any workspace member may open a DM with another
  // existing member. Named channels keep the scope-anchored channel.create rule.
  const dmParticipantActors: FlightDeckPgActor[] = [];
  if (kind === 'dm') {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'workspace.read',
      resource: { type: 'workspace' },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');
    for (const participantNpub of participantNpubs.filter((npub) => npub !== auth.userNpub)) {
      const participantActor = await resolveFlightDeckPgActorByNpub(participantNpub);
      const participantMembership = participantActor
        ? await getFlightDeckPgWorkspaceMembership(context.workspace.id, participantActor.id)
        : null;
      if (!participantActor || !participantMembership) {
        return jsonError(c, 403, 'dm_participant_not_member', 'DM participants must already be members of this workspace', identity);
      }
      dmParticipantActors.push(participantActor);
    }
  } else {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.create',
      resource: { type: 'scope', scopeId },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.create');
  }

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (e1State) {
    if (body.description !== undefined && body.description !== null && String(body.description).trim() !== '') {
      return c.json({
        error: 'encrypted workspaces forbid clear channel descriptions (must be null or omitted)',
        code: 'plaintext_write_rejected',
        status: 422,
        identity,
      }, 422);
    }
    if (Object.keys(metadata).length > 0) {
      return c.json({
        error: 'encrypted workspaces forbid clear channel metadata on channel creation',
        code: 'plaintext_write_rejected',
        status: 422,
        identity,
      }, 422);
    }
    try {
      validateE1NeutralChannelName(name);
    } catch (error) {
      return e1JsonError(c, error, identity);
    }
  }

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      // Serialize by workspace + self identity, including concurrent creates from
      // different devices/scopes. Reuse canonical records even after renaming.
      if (selfDm) {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${context.workspace.id + ':self-dm:' + auth.userNpub}, 0))`;
        const [existing] = await sql<FlightDeckPgChannelRow[]>`
          SELECT * FROM flightdeck_pg_channels
          WHERE workspace_id = ${context.workspace.id} AND kind = 'dm'
            AND archived_at IS NULL AND participant_npubs = ${participantNpubs}::text[]
          ORDER BY created_at, id LIMIT 1
        `;
        if (existing) return { channel: existing, auditId: null };
      }
      let channelName = name;
      if (kind === 'dm' && !selfDm) {
        // Identity of a DM is the exact unordered participant pair within the
        // workspace; the requested name never decides uniqueness or matching.
        const pairNpubs = [...participantNpubs].sort();
        if (pairNpubs.length !== 2 || !pairNpubs.includes(auth.userNpub)) {
          throw new Error('DM requester must be one of the two participants');
        }
        const pairKey = `${context.workspace.id}|${pairNpubs.join('|')}`;
        // Pair lock converges repeated requests; the scope lock (same order as
        // createFlightDeckPgChannel) makes the name lookup and insert atomic
        // against other pairs creating DMs in this scope concurrently.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${pairKey}, 0))`;
        await sql`SELECT id FROM flightdeck_pg_scopes WHERE workspace_id = ${context.workspace.id} AND id = ${scopeId} FOR UPDATE`;
        const [existingDm] = await sql<FlightDeckPgChannelRow[]>`
          SELECT *
          FROM flightdeck_pg_channels
          WHERE workspace_id = ${context.workspace.id}
            AND kind = 'dm'
            AND archived_at IS NULL
            AND participant_npubs IS NOT NULL
            AND (SELECT array_agg(DISTINCT participant ORDER BY participant) FROM unnest(participant_npubs) AS participant) = ${pairNpubs}::text[]
          ORDER BY created_at ASC, id ASC
          LIMIT 1
        `;
        if (existingDm) return { channel: existingDm, auditId: null, reused: true };
        // Keep the requested display name when free. Names are unique per scope,
        // so another pair's DM (or any channel) holding it gets a deterministic
        // numbered fallback, chosen under the scope lock so check+insert is atomic.
        const likePattern = name.replace(/[\\%_]/g, '\\$&') + '%';
        const taken = new Set((await sql<{ name: string }[]>`
          SELECT name FROM flightdeck_pg_channels WHERE scope_id = ${scopeId} AND name LIKE ${likePattern}
        `).map((row) => row.name));
        channelName = name;
        for (let n = 2; taken.has(channelName); n += 1) channelName = `${name} (${n})`;
      }
      const channel = await createFlightDeckPgChannel({
        workspaceId: context.workspace.id,
        scopeId,
        name: channelName,
        description: typeof body.description === 'string' ? body.description : null,
        metadata: normalizedChannelMetadata.metadata,
        kind,
        participantNpubs: kind === 'dm' ? participantNpubs : null,
        createdByActorId: context.actor.id,
      }, sql);
      await createFlightDeckPgChannelGrants({
        workspaceId: context.workspace.id,
        channel,
        principalType: 'actor',
        principalId: context.actor.id,
        permissions: kind === 'dm' ? dmParticipantPermissions : channelCreatorPermissions,
        createdByActorId: context.actor.id,
      }, sql);
      for (const grant of initialGrants) {
        await replaceFlightDeckPgChannelGrantBundle({
          workspaceId: context.workspace.id,
          channel,
          principalType: grant.principalType,
          principalId: grant.principalId,
          permissions: grant.permissions,
          createdByActorId: context.actor.id,
        }, sql);
      }
      for (const participantActor of dmParticipantActors) {
        await createFlightDeckPgChannelGrants({
          workspaceId: context.workspace.id,
          channel,
          principalType: 'actor',
          principalId: participantActor.id,
          permissions: dmParticipantPermissions,
          createdByActorId: context.actor.id,
        }, sql);
      }
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'channel.create',
        resourceType: 'channel',
        resourceId: channel.id,
        metadata: kind === 'dm' || initialGrants.length > 0
          ? { participant_npubs: participantNpubs, initial_grants: initialGrants.length }
          : undefined,
      }, sql);
      return { channel, auditId, reused: false };
    });

    return c.json({
      identity,
      channel: serializeFlightDeckPgChannel(payload.channel),
      ...(payload.reused ? { reused: true } : {
        audit: {
          event_id: payload.auditId,
          operation: 'channel.create',
          actor_npub: auth.userNpub,
        },
      }),
    }, payload.reused ? 200 : 201);
  } catch (error) {
    if (error instanceof Error && /duplicate key value/i.test(error.message)) {
      return jsonError(c, 409, 'duplicate_channel', 'Channel name already exists in this scope', identity);
    }
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Channel could not be created', identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');

  return c.json({
    identity,
    channel: serializeFlightDeckPgChannel(channel),
    concurrency: CHANNEL_CONCURRENCY_CAPABILITY,
  });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/channels/:channelId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const fields: { path: string; code: string; message: string }[] = [];
  const patch: { name?: string; description?: string | null; metadata?: Record<string, unknown> } = {};
  if (Object.prototype.hasOwnProperty.call(body, 'name')) {
    const name = String(body.name || '').trim();
    if (!name) fields.push({ path: 'name', code: 'required', message: 'name must be a non-empty string' });
    patch.name = name;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'description')) {
    patch.description = typeof body.description === 'string' ? body.description : null;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'metadata')) {
    if (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata)) {
      fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object' });
    } else {
      patch.metadata = body.metadata as Record<string, unknown>;
    }
  }
  let expectedRowVersion: number | undefined;
  if (Object.prototype.hasOwnProperty.call(body, 'expected_row_version')) {
    const v = body.expected_row_version;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
      fields.push({ path: 'expected_row_version', code: 'invalid', message: 'expected_row_version must be a positive integer' });
    } else {
      expectedRowVersion = v;
    }
  }
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.manage',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.manage');

  try {
    // Read, merge, validate and write under one row lock so concurrent PATCHes
    // serialize; expected_row_version additionally makes the UPDATE conditional.
    const outcome = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const existingChannel = await lockFlightDeckPgChannelForUpdate(context.workspace.id, channelId, sql);
      if (!existingChannel) return { kind: 'missing' as const };
      const currentVersion = Number(existingChannel.row_version ?? 1);
      if (expectedRowVersion !== undefined && expectedRowVersion !== currentVersion) {
        return { kind: 'conflict' as const, currentVersion };
      }
      const effectivePatch = { ...patch };
      if (patch.metadata) {
        const mergedMetadata = { ...existingChannel.metadata, ...patch.metadata };
        if (!Object.prototype.hasOwnProperty.call(patch.metadata, 'agent_chat')
          && (Object.prototype.hasOwnProperty.call(patch.metadata, 'basePrompt') || Object.prototype.hasOwnProperty.call(patch.metadata, 'contextPrompt'))) {
          delete mergedMetadata.agent_chat;
        }
        const normalized = validateFlightDeckPgChannelMetadata(mergedMetadata, 'metadata', true);
        if (normalized.errors.length) return { kind: 'invalid' as const, errors: normalized.errors };
        effectivePatch.metadata = normalized.metadata;
      }
      const channel = await updateFlightDeckPgChannel({
        workspaceId: context.workspace.id,
        channelId,
        patch: effectivePatch,
        expectedRowVersion: expectedRowVersion === undefined ? undefined : currentVersion,
      }, sql);
      if (!channel) return { kind: 'conflict' as const, currentVersion };
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'channel.update',
        resourceType: 'channel',
        resourceId: channel.id,
        metadata: { fields: Object.keys(patch) },
      }, sql);
      return { kind: 'updated' as const, channel, auditId };
    });
    if (outcome.kind === 'missing') return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
    if (outcome.kind === 'invalid') return validationError(c, identity, outcome.errors);
    if (outcome.kind === 'conflict') {
      return jsonError(c, 409, 'channel_version_conflict', 'Channel changed since expected_row_version was read', identity, {
        expected_row_version: expectedRowVersion,
        current_row_version: outcome.currentVersion,
      });
    }
    return c.json({
      identity,
      channel: serializeFlightDeckPgChannel(outcome.channel),
      concurrency: CHANNEL_CONCURRENCY_CAPABILITY,
      audit: {
        event_id: outcome.auditId,
        operation: 'channel.update',
        actor_npub: auth.userNpub,
      },
    });
  } catch (error) {
    if (error instanceof Error && /duplicate key value/i.test(error.message)) {
      return jsonError(c, 409, 'duplicate_channel', 'Channel name already exists in this scope', identity);
    }
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Channel could not be updated', identity);
  }
});

for (const operation of ['move-preview', 'move'] as const) {
  flightDeckPgRouter.post(`/workspaces/:workspaceId/channels/:channelId/${operation}`, async (c) => {
    const auth = await requireNip98AuthResolved(c);
    if (auth instanceof Response) return auth;
    const contextResult = await requireFlightDeckPgContext(c, auth.userNpub);
    if ('response' in contextResult) return contextResult.response;
    const { context, identity } = contextResult;
    const body = await readJsonBody(c);
    if (!body) return validationError(c, identity, [{path:'body',code:'invalid_json',message:'body must be valid JSON'}]);
    const allowed = operation === 'move' ? ['destination_scope_id','confirmation_token','mutation_id'] : ['destination_scope_id'];
    if (Object.keys(body).some(key => !allowed.includes(key))) return validationError(c, identity, [{path:'body',code:'unknown_field',message:'Unexpected channel move field'}]);
    try {
      const payload = await runFlightDeckPgChannelMove({workspaceId:context.workspace.id,appNpub:context.workspace.app_npub,actorNpub:auth.userNpub,
        channelId:c.req.param('channelId'),destinationScopeId:body.destination_scope_id as string,
        confirmationToken:body.confirmation_token as string,mutationId:body.mutation_id as string},operation === 'move');
      return c.json({identity,...payload});
    } catch (error) {
      if (error instanceof ChannelMoveError) return jsonError(c,error.status,error.code,error.message,identity);
      const code = (error as {code?:string}).code;
      if (['23505','23503','40001','40P01'].includes(code || '')) return jsonError(c,409,'channel_move_conflict','Channel, content or access changed; refresh the preview and retry',identity);
      throw error;
    }
  });
}

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/reorder', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const requestedPosition = Number(body.position);
  if (!Number.isInteger(requestedPosition) || requestedPosition < 1) {
    return validationError(c, identity, [{ path: 'position', code: 'invalid', message: 'position must be a positive 1-based integer' }]);
  }

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.manage',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.manage');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const reordered = await reorderFlightDeckPgChannel({
      workspaceId: context.workspace.id,
      channelId,
      position: requestedPosition,
    }, sql);
    if (!reordered) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'channel.reorder',
      resourceType: 'channel',
      resourceId: reordered.channel.id,
      metadata: {
        previous_position: reordered.previousPosition,
        position: reordered.position,
        requested_position: requestedPosition,
        changed: reordered.changed,
      },
    }, sql);
    const outbox = [];
    if (reordered.changed) {
      for (const channel of reordered.channels) {
        outbox.push(await createFlightDeckPgChannelOutboxEvent({
          workspaceId: context.workspace.id,
          scopeId: channel.scope_id,
          channelId: channel.id,
          actorId: context.actor.id,
          eventType: 'flightdeck_pg.channel.reordered',
          entityId: channel.id,
          operation: 'updated',
          payload: {
            channel_id: channel.id,
            scope_id: channel.scope_id,
            position: channel.position,
            moved_channel_id: reordered.channel.id,
          },
        }, sql));
      }
    }
    return { ...reordered, auditId, outbox };
  });

  if (!payload) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  return c.json({
    identity,
    channel: serializeFlightDeckPgChannel(payload.channel),
    previous_position: payload.previousPosition,
    position: payload.position,
    requested_position: requestedPosition,
    channel_count: payload.channels.length,
    changed: payload.changed,
    audit: { event_id: payload.auditId, operation: 'channel.reorder', actor_npub: auth.userNpub },
    outbox: payload.outbox.map((event) => ({ id: event.id, row_version: event.row_version })),
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/channels/:channelId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.manage',
    resource: { type: 'channel', channelId },
  }, undefined, { archivedLifecycle: true });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.manage');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    await sql`SELECT epoch FROM flightdeck_pg_record_clock WHERE workspace_id=${context.workspace.id} FOR UPDATE`;
    const current = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id, permission: 'channel.manage', resource: { type: 'channel', channelId } }, sql, { archivedLifecycle: true });
    if (!current.allowed) return { denied: current };
    const [existing] = await sql`SELECT * FROM flightdeck_pg_channels WHERE workspace_id=${context.workspace.id} AND id=${channelId} FOR UPDATE`;
    if (existing?.archived_at) return { channel: existing as any, auditId: null };

    const channel = await archiveFlightDeckPgChannel({
      workspaceId: context.workspace.id,
      channelId,
    }, sql);
    if (!channel) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'channel.delete',
      resourceType: 'channel',
      resourceId: channel.id,
    }, sql);
    await createFlightDeckPgChannelOutboxEvent({workspaceId:context.workspace.id,scopeId:channel.scope_id,channelId:channel.id,actorId:context.actor.id,eventType:'channel.archived',entityId:channel.id,operation:'archived',payload:{}},sql);
    return { channel, auditId };
  });

  if (payload?.denied) return authorizationError(c, payload.denied, identity, 'channel.manage');
  if (!payload) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  return c.json({
    identity,
    channel: serializeFlightDeckPgChannel(payload.channel),
    audit: { event_id: payload.auditId, operation: 'channel.delete', actor_npub: auth.userNpub },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/grants', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.grants.read',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.grants.read');

  const grants = await listFlightDeckPgChannelGrants(context.workspace.id, channelId);
  return c.json({
    identity,
    channel_id: channelId,
    grants: serializeFlightDeckPgGrantBundles(grants),
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/grants', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const fields: { path: string; code: string; message: string }[] = [];
  const grantRequest = parseChannelGrantRequest(body, fields);
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.grants.manage',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.grants.manage');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  if (channel.kind === 'dm' && channel.participant_npubs?.length === 1) return jsonError(c, 403, 'self_dm_private', 'Note to self cannot be shared', identity);

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const grants = grantRequest!.accessLevel
        ? await replaceFlightDeckPgChannelGrantBundle({
            workspaceId: context.workspace.id,
            channel,
            principalType: grantRequest!.principalType,
            principalId: grantRequest!.principalId,
            permissions: grantRequest!.permissions,
            createdByActorId: context.actor.id,
          }, sql)
        : await createFlightDeckPgChannelGrants({
            workspaceId: context.workspace.id,
            channel,
            principalType: grantRequest!.principalType,
            principalId: grantRequest!.principalId,
            permissions: grantRequest!.permissions,
            createdByActorId: context.actor.id,
          }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'channel_grant.create',
        resourceType: 'channel',
        resourceId: channel.id,
        metadata: {
          principal_type: grantRequest!.principalType,
          principal_id: grantRequest!.principalId,
          access_level: grantRequest!.accessLevel ?? 'custom',
          permissions: grantRequest!.permissions,
        },
      }, sql);
      return { grants, auditId };
    });

    return c.json({
      identity,
      grant: serializeFlightDeckPgGrant(payload.grants[0], grantRequest!.permissions),
      grants: serializeFlightDeckPgGrantBundles(payload.grants),
      audit: {
        event_id: payload.auditId,
        operation: 'channel_grant.create',
        actor_npub: auth.userNpub,
      },
    }, 201);
  } catch (error) {
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Channel grants could not be created', identity);
  }
});

flightDeckPgRouter.put('/workspaces/:workspaceId/channels/:channelId/grants/:principalType/:principalId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');
  const requestedPrincipalType = String(c.req.param('principalType') || '').trim();
  const principalType = normalizeGrantPrincipalType(requestedPrincipalType);
  const principalId = String(c.req.param('principalId') || '').trim();

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const requestedAccessLevel = String(body.access_level || '').trim().toLowerCase();
  const permissions = isFlightDeckPgStandardAccessLevel(requestedAccessLevel)
    ? flightDeckPgPermissionsForAccessLevel(requestedAccessLevel)
    : (Array.isArray(body.permissions) ? body.permissions.map((permission) => String(permission).trim()) : []);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!principalType || !principalTypes.has(requestedPrincipalType)) fields.push({ path: 'principal_type', code: 'invalid', message: 'principal_type must be person or group' });
  if (!principalId) fields.push({ path: 'principal_id', code: 'required', message: 'principal_id must be a non-empty UUID string' });
  if (permissions.length === 0) fields.push({ path: 'permissions', code: 'required', message: 'permissions or access_level must describe View, Contribute, or Manage' });
  for (const permission of permissions) {
    if (!isFlightDeckPgChannelPermission(permission)) {
      fields.push({ path: 'permissions', code: 'invalid', message: `${permission} is not a channel-anchored Flight Deck PG permission` });
    }
  }
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.grants.manage',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.grants.manage');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  if (channel.kind === 'dm' && channel.participant_npubs?.length === 1) return jsonError(c, 403, 'self_dm_private', 'Note to self cannot be shared', identity);

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const grants = await replaceFlightDeckPgChannelGrantBundle({
        workspaceId: context.workspace.id,
        channel,
        principalType: principalType!,
        principalId,
        permissions: permissions as FlightDeckPgPermission[],
        createdByActorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'channel_grant.update',
        resourceType: 'channel',
        resourceId: channel.id,
        metadata: { principal_type: principalType, principal_id: principalId, access_level: requestedAccessLevel || 'custom', permissions },
      }, sql);
      return { grants, auditId };
    });

    return c.json({
      identity,
      grant: serializeFlightDeckPgGrant(payload.grants[0], permissions as FlightDeckPgPermission[]),
      grants: serializeFlightDeckPgGrantBundles(payload.grants),
      audit: { event_id: payload.auditId, operation: 'channel_grant.update', actor_npub: auth.userNpub },
    });
  } catch (error) {
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Channel grants could not be updated', identity);
  }
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/channels/:channelId/grants/:principalType/:principalId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');
  const requestedPrincipalType = String(c.req.param('principalType') || '').trim();
  const principalType = normalizeGrantPrincipalType(requestedPrincipalType);
  const principalId = String(c.req.param('principalId') || '').trim();

  const fields: { path: string; code: string; message: string }[] = [];
  if (!principalType || !principalTypes.has(requestedPrincipalType)) fields.push({ path: 'principal_type', code: 'invalid', message: 'principal_type must be person or group' });
  if (!principalId) fields.push({ path: 'principal_id', code: 'required', message: 'principal_id must be a non-empty UUID string' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.grants.manage',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.grants.manage');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const revoked = await revokeFlightDeckPgChannelGrantBundle({
      workspaceId: context.workspace.id,
      channelId,
      principalType: principalType!,
      principalId,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'channel_grant.delete',
      resourceType: 'channel',
      resourceId: channel.id,
      metadata: { principal_type: principalType, principal_id: principalId, revoked },
    }, sql);
    return { revoked, auditId };
  });

  return c.json({
    identity,
    revoked: payload.revoked,
    audit: { event_id: payload.auditId, operation: 'channel_grant.delete', actor_npub: auth.userNpub },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/threads', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');

  const threads = await listFlightDeckPgChannelThreads({
    workspaceId: context.workspace.id,
    channelId,
    limit: parseLimit(c),
    includeArchived: c.req.query('include_archived') === 'true',
  });
  return c.json({
    identity,
    channel_id: channelId,
    threads: threads.map(serializeFlightDeckPgThread),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/threads', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const titleValidation = validateFlightDeckPgThreadTitle(body.title);
  const title = titleValidation.title;
  const sourceMessageId = typeof body.source_message_id === 'string' && body.source_message_id.trim()
    ? body.source_message_id.trim()
    : null;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (titleValidation.error) fields.push({ path: 'title', code: title ? 'too_long' : 'required', message: titleValidation.error });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  const adoptSource = body.adopt_source_message === true;
  if (body.adopt_source_message !== undefined && typeof body.adopt_source_message !== 'boolean') fields.push({ path: 'adopt_source_message', code: 'invalid', message: 'adopt_source_message must be boolean' });
  if (adoptSource && (!sourceMessageId || !isUuid(sourceMessageId))) fields.push({ path: 'source_message_id', code: 'required', message: 'A valid source_message_id is required for adoption' });
  if (adoptSource && (typeof body.source_row_version !== 'number' || !Number.isSafeInteger(body.source_row_version) || body.source_row_version < 1)) fields.push({ path: 'source_row_version', code: 'required', message: 'source_row_version must be a positive integer for adoption' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

  const sourceMessage = sourceMessageId ? await resolveFlightDeckPgMessage(context.workspace.id, sourceMessageId) : null;
  if (sourceMessageId && (!sourceMessage || sourceMessage.channel_id !== channel.id)) {
    return jsonError(c, 404, 'source_message_not_found', 'Flight Deck PG source message not found in this channel', identity);
  }

  if (adoptSource) {
    try {
      const adopted = await getDb().begin(tx => adoptFlightDeckPgThreadSource({ workspaceId: context.workspace.id,
        appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, actorId: context.actor.id, channel,
        sourceMessageId: sourceMessageId!, sourceRowVersion: body.source_row_version as number, title, metadata: metadata ?? undefined }, asDbClient(tx)));
      // Read the normal serializer inputs, preserving creator identity and original signature provenance.
      const message = await resolveFlightDeckPgMessage(context.workspace.id, adopted.message.id);
      return c.json({ identity, thread: serializeFlightDeckPgThread(adopted.thread), message: serializeFlightDeckPgMessage(message ?? adopted.message),
        idempotent_replay: adopted.replayed,
        audit: adopted.auditId ? { event_id: adopted.auditId, operation: 'thread.source_adopt', actor_npub: auth.userNpub } : null,
        outbox: adopted.outbox, message_outbox: adopted.messageOutbox, view_state_outbox: adopted.viewStateOutbox }, adopted.replayed ? 200 : 201);
    } catch (error) {
      if (error instanceof ThreadAdoptionError) return jsonError(c, error.status, error.code, error.message, identity);
      throw error;
    }
  }

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const thread = await createFlightDeckPgThread({
      ...(getSyncRewrite(c)?.recordId ? { id: getSyncRewrite(c)!.recordId } : {}),
      workspaceId: context.workspace.id,
      channel,
      title,
      sourceMessageId,
      latest: typeof body.latest === 'string' ? body.latest : sourceMessage?.body ?? null,
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'thread.create',
      resourceType: 'thread',
      resourceId: thread.id,
      metadata: { channel_id: channel.id, scope_id: channel.scope_id, source_message_id: sourceMessageId },
    }, sql);
    const outbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: thread.scope_id,
      channelId: thread.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.thread.created',
      entityType: 'thread',
      entityId: thread.id,
      operation: 'created',
      entityRowVersion: thread.row_version,
      payload: { thread_id: thread.id, source_message_id: sourceMessageId },
    }, sql);
    return { thread, auditId, outbox };
  });

  return c.json({
    identity,
    thread: serializeFlightDeckPgThread(payload.thread),
    audit: { event_id: payload.auditId, operation: 'thread.create', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  }, 201);
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/threads/:parentThreadId/branches', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');
  const parentThreadId = c.req.param('parentThreadId');
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const branchPointMessageId = typeof body.branch_point_message_id === 'string' ? body.branch_point_message_id.trim() : '';
  const clientRequestId = typeof body.client_request_id === 'string' ? body.client_request_id.trim() : '';
  const metadata = optionalObject(body.metadata);
  const requestedTitle = body.title === undefined ? null : validateFlightDeckPgThreadTitle(body.title);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!branchPointMessageId) fields.push({ path: 'branch_point_message_id', code: 'required', message: 'branch_point_message_id is required' });
  if (!clientRequestId) fields.push({ path: 'client_request_id', code: 'required', message: 'client_request_id is required' });
  if (clientRequestId.length > MESSAGE_CLIENT_REQUEST_ID_MAX_LENGTH) fields.push({ path: 'client_request_id', code: 'too_long', message: `client_request_id must be at most ${MESSAGE_CLIENT_REQUEST_ID_MAX_LENGTH} characters` });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (requestedTitle?.error) fields.push({ path: 'title', code: requestedTitle.title ? 'too_long' : 'required', message: requestedTitle.error });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const [channel, parentThread] = await Promise.all([
    resolveFlightDeckPgChannel(context.workspace.id, channelId),
    resolveFlightDeckPgThread(context.workspace.id, parentThreadId),
  ]);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  if (!parentThread || parentThread.channel_id !== channelId || parentThread.scope_id !== channel.scope_id) {
    return jsonError(c, 404, 'parent_thread_not_found', 'Parent thread not found in this channel', identity);
  }

  let parentTranscript;
  try {
    parentTranscript = await listEffectiveFlightDeckPgThreadMessages({
      workspaceId: context.workspace.id,
      channelId,
      threadId: parentThreadId,
      messageId: branchPointMessageId,
      limit: 1,
    });
  } catch (error) {
    return jsonError(c, 409, 'thread_lineage_invalid', error instanceof Error ? error.message : 'Parent thread lineage could not be resolved', identity);
  }
  const branchPoint = parentTranscript.find((message) => message.id === branchPointMessageId);
  if (!branchPoint) {
    return jsonError(c, 404, 'branch_point_not_found', 'Branch point is not in the parent thread effective transcript', identity);
  }

  const title = requestedTitle?.title || deriveFlightDeckPgThreadTitle(`Branch: ${parentThread.title}`);
  const requestHash = createHash('sha256').update(JSON.stringify({
    channel_id: channelId,
    parent_thread_id: parentThreadId,
    branch_point_message_id: branchPointMessageId,
    title,
    metadata: metadata ?? {},
  })).digest('hex');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    await lockFlightDeckPgThreadIdempotencyKey({ workspaceId: context.workspace.id, actorId: context.actor.id, clientRequestId }, sql);
    const existing = await resolveFlightDeckPgThreadByClientRequestId({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      clientRequestId,
    }, sql);
    if (existing) {
      return existing.client_request_hash === requestHash
        ? { replayed: true as const, thread: existing, auditId: null, outbox: null }
        : { conflict: true as const };
    }
    const thread = await createFlightDeckPgThreadBranch({
      workspaceId: context.workspace.id,
      channel,
      parentThreadId,
      branchPointMessageId,
      title,
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
      clientRequestId,
      clientRequestHash: requestHash,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'thread.branch',
      resourceType: 'thread',
      resourceId: thread.id,
      metadata: { channel_id: channelId, scope_id: channel.scope_id, parent_thread_id: parentThreadId, branch_point_message_id: branchPointMessageId, client_request_id: clientRequestId },
    }, sql);
    const outbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: channel.scope_id,
      channelId,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.thread.created',
      entityType: 'thread',
      entityId: thread.id,
      operation: 'branched',
      entityRowVersion: thread.row_version,
      payload: { thread_id: thread.id, parent_thread_id: parentThreadId, branch_point_message_id: branchPointMessageId },
    }, sql);
    return { replayed: false as const, thread, auditId, outbox };
  });
  if ('conflict' in payload) return jsonError(c, 409, 'idempotency_conflict', 'client_request_id was already used for a different branch', identity);
  return c.json({
    identity,
    thread: serializeFlightDeckPgThread(payload.thread),
    replayed: payload.replayed,
    created: !payload.replayed,
    audit: payload.auditId ? { event_id: payload.auditId, operation: 'thread.branch', actor_npub: auth.userNpub } : null,
    outbox: payload.outbox,
  }, payload.replayed ? 200 : 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/threads/:threadId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const thread = await resolveFlightDeckPgThread(context.workspace.id, c.req.param('threadId'));
  if (!thread) return jsonError(c, 404, 'thread_not_found', 'Flight Deck PG thread not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId: thread.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  if (context.actor.kind !== 'human' && !(await isFlightDeckPgThreadParticipant({
    workspaceId: context.workspace.id,
    threadId: thread.id,
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
  }))) {
    return jsonError(c, 403, 'thread_participation_required', 'Bot must participate in the thread to read its title', identity);
  }
  return c.json({ identity, thread: serializeFlightDeckPgThread(thread) });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/threads/:threadId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const { update, fields } = validateFlightDeckPgThreadUpdate(body);
  if (fields.length) return validationError(c, identity, fields);

  const existing = await resolveFlightDeckPgThread(context.workspace.id, c.req.param('threadId'));
  if (!existing) return jsonError(c, 404, 'thread_not_found', 'Flight Deck PG thread not found', identity);
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: existing.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  if (context.actor.kind !== 'human' && !(await isFlightDeckPgThreadParticipant({
    workspaceId: context.workspace.id,
    threadId: existing.id,
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
  }))) {
    return jsonError(c, 403, 'thread_participation_required', 'Bot must participate in the thread to update it', identity);
  }

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const thread = await updateFlightDeckPgThread({
      workspaceId: context.workspace.id,
      threadId: existing.id,
      title: update.title,
      metadata: update.metadata,
      actorId: context.actor.id,
      rowVersion: update.row_version,
    }, sql);
    if (!thread) return null;
    const operation = update.metadata === undefined ? 'thread.rename' : 'thread.update';
    const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: operation, resourceType: 'thread', resourceId: thread.id, metadata: { channel_id: thread.channel_id, scope_id: thread.scope_id, row_version: thread.row_version, changed_fields: Object.keys(update).filter(key => key !== 'row_version') } }, sql);
    const outbox = await createFlightDeckPgChatOutboxEvent({ workspaceId: context.workspace.id, scopeId: thread.scope_id, channelId: thread.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.thread.updated', entityType: 'thread', entityId: thread.id, operation: update.metadata === undefined ? 'renamed' : 'updated', entityRowVersion: thread.row_version, payload: update.metadata === undefined ? { thread_id: thread.id, title: thread.title } : { thread_id: thread.id, title: thread.title, thread: serializeFlightDeckPgThread(thread) } }, sql);
    return { thread, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Thread row_version is stale', identity);
  return c.json({ identity, thread: serializeFlightDeckPgThread(payload.thread), audit: { event_id: payload.auditId, operation: update.metadata === undefined ? 'thread.rename' : 'thread.update', actor_npub: auth.userNpub }, outbox: payload.outbox });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/threads/:threadId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const threadId = c.req.param('threadId');
  const rowVersion = optionalRowVersion({ row_version: c.req.query('row_version') });
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);

  const thread = await resolveFlightDeckPgThread(context.workspace.id, threadId);
  if (!thread) return jsonError(c, 404, 'thread_not_found', 'Flight Deck PG thread not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: thread.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const deleted = await deleteFlightDeckPgThread({
      workspaceId: context.workspace.id,
      threadId,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!deleted) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'thread.delete',
      resourceType: 'thread',
      resourceId: deleted.id,
      metadata: { channel_id: deleted.channel_id, scope_id: deleted.scope_id, row_version: deleted.row_version },
    }, sql);
    const outbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: deleted.scope_id,
      channelId: deleted.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.thread.deleted',
      entityType: 'thread',
      entityId: deleted.id,
      operation: 'deleted',
      entityRowVersion: deleted.row_version,
      payload: { thread_id: deleted.id },
    }, sql);
    return { thread: deleted, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Thread row_version is stale', identity);

  return c.json({
    identity,
    thread: serializeFlightDeckPgThread(payload.thread),
    audit: { event_id: payload.auditId, operation: 'thread.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/threads/:threadId/archive', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const threadId = c.req.param('threadId');
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const archived = body.archived === true;
  if (body.archived !== true && body.archived !== false) {
    return validationError(c, identity, [{ path: 'archived', code: 'invalid', message: 'archived must be true or false' }]);
  }
  const rowVersion = optionalRowVersion({ row_version: body.row_version });
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);

  const thread = await resolveFlightDeckPgThread(context.workspace.id, threadId);
  if (!thread) return jsonError(c, 404, 'thread_not_found', 'Flight Deck PG thread not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: thread.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const updated = await setFlightDeckPgThreadArchived({
      workspaceId: context.workspace.id,
      threadId,
      archived,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!updated) return null;
    const operation = archived ? 'thread.archive' : 'thread.unarchive';
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: operation,
      resourceType: 'thread',
      resourceId: updated.id,
      metadata: { channel_id: updated.channel_id, scope_id: updated.scope_id, row_version: updated.row_version },
    }, sql);
    const outbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: updated.scope_id,
      channelId: updated.channel_id,
      actorId: context.actor.id,
      eventType: archived ? 'flightdeck_pg.thread.archived' : 'flightdeck_pg.thread.unarchived',
      entityType: 'thread',
      entityId: updated.id,
      operation: archived ? 'archived' : 'unarchived',
      entityRowVersion: updated.row_version,
      payload: { thread_id: updated.id, archived },
    }, sql);
    return { thread: updated, auditId, outbox, operation };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Thread row_version is stale', identity);

  return c.json({
    identity,
    thread: serializeFlightDeckPgThread(payload.thread),
    audit: { event_id: payload.auditId, operation: payload.operation, actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workspace-report', async (c) => {
  c.header('Cache-Control', 'no-store');
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  try {
    return await getDb().begin('isolation level repeatable read read only', async (tx) => {
      const sql = asDbClient(tx);
      await sql`SET LOCAL statement_timeout = '10s'`;
      const result = await requireFlightDeckPgContext(c, auth.userNpub, sql);
      if ('response' in result) return result.response;
      const { context, identity } = result;
      const params = parseWorkspaceReportQuery(new URL(c.req.url).searchParams);
      if (!params) return validationError(c, identity, [{ path: 'query', code: 'invalid', message: 'Expected range=7d|30d|90d|all, optional top_n integer 1..50 and storage=workspace' }]);
      const requestedApps = [c.req.header('x-flightdeck-pg-app-npub'), c.req.query('app_npub')].filter(Boolean);
      if (requestedApps.some(app => app !== context.workspace.app_npub)) return jsonError(c, 403, 'workspace_app_mismatch', 'Workspace app identity does not match', identity);
      if (params.storage) {
        const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub,
          appNpub: context.workspace.app_npub, workspaceId: context.workspace.id,
          permission: 'workspace.manage', resource: { type: 'workspace' } }, sql);
        if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.manage');
      }
      const report = await readFlightDeckPgWorkspaceReport({ workspaceId: context.workspace.id,
        actorId: context.actor.id, groupIds: context.groupIds, ...params }, sql);
      if (params.storage) {
        report.storage = await readWorkspaceStorage(context.workspace.id, report.as_of, sql);
        if (Buffer.byteLength(JSON.stringify(report)) > 65536) throw new WorkspaceReportError('report_too_large');
      }
      return c.json({ identity, ...report });
    });
  } catch (error) {
    // Do not expose query text, denied resource IDs, counts or partial data.
    const code = error instanceof WorkspaceReportError ? error.code : 'report_unavailable';
    return c.json({ code, error: 'Workspace report unavailable' }, 503);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/message-activity', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  return getDb().begin('isolation level repeatable read read only', async (tx) => {
    const sql = asDbClient(tx);
    const result = await requireFlightDeckPgContext(c, auth.userNpub, sql);
    if ('response' in result) return result.response;
    const { context, identity } = result;
    const requestedApp = c.req.header('x-flightdeck-pg-app-npub') || c.req.query('app_npub');
    if (requestedApp && requestedApp !== context.workspace.app_npub) {
      return jsonError(c, 403, 'workspace_app_mismatch', 'Workspace app identity does not match', identity);
    }
    const range = parseMessageActivityRange(c.req.query('range'));
    if (!range) return validationError(c, identity, [{ path: 'query.range', code: 'invalid', message: 'range must be 7d, 30d, or all' }]);
    const activity = await readFlightDeckPgMessageActivity({
      workspaceId: context.workspace.id, actorId: context.actor.id, groupIds: context.groupIds, range,
    }, sql);
    c.header('Cache-Control', 'no-store');
    return c.json({ identity, ...activity });
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/messages', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');
  const threadId = c.req.query('thread_id') || null;
  const effectiveTranscript = c.req.query('effective_transcript') === 'true';
  const cursor = decodeFlightDeckPgMessageCursor(c.req.query('cursor'));
  if (!cursor) return validationError(c, identity, [{ path: 'query.cursor', code: 'invalid', message: 'cursor must be an opaque message cursor returned by this endpoint' }]);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');

  if (threadId) {
    const thread = await resolveFlightDeckPgThread(context.workspace.id, threadId);
    if (!thread || thread.channel_id !== channelId) {
      return jsonError(c, 404, 'thread_not_found', 'Flight Deck PG thread not found in this channel', identity);
    }
  }

  const limit = parseLimit(c);
  if (effectiveTranscript && !threadId) {
    return validationError(c, identity, [{ path: 'query.effective_transcript', code: 'requires_thread', message: 'effective_transcript=true requires thread_id' }]);
  }
  let rows;
  try {
    rows = effectiveTranscript
      ? await listEffectiveFlightDeckPgThreadMessages({
          workspaceId: context.workspace.id,
          channelId,
          threadId: threadId!,
          limit: limit + 1,
          afterCreatedAt: cursor.createdAt,
          afterId: cursor.id,
        })
      : await listFlightDeckPgChannelMessages({
          workspaceId: context.workspace.id,
          channelId,
          threadId,
          limit: limit + 1,
          afterCreatedAt: cursor.createdAt,
          afterId: cursor.id,
        });
  } catch (error) {
    return jsonError(c, 409, 'thread_lineage_invalid', error instanceof Error ? error.message : 'Thread lineage could not be resolved', identity);
  }
  const hasMore = rows.length > limit;
  const messages = hasMore ? rows.slice(0, limit) : rows;
  return c.json({
    identity,
    channel_id: channelId,
    thread_id: threadId,
    effective_transcript: effectiveTranscript,
    messages: effectiveTranscript
      ? messages.map((message) => serializeFlightDeckPgEffectiveMessage(message as Parameters<typeof serializeFlightDeckPgEffectiveMessage>[0]))
      : messages.map(serializeFlightDeckPgMessage),
    next_cursor: hasMore && messages.length ? encodeFlightDeckPgMessageCursor(messages[messages.length - 1]!) : null,
    cursor_semantics: { version: 1, order: 'created_at ASC, id ASC' },
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/messages', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (!e1State && body.e1 !== undefined) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not encrypted; E1 writes require a greenfield encrypted workspace', identity);
  }
  if (e1State) {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.write',
      resource: { type: 'channel', channelId },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

    const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
    if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

    try {
      rejectE1PlaintextFields(body, ['e1', 'expected_policy_generation', 'expected_membership_revision', 'thread_id', 'create_thread']);
      if (!body.e1 || typeof body.e1 !== 'object' || Array.isArray(body.e1)) {
        throw new E1HttpError(422, 'plaintext_write_rejected', 'encrypted workspaces require e1 object');
      }
      const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
      const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
      const requestedThreadId = typeof body.thread_id === 'string' && body.thread_id.trim() ? body.thread_id.trim() : null;
      const createThread = body.create_thread === true;
      if (body.create_thread !== undefined && typeof body.create_thread !== 'boolean') {
        return validationError(c, identity, [{ path: 'create_thread', code: 'invalid', message: 'create_thread must be a boolean' }]);
      }
      if (createThread && requestedThreadId) {
        return validationError(c, identity, [{ path: 'thread_id', code: 'conflict', message: 'thread_id cannot be combined with create_thread' }]);
      }
      if (requestedThreadId) {
        const existingThread = await resolveFlightDeckPgThread(context.workspace.id, requestedThreadId);
        if (!existingThread || existingThread.channel_id !== channel.id) {
          return jsonError(c, 404, 'thread_not_found', 'Flight Deck PG thread not found in this channel', identity);
        }
      }
      const threadMode: 'none' | 'root' | 'reply' = createThread ? 'root' : requestedThreadId ? 'reply' : 'none';
      const admission = await verifyE1ContentAdmission({
        e1: body.e1 as Record<string, unknown>,
        route: {
          workspaceId: context.workspace.id,
          family: 'message',
          channelId: channel.id,
          scopeId: channel.scope_id,
          operation: 'create',
          threadMode,
          threadId: requestedThreadId,
        },
        actorPubkey: npubToHex(auth.userNpub),
        state: e1State,
        nowSeconds: Math.floor(Date.now() / 1000),
      });

      const e1Payload = await getDb().begin(async (tx) => {
        const sql = asDbClient(tx);
        // Fence first: authorisation below sees any removal serialised ahead of this write.
        await lockWorkspaceE1(context.workspace.id, sql);
        const txDecision = await authorizeFlightDeckPgOperation({
          actorNpub: auth.userNpub,
          appNpub: context.workspace.app_npub,
          workspaceId: context.workspace.id,
          permission: 'channel.write',
          resource: { type: 'channel', channelId: channel.id },
        }, sql);
        if (!txDecision.allowed) {
          throw new E1HttpError(403, 'permission_denied', 'Actor does not have channel.write permission', {
            required_permission: 'channel.write',
            reason: txDecision.reason,
          });
        }
        const writeState = await checkE1WriteState({
          workspaceId: context.workspace.id,
          appNpub: context.workspace.app_npub,
          channelId: channel.id,
          admission,
          expectedPolicyGeneration,
          expectedMembershipRevision,
          recordTable: 'flightdeck_pg_messages',
          threadMustBeNew: createThread,
        }, sql);
        if (writeState.kind === 'replay') {
          const existingMessage = await resolveFlightDeckPgMessage(context.workspace.id, writeState.recordId, sql);
          const existingThread = existingMessage?.thread_id
            ? await resolveFlightDeckPgThread(context.workspace.id, existingMessage.thread_id, sql)
            : null;
          return {
            replayed: true as const,
            message: existingMessage!,
            thread: existingThread,
            receipts: { content: writeState.contentReceipt, instruction: writeState.instructionReceipt },
          };
        }

        const createdThread = createThread
          ? await createFlightDeckPgThread({
              id: admission.header.thread_uuid,
              workspaceId: context.workspace.id,
              channel,
              title: E1_PLACEHOLDER,
              latest: E1_PLACEHOLDER,
              metadata: { e1: { v: 1, encrypted: true, source_message_id: admission.header.record_uuid } },
              actorId: context.actor.id,
            }, sql)
          : null;
        const message = await createFlightDeckPgMessage({
          id: admission.header.record_uuid,
          workspaceId: context.workspace.id,
          channel,
          body: E1_PLACEHOLDER,
          threadId: createdThread?.id ?? requestedThreadId,
          metadata: { e1: admission.metadataE1 },
          actorId: context.actor.id,
          clientRequestId: null,
          clientRequestHash: null,
        }, sql);
        Object.assign(message, {
          created_by_actor_npub: auth.userNpub,
          created_by_actor_label: context.actor.display_name,
        });
        const thread = createdThread
          ? await attachFlightDeckPgThreadSourceMessage({
              workspaceId: context.workspace.id,
              threadId: createdThread.id,
              sourceMessageId: message.id,
              latest: E1_PLACEHOLDER,
              actorId: context.actor.id,
            }, sql)
          : requestedThreadId
            ? await touchFlightDeckPgThreadAfterMessage({
                workspaceId: context.workspace.id,
                threadId: requestedThreadId,
                latest: E1_PLACEHOLDER,
                actorId: context.actor.id,
              }, sql)
            : null;
        const activity = thread
          ? await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'thread', resourceId: thread.id }, sql)
          : null;
        if (activity && thread) thread.activity_version = activity.resource.activity_version;
        const viewStateOutbox = activity
          ? await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql)
          : null;

        const receipts = await persistE1Write({
          workspaceId: context.workspace.id,
          family: 'message',
          channelId: channel.id,
          scopeId: channel.scope_id,
          threadId: message.thread_id,
          admission,
          recordRowVersion: message.row_version,
          actorId: context.actor.id,
          dispatchedRecipients: writeState.dispatchedRecipients,
        }, sql);

        const messageAuditId = await writeFlightDeckPgAudit({
          workspaceId: context.workspace.id,
          actorId: context.actor.id,
          action: 'message.create',
          resourceType: 'message',
          resourceId: message.id,
          metadata: { channel_id: channel.id, scope_id: channel.scope_id, thread_id: message.thread_id, e1_encrypted: true },
        }, sql);
        const messageOutbox = await createFlightDeckPgChatOutboxEvent({
          workspaceId: context.workspace.id,
          scopeId: message.scope_id,
          channelId: message.channel_id,
          actorId: context.actor.id,
          eventType: 'flightdeck_pg.message.created',
          entityType: 'message',
          entityId: message.id,
          operation: 'created',
          entityRowVersion: message.row_version,
          payload: {
            event_type: 'message.created',
            e1_encrypted: true,
            workspace_id: message.workspace_id,
            scope_id: message.scope_id,
            channel_id: message.channel_id,
            thread_id: message.thread_id,
            entity_type: 'message',
            entity_id: message.id,
            actor_id: context.actor.id,
            actor_npub: auth.userNpub,
            created_at: message.created_at,
            e1: {
              v: 1,
              epoch: admission.header.epoch,
              key_id: admission.header.key_id,
              policy_generation: admission.header.policy_generation,
              revision_write_uuid: admission.header.revision_write_uuid,
              content_digest: admission.manifest.content_digest,
              m_event_id: admission.mEvent.id,
              ...(receipts.instructionReceipt
                ? {
                    instruction_uuid: receipts.instructionReceipt.instruction_uuid,
                    instruction_status: receipts.instructionReceipt.status,
                  }
                : {}),
            },
            e1_notify_pubkeys: admission.manifest.notify_pubkeys,
          },
        }, sql);

        let threadOutbox = null;
        let threadOperation: 'thread.create' | 'thread.update' | null = null;
        if (thread) {
          threadOperation = createdThread ? 'thread.create' : 'thread.update';
          await writeFlightDeckPgAudit({
            workspaceId: context.workspace.id,
            actorId: context.actor.id,
            action: threadOperation,
            resourceType: 'thread',
            resourceId: thread.id,
            metadata: { channel_id: channel.id, scope_id: channel.scope_id, source_message_id: thread.source_message_id, message_id: message.id, e1_encrypted: true },
          }, sql);
          threadOutbox = await createFlightDeckPgChatOutboxEvent({
            workspaceId: context.workspace.id,
            scopeId: thread.scope_id,
            channelId: thread.channel_id,
            actorId: context.actor.id,
            eventType: createdThread ? 'flightdeck_pg.thread.created' : 'flightdeck_pg.thread.updated',
            entityType: 'thread',
            entityId: thread.id,
            operation: createdThread ? 'created' : 'updated',
            entityRowVersion: thread.row_version,
            payload: {
              e1_encrypted: true,
              thread_id: thread.id,
              source_message_id: thread.source_message_id,
              activity_version: Number(thread.activity_version),
            },
          }, sql);
        }
        return {
          replayed: false as const,
          message,
          thread,
          receipts: { content: receipts.contentReceipt, instruction: receipts.instructionReceipt },
          auditId: messageAuditId,
          outbox: messageOutbox,
          threadOutbox,
          viewStateOutbox,
          threadOperation,
        };
      });

      if (e1Payload.replayed) {
        return c.json({
          identity,
          message: serializeFlightDeckPgMessage(e1Payload.message),
          ...(e1Payload.thread ? { thread: serializeFlightDeckPgThread(e1Payload.thread) } : {}),
          e1_receipts: e1Payload.receipts,
          created: false,
          replayed: true,
        }, 200);
      }

      await evaluateFlightDeckPgNotificationOutboxEvent(e1Payload.outbox.id).catch(() => undefined);
      return c.json({
        identity,
        message: serializeFlightDeckPgMessage(e1Payload.message),
        ...(e1Payload.thread ? { thread: serializeFlightDeckPgThread(e1Payload.thread) } : {}),
        e1_receipts: e1Payload.receipts,
        audit: { event_id: e1Payload.auditId, operation: 'message.create', actor_npub: auth.userNpub },
        outbox: e1Payload.outbox,
        ...(e1Payload.threadOutbox ? { thread_outbox: e1Payload.threadOutbox } : {}),
        ...(e1Payload.viewStateOutbox ? { view_state_outbox: e1Payload.viewStateOutbox } : {}),
        ...(e1Payload.threadOperation ? { thread_operation: e1Payload.threadOperation } : {}),
        attachment_links: [],
        created: true,
        replayed: false,
      }, 201);
    } catch (error) {
      return e1JsonError(c, error, identity);
    }
  }

  // Sync encryption: private content arrives only as a client-sealed envelope. The server stores the
  // placeholder in plaintext columns and the opaque envelope in metadata.sync_enc.
  const syncState = await resolveSyncEncState(context.workspace.id);
  if (!syncState && (body.enc !== undefined)) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not sync-encrypted; enc writes require a fresh encrypted workspace', identity);
  }
  let syncEnvelope: SyncEnvelope | null = null;
  if (syncState) {
    try {
      rejectSyncPlaintextFields(body, ['id', 'enc', 'message_signature', 'thread_id', 'create_thread', 'mentions', 'attachments', 'client_request_id', 'origin_notification_id']);
      syncEnvelope = requireSyncEnvelope(body);
      if (!isSyncLowerUuid(body.id)) throw new SyncEncError(422, 'validation_error', 'id must be a client-allocated lowercase UUID');
    } catch (error) {
      const mapped = syncEncJsonError(c, error, identity);
      if (mapped) return mapped;
      throw error;
    }
  }
  const messageBody = syncEnvelope ? SYNC_ENC_PLACEHOLDER : String(body.body || '').trim();
  const signedBody = syncEnvelope ? syncSignedBody(syncEnvelope) : messageBody;
  const requestedThreadId = typeof body.thread_id === 'string' && body.thread_id.trim() ? body.thread_id.trim() : null;
  const createThread = body.create_thread === true;
  const metadata = syncEnvelope ? (body.attachments !== undefined ? { attachments: body.attachments } : {}) : optionalObject(body.metadata);
  const clientRequestId = typeof body.client_request_id === 'string' ? body.client_request_id.trim() : null;
  const explicitThreadTitleValidation = body.thread_title !== undefined || body.title !== undefined
    ? validateFlightDeckPgThreadTitle(body.thread_title ?? body.title)
    : null;
  const fields: { path: string; code: string; message: string }[] = [];
  const parsedAttachments = parseFlightDeckPgMessageAttachmentStorageObjectIds(metadata?.attachments);
  fields.push(...parsedAttachments.errors);
  const hasAttachments = parsedAttachments.storageObjectIds.length > 0;
  if (!messageBody && !hasAttachments) fields.push({ path: 'body', code: 'required', message: 'body must be non-empty unless metadata.attachments contains at least one attachment' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (body.client_request_id !== undefined && !clientRequestId) fields.push({ path: 'client_request_id', code: 'invalid', message: 'client_request_id must be a non-empty string when provided' });
  if (clientRequestId && clientRequestId.length > MESSAGE_CLIENT_REQUEST_ID_MAX_LENGTH) fields.push({ path: 'client_request_id', code: 'too_long', message: `client_request_id must be at most ${MESSAGE_CLIENT_REQUEST_ID_MAX_LENGTH} characters` });
  if (createThread && requestedThreadId) {
    fields.push({ path: 'thread_id', code: 'conflict', message: 'thread_id cannot be combined with create_thread' });
  }
  if (createThread && explicitThreadTitleValidation?.error) {
    fields.push({ path: 'thread_title', code: explicitThreadTitleValidation.title ? 'too_long' : 'required', message: explicitThreadTitleValidation.error });
  }
  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const parsedMentions = parseAgentMentionInputs(mentionSource, body.mentions !== undefined ? 'mentions' : 'metadata.mentions');
  fields.push(...parsedMentions.errors);
  const originNotificationId = parseOriginNotificationId(body);
  if (originNotificationId === null) fields.push(originValidationError);
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  // A named origin (deliberate self-address) must be this identity's live non-self notification in this exact thread.
  if (originNotificationId && (createThread || !await liveOrigin(getDb(), {
    workspaceId: context.workspace.id, actorId: context.actor.id, notificationId: originNotificationId, channelId, threadId: requestedThreadId,
  }))) return c.json({ identity, ...ORIGIN_INVALID }, 403);

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

  const attachmentValidation = await validateFlightDeckPgMessageAttachmentObjects({
    channelId: channel.id,
    actorNpub: auth.userNpub,
    workspaceId: context.workspace.id,
    storageObjectIds: parsedAttachments.storageObjectIds,
  });
  if (!attachmentValidation.ok) {
    return validationError(c, identity, [{
      path: 'metadata.attachments',
      code: attachmentValidation.reason === 'workspace-mismatch' ? 'workspace_mismatch' : 'not_attachable',
      message: `storage object ${attachmentValidation.storageObjectId} is not attachable in this workspace`,
    }]);
  }

  if (requestedThreadId) {
    const thread = await resolveFlightDeckPgThread(context.workspace.id, requestedThreadId);
    if (!thread || thread.channel_id !== channel.id) {
      return jsonError(c, 404, 'thread_not_found', 'Flight Deck PG thread not found in this channel', identity);
    }
  }

  const canonicalMentions: Array<{ type: 'agent'; actor_id: string; npub: string; label?: string }> = [];
  for (const mention of parsedMentions.mentions) {
    const actor = await resolveFlightDeckPgActorByNpub(mention.npub);
    if (!actor) return validationError(c, identity, [{ path: 'metadata.mentions', code: 'unknown_actor', message: 'mentioned identity is not a workspace actor' }]);
    const mentionDecision = await authorizeFlightDeckPgOperation({
      actorNpub: actor.npub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.read',
      resource: { type: 'channel', channelId },
    });
    if (!mentionDecision.allowed) return validationError(c, identity, [{ path: 'metadata.mentions', code: 'inaccessible_actor', message: 'mentioned actor is not permitted in this channel' }]);
    canonicalMentions.push({ type: 'agent' as const, actor_id: actor.id, npub: actor.npub, ...(mention.label ? { label: mention.label } : actor.display_name ? { label: actor.display_name } : {}) });
  }

  const signatureValidation = validateFlightDeckPgMessageInstructionSignature({
    value: body.message_signature,
    body: signedBody,
    actorNpub: auth.userNpub,
    workspaceId: context.workspace.id,
    channelId,
    threadId: requestedThreadId,
    mentions: canonicalMentions,
  });
  if (signatureValidation.errors.length || !signatureValidation.signature) {
    return validationError(c, identity, signatureValidation.errors);
  }
  const { [AGENT_ORIGIN_METADATA_KEY]: _clientOrigin, routine_run: _clientRun, ...clientMetadata } = metadata ?? {};
  const messageMetadata = {
    ...clientMetadata,
    ...(mentionSource !== undefined ? { mentions: canonicalMentions } : {}),
    [AGENT_INSTRUCTION_SIGNATURE_METADATA_KEY]: signatureValidation.signature,
    ...(originNotificationId ? { [AGENT_ORIGIN_METADATA_KEY]: originNotificationId } : {}),
    ...(syncEnvelope ? { sync_enc: syncEnvelope } : {}),
  };

  const clientRequestHash = clientRequestId
    ? createHash('sha256').update(JSON.stringify({
      channel_id: channel.id,
      thread_id: requestedThreadId,
      create_thread: createThread,
      body: syncEnvelope ? signedBody : messageBody,
      attachment_storage_object_ids: parsedAttachments.storageObjectIds,
    })).digest('hex')
    : null;

  let payload;
  try {
    payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
    if (syncEnvelope) await assertSyncEncWriteAllowed(context.workspace.id, syncEnvelope.epoch, sql);
    if (clientRequestId) {
      await lockFlightDeckPgMessageIdempotencyKey({ workspaceId: context.workspace.id, actorId: context.actor.id, clientRequestId }, sql);
      const existing = await resolveFlightDeckPgMessageByClientRequestId({ workspaceId: context.workspace.id, actorId: context.actor.id, clientRequestId }, sql);
      if (existing) {
        if (existing.client_request_hash !== clientRequestHash) return { conflict: true as const };
        const thread = existing.thread_id ? await resolveFlightDeckPgThread(context.workspace.id, existing.thread_id, sql) : null;
        return { replayed: true as const, message: existing, thread };
      }
    }
    const explicitThreadTitle = body.thread_title ?? body.title;
    const threadTitle = explicitThreadTitle === undefined
      ? deriveFlightDeckPgThreadTitle(messageBody)
      : explicitThreadTitleValidation!.title;
    const createdThread = createThread
      ? await createFlightDeckPgThread({
        workspaceId: context.workspace.id,
        channel,
        title: threadTitle,
        latest: messageBody,
        metadata: {},
        actorId: context.actor.id,
      }, sql)
      : null;
    const message = await createFlightDeckPgMessage({
      ...(syncEnvelope ? { id: String(body.id) } : {}),
      workspaceId: context.workspace.id,
      channel,
      body: messageBody,
      threadId: createdThread?.id ?? requestedThreadId,
      metadata: messageMetadata,
      actorId: context.actor.id,
      clientRequestId,
      clientRequestHash,
    }, sql);
    const attachmentLinks = await syncFlightDeckPgMessageAttachmentLinks({
      workspaceId: context.workspace.id,
      channelId: channel.id,
      messageId: message.id,
      storageObjectIds: parsedAttachments.storageObjectIds,
      createdByActorId: context.actor.id,
    }, sql);
    Object.assign(message, {
      created_by_actor_npub: auth.userNpub,
      created_by_actor_label: context.actor.display_name,
    });
    const thread = createdThread
      ? await attachFlightDeckPgThreadSourceMessage({
        workspaceId: context.workspace.id,
        threadId: createdThread.id,
        sourceMessageId: message.id,
        latest: message.body,
        actorId: context.actor.id,
      }, sql)
      : requestedThreadId
        ? await touchFlightDeckPgThreadAfterMessage({
          workspaceId: context.workspace.id,
          threadId: requestedThreadId,
          latest: message.body,
          actorId: context.actor.id,
        }, sql)
      : null;
    const activity = thread
      ? await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'thread', resourceId: thread.id }, sql)
      : null;
    if (activity && thread) thread.activity_version = activity.resource.activity_version;
    if (activity && thread) {
      await sql`UPDATE flightdeck_pg_messages SET mention_activity_version=${Number(activity.resource.activity_version)} WHERE workspace_id=${context.workspace.id} AND id=${message.id}`;
      const [fresh] = await sql`SELECT attention FROM flightdeck_pg_threads WHERE workspace_id=${context.workspace.id} AND id=${thread.id}`;
      Object.assign(thread, { attention: fresh?.attention });
    }
    const viewStateOutbox = activity
      ? await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql)
      : null;
    const messageAuditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'message.create',
      resourceType: 'message',
      resourceId: message.id,
      metadata: { channel_id: channel.id, scope_id: channel.scope_id, thread_id: message.thread_id },
    }, sql);
    const messageOutbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: message.scope_id,
      channelId: message.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.message.created',
      entityType: 'message',
      entityId: message.id,
      operation: 'created',
      entityRowVersion: message.row_version,
      payload: {
        event_type: 'message.created',
        workspace_id: message.workspace_id,
        scope_id: message.scope_id,
        channel_id: message.channel_id,
        thread_id: message.thread_id,
        entity_type: 'message',
        entity_id: message.id,
        actor_id: context.actor.id,
        actor_npub: auth.userNpub,
        created_at: message.created_at,
        mentions: canonicalMentions,
      },
    }, sql);
    if (!thread) return { replayed: false as const, message, thread, auditId: messageAuditId, outbox: messageOutbox, threadOutbox: null, viewStateOutbox, attachmentLinks };

    const threadOperation = createdThread ? 'thread.create' : 'thread.update';
    const threadAuditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: threadOperation,
      resourceType: 'thread',
      resourceId: thread.id,
      metadata: { channel_id: channel.id, scope_id: channel.scope_id, source_message_id: thread.source_message_id, message_id: message.id },
    }, sql);
    const threadOutbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: thread.scope_id,
      channelId: thread.channel_id,
      actorId: context.actor.id,
      eventType: createdThread ? 'flightdeck_pg.thread.created' : 'flightdeck_pg.thread.updated',
      entityType: 'thread',
      entityId: thread.id,
      operation: createdThread ? 'created' : 'updated',
      entityRowVersion: thread.row_version,
      payload: { thread_id: thread.id, source_message_id: thread.source_message_id, unarchived_by_message_id: createdThread ? null : message.id, activity_version: Number(thread.activity_version) },
    }, sql);
      return { replayed: false as const, message, thread, auditId: messageAuditId, threadAuditId, outbox: messageOutbox, threadOutbox, threadOperation, viewStateOutbox, attachmentLinks };
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'storage_integrity_unavailable') return c.json({ code: error.message }, 503);
    const syncMapped = syncEncJsonError(c, error, identity);
    if (syncMapped) return syncMapped;
    if (syncEnvelope && error && typeof error === 'object' && (error as { code?: unknown }).code === '23505') {
      return jsonError(c, 409, 'record_id_conflict', 'message id already exists', identity);
    }
    const messageText = error instanceof Error ? error.message : 'Failed to create message';
    if (messageText.includes('already attached')) {
      return jsonError(c, 409, 'message_attachment_conflict', messageText, identity);
    }
    throw error;
  }
  if ('conflict' in payload) return jsonError(c, 409, 'idempotency_conflict', 'client_request_id was already used for a materially different message', identity);
  if (payload.replayed) {
    return c.json({
      identity,
      message: serializeFlightDeckPgMessage(payload.message),
      ...(payload.thread ? { thread: serializeFlightDeckPgThread(payload.thread) } : {}),
      created: false,
      replayed: true,
    });
  }
  await evaluateFlightDeckPgNotificationOutboxEvent(payload.outbox.id).catch(() => undefined);

  return c.json({
    identity,
    message: serializeFlightDeckPgMessage(payload.message),
    ...(payload.thread ? { thread: serializeFlightDeckPgThread(payload.thread) } : {}),
    audit: { event_id: payload.auditId, operation: 'message.create', actor_npub: auth.userNpub },
    outbox: payload.outbox,
    ...(payload.threadOutbox ? { thread_outbox: payload.threadOutbox } : {}),
    ...(payload.viewStateOutbox ? { view_state_outbox: payload.viewStateOutbox } : {}),
    ...(payload.threadOperation ? { thread_operation: payload.threadOperation } : {}),
    attachment_links: payload.attachmentLinks.links.map((link) => ({ id: link.id, storage_object_id: link.storage_object_id })),
    created: true,
    replayed: false,
  }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/messages/:messageId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const messageId = c.req.param('messageId');
  if (!isUuid(messageId)) {
    return validationError(c, identity, [{ path: 'messageId', code: 'invalid', message: 'messageId must be a UUID' }]);
  }
  const notFound = () => jsonError(c, 404, 'message_not_found', 'Flight Deck PG message not found', identity);
  // An omitted app identity follows the workspace contract, as other typed reads do.
  // An explicitly different app must never resolve a target in this workspace.
  const appNpub = appNpubFromRequest(c, context.workspace.app_npub);
  if (appNpub !== context.workspace.app_npub) return notFound();
  const lookup = await resolveFlightDeckPgMessageLookup(context.workspace.id, messageId);
  if (!lookup) return notFound();
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId: lookup.message.channel_id },
  });
  // Do not reveal the channel, routing context, title or body of a denied ID.
  if (!decision.allowed) return notFound();
  if (lookup.thread && context.actor.kind !== 'human' && !(await isFlightDeckPgThreadParticipant({
    workspaceId: context.workspace.id,
    threadId: lookup.thread.id,
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
  }))) return notFound();
  return c.json({
    identity,
    channel_id: lookup.message.channel_id,
    thread_id: lookup.message.thread_id,
    message: serializeFlightDeckPgMessage(lookup.message),
    thread: lookup.thread ? serializeFlightDeckPgThread(lookup.thread) : null,
  });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/messages/:messageId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const messageId = c.req.param('messageId');
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const message = await resolveFlightDeckPgMessage(context.workspace.id, messageId);
  if (!message) return jsonError(c, 404, 'message_not_found', 'Flight Deck PG message not found', identity);
  if (message.created_by_actor_id !== context.actor.id) {
    return jsonError(c, 403, 'message_author_required', 'Only the message author may edit this message', identity);
  }

  const syncState = await resolveSyncEncState(context.workspace.id);
  if (!syncState && body.enc !== undefined) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not sync-encrypted; enc writes require a fresh encrypted workspace', identity);
  }
  let syncEnvelope: SyncEnvelope | null = null;
  if (syncState) {
    try {
      rejectSyncPlaintextFields(body, ['enc', 'row_version', 'message_signature', 'mentions', 'attachments', 'origin_notification_id']);
      syncEnvelope = requireSyncEnvelope(body);
    } catch (error) {
      const mapped = syncEncJsonError(c, error, identity);
      if (mapped) return mapped;
      throw error;
    }
  }

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (!e1State && body.e1 !== undefined) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not encrypted; E1 writes require a greenfield encrypted workspace', identity);
  }
  if (e1State) {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.write',
      resource: { type: 'channel', channelId: message.channel_id },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

    try {
      rejectE1PlaintextFields(body, ['e1', 'expected_policy_generation', 'expected_membership_revision']);
      if (!body.e1 || typeof body.e1 !== 'object' || Array.isArray(body.e1)) {
        throw new E1HttpError(422, 'plaintext_write_rejected', 'encrypted workspaces require e1 object');
      }
      const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
      const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
      const existingThread = message.thread_id
        ? await resolveFlightDeckPgThread(context.workspace.id, message.thread_id)
        : null;
      const threadMode: 'none' | 'root' | 'reply' = message.thread_id
        ? (existingThread?.source_message_id === message.id ? 'root' : 'reply')
        : 'none';

      const admission = await verifyE1ContentAdmission({
        e1: body.e1 as Record<string, unknown>,
        route: {
          workspaceId: context.workspace.id,
          family: 'message',
          channelId: message.channel_id,
          scopeId: message.scope_id,
          operation: 'update',
          recordId: message.id,
          threadMode,
          threadId: message.thread_id,
        },
        actorPubkey: npubToHex(auth.userNpub),
        state: e1State,
        nowSeconds: Math.floor(Date.now() / 1000),
      });

      const e1Payload = await getDb().begin(async (tx) => {
        const sql = asDbClient(tx);
        // Fence first: authorisation below sees any removal serialised ahead of this write.
        await lockWorkspaceE1(context.workspace.id, sql);
        const txDecision = await authorizeFlightDeckPgOperation({
          actorNpub: auth.userNpub,
          appNpub: context.workspace.app_npub,
          workspaceId: context.workspace.id,
          permission: 'channel.write',
          resource: { type: 'channel', channelId: message.channel_id },
        }, sql);
        if (!txDecision.allowed) {
          throw new E1HttpError(403, 'permission_denied', 'Actor does not have channel.write permission', {
            required_permission: 'channel.write',
            reason: txDecision.reason,
          });
        }
        const [locked] = await sql<FlightDeckPgMessageRow[]>`
          SELECT * FROM flightdeck_pg_messages
          WHERE workspace_id = ${context.workspace.id} AND id = ${messageId} AND deleted_at IS NULL
          FOR UPDATE
        `;
        if (!locked) throw new E1HttpError(404, 'message_not_found', 'Flight Deck PG message not found');

        const writeState = await checkE1WriteState({
          workspaceId: context.workspace.id,
          appNpub: context.workspace.app_npub,
          channelId: locked.channel_id,
          admission,
          expectedPolicyGeneration,
          expectedMembershipRevision,
          currentRowVersion: Number(locked.row_version),
          recordTable: 'flightdeck_pg_messages',
        }, sql);
        if (writeState.kind === 'replay') {
          Object.assign(locked, { created_by_actor_npub: auth.userNpub, created_by_actor_label: context.actor.display_name });
          return {
            replayed: true as const,
            message: locked,
            receipts: { content: writeState.contentReceipt, instruction: writeState.instructionReceipt },
          };
        }

        const updated = await updateFlightDeckPgMessage({
          workspaceId: context.workspace.id,
          messageId,
          body: E1_PLACEHOLDER,
          metadata: { e1: admission.metadataE1 },
          actorId: context.actor.id,
          rowVersion: Number(locked.row_version),
        }, sql);
        if (!updated) throw new E1HttpError(409, 'stale_row_version', 'Message row_version is stale');
        Object.assign(updated, { created_by_actor_npub: auth.userNpub, created_by_actor_label: context.actor.display_name });

        const receipts = await persistE1Write({
          workspaceId: context.workspace.id,
          family: 'message',
          channelId: updated.channel_id,
          scopeId: updated.scope_id,
          threadId: updated.thread_id,
          admission,
          recordRowVersion: updated.row_version,
          actorId: context.actor.id,
          dispatchedRecipients: writeState.dispatchedRecipients,
        }, sql);

        const auditId = await writeFlightDeckPgAudit({
          workspaceId: context.workspace.id,
          actorId: context.actor.id,
          action: 'message.revise',
          resourceType: 'message',
          resourceId: updated.id,
          metadata: { channel_id: updated.channel_id, scope_id: updated.scope_id, thread_id: updated.thread_id, row_version: updated.row_version, e1_encrypted: true },
        }, sql);
        const outbox = await createFlightDeckPgChatOutboxEvent({
          workspaceId: context.workspace.id,
          scopeId: updated.scope_id,
          channelId: updated.channel_id,
          actorId: context.actor.id,
          eventType: 'flightdeck_pg.message.revised',
          entityType: 'message',
          entityId: updated.id,
          operation: 'updated',
          entityRowVersion: updated.row_version,
          payload: {
            event_type: 'message.revised',
            e1_encrypted: true,
            workspace_id: updated.workspace_id,
            scope_id: updated.scope_id,
            channel_id: updated.channel_id,
            thread_id: updated.thread_id,
            entity_type: 'message',
            entity_id: updated.id,
            message_id: updated.id,
            revision: updated.row_version,
            actor_id: context.actor.id,
            actor_npub: auth.userNpub,
            updated_at: updated.updated_at,
            e1: {
              v: 1,
              epoch: admission.header.epoch,
              key_id: admission.header.key_id,
              policy_generation: admission.header.policy_generation,
              revision_write_uuid: admission.header.revision_write_uuid,
              content_digest: admission.manifest.content_digest,
              m_event_id: admission.mEvent.id,
              ...(receipts.instructionReceipt
                ? {
                    instruction_uuid: receipts.instructionReceipt.instruction_uuid,
                    instruction_status: receipts.instructionReceipt.status,
                  }
                : {}),
            },
            e1_notify_pubkeys: admission.manifest.notify_pubkeys,
          },
        }, sql);
        return {
          replayed: false as const,
          message: updated,
          receipts: { content: receipts.contentReceipt, instruction: receipts.instructionReceipt },
          auditId,
          outbox,
        };
      });

      if (e1Payload.replayed) {
        return c.json({
          identity,
          message: serializeFlightDeckPgMessage(e1Payload.message),
          revision: e1Payload.message.row_version,
          e1_receipts: e1Payload.receipts,
          replayed: true,
        }, 200);
      }

      await evaluateFlightDeckPgNotificationOutboxEvent(e1Payload.outbox.id).catch(() => undefined);
      return c.json({
        identity,
        message: serializeFlightDeckPgMessage(e1Payload.message),
        revision: e1Payload.message.row_version,
        e1_receipts: e1Payload.receipts,
        audit: { event_id: e1Payload.auditId, operation: 'message.revise', actor_npub: auth.userNpub },
        outbox: e1Payload.outbox,
        attachment_links: [],
        replayed: false,
      }, 200);
    } catch (error) {
      return e1JsonError(c, error, identity);
    }
  }

  const rowVersion = optionalRowVersion({ row_version: body.row_version });
  const messageBody = syncEnvelope ? SYNC_ENC_PLACEHOLDER : String(body.body ?? '').trim();
  const signedBody = syncEnvelope ? syncSignedBody(syncEnvelope) : messageBody;
  const metadata = syncEnvelope ? (body.attachments !== undefined ? { attachments: body.attachments } : {}) : optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (rowVersion === null) fields.push({ path: 'row_version', code: 'required', message: 'row_version is required for message edits' });
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const previousMentions = Array.isArray(message.metadata?.mentions) ? message.metadata.mentions : [];
  const effectiveMentionSource = mentionSource === undefined ? previousMentions : mentionSource;
  const parsedMentions = parseAgentMentionInputs(effectiveMentionSource, body.mentions !== undefined ? 'mentions' : 'metadata.mentions');
  fields.push(...parsedMentions.errors);
  // The origin is per revision and server-owned: never carried over from an earlier revision or set via metadata.
  const { [AGENT_ORIGIN_METADATA_KEY]: _previousOrigin, routine_run: _previousRun, ...mergedMetadata } = { ...message.metadata, ...(metadata ?? {}) };
  const originNotificationId = parseOriginNotificationId(body);
  if (originNotificationId === null) fields.push(originValidationError);
  const parsedAttachments = parseFlightDeckPgMessageAttachmentStorageObjectIds(mergedMetadata.attachments);
  fields.push(...parsedAttachments.errors);
  const hasAttachments = parsedAttachments.storageObjectIds.length > 0;
  if (!messageBody && !hasAttachments) fields.push({ path: 'body', code: 'required', message: 'body must be non-empty unless metadata.attachments contains at least one attachment' });
  if (fields.length || rowVersion === null || Number.isNaN(rowVersion)) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: message.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  if (originNotificationId && !await liveOrigin(getDb(), {
    workspaceId: context.workspace.id, actorId: context.actor.id, notificationId: originNotificationId, channelId: message.channel_id, threadId: message.thread_id,
  })) return c.json({ identity, ...ORIGIN_INVALID }, 403);

  const attachmentValidation = await validateFlightDeckPgMessageAttachmentObjects({
    channelId: message.channel_id,
    actorNpub: auth.userNpub,
    workspaceId: context.workspace.id,
    storageObjectIds: parsedAttachments.storageObjectIds,
    messageId: message.id,
  });
  if (!attachmentValidation.ok) {
    return validationError(c, identity, [{
      path: 'metadata.attachments',
      code: attachmentValidation.reason === 'workspace-mismatch' ? 'workspace_mismatch' : 'not_attachable',
      message: `storage object ${attachmentValidation.storageObjectId} is not attachable in this workspace`,
    }]);
  }

  const canonicalMentions: Array<{ type: 'agent'; actor_id: string; npub: string; label?: string }> = [];
  for (const mention of parsedMentions.mentions) {
    const actor = await resolveFlightDeckPgActorByNpub(mention.npub);
    if (!actor) return validationError(c, identity, [{ path: 'metadata.mentions', code: 'unknown_actor', message: 'mentioned identity is not a workspace actor' }]);
    const mentionDecision = await authorizeFlightDeckPgOperation({
      actorNpub: actor.npub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.read',
      resource: { type: 'channel', channelId: message.channel_id },
    });
    if (!mentionDecision.allowed) return validationError(c, identity, [{ path: 'metadata.mentions', code: 'inaccessible_actor', message: 'mentioned actor is not permitted in this channel' }]);
    canonicalMentions.push({ type: 'agent', actor_id: actor.id, npub: actor.npub, ...(mention.label ? { label: mention.label } : actor.display_name ? { label: actor.display_name } : {}) });
  }

  const revision = rowVersion + 1;
  const signatureValidation = validateFlightDeckPgMessageInstructionSignature({
    value: body.message_signature,
    body: signedBody,
    actorNpub: auth.userNpub,
    workspaceId: context.workspace.id,
    channelId: message.channel_id,
    threadId: message.thread_id,
    messageId,
    revision,
    mentions: canonicalMentions,
  });
  if (signatureValidation.errors.length || !signatureValidation.signature) {
    return validationError(c, identity, signatureValidation.errors);
  }

  const previousActorIds = new Set(previousMentions.flatMap((mention) => {
    if (!mention || typeof mention !== 'object' || Array.isArray(mention)) return [];
    const actorId = (mention as Record<string, unknown>).actor_id;
    return typeof actorId === 'string' ? [actorId] : [];
  }));
  const newlyAddedMentions = canonicalMentions.filter((mention) => !previousActorIds.has(mention.actor_id));
  const revisionIdempotencyKey = `message:${messageId}:revision:${revision}`;
  const messageMetadata = {
    ...mergedMetadata,
    mentions: canonicalMentions,
    [AGENT_INSTRUCTION_SIGNATURE_METADATA_KEY]: signatureValidation.signature,
    ...(originNotificationId ? { [AGENT_ORIGIN_METADATA_KEY]: originNotificationId } : {}),
    ...(syncEnvelope ? { sync_enc: syncEnvelope } : {}),
  };

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    if (syncEnvelope) await assertSyncEncWriteAllowed(context.workspace.id, syncEnvelope.epoch, sql);
    const updated = await updateFlightDeckPgMessage({
      workspaceId: context.workspace.id,
      messageId,
      body: messageBody,
      metadata: messageMetadata,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!updated) return null;
    if (updated.thread_id && newlyAddedMentions.length) {
      const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'thread', resourceId: updated.thread_id }, sql);
      await sql`UPDATE flightdeck_pg_messages SET mention_positions=mention_positions - ${newlyAddedMentions.map(m => m.actor_id)}::text[], mention_activity_version=${Number(activity.resource.activity_version)} WHERE workspace_id=${context.workspace.id} AND id=${updated.id}`;
    }
    const attachmentLinks = await syncFlightDeckPgMessageAttachmentLinks({
      workspaceId: context.workspace.id,
      channelId: updated.channel_id,
      messageId: updated.id,
      storageObjectIds: parsedAttachments.storageObjectIds,
      createdByActorId: context.actor.id,
    }, sql);
    Object.assign(updated, { created_by_actor_npub: auth.userNpub, created_by_actor_label: context.actor.display_name });
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'message.revise',
      resourceType: 'message',
      resourceId: updated.id,
      metadata: { channel_id: updated.channel_id, scope_id: updated.scope_id, thread_id: updated.thread_id, row_version: updated.row_version, revision_idempotency_key: revisionIdempotencyKey },
    }, sql);
    const outbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: updated.scope_id,
      channelId: updated.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.message.revised',
      entityType: 'message',
      entityId: updated.id,
      operation: 'updated',
      entityRowVersion: updated.row_version,
      payload: {
        event_type: 'message.revised',
        workspace_id: updated.workspace_id,
        scope_id: updated.scope_id,
        channel_id: updated.channel_id,
        thread_id: updated.thread_id,
        entity_type: 'message',
        entity_id: updated.id,
        message_id: updated.id,
        revision: updated.row_version,
        revision_idempotency_key: revisionIdempotencyKey,
        actor_id: context.actor.id,
        actor_npub: auth.userNpub,
        mentions: canonicalMentions,
        newly_added_mentions: newlyAddedMentions,
        updated_at: updated.updated_at,
      },
    }, sql);
    return { message: updated, auditId, outbox, attachmentLinks };
  }).catch(error => {
    if (error instanceof Error && error.message === 'storage_integrity_unavailable') return c.json({ code: error.message }, 503);
    const syncMapped = syncEncJsonError(c, error, identity);
    if (syncMapped) return syncMapped;
    throw error;
  });
  if (payload instanceof Response) return payload;
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Message row_version is stale', identity);
  await evaluateFlightDeckPgNotificationOutboxEvent(payload.outbox.id).catch(() => undefined);

  return c.json({
    identity,
    message: serializeFlightDeckPgMessage(payload.message),
    revision: payload.message.row_version,
    revision_idempotency_key: revisionIdempotencyKey,
    newly_added_mentions: newlyAddedMentions,
    audit: { event_id: payload.auditId, operation: 'message.revise', actor_npub: auth.userNpub },
    outbox: payload.outbox,
    attachment_links: payload.attachmentLinks.links.map((link) => ({ id: link.id, storage_object_id: link.storage_object_id })),
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/messages/:messageId/attachments/repair', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const messageId = c.req.param('messageId');
  const message = await resolveFlightDeckPgMessage(context.workspace.id, messageId);
  if (!message) return jsonError(c, 404, 'message_not_found', 'Flight Deck PG message not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: message.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const parsedAttachments = parseFlightDeckPgMessageAttachmentStorageObjectIds(message.metadata.attachments);
  if (parsedAttachments.errors.length) return validationError(c, identity, parsedAttachments.errors);
  if (!parsedAttachments.storageObjectIds.length) {
    return validationError(c, identity, [{ path: 'metadata.attachments', code: 'required', message: 'message has no storage attachments to repair' }]);
  }

  const attachmentValidation = await validateFlightDeckPgMessageAttachmentObjects({
    channelId: message.channel_id,
    actorNpub: auth.userNpub,
    workspaceId: context.workspace.id,
    storageObjectIds: parsedAttachments.storageObjectIds,
    messageId: message.id,
  });
  if (!attachmentValidation.ok) {
    return validationError(c, identity, [{
      path: 'metadata.attachments',
      code: attachmentValidation.reason === 'workspace-mismatch' ? 'workspace_mismatch' : 'not_attachable',
      message: `storage object ${attachmentValidation.storageObjectId} is not attachable in this workspace`,
    }]);
  }

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const attachmentLinks = await syncFlightDeckPgMessageAttachmentLinks({
        workspaceId: context.workspace.id,
        channelId: message.channel_id,
        messageId: message.id,
        storageObjectIds: parsedAttachments.storageObjectIds,
        createdByActorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'message.attachments.repair',
        resourceType: 'message',
        resourceId: message.id,
        metadata: {
          channel_id: message.channel_id,
          scope_id: message.scope_id,
          storage_object_ids: parsedAttachments.storageObjectIds,
          created_links: attachmentLinks.created,
          retained_links: attachmentLinks.retained,
          tombstoned_links: attachmentLinks.tombstoned,
        },
      }, sql);
      return { attachmentLinks, auditId };
    });

    return c.json({
      identity,
      message_id: message.id,
      storage_object_ids: parsedAttachments.storageObjectIds,
      attachment_links: payload.attachmentLinks.links.map((link) => ({ id: link.id, storage_object_id: link.storage_object_id })),
      repair: {
        created: payload.attachmentLinks.created,
        retained: payload.attachmentLinks.retained,
        tombstoned: payload.attachmentLinks.tombstoned,
        idempotent: payload.attachmentLinks.created === 0 && payload.attachmentLinks.tombstoned === 0,
      },
      audit: { event_id: payload.auditId, operation: 'message.attachments.repair', actor_npub: auth.userNpub },
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'storage_integrity_unavailable') return c.json({ code: error.message }, 503);
    const messageText = error instanceof Error ? error.message : 'Failed to repair message attachments';
    if (messageText.includes('already attached')) {
      return jsonError(c, 409, 'message_attachment_conflict', messageText, identity);
    }
    return c.json({ error: messageText, code: 'message_attachment_repair_failed', identity }, 500);
  }
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/messages/:messageId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const messageId = c.req.param('messageId');
  const rowVersion = optionalRowVersion({ row_version: c.req.query('row_version') });
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);

  const message = await resolveFlightDeckPgMessage(context.workspace.id, messageId);
  if (!message) return jsonError(c, 404, 'message_not_found', 'Flight Deck PG message not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: message.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const deleted = await deleteFlightDeckPgMessage({
      workspaceId: context.workspace.id,
      messageId,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!deleted) return null;
    await tombstoneFlightDeckPgStorageLinksForEntity({
      workspaceId: context.workspace.id,
      entityType: 'message',
      entityId: deleted.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'message.delete',
      resourceType: 'message',
      resourceId: deleted.id,
      metadata: { channel_id: deleted.channel_id, scope_id: deleted.scope_id, thread_id: deleted.thread_id, row_version: deleted.row_version },
    }, sql);
    const outbox = await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: deleted.scope_id,
      channelId: deleted.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.message.deleted',
      entityType: 'message',
      entityId: deleted.id,
      operation: 'deleted',
      entityRowVersion: deleted.row_version,
      payload: { message_id: deleted.id, thread_id: deleted.thread_id },
    }, sql);
    return { message: deleted, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Message row_version is stale', identity);

  return c.json({
    identity,
    message: serializeFlightDeckPgMessage(payload.message),
    audit: { event_id: payload.auditId, operation: 'message.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/docs', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.read or channel.read');

  const docs = await listFlightDeckPgChannelDocs({
    workspaceId: context.workspace.id,
    channelId,
    limit: parseLimit(c),
    archived: c.req.query('archived') === 'true',
  });
  return c.json({
    identity,
    channel_id: channelId,
    docs: docs.map((doc) => serializeFlightDeckPgDoc(doc)),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/docs', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (!e1State && body.e1 !== undefined) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not encrypted; E1 writes require a greenfield encrypted workspace', identity);
  }
  if (e1State) {
    const access = await authorizeFlightDeckPgStorageAttach({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'doc',
      channelId,
    });
    if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');

    const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
    if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

    try {
      rejectE1PlaintextFields(body, ['e1', 'expected_policy_generation', 'expected_membership_revision']);
      if (!body.e1 || typeof body.e1 !== 'object' || Array.isArray(body.e1)) {
        throw new E1HttpError(422, 'plaintext_write_rejected', 'encrypted workspaces require e1 object');
      }
      const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
      const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);

      const admission = await verifyE1ContentAdmission({
        e1: body.e1 as Record<string, unknown>,
        route: {
          workspaceId: context.workspace.id,
          family: 'document',
          channelId: channel.id,
          scopeId: channel.scope_id,
          operation: 'create',
          threadMode: 'none',
        },
        actorPubkey: npubToHex(auth.userNpub),
        state: e1State,
        nowSeconds: Math.floor(Date.now() / 1000),
      });

      const e1Payload = await getDb().begin(async (tx) => {
        const sql = asDbClient(tx);
        // Fence first: authorisation below sees any removal serialised ahead of this write.
        await lockWorkspaceE1(context.workspace.id, sql);
        const txAccess = await authorizeFlightDeckPgStorageAttach({
          actorNpub: auth.userNpub,
          appNpub: context.workspace.app_npub,
          workspaceId: context.workspace.id,
          entityType: 'doc',
          channelId: channel.id,
        }, sql);
        if (!txAccess.allowed) {
          throw new E1HttpError(403, 'permission_denied', 'Actor lacks doc.write or channel.write permission', {
            required_permission: 'doc.write or channel.write',
            reason: txAccess.decision.reason,
          });
        }
        const writeState = await checkE1WriteState({
          workspaceId: context.workspace.id,
          appNpub: context.workspace.app_npub,
          channelId: channel.id,
          admission,
          expectedPolicyGeneration,
          expectedMembershipRevision,
          recordTable: 'flightdeck_pg_docs',
        }, sql);
        if (writeState.kind === 'replay') {
          const existingDoc = await resolveFlightDeckPgDoc(context.workspace.id, writeState.recordId, sql);
          return {
            replayed: true as const,
            doc: existingDoc!,
            receipts: { content: writeState.contentReceipt, instruction: writeState.instructionReceipt },
          };
        }

        const doc = await createFlightDeckPgDoc({
          id: admission.header.record_uuid,
          workspaceId: context.workspace.id,
          channel,
          storageObjectId: admission.storageObjectId!,
          title: E1_PLACEHOLDER,
          summary: null,
          metadata: { e1: admission.metadataE1 },
          actorId: context.actor.id,
        }, sql);
        await snapshotFlightDeckPgDocVersion({ doc, actorId: context.actor.id, operation: 'created' }, sql);
        const link = await createFlightDeckPgStorageLink({
          workspaceId: context.workspace.id,
          channelId: channel.id,
          entityType: 'doc',
          entityId: doc.id,
          storageObjectId: admission.storageObjectId!,
          metadata: { doc_id: doc.id, e1_encrypted: true },
          createdByActorId: context.actor.id,
        }, sql);

        const receipts = await persistE1Write({
          workspaceId: context.workspace.id,
          family: 'document',
          channelId: channel.id,
          scopeId: channel.scope_id,
          threadId: null,
          admission,
          recordRowVersion: doc.row_version,
          actorId: context.actor.id,
          dispatchedRecipients: writeState.dispatchedRecipients,
        }, sql);

        const auditId = await writeFlightDeckPgAudit({
          workspaceId: context.workspace.id,
          actorId: context.actor.id,
          action: 'doc.create',
          resourceType: 'doc',
          resourceId: doc.id,
          metadata: { channel_id: channel.id, scope_id: channel.scope_id, storage_object_id: admission.storageObjectId, storage_link_id: link.id, e1_encrypted: true },
        }, sql);
        const outbox = await createFlightDeckPgDocOutboxEvent({
          workspaceId: context.workspace.id,
          scopeId: doc.scope_id,
          channelId: doc.channel_id,
          actorId: context.actor.id,
          eventType: 'flightdeck_pg.doc.created',
          entityId: doc.id,
          operation: 'created',
          entityRowVersion: doc.row_version,
          payload: {
            e1_encrypted: true,
            doc_id: doc.id,
            storage_object_id: admission.storageObjectId,
            e1: {
              v: 1,
              epoch: admission.header.epoch,
              key_id: admission.header.key_id,
              policy_generation: admission.header.policy_generation,
              revision_write_uuid: admission.header.revision_write_uuid,
              content_digest: admission.manifest.content_digest,
              m_event_id: admission.mEvent.id,
              ...(receipts.instructionReceipt
                ? {
                    instruction_uuid: receipts.instructionReceipt.instruction_uuid,
                    instruction_status: receipts.instructionReceipt.status,
                  }
                : {}),
            },
            e1_notify_pubkeys: admission.manifest.notify_pubkeys,
          },
        }, sql);
        return {
          replayed: false as const,
          doc,
          link,
          receipts: { content: receipts.contentReceipt, instruction: receipts.instructionReceipt },
          auditId,
          outbox,
        };
      });

      if (e1Payload.replayed) {
        return c.json({
          identity,
          doc: serializeFlightDeckPgDoc(e1Payload.doc),
          e1_receipts: e1Payload.receipts,
          created: false,
          replayed: true,
        }, 200);
      }

      return c.json({
        identity,
        doc: serializeFlightDeckPgDoc(e1Payload.doc),
        storage_link: { id: e1Payload.link.id, storage_object_id: e1Payload.link.storage_object_id },
        e1_receipts: e1Payload.receipts,
        audit: { event_id: e1Payload.auditId, operation: 'doc.create', actor_npub: auth.userNpub },
        outbox: e1Payload.outbox,
        created: true,
        replayed: false,
      }, 201);
    } catch (error) {
      const sqlCode = (error as { code?: string }).code;
      if (sqlCode === '23505') {
        return jsonError(c, 409, 'doc_storage_object_conflict', 'Storage object is already attached to an active Flight Deck PG doc', identity);
      }
      return e1JsonError(c, error, identity);
    }
  }

  const title = String(body.title || '').trim();
  const storageObjectId = String(body.storage_object_id || '').trim();
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (!storageObjectId) fields.push({ path: 'storage_object_id', code: 'required', message: 'storage_object_id must be a storage object UUID' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  const originNotificationId = parseOriginNotificationId(body);
  if (originNotificationId === null) fields.push(originValidationError);
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

  const canonicalMentions = await canonicalDocMentions({ value: body.mentions ?? metadata?.mentions,
    path: body.mentions !== undefined ? 'mentions' : 'metadata.mentions', workspaceId: context.workspace.id,
    appNpub: context.workspace.app_npub, channelId });
  if (canonicalMentions.errors.length) return validationError(c, identity, canonicalMentions.errors);

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const doc = await createFlightDeckPgDoc({
        ...(getSyncRewrite(c)?.recordId ? { id: getSyncRewrite(c)!.recordId } : {}),
        workspaceId: context.workspace.id,
        channel,
        storageObjectId,
        title,
        summary: typeof body.summary === 'string' ? body.summary : null,
        metadata: { ...(metadata ?? {}), mentions: canonicalMentions.mentions },
        actorId: context.actor.id,
      }, sql);
      if (canonicalMentions.mentions.length) {
        const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'document', resourceId: doc.id, bodyActivity: true }, sql);
        doc.activity_version = activity.resource.activity_version;
        doc.attention = (await resolveFlightDeckPgDoc(context.workspace.id, doc.id, sql))?.attention;
        await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
      }
      await snapshotFlightDeckPgDocVersion({ doc, actorId: context.actor.id, operation: 'created' }, sql);
      const link = await createFlightDeckPgStorageLink({
        workspaceId: context.workspace.id,
        channelId: channel.id,
        entityType: 'doc',
        entityId: doc.id,
        storageObjectId,
        metadata: { doc_id: doc.id, title: doc.title },
        createdByActorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'doc.create',
        resourceType: 'doc',
        resourceId: doc.id,
        metadata: { channel_id: channel.id, scope_id: channel.scope_id, storage_object_id: storageObjectId, storage_link_id: link.id },
      }, sql);
      const outbox = await createFlightDeckPgDocOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: doc.scope_id,
        channelId: doc.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.doc.created',
        entityId: doc.id,
        operation: 'created',
        entityRowVersion: doc.row_version,
        payload: { doc_id: doc.id, storage_object_id: storageObjectId },
      }, sql);
      const workReceipt = await mintNamedReceipt(sql, {
        originNotificationId, workspaceId: context.workspace.id, actorId: context.actor.id, channelId: channel.id, entityType: 'doc', entityId: doc.id,
        bodySha256Hex: (await documentBodyVersionInfo(storageObjectId)).sha256_hex ?? null,
      });
      return { doc, link, auditId, outbox, workReceipt };
    });

    return c.json({
      identity,
      doc: serializeFlightDeckPgDoc(payload.doc),
      storage_link: { id: payload.link.id, storage_object_id: payload.link.storage_object_id },
      audit: { event_id: payload.auditId, operation: 'doc.create', actor_npub: auth.userNpub },
      outbox: payload.outbox,
      ...(payload.workReceipt ? { work_receipt: payload.workReceipt } : {}),
    }, 201);
  } catch (error) {
    const refusal = workReceiptResponse(c, identity, error);
    if (refusal) return refusal;
    const sqlCode = (error as { code?: string }).code;
    if (sqlCode === '23505') {
      return jsonError(c, 409, 'doc_storage_object_conflict', 'Storage object is already attached to an active Flight Deck PG doc', identity);
    }
    const message = error instanceof Error ? error.message : 'Flight Deck PG doc could not be created';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/edit-leases', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const entityType = normalizeEditLeaseEntityType(c.req.query('entity_type'));
  const entityId = String(c.req.query('entity_id') || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!entityType) fields.push({ path: 'entity_type', code: 'invalid', message: 'entity_type must be task, document or scope' });
  if (!entityId) fields.push({ path: 'entity_id', code: 'required', message: 'entity_id is required' });
  if (fields.length) return validationError(c, identity, fields);

  const lease = await getActiveFlightDeckPgEditLease({
    workspaceId: context.workspace.id,
    entityType: entityType!,
    entityId,
  });
  return c.json({ identity, ...(entityType === 'document' ? { document_edit_protocol: DOCUMENT_EDIT_PROTOCOL, document_edit_protocols: DOCUMENT_EDIT_PROTOCOLS } : {}), lease: lease ? serializeFlightDeckPgEditLease(lease) : null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/edit-leases/acquire', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const entityType = normalizeEditLeaseEntityType(body.entity_type);
  const entityId = String(body.entity_id || '').trim();
  const ttlSeconds = body.ttl_seconds === undefined ? 120 : Number(body.ttl_seconds);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!entityType) fields.push({ path: 'entity_type', code: 'invalid', message: 'entity_type must be task, document or scope' });
  if (!entityId) fields.push({ path: 'entity_id', code: 'required', message: 'entity_id is required' });
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 600) {
    fields.push({ path: 'ttl_seconds', code: 'invalid', message: 'ttl_seconds must be between 30 and 600' });
  }
  if (entityType === 'document') {
    if (body.document_edit_protocol !== undefined && body.document_edit_protocol !== DOCUMENT_EDIT_PROTOCOL && body.document_edit_protocol !== DOCUMENT_CONCURRENT_EDIT_PROTOCOL) fields.push({path:'document_edit_protocol',code:'unsupported',message:'Unsupported document edit protocol'});
    if (body.editor_session_id !== undefined && (!isUuid(String(body.editor_session_id)) || !body.document_edit_protocol)) fields.push({path:'editor_session_id',code:'invalid',message:'A protocol and UUID editor session are required together'});
    if (body.document_edit_protocol && !isUuid(String(body.editor_session_id || ''))) fields.push({path:'editor_session_id',code:'required',message:'editor_session_id must be a UUID'});
    if (body.document_edit_protocol === DOCUMENT_CONCURRENT_EDIT_PROTOCOL && (body.takeover === true || body.expected_lease_id !== undefined)) fields.push({path:'takeover',code:'unsupported',message:'Concurrent sessions do not support takeover'});
    if (body.takeover !== undefined && typeof body.takeover !== 'boolean') fields.push({path:'takeover',code:'invalid',message:'takeover must be boolean'});
    if (body.takeover === true && (!body.document_edit_protocol || !isUuid(String(body.expected_lease_id || '')))) fields.push({path:'expected_lease_id',code:'required',message:'Explicit takeover requires protocol and expected_lease_id UUID'});
    if (body.field_path != null) fields.push({path:'field_path',code:'unsupported',message:'Document edit authority covers the whole document'});
  } else if (body.field_path != null && await isE1EncryptedWorkspace(context.workspace.id)) {
    // E1 task content is one sealed container and scopes carry only neutral names: there is
    // no field-level lease to name, and free text here would be stored in clear.
    fields.push({path:'field_path',code:'unsupported',message:'Encrypted workspaces support whole-entity edit leases only'});
  }
  if (fields.length) return validationError(c, identity, fields);

  if (entityType === 'scope') {
    const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'scope.manage', resource: { type: 'scope', scopeId: entityId } });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'scope.manage');
  } else if (entityType === 'task') {
    const task = await resolveFlightDeckPgTask(context.workspace.id, entityId);
    if (!task) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'task.update',
      resource: { type: 'channel', channelId: task.channel_id },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'task.update');
    const receiptRefusal = await receiptReadGuard(c, identity, 'task', task.id, { rowVersion: task.row_version });
    if (receiptRefusal) return receiptRefusal;
  } else {
    const doc = await resolveFlightDeckPgDoc(context.workspace.id, entityId);
    if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);
    const access = await authorizeFlightDeckPgStorageAttach({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'doc',
      channelId: doc.channel_id,
    });
    if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');
    // Through a receipt: only at the receipted version, and never by taking over another editor's lease.
    if (receiptAdmission(c.req.raw, 'doc', doc.id) && body.takeover === true) return c.json({ identity, ...ORIGIN_INVALID }, 403);
    const receiptRefusal = await receiptReadGuard(c, identity, 'doc', doc.id, { rowVersion: doc.row_version });
    if (receiptRefusal) return receiptRefusal;
  }

  const acquire = await getDb().begin(async (tx) => acquireFlightDeckPgEditLease({
    workspaceId: context.workspace.id,
    entityType: entityType!,
    entityId,
    fieldPath: body.field_path === undefined || body.field_path === null ? null : String(body.field_path),
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
    leaseSeconds: ttlSeconds,
    ...(entityType === 'document' ? {
      document_edit_protocol: body.document_edit_protocol === DOCUMENT_CONCURRENT_EDIT_PROTOCOL ? DOCUMENT_CONCURRENT_EDIT_PROTOCOL : body.document_edit_protocol === DOCUMENT_EDIT_PROTOCOL ? DOCUMENT_EDIT_PROTOCOL : undefined,
      editor_session_id: body.editor_session_id === undefined ? undefined : String(body.editor_session_id),
      takeover: body.takeover === true,
      expected_lease_id: body.expected_lease_id === undefined ? undefined : String(body.expected_lease_id),
    } : {}),
  }, asDbClient(tx)));

  if (!acquire.ok) {
    // Through a receipt: a bare conflict, never the other holder's lease, npub or expiry.
    if (receiptAdmission(c.req.raw, entityType === 'task' ? 'task' : 'doc', entityId)) {
      return c.json({ identity, error: 'edit_lease_held', code: 'edit_lease_held', retryable: true }, acquire.reason === 'doc_not_found' ? 404 : 409);
    }
    const held = acquire.lease;
    return jsonError(c, acquire.reason === 'doc_not_found' ? 404 : 409,
      acquire.reason === 'lease_conflict' ? 'edit_lease_held' : (acquire.reason || 'edit_lease_held'),
      entityType === 'document' ? 'Document edit authority could not be acquired' : 'edit lease is held', identity, held ? {
        lease: held, lease_id: held.id, holder_actor_npub: held.holder_actor_npub, expires_at: held.expires_at,
        details: {lease: held, lease_id: held.id, holder_actor_npub: held.holder_actor_npub, expires_at: held.expires_at},
      } : undefined);
  }

  // The response carries the current document: through a receipt it must still be the receipted version.
  if ('doc' in acquire) {
    const receiptRefusal = await receiptReadGuard(c, identity, 'doc', entityId, { rowVersion: acquire.doc.row_version });
    if (receiptRefusal) return receiptRefusal;
  }
  return c.json({ identity, lease: acquire.lease,
    ...('document_edit_protocol' in acquire ? { document_edit_protocol: acquire.document_edit_protocol } : {}),
    ...('doc' in acquire ? { doc: receiptView(c, 'doc', entityId, serializeFlightDeckPgDoc(acquire.doc)), canonical_version: serializeFlightDeckPgDocVersionIdentity(acquire.canonical_version), taken_over: acquire.taken_over } : {}),
  }, 201);
});

flightDeckPgRouter.post('/workspaces/:workspaceId/edit-leases/:leaseId/renew', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const leaseToken = requiredLeaseToken(body);
  const ttlSeconds = body.ttl_seconds === undefined ? 120 : Number(body.ttl_seconds);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!leaseToken) fields.push({ path: 'lease_token', code: 'required', message: 'lease_token is required' });
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 600) {
    fields.push({ path: 'ttl_seconds', code: 'invalid', message: 'ttl_seconds must be between 30 and 600' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const lease = await getDb().begin(async tx => {
    const sql = asDbClient(tx);
    await lockDocumentLeaseAuthority(context.workspace.id, c.req.param('leaseId'), sql);
    return renewFlightDeckPgEditLease({
    workspaceId: context.workspace.id,
    leaseId: c.req.param('leaseId'),
    actorId: context.actor.id,
    leaseToken,
    leaseSeconds: ttlSeconds,
    }, sql);
  });
  if (!lease.ok) return jsonError(c, 409, lease.reason, 'PG edit lease is invalid or expired', identity);
  return c.json({ identity, ...(lease.lease.entity_type === 'document' && lease.lease.editor_session_id ? {document_edit_protocol:lease.lease.document_edit_protocol || DOCUMENT_EDIT_PROTOCOL} : {}), lease: lease.lease });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/edit-leases/:leaseId/release', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c).catch(() => null);
  const leaseToken = body ? requiredLeaseToken(body) : '';
  const lease = await getDb().begin(async tx => {
    const sql = asDbClient(tx);
    await lockDocumentLeaseAuthority(context.workspace.id, c.req.param('leaseId'), sql);
    return releaseFlightDeckPgEditLease({
    workspaceId: context.workspace.id,
    leaseId: c.req.param('leaseId'),
    actorId: context.actor.id,
    leaseToken,
    }, sql);
  });
  return c.json({
    identity,
    released: Boolean(lease),
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/docs/:docId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const readable = await resolveReadableFlightDeckPgStorageObject({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    storageObjectId: doc.storage_object_id,
  });
  if (!readable.ok) {
    if (readable.reason === 'permission-denied' && readable.access) {
      return storageAuthorizationError(c, readable.access, identity, 'doc.read or channel.read');
    }
    return jsonError(c, 404, 'doc_body_not_found', 'Flight Deck PG doc body storage object was not found', identity);
  }
  if (readable.link.entity_type !== 'doc' || readable.link.entity_id !== doc.id || readable.link.channel_id !== doc.channel_id) {
    return jsonError(c, 404, 'doc_body_not_found', 'Flight Deck PG doc body storage link was not found', identity);
  }
  const receiptRefusal = await receiptReadGuard(c, identity, 'doc', doc.id, { rowVersion: doc.row_version, bodySha256Hex: readable.storageObject.sha256_hex ?? null });
  if (receiptRefusal) return receiptRefusal;

  return c.json({
    identity,
    doc: receiptView(c, 'doc', doc.id, serializeFlightDeckPgDoc(doc, {
      storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
    })),
    canonical_version: serializeFlightDeckPgDocVersionIdentity({
      version_id: flightDeckPgCanonicalDocVersionId(doc.id, doc.row_version),
      row_version: doc.row_version,
      storage_object_id: doc.storage_object_id,
      body_sha256_hex: readable.storageObject.sha256_hex,
      size_bytes: Number(readable.storageObject.size_bytes),
    }),
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/docs/:docId/versions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId: doc.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.read or channel.read');

  const versions = await listFlightDeckPgDocVersions({
    workspaceId: context.workspace.id,
    docId: doc.id,
    limit: parseLimit(c),
  });
  const serialized = [];
  for (const version of versions) {
    const content = await getStorageObjectContent(version.storage_object_id);
    serialized.push(serializeFlightDeckPgDocVersion(version, {
      content: content
        ? {
            object_id: version.storage_object_id,
            content_type: content.row.content_type,
            size_bytes: content.size,
            sha256_hex: content.row.sha256_hex,
            ...parseFlightDeckPgStoredDocumentContent(content.bytes),
          }
        : {
            object_id: version.storage_object_id,
            missing: true,
          },
    }));
  }

  return c.json({
    identity,
    doc_id: doc.id,
    versions: serialized,
    next_cursor: null,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/docs/:docId/recoveries', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);
  const access = await authorizeFlightDeckPgStorageRead({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'doc', channelId: doc.channel_id });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.read or channel.read');
  const rawState = c.req.query('state');
  const state = rawState === undefined || rawState === '' ? 'open' : rawState;
  if (!['open', 'promoted', 'discarded', 'all'].includes(state)) {
    return validationError(c, identity, [{ path: 'state', code: 'invalid', message: 'state must be open, promoted, discarded, or all' }]);
  }
  const recoveries = await listFlightDeckPgDocRecoveryVersions({
    workspaceId: context.workspace.id,
    docId: doc.id,
    limit: parseLimit(c),
    state: state === 'all' ? null : state as 'open' | 'promoted' | 'discarded',
  });
  return c.json({ identity, doc_id: doc.id, recoveries: recoveries.map(serializeFlightDeckPgDocRecoveryVersion), next_cursor: null });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/docs/:docId/recoveries/:recoveryId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);
  const access = await authorizeFlightDeckPgStorageRead({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'doc', channelId: doc.channel_id });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.read or channel.read');
  const recovery = await resolveFlightDeckPgDocRecoveryVersion({ workspaceId: context.workspace.id, docId: doc.id, recoveryId: c.req.param('recoveryId') });
  if (!recovery) return jsonError(c, 404, 'doc_recovery_not_found', 'Document recovery version not found', identity);
  const currentHead = await resolveFlightDeckPgDocVersionIdentity({ workspaceId: context.workspace.id, docId: doc.id });
  return c.json({
    identity,
    recovery: serializeFlightDeckPgDocRecoveryVersion(recovery),
    current_head: currentHead ? serializeFlightDeckPgDocVersionIdentity(currentHead.identity) : null,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/docs/:docId/recoveries/:recoveryId/body', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);
  const recovery = await resolveFlightDeckPgDocRecoveryVersion({ workspaceId: context.workspace.id, docId: doc.id, recoveryId: c.req.param('recoveryId') });
  if (!recovery) return jsonError(c, 404, 'doc_recovery_not_found', 'Document recovery version not found', identity);
  const readable = await resolveReadableFlightDeckPgStorageObject({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, storageObjectId: recovery.storage_object_id });
  if (!readable.ok) {
    if (readable.reason === 'permission-denied' && readable.access) return storageAuthorizationError(c, readable.access, identity, 'doc.read or channel.read');
    return jsonError(c, 404, 'doc_recovery_body_not_found', 'Document recovery body storage object was not found', identity);
  }
  if (readable.link.entity_type !== 'doc' || readable.link.entity_id !== doc.id || readable.link.channel_id !== recovery.channel_id) {
    return jsonError(c, 404, 'doc_recovery_body_not_found', 'Document recovery body storage link was not found', identity);
  }
  if (!readable.storageObject.completed_at) return jsonError(c, 409, 'doc_recovery_body_upload_incomplete', 'Document recovery body upload is not completed', identity);
  const content = await getStorageObjectContent(recovery.storage_object_id);
  if (!content) return jsonError(c, 404, 'doc_recovery_body_content_missing', 'Document recovery body content is missing', identity);
  return c.json({
    identity,
    recovery: serializeFlightDeckPgDocRecoveryVersion(recovery),
    body: {
      object_id: recovery.storage_object_id,
      content_type: readable.storageObject.content_type,
      size_bytes: content.size,
      sha256_hex: readable.storageObject.sha256_hex,
      encoding: 'base64',
      base64_data: Buffer.from(content.bytes).toString('base64'),
      ...parseFlightDeckPgStoredDocumentContent(content.bytes),
    },
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/docs/:docId/recoveries/:recoveryId/promote', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const docId = c.req.param('docId');
  const recoveryId = c.req.param('recoveryId');
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, docId);
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);
  const access = await authorizeFlightDeckPgStorageAttach({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'doc', channelId: doc.channel_id });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');
  const recovery = await resolveFlightDeckPgDocRecoveryVersion({ workspaceId: context.workspace.id, docId, recoveryId });
  if (!recovery) return jsonError(c, 404, 'doc_recovery_not_found', 'Document recovery version not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const expectedHeadRowVersion = optionalRowVersion(body);
  const expectedHeadVersionId = body.base_version_id === undefined || body.base_version_id === null ? null : String(body.base_version_id).trim();
  const expectedHeadBodySha256Hex = optionalSha256Hex(body.base_body_sha256_hex);
  const leaseToken = requiredLeaseToken(body);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!expectedHeadRowVersion || Number.isNaN(expectedHeadRowVersion)) fields.push({ path: 'row_version', code: 'required', message: 'row_version must identify the current canonical head' });
  if (!expectedHeadBodySha256Hex) fields.push({ path: 'base_body_sha256_hex', code: expectedHeadBodySha256Hex === '' ? 'invalid' : 'required', message: 'base_body_sha256_hex must identify the current canonical body' });
  if (body.base_version_id !== undefined && !expectedHeadVersionId) fields.push({ path: 'base_version_id', code: 'invalid', message: 'base_version_id must be non-empty when provided' });
  if (!leaseToken) fields.push({ path: 'lease_token', code: 'required', message: 'lease_token is required to promote a recovery version' });
  if (fields.length) return validationError(c, identity, fields);
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    if (!await lockDocumentEditAuthority(context.workspace.id,docId,sql)) return null;
    const lease = await validateFlightDeckPgEditLease({workspaceId:context.workspace.id,entityType:'document',entityId:docId,actorId:context.actor.id,leaseToken},sql);
    if (!lease.ok) return {outcome:'lease_error' as const,reason:lease.reason};
    const promotion = await promoteFlightDeckPgDocRecoveryVersion({
      workspaceId: context.workspace.id,
      docId,
      recoveryId,
      actorId: context.actor.id,
      signerNpub: auth.signerNpub,
      expectedHeadRowVersion: expectedHeadRowVersion!,
      expectedHeadVersionId,
      expectedHeadBodySha256Hex: expectedHeadBodySha256Hex!,
    }, sql);
    if (!promotion || promotion.outcome !== 'promoted') return promotion;
    const promotedLink = await ensureFlightDeckPgDocStorageLink({ workspaceId: context.workspace.id, channelId: promotion.doc.channel_id, docId, storageObjectId: promotion.recovery.storage_object_id, actorId: context.actor.id, metadata: { doc_id: docId, recovery_id: promotion.recovery.id, recovery_state: 'promoted' } }, sql);
    const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'document', resourceId: promotion.doc.id, bodyActivity: true }, sql);
    promotion.doc.activity_version = activity.resource.activity_version;
    promotion.doc.attention = (await resolveFlightDeckPgDoc(context.workspace.id, promotion.doc.id, sql))?.attention;
    const viewStateOutbox = await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
    await snapshotFlightDeckPgDocVersion({ doc: promotion.doc, actorId: context.actor.id, operation: 'updated' }, sql);
    const promotedBody = await documentBodyVersionInfo(promotion.recovery.storage_object_id);
    const priorBodyVersion = {
      storage_object_id: promotion.priorHeadIdentity.storage_object_id,
      sha256_hex: promotion.priorHeadIdentity.body_sha256_hex,
      size_bytes: promotion.priorHeadIdentity.size_bytes,
    };
    const currentMentions = Array.isArray(promotion.doc.metadata?.mentions) ? promotion.doc.metadata.mentions as Array<{ actor_id: string }> : [];
    const priorMentions = Array.isArray(promotion.priorHead.metadata?.mentions) ? promotion.priorHead.metadata.mentions : [];
    const newlyAdded = addedAgentMentions(priorMentions, currentMentions);
    const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'doc.recovery.promote', resourceType: 'doc_recovery', resourceId: promotion.recovery.id, metadata: { doc_id: docId, prior_head_row_version: promotion.priorHead.row_version, promoted_head_row_version: promotion.doc.row_version, storage_object_id: promotion.recovery.storage_object_id, storage_link_id: promotedLink.link.id } }, sql);
    const outbox = await createFlightDeckPgDocOutboxEvent({ workspaceId: context.workspace.id, scopeId: promotion.doc.scope_id, channelId: promotion.doc.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.doc.recovery_promoted', entityId: docId, operation: 'updated', entityRowVersion: promotion.doc.row_version, payload: { doc_id: docId, recovery_id: promotion.recovery.id, prior_body_version: priorBodyVersion, body_version: promotedBody, canonical_advanced: true, author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } } }, sql);
    const mentionOutbox = newlyAdded.length > 0
      ? await createFlightDeckPgDocOutboxEvent({ workspaceId: context.workspace.id, scopeId: promotion.doc.scope_id, channelId: promotion.doc.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.document_mention_added', entityId: docId, operation: 'updated', entityRowVersion: promotion.doc.row_version, payload: { trigger: 'document_mention_added', document_id: docId, doc_id: docId, workspace_id: context.workspace.id, scope_id: promotion.doc.scope_id, channel_id: promotion.doc.channel_id, document_row_version: promotion.doc.row_version, body_version: promotedBody, prior_body_version: priorBodyVersion, current_body_hash: promotedBody.sha256_hex, prior_body_hash: priorBodyVersion.sha256_hex, added_mentions: newlyAdded, author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } } }, sql)
      : null;
    return { ...promotion, auditId, outbox, mentionOutbox, viewStateOutbox, promotedBody };
  });
  if (payload?.outcome === 'lease_error') return jsonError(c,409,payload.reason,'A valid edit lease is required to promote this recovery',identity);
  if (!payload) return jsonError(c, 404, 'doc_recovery_not_found', 'Document recovery version not found', identity);
  if (payload.outcome === 'head_conflict') return c.json({ identity, code: 'recovery_promotion_conflict', message: 'Canonical document head changed; refresh before promoting this recovery version', recovery: serializeFlightDeckPgDocRecoveryVersion(payload.recovery), current_head: serializeFlightDeckPgDocVersionIdentity(payload.headIdentity) }, 409);
  if (payload.outcome === 'resolved') {
    if (payload.recovery.resolution_state === 'promoted') return c.json({ identity, idempotent_replay: true, doc: serializeFlightDeckPgDoc(payload.head), canonical_version: serializeFlightDeckPgDocVersionIdentity(payload.headIdentity), recovery: serializeFlightDeckPgDocRecoveryVersion(payload.recovery) });
    return c.json({ identity, code: 'doc_recovery_already_resolved', message: 'Document recovery version has already been discarded', recovery: serializeFlightDeckPgDocRecoveryVersion(payload.recovery) }, 409);
  }
  return c.json({
    identity,
    doc: serializeFlightDeckPgDoc(payload.doc),
    canonical_version: serializeFlightDeckPgDocVersionIdentity({ version_id: flightDeckPgCanonicalDocVersionId(payload.doc.id, payload.doc.row_version), row_version: payload.doc.row_version, storage_object_id: payload.doc.storage_object_id, body_sha256_hex: payload.promotedBody.sha256_hex, size_bytes: payload.promotedBody.size_bytes }),
    recovery: serializeFlightDeckPgDocRecoveryVersion(payload.recovery),
    audit: { event_id: payload.auditId, operation: 'doc.recovery.promote', actor_npub: auth.userNpub },
    outbox: payload.outbox,
    mention_outbox: payload.mentionOutbox,
    view_state_outbox: payload.viewStateOutbox,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/docs/:docId/recoveries/:recoveryId/discard', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const docId = c.req.param('docId');
  const recoveryId = c.req.param('recoveryId');
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, docId);
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);
  const access = await authorizeFlightDeckPgStorageAttach({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'doc', channelId: doc.channel_id });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const discarded = await discardFlightDeckPgDocRecoveryVersion({ workspaceId: context.workspace.id, docId, recoveryId, actorId: context.actor.id, signerNpub: auth.signerNpub }, sql);
    if (!discarded) return null;
    if (!discarded.changed) return { kind: 'unchanged' as const, recovery: discarded.recovery };
    const retainedLink = await ensureFlightDeckPgDocStorageLink({ workspaceId: context.workspace.id, channelId: doc.channel_id, docId, storageObjectId: discarded.recovery.storage_object_id, actorId: context.actor.id, metadata: { doc_id: docId, recovery_id: discarded.recovery.id, recovery_state: 'discarded' } }, sql);
    const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'doc.recovery.discard', resourceType: 'doc_recovery', resourceId: discarded.recovery.id, metadata: { doc_id: docId, canonical_row_version: doc.row_version, storage_object_id: discarded.recovery.storage_object_id, storage_link_id: retainedLink.link.id, storage_link_retained: true } }, sql);
    const outbox = await createFlightDeckPgDocOutboxEvent({ workspaceId: context.workspace.id, scopeId: doc.scope_id, channelId: doc.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.doc.recovery_discarded', entityId: docId, operation: 'updated', entityRowVersion: doc.row_version, payload: { doc_id: docId, recovery_id: discarded.recovery.id, canonical_advanced: false, storage_link_retained: true, author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } } }, sql);
    return { kind: 'changed' as const, recovery: discarded.recovery, auditId, outbox };
  });
  if (!payload) return jsonError(c, 404, 'doc_recovery_not_found', 'Document recovery version not found', identity);
  if (payload.kind === 'unchanged' && payload.recovery.resolution_state === 'promoted') return c.json({ identity, code: 'doc_recovery_already_resolved', message: 'Promoted recovery versions cannot be discarded', recovery: serializeFlightDeckPgDocRecoveryVersion(payload.recovery) }, 409);
  return c.json({
    identity,
    recovery: serializeFlightDeckPgDocRecoveryVersion(payload.recovery),
    idempotent_replay: payload.kind === 'unchanged',
    audit: payload.kind === 'changed' ? { event_id: payload.auditId, operation: 'doc.recovery.discard', actor_npub: auth.userNpub } : null,
    outbox: payload.kind === 'changed' ? payload.outbox : null,
  });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/docs/:docId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const docId = c.req.param('docId');
  const existing = await resolveFlightDeckPgDoc(context.workspace.id, docId);
  if (!existing) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (!e1State && body.e1 !== undefined) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not encrypted; E1 writes require a greenfield encrypted workspace', identity);
  }
  if (e1State) {
    const access = await authorizeFlightDeckPgStorageAttach({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'doc',
      channelId: existing.channel_id,
    });
    if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');

    try {
      rejectE1PlaintextFields(body, ['e1', 'expected_policy_generation', 'expected_membership_revision', 'lease_token']);
      if (!body.e1 || typeof body.e1 !== 'object' || Array.isArray(body.e1)) {
        throw new E1HttpError(422, 'plaintext_write_rejected', 'encrypted workspaces require e1 object');
      }
      const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
      const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
      const leaseToken = requiredLeaseToken(body);

      const admission = await verifyE1ContentAdmission({
        e1: body.e1 as Record<string, unknown>,
        route: {
          workspaceId: context.workspace.id,
          family: 'document',
          channelId: existing.channel_id,
          scopeId: existing.scope_id,
          operation: 'update',
          recordId: existing.id,
          threadMode: 'none',
        },
        actorPubkey: npubToHex(auth.userNpub),
        state: e1State,
        nowSeconds: Math.floor(Date.now() / 1000),
      });

      const e1Payload = await getDb().begin(async (tx) => {
        const sql = asDbClient(tx);
        // Fence first: authorisation below sees any removal serialised ahead of this write.
        await lockWorkspaceE1(context.workspace.id, sql);
        if (!await lockDocumentEditAuthority(context.workspace.id, docId, sql)) {
          throw new E1HttpError(404, 'doc_not_found', 'Flight Deck PG doc not found');
        }
        const txAccess = await authorizeFlightDeckPgStorageAttach({
          actorNpub: auth.userNpub,
          appNpub: context.workspace.app_npub,
          workspaceId: context.workspace.id,
          entityType: 'doc',
          channelId: existing.channel_id,
        }, sql);
        if (!txAccess.allowed) {
          throw new E1HttpError(403, 'permission_denied', 'Actor lacks doc.write or channel.write permission', {
            required_permission: 'doc.write or channel.write',
            reason: txAccess.decision.reason,
          });
        }
        const [locked] = await sql<FlightDeckPgDocRow[]>`
          SELECT * FROM flightdeck_pg_docs WHERE workspace_id = ${context.workspace.id} AND id = ${docId} AND deleted_at IS NULL
        `;
        if (!locked) throw new E1HttpError(404, 'doc_not_found', 'Flight Deck PG doc not found');

        const writeState = await checkE1WriteState({
          workspaceId: context.workspace.id,
          appNpub: context.workspace.app_npub,
          channelId: locked.channel_id,
          admission,
          expectedPolicyGeneration,
          expectedMembershipRevision,
          currentRowVersion: Number(locked.row_version),
          recordTable: 'flightdeck_pg_docs',
        }, sql);
        if (writeState.kind === 'replay') {
          return {
            replayed: true as const,
            doc: locked,
            receipts: { content: writeState.contentReceipt, instruction: writeState.instructionReceipt },
          };
        }

        const lease = await validateFlightDeckPgEditLease({
          workspaceId: context.workspace.id,
          entityType: 'document',
          entityId: docId,
          actorId: context.actor.id,
          leaseToken,
        }, sql);
        if (!lease.ok) {
          throw new E1HttpError(409, lease.reason, 'A valid PG edit lease is required to advance the canonical document');
        }

        const doc = await updateFlightDeckPgDoc({
          workspaceId: context.workspace.id,
          docId,
          actorId: context.actor.id,
          rowVersion: Number(locked.row_version),
          patch: {
            title: E1_PLACEHOLDER,
            summary: null,
            storageObjectId: admission.storageObjectId!,
            metadata: { e1: admission.metadataE1 },
          },
        }, sql);
        if (!doc) throw new E1HttpError(409, 'stale_row_version', 'Doc row_version is stale');

        await snapshotFlightDeckPgDocVersion({ doc, actorId: context.actor.id, operation: 'updated' }, sql);
        const link = (await ensureFlightDeckPgDocStorageLink({
          workspaceId: context.workspace.id,
          channelId: doc.channel_id,
          docId: doc.id,
          storageObjectId: admission.storageObjectId!,
          metadata: { doc_id: doc.id, e1_encrypted: true },
          actorId: context.actor.id,
        }, sql)).link;

        const receipts = await persistE1Write({
          workspaceId: context.workspace.id,
          family: 'document',
          channelId: doc.channel_id,
          scopeId: doc.scope_id,
          threadId: null,
          admission,
          recordRowVersion: doc.row_version,
          actorId: context.actor.id,
          dispatchedRecipients: writeState.dispatchedRecipients,
        }, sql);

        const auditId = await writeFlightDeckPgAudit({
          workspaceId: context.workspace.id,
          actorId: context.actor.id,
          action: 'doc.update',
          resourceType: 'doc',
          resourceId: doc.id,
          metadata: { channel_id: doc.channel_id, scope_id: doc.scope_id, row_version: doc.row_version, e1_encrypted: true },
        }, sql);
        const outbox = await createFlightDeckPgDocOutboxEvent({
          workspaceId: context.workspace.id,
          scopeId: doc.scope_id,
          channelId: doc.channel_id,
          actorId: context.actor.id,
          eventType: 'flightdeck_pg.doc.updated',
          entityId: doc.id,
          operation: 'updated',
          entityRowVersion: doc.row_version,
          payload: {
            e1_encrypted: true,
            doc_id: doc.id,
            storage_object_id: doc.storage_object_id,
            e1: {
              v: 1,
              epoch: admission.header.epoch,
              key_id: admission.header.key_id,
              policy_generation: admission.header.policy_generation,
              revision_write_uuid: admission.header.revision_write_uuid,
              content_digest: admission.manifest.content_digest,
              m_event_id: admission.mEvent.id,
              ...(receipts.instructionReceipt
                ? {
                    instruction_uuid: receipts.instructionReceipt.instruction_uuid,
                    instruction_status: receipts.instructionReceipt.status,
                  }
                : {}),
            },
            e1_notify_pubkeys: admission.manifest.notify_pubkeys,
          },
        }, sql);
        return {
          replayed: false as const,
          doc,
          link,
          receipts: { content: receipts.contentReceipt, instruction: receipts.instructionReceipt },
          auditId,
          outbox,
        };
      });

      if (e1Payload.replayed) {
        return c.json({
          identity,
          doc: serializeFlightDeckPgDoc(e1Payload.doc),
          e1_receipts: e1Payload.receipts,
          replayed: true,
        }, 200);
      }

      return c.json({
        identity,
        doc: serializeFlightDeckPgDoc(e1Payload.doc),
        storage_link: { id: e1Payload.link.id, storage_object_id: e1Payload.link.storage_object_id },
        e1_receipts: e1Payload.receipts,
        audit: { event_id: e1Payload.auditId, operation: 'doc.update', actor_npub: auth.userNpub },
        outbox: e1Payload.outbox,
        replayed: false,
      }, 200);
    } catch (error) {
      return e1JsonError(c, error, identity);
    }
  }

  const rowVersion = optionalRowVersion(body);
  const leaseToken = requiredLeaseToken(body);
  const title = body.title === undefined ? undefined : String(body.title || '').trim();
  const channelId = body.channel_id === undefined ? undefined : String(body.channel_id || '').trim();
  const storageObjectId = body.storage_object_id === undefined ? undefined : String(body.storage_object_id || '').trim();
  const bodySave = storageObjectId !== undefined;
  const baseAvailable = body.base_available === false ? false : true;
  const baseVersionId = body.base_version_id === undefined || body.base_version_id === null ? null : String(body.base_version_id).trim();
  const baseBodySha256Hex = optionalSha256Hex(body.base_body_sha256_hex);
  const metadata = optionalObject(body.metadata);
  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const archived = body.archived === undefined ? undefined : body.archived as boolean;
  const fields: { path: string; code: string; message: string }[] = [];
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (body.title !== undefined && !title) fields.push({ path: 'title', code: 'invalid', message: 'title must be non-empty when provided' });
  if (body.channel_id !== undefined && !channelId) fields.push({ path: 'channel_id', code: 'invalid', message: 'channel_id must be non-empty when provided' });
  if (body.storage_object_id !== undefined && !storageObjectId) fields.push({ path: 'storage_object_id', code: 'invalid', message: 'storage_object_id must be non-empty when provided' });
  if (body.base_available !== undefined && typeof body.base_available !== 'boolean') fields.push({ path: 'base_available', code: 'invalid', message: 'base_available must be a boolean when provided' });
  if (bodySave && baseAvailable && !rowVersion) fields.push({ path: 'row_version', code: 'required', message: 'row_version is required when a complete document base is available' });
  if (bodySave && baseAvailable && baseBodySha256Hex === null) fields.push({ path: 'base_body_sha256_hex', code: 'required', message: 'base_body_sha256_hex must identify the complete canonical base body' });
  if (body.base_version_id !== undefined && !baseVersionId) fields.push({ path: 'base_version_id', code: 'invalid', message: 'base_version_id must be non-empty when provided' });
  if (body.base_body_sha256_hex !== undefined && baseBodySha256Hex === '') fields.push({ path: 'base_body_sha256_hex', code: 'invalid', message: 'base_body_sha256_hex must be a lowercase or uppercase SHA-256 hex digest' });
  if (bodySave && channelId !== undefined) fields.push({ path: 'channel_id', code: 'unsupported_combination', message: 'channel_id cannot be combined with a document body save; use the document move route separately' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (archived !== undefined && typeof archived !== 'boolean') fields.push({ path: 'archived', code: 'invalid', message: 'archived must be a boolean when provided' });
  if (fields.length) return validationError(c, identity, fields);

  let targetChannel = null;
  if (channelId && channelId !== existing.channel_id) {
    targetChannel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
    if (!targetChannel) return jsonError(c, 404, 'channel_not_found', 'Target channel not found', identity);
  }

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId: existing.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');
  if (targetChannel) {
    const targetAccess = await authorizeFlightDeckPgStorageAttach({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'doc',
      channelId: targetChannel.id,
    });
    if (!targetAccess.allowed) return storageAuthorizationError(c, targetAccess, identity, 'doc.write or channel.write');
  }

  const effectiveMentionSource = mentionSource === undefined ? existing.metadata?.mentions : mentionSource;
  const canonicalMentions = await canonicalDocMentions({
    value: effectiveMentionSource,
    path: body.mentions !== undefined ? 'mentions' : 'metadata.mentions',
    workspaceId: context.workspace.id,
    appNpub: context.workspace.app_npub,
    channelId: targetChannel?.id ?? existing.channel_id,
  });
  if (canonicalMentions.errors.length) return validationError(c, identity, canonicalMentions.errors);
  const previousMentions = Array.isArray(existing.metadata?.mentions) ? existing.metadata.mentions : [];
  const newlyAddedMentions = addedAgentMentions(previousMentions, canonicalMentions.mentions);
  const canonicalMetadata = metadata === undefined && mentionSource === undefined
    ? undefined
    : { ...(metadata ?? existing.metadata ?? {}), mentions: canonicalMentions.mentions };
  const [priorBody, currentBody] = bodySave
    ? [null, null]
    : await Promise.all([
        documentBodyVersionInfo(existing.storage_object_id),
        documentBodyVersionInfo(existing.storage_object_id),
      ]);

  const archiveOnly = archived !== undefined && title === undefined && channelId === undefined && storageObjectId === undefined && body.summary === undefined && body.metadata === undefined && body.mentions === undefined;
  const qualifyingDocUpdate = title !== undefined || storageObjectId !== undefined || body.summary !== undefined || body.mentions !== undefined || metadata?.mentions !== undefined;
  if (!bodySave && (!rowVersion || (!archiveOnly && !leaseToken))) return validationError(c, identity, [
    {path: !rowVersion ? 'row_version' : 'lease_token',code:'required',message:'row_version and lease_token are required for PG edit saves'},
  ]);

  const admittedReceipt = receiptAdmission(c.req.raw, 'doc', docId);
  // A receipt covers the bot's own output where it was written: no move to another channel through it.
  if (admittedReceipt && targetChannel) return c.json({ identity, ...ORIGIN_INVALID }, 403);
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      if (!await lockDocumentEditAuthority(context.workspace.id, docId, sql)) return {kind:'not_found' as const};
      // Through a receipt the save must be based on, and replace, exactly the version the bot wrote; otherwise a
      // recovery or stale-base response could disclose a human revision.
      const [locked] = await sql<{ row_version: number; storage_object_id: string | null }[]>`
        SELECT row_version, storage_object_id FROM flightdeck_pg_docs WHERE workspace_id = ${context.workspace.id} AND id = ${docId}`;
      const receipt = locked ? await receiptForUpdate(c, sql, { workspaceId: context.workspace.id, actorId: context.actor.id, actorKind: context.actor.kind, entityType: 'doc', entityId: docId }, {
        rowVersion: Number(locked.row_version), baseRowVersion: admittedReceipt ? rowVersion ?? -1 : rowVersion,
        bodySha256Hex: (await documentBodyVersionInfo(locked.storage_object_id)).sha256_hex ?? null,
      }) : null;
      if (!archiveOnly && !bodySave) {
        const lease = await validateFlightDeckPgEditLease({workspaceId:context.workspace.id,entityType:'document',entityId:docId,actorId:context.actor.id,leaseToken},sql);
        if (!lease.ok) return {kind:'lease_error' as const,reason:lease.reason};
      }
      const submittedPatch = {
        ...(title !== undefined ? { title } : {}),
        ...(body.summary !== undefined ? { summary: body.summary === null ? null : String(body.summary) } : {}),
        ...(canonicalMetadata !== undefined ? { metadata: canonicalMetadata } : {}),
        ...(archived !== undefined ? { archived } : {}),
      };
      const saveDecision = storageObjectId
        ? await decideFlightDeckPgDocBodySave({
            workspaceId: context.workspace.id,
            docId,
            storageObjectId,
            actorId: context.actor.id,
            signerNpub: auth.signerNpub,
            baseAvailable,
            baseRowVersion: rowVersion,
            baseVersionId,
            baseBodySha256Hex,
            submittedPatch,
          }, sql)
        : null;
      if (storageObjectId && !saveDecision) return { kind: 'not_found' as const };
      if (receipt && saveDecision?.outcome === 'recovery') throw new WorkReceiptRefusal(409, WORK_OUTPUT_CHANGED);
      if (saveDecision?.outcome === 'recovery') {
        const linked = await ensureFlightDeckPgDocStorageLink({
          workspaceId: context.workspace.id,
          channelId: saveDecision.recovery.channel_id,
          docId,
          storageObjectId: storageObjectId!,
          actorId: context.actor.id,
          metadata: { doc_id: docId, recovery_id: saveDecision.recovery.id, recovery_state: 'open' },
        }, sql);
        const auditId = saveDecision.created
          ? await writeFlightDeckPgAudit({
              workspaceId: context.workspace.id,
              actorId: context.actor.id,
              action: 'doc.recovery.create',
              resourceType: 'doc_recovery',
              resourceId: saveDecision.recovery.id,
              metadata: {
                doc_id: docId,
                reason_code: saveDecision.recovery.reason_code,
                head_row_version: saveDecision.headIdentity.row_version,
                submitted_storage_object_id: storageObjectId,
                storage_link_id: linked.link.id,
              },
            }, sql)
          : null;
        const outbox = saveDecision.created
          ? await createFlightDeckPgDocOutboxEvent({
              workspaceId: context.workspace.id,
              scopeId: saveDecision.recovery.scope_id,
              channelId: saveDecision.recovery.channel_id,
              actorId: context.actor.id,
              eventType: 'flightdeck_pg.doc.recovery_created',
              entityId: docId,
              operation: 'created',
              entityRowVersion: saveDecision.headIdentity.row_version,
              payload: {
                doc_id: docId,
                recovery_id: saveDecision.recovery.id,
                reason_code: saveDecision.recovery.reason_code,
                canonical_advanced: false,
                base: serializeFlightDeckPgDocRecoveryVersion(saveDecision.recovery).base,
                current_head: serializeFlightDeckPgDocVersionIdentity(saveDecision.headIdentity),
                submitted_body: serializeFlightDeckPgDocRecoveryVersion(saveDecision.recovery).submitted_body,
                author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub },
              },
            }, sql)
          : null;
        return { kind: 'recovery' as const, ...saveDecision, link: linked.link, auditId, outbox };
      }

      if (saveDecision?.outcome === 'canonical') {
        const lease = await validateFlightDeckPgEditLease({
          workspaceId: context.workspace.id,
          entityType: 'document',
          entityId: docId,
          actorId: context.actor.id,
          leaseToken,
        }, sql);
        if (!lease.ok) return { kind: 'lease_error' as const, reason: lease.reason };
      }
      const doc = await updateFlightDeckPgDoc({
        workspaceId: context.workspace.id,
        docId,
        actorId: context.actor.id,
        rowVersion: saveDecision?.outcome === 'canonical' ? saveDecision.headIdentity.row_version : rowVersion,
        patch: {
          title,
          scopeId: targetChannel?.scope_id,
          channelId: targetChannel?.id,
          storageObjectId,
          summary: body.summary === undefined ? undefined : (body.summary === null ? null : String(body.summary)),
          metadata: canonicalMetadata,
          archived,
        },
      }, sql);
      if (!doc) return null;
      const activity = qualifyingDocUpdate ? await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'document', resourceId: doc.id, bodyActivity: storageObjectId !== undefined || body.summary !== undefined || mentionSource !== undefined }, sql) : null;
      if (activity) { doc.activity_version = activity.resource.activity_version; doc.attention = (await resolveFlightDeckPgDoc(context.workspace.id, doc.id, sql))?.attention; }
      const viewStateOutbox = activity
        ? await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql)
        : null;
      await snapshotFlightDeckPgDocVersion({ doc, actorId: context.actor.id, operation: 'updated' }, sql);
      let link = null;
      if (storageObjectId && storageObjectId !== existing.storage_object_id) {
        link = (await ensureFlightDeckPgDocStorageLink({
          workspaceId: context.workspace.id,
          channelId: doc.channel_id,
          docId: doc.id,
          storageObjectId,
          metadata: { doc_id: doc.id, title: doc.title },
          actorId: context.actor.id,
        }, sql)).link;
      }
      const priorBodyVersion = saveDecision?.outcome === 'canonical'
        ? {
            storage_object_id: saveDecision.headIdentity.storage_object_id,
            sha256_hex: saveDecision.headIdentity.body_sha256_hex,
            size_bytes: saveDecision.headIdentity.size_bytes,
          }
        : priorBody!;
      const currentBodyVersion = saveDecision?.outcome === 'canonical'
        ? {
            storage_object_id: saveDecision.submittedIdentity.storage_object_id,
            sha256_hex: saveDecision.submittedIdentity.body_sha256_hex,
            size_bytes: saveDecision.submittedIdentity.size_bytes,
          }
        : currentBody!;
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'doc.update',
        resourceType: 'doc',
        resourceId: doc.id,
        metadata: { channel_id: doc.channel_id, scope_id: doc.scope_id, row_version: doc.row_version },
      }, sql);
      const outbox = await createFlightDeckPgDocOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: doc.scope_id,
        channelId: doc.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.doc.updated',
        entityId: doc.id,
        operation: 'updated',
        entityRowVersion: doc.row_version,
        payload: { doc_id: doc.id, storage_object_id: doc.storage_object_id, body_version: currentBodyVersion, prior_body_version: priorBodyVersion, mentions: canonicalMentions.mentions, newly_added_mentions: newlyAddedMentions, activity_version: Number(doc.activity_version), author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
      }, sql);
      const mentionOutbox = newlyAddedMentions.length > 0
        ? await createFlightDeckPgDocOutboxEvent({
            workspaceId: context.workspace.id,
            scopeId: doc.scope_id,
            channelId: doc.channel_id,
            actorId: context.actor.id,
            eventType: 'flightdeck_pg.document_mention_added',
            entityId: doc.id,
            operation: 'updated',
            entityRowVersion: doc.row_version,
            payload: { trigger: 'document_mention_added', document_id: doc.id, doc_id: doc.id, workspace_id: doc.workspace_id, scope_id: doc.scope_id, channel_id: doc.channel_id, document_row_version: doc.row_version, body_version: currentBodyVersion, prior_body_version: priorBodyVersion, current_body_hash: currentBodyVersion.sha256_hex, prior_body_hash: priorBodyVersion.sha256_hex, added_mentions: newlyAddedMentions, author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
          }, sql)
        : null;
      const canonicalVersion = {
        version_id: flightDeckPgCanonicalDocVersionId(doc.id, doc.row_version),
        row_version: doc.row_version,
        storage_object_id: doc.storage_object_id,
        body_sha256_hex: currentBodyVersion.sha256_hex,
        size_bytes: currentBodyVersion.size_bytes,
      };
      const workReceipt = receipt ? await advanceWorkReceipt(receiptSql(sql), receipt, {
        rowVersion: await receiptEntityRowVersion(sql, 'doc', context.workspace.id, docId) ?? doc.row_version, bodySha256Hex: currentBodyVersion.sha256_hex ?? null,
      }) : null;
      return { kind: 'canonical' as const, doc, link, auditId, outbox, mentionOutbox, viewStateOutbox, canonicalVersion, workReceipt };
    });
    if (!payload || payload.kind === 'not_found') return jsonError(c, 409, 'stale_row_version', 'Doc row_version is stale', identity);
    if (payload.kind === 'lease_error') return jsonError(c, 409, payload.reason, 'A valid PG edit lease is required to advance the canonical document', identity);
    if (payload.kind === 'recovery') {
      return c.json({
        identity,
        code: 'document_recovery_created',
        message: 'The submitted document body was preserved as a non-head recovery version',
        canonical_advanced: false,
        current_head: serializeFlightDeckPgDocVersionIdentity(payload.headIdentity),
        recovery: serializeFlightDeckPgDocRecoveryVersion(payload.recovery),
        idempotent_replay: !payload.created,
        storage_link: { id: payload.link.id, storage_object_id: payload.link.storage_object_id },
        audit: payload.auditId ? { event_id: payload.auditId, operation: 'doc.recovery.create', actor_npub: auth.userNpub } : null,
        outbox: payload.outbox,
      }, 409);
    }

    return c.json({
      identity,
      doc: receiptView(c, 'doc', docId, serializeFlightDeckPgDoc(payload.doc)),
      canonical_version: serializeFlightDeckPgDocVersionIdentity(payload.canonicalVersion),
      storage_link: payload.link ? { id: payload.link.id, storage_object_id: payload.link.storage_object_id } : null,
      audit: { event_id: payload.auditId, operation: 'doc.update', actor_npub: auth.userNpub },
      ...receiptBookkeeping(c, 'doc', docId, {
        outbox: payload.outbox, mention_outbox: payload.mentionOutbox, ...(payload.viewStateOutbox ? { view_state_outbox: payload.viewStateOutbox } : {}),
      }),
      ...(payload.workReceipt ? { work_receipt: payload.workReceipt } : {}),
    });
  } catch (error) {
    const refusal = workReceiptResponse(c, identity, error);
    if (refusal) return refusal;
    const message = error instanceof Error ? error.message : 'Flight Deck PG doc could not be updated';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

flightDeckPgRouter.post('/workspaces/:workspaceId/docs/:docId/move', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const docId = c.req.param('docId');
  const existing = await resolveFlightDeckPgDoc(context.workspace.id, docId);
  if (!existing) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const destinationChannelId = String(body.destination_channel_id || '').trim();
  const destinationScopeId = body.destination_scope_id === undefined ? '' : String(body.destination_scope_id || '').trim();
  const rowVersion = optionalRowVersion(body);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!destinationChannelId) fields.push({ path: 'destination_channel_id', code: 'required', message: 'destination_channel_id is required' });
  else if (!isUuid(destinationChannelId)) fields.push({ path: 'destination_channel_id', code: 'invalid', message: 'destination_channel_id must be a UUID' });
  if (body.destination_scope_id !== undefined && (!destinationScopeId || !isUuid(destinationScopeId))) fields.push({ path: 'destination_scope_id', code: 'invalid', message: 'destination_scope_id must be a UUID when provided' });
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (fields.length) return validationError(c, identity, fields);
  if (destinationChannelId === existing.channel_id) return jsonError(c, 409, 'same_destination', 'Document is already in the destination channel', identity);

  const destinationChannel = await resolveFlightDeckPgChannel(context.workspace.id, destinationChannelId);
  if (!destinationChannel) return jsonError(c, 404, 'destination_channel_not_found', 'Destination channel was not found in this workspace', identity);
  if (destinationScopeId && destinationChannel.scope_id !== destinationScopeId) {
    return jsonError(c, 400, 'destination_scope_mismatch', 'Destination channel does not belong to destination_scope_id', identity);
  }

  const sourceRead = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'doc.read', resource: { type: 'channel', channelId: existing.channel_id } });
  if (!sourceRead.allowed) return authorizationError(c, sourceRead, identity, 'doc.read');
  const sourceWrite = await authorizeFlightDeckPgStorageAttach({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'doc', channelId: existing.channel_id });
  if (!sourceWrite.allowed) return storageAuthorizationError(c, sourceWrite, identity, 'doc.write or channel.write');
  const destinationRead = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: destinationChannel.id } });
  if (!destinationRead.allowed) return authorizationError(c, destinationRead, identity, 'channel.read');
  const destinationWrite = await authorizeFlightDeckPgStorageAttach({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'doc', channelId: destinationChannel.id });
  if (!destinationWrite.allowed) return storageAuthorizationError(c, destinationWrite, identity, 'doc.write or channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const doc = await moveFlightDeckPgDoc({ workspaceId: context.workspace.id, docId, destinationChannel, actorId: context.actor.id, rowVersion }, sql);
    if (!doc) return null;
    const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'document', resourceId: doc.id }, sql);
    doc.activity_version = activity.resource.activity_version;
    await snapshotFlightDeckPgDocVersion({ doc, actorId: context.actor.id, operation: 'updated' }, sql);
    const movement = { from: { scope_id: existing.scope_id, channel_id: existing.channel_id }, to: { scope_id: doc.scope_id, channel_id: doc.channel_id } };
    const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'doc.move', resourceType: 'doc', resourceId: doc.id, metadata: { ...movement, row_version: doc.row_version } }, sql);
    const sourceOutbox = await createFlightDeckPgDocOutboxEvent({ workspaceId: context.workspace.id, scopeId: existing.scope_id, channelId: existing.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.doc.moved', entityId: doc.id, operation: 'updated', entityRowVersion: doc.row_version, payload: { doc_id: doc.id, movement, location_role: 'source' } }, sql);
    const destinationOutbox = await createFlightDeckPgDocOutboxEvent({ workspaceId: context.workspace.id, scopeId: doc.scope_id, channelId: doc.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.doc.moved', entityId: doc.id, operation: 'updated', entityRowVersion: doc.row_version, payload: { doc_id: doc.id, movement, location_role: 'destination', activity_version: Number(doc.activity_version) } }, sql);
    return { doc, auditId, sourceOutbox, destinationOutbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Document row_version is stale', identity);
  return c.json({ identity, doc: serializeFlightDeckPgDoc(payload.doc), movement: { from: { scope_id: existing.scope_id, channel_id: existing.channel_id }, to: { scope_id: payload.doc.scope_id, channel_id: payload.doc.channel_id } }, audit: { event_id: payload.auditId, operation: 'doc.move', actor_npub: auth.userNpub }, outbox: { source: payload.sourceOutbox, destination: payload.destinationOutbox } });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/docs/:docId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const docId = c.req.param('docId');
  const existing = await resolveFlightDeckPgDoc(context.workspace.id, docId);
  if (!existing) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);
  const rowVersion = optionalRowVersion({ row_version: c.req.query('row_version') });
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId: existing.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const doc = await deleteFlightDeckPgDoc({
      workspaceId: context.workspace.id,
      docId,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!doc) return null;
    await snapshotFlightDeckPgDocVersion({ doc, actorId: context.actor.id, operation: 'deleted' }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'doc.delete',
      resourceType: 'doc',
      resourceId: doc.id,
      metadata: { channel_id: doc.channel_id, scope_id: doc.scope_id, row_version: doc.row_version },
    }, sql);
    const outbox = await createFlightDeckPgDocOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: doc.scope_id,
      channelId: doc.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.doc.deleted',
      entityId: doc.id,
      operation: 'deleted',
      entityRowVersion: doc.row_version,
      payload: { doc_id: doc.id },
    }, sql);
    return { doc, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Doc row_version is stale', identity);

  return c.json({
    identity,
    doc: serializeFlightDeckPgDoc(payload.doc),
    audit: { event_id: payload.auditId, operation: 'doc.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/docs/:docId/body', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const requestedRevisionWriteUuid = c.req.query('revision_write_uuid')?.trim() || null;
  let targetStorageObjectId = doc.storage_object_id;
  let historicalRevision: Awaited<ReturnType<typeof resolveE1DocRevisionStorageObject>> = null;
  if (requestedRevisionWriteUuid) {
    if (!isE1Uuid(requestedRevisionWriteUuid)) {
      return validationError(c, identity, [{ path: 'revision_write_uuid', code: 'invalid', message: 'revision_write_uuid must be a UUID' }]);
    }
    historicalRevision = await resolveE1DocRevisionStorageObject(context.workspace.id, doc.id, requestedRevisionWriteUuid);
    if (!historicalRevision || !historicalRevision.storage_object_id) {
      return jsonError(c, 404, 'doc_revision_not_found', 'Flight Deck PG doc revision not found', identity);
    }
    targetStorageObjectId = historicalRevision.storage_object_id;
  }

  const readable = await resolveReadableFlightDeckPgStorageObject({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    storageObjectId: targetStorageObjectId,
  });
  if (!readable.ok) {
    if (readable.reason === 'permission-denied' && readable.access) {
      return storageAuthorizationError(c, readable.access, identity, 'doc.read or channel.read');
    }
    return jsonError(c, 404, 'doc_body_not_found', 'Flight Deck PG doc body storage object was not found', identity);
  }
  if (readable.link.entity_type !== 'doc' || readable.link.entity_id !== doc.id || readable.link.channel_id !== doc.channel_id) {
    return jsonError(c, 404, 'doc_body_not_found', 'Flight Deck PG doc body storage link was not found', identity);
  }
  const receiptRefusal = await receiptReadGuard(c, identity, 'doc', doc.id, { rowVersion: doc.row_version, bodySha256Hex: readable.storageObject.sha256_hex ?? null });
  if (receiptRefusal) return receiptRefusal;
  if (!readable.storageObject.completed_at) {
    return jsonError(c, 409, 'doc_body_upload_incomplete', 'Flight Deck PG doc body storage object upload is not completed', identity, {
      doc: receiptView(c, 'doc', doc.id, serializeFlightDeckPgDoc(doc, {
        storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
      })),
    });
  }

  const content = await getStorageObjectContent(targetStorageObjectId);
  if (!content) return jsonError(c, 404, 'doc_body_content_missing', 'Flight Deck PG doc body content is missing', identity);

  return c.json({
    identity,
    doc: receiptView(c, 'doc', doc.id, serializeFlightDeckPgDoc(doc, {
      storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
    })),
    ...(historicalRevision
      ? {
          e1_revision: {
            revision_write_uuid: historicalRevision.revision_write_uuid,
            record_row_version: Number(historicalRevision.record_row_version),
            content_digest: historicalRevision.content_digest,
            epoch: String(historicalRevision.epoch),
            key_id: historicalRevision.key_id,
            policy_generation: String(historicalRevision.policy_generation),
            m_event: historicalRevision.m_event,
          },
        }
      : {}),
    canonical_version: serializeFlightDeckPgDocVersionIdentity({
      version_id: flightDeckPgCanonicalDocVersionId(doc.id, historicalRevision ? Number(historicalRevision.record_row_version) : doc.row_version),
      row_version: historicalRevision ? Number(historicalRevision.record_row_version) : doc.row_version,
      storage_object_id: targetStorageObjectId,
      body_sha256_hex: readable.storageObject.sha256_hex,
      size_bytes: Number(readable.storageObject.size_bytes),
    }),
    body: {
      object_id: readable.storageObject.id,
      content_type: readable.storageObject.content_type,
      size_bytes: content.size,
      sha256_hex: readable.storageObject.sha256_hex,
      encoding: 'base64',
      base64_data: Buffer.from(content.bytes).toString('base64'),
    },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/docs/:docId/comments', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId: doc.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.read or channel.read');

  const cursor = decodeFlightDeckPgMessageCursor(c.req.query('cursor'));
  if (!cursor) return c.json({ error: 'invalid_cursor' }, 400);
  const limit = parseLimit(c);
  const comments = await listFlightDeckPgDocComments({
    workspaceId: context.workspace.id,
    docId: doc.id,
    limit: limit + 1,
    afterCreatedAt: cursor.createdAt, afterId: cursor.id,
  });
  return c.json({
    identity,
    doc_id: doc.id,
    comments: comments.slice(0, limit).map(serializeFlightDeckPgDocComment),
    next_cursor: comments.length > limit ? encodeFlightDeckPgMessageCursor(comments[limit - 1]!) : null,
    has_more: comments.length > limit,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/docs/:docId/comments', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const commentBody = String(body.body || '').trim();
  const parentCommentId = typeof body.parent_comment_id === 'string' && body.parent_comment_id.trim()
    ? body.parent_comment_id.trim()
    : null;
  const metadata = optionalObject(body.metadata);
  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!commentBody) fields.push({ path: 'body', code: 'required', message: 'body must be a non-empty string' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId: doc.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');
  // Through a receipt: append-only top-level comments on the unchanged receipted doc (never a reply to another comment).
  if (receiptAdmission(c.req.raw, 'doc', doc.id)) {
    if (parentCommentId) return c.json({ identity, ...ORIGIN_INVALID }, 403);
    const docReceiptRefusal = await receiptReadGuard(c, identity, 'doc', doc.id, {
      rowVersion: doc.row_version, bodySha256Hex: (await documentBodyVersionInfo(doc.storage_object_id)).sha256_hex ?? null,
    });
    if (docReceiptRefusal) return docReceiptRefusal;
  }

  const canonicalMentions = await canonicalCommentMentions({
    permission: 'doc.read',
    value: mentionSource,
    path: body.mentions !== undefined ? 'mentions' : 'metadata.mentions',
    workspaceId: context.workspace.id,
    appNpub: context.workspace.app_npub,
    channelId: doc.channel_id,
  });
  if (canonicalMentions.errors.length) return validationError(c, identity, canonicalMentions.errors);
  const commentMetadata = { ...(metadata ?? {}), ...(mentionSource !== undefined ? { mentions: canonicalMentions.mentions } : {}) };
  const agentMentions = canonicalMentions.mentions.filter(mention => mention.type === 'agent');
  const bodyVersion = await documentBodyVersionInfo(doc.storage_object_id);

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const comment = await createFlightDeckPgDocComment({
        ...(getSyncRewrite(c)?.recordId ? { id: getSyncRewrite(c)!.recordId } : {}),
        workspaceId: context.workspace.id,
        doc,
        body: commentBody,
        parentCommentId,
        metadata: commentMetadata,
        actorId: context.actor.id,
      }, sql);
      const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'document', resourceId: doc.id, commentId: comment.id }, sql);
      const viewStateOutbox = await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'doc_comment.create',
        resourceType: 'doc_comment',
        resourceId: comment.id,
        metadata: { doc_id: doc.id, parent_comment_id: parentCommentId },
      }, sql);
      const outbox = await createFlightDeckPgDocOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: comment.scope_id,
        channelId: comment.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.doc_comment.created',
        entityType: 'doc_comment',
        entityId: comment.id,
        operation: 'created',
        entityRowVersion: comment.row_version,
        payload: { doc_id: doc.id, comment_id: comment.id, parent_comment_id: parentCommentId, mentions: canonicalMentions.mentions, activity_version: Number(activity.resource.activity_version), author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
      }, sql);
      const mentionOutbox = agentMentions.length > 0
        ? await createFlightDeckPgDocOutboxEvent({
            workspaceId: context.workspace.id,
            scopeId: comment.scope_id,
            channelId: comment.channel_id,
            actorId: context.actor.id,
            eventType: 'flightdeck_pg.document_comment_mention_added',
            entityType: 'doc_comment',
            entityId: comment.id,
            operation: 'created',
            entityRowVersion: comment.row_version,
            payload: { trigger: 'document_comment_mention_added', document_id: doc.id, doc_id: doc.id, comment_id: comment.id, parent_comment_id: comment.parent_comment_id, workspace_id: comment.workspace_id, scope_id: comment.scope_id, channel_id: comment.channel_id, document_row_version: doc.row_version, comment_row_version: comment.row_version, body_version: bodyVersion, current_body_hash: bodyVersion.sha256_hex, added_mentions: agentMentions, author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
          }, sql)
        : null;
      return { comment, auditId, outbox, mentionOutbox, activityVersion: Number(activity.resource.activity_version), viewStateOutbox };
    });
    await evaluateFlightDeckPgNotificationOutboxEvent(payload.outbox.id).catch(() => undefined);

    return c.json({
      identity,
      comment: serializeFlightDeckPgDocComment(payload.comment),
      audit: { event_id: payload.auditId, operation: 'doc_comment.create', actor_npub: auth.userNpub },
      ...receiptBookkeeping(c, 'doc', doc.id, { outbox: payload.outbox, mention_outbox: payload.mentionOutbox, activity_version: payload.activityVersion, view_state_outbox: payload.viewStateOutbox }),
    }, 201);
  } catch (error) {
    const sqlCode = (error as { code?: string }).code;
    if (sqlCode === '23503') {
      return jsonError(c, 404, 'parent_comment_not_found', 'Parent document comment was not found', identity);
    }
    const message = error instanceof Error ? error.message : 'Flight Deck PG doc comment could not be created';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/docs/:docId/comments/:commentId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const existing = await resolveFlightDeckPgDocComment(context.workspace.id, doc.id, c.req.param('commentId'));
  if (!existing) return jsonError(c, 404, 'doc_comment_not_found', 'Flight Deck PG doc comment not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const status = String(body.comment_status || '').trim();
  const rowVersion = optionalRowVersion(body);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!['open', 'resolved'].includes(status)) fields.push({ path: 'comment_status', code: 'invalid', message: 'comment_status must be open or resolved' });
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId: doc.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const currentMetadata = existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
      ? existing.metadata
      : {};
    const comment = await updateFlightDeckPgDocComment({
      workspaceId: context.workspace.id,
      docId: doc.id,
      commentId: existing.id,
      actorId: context.actor.id,
      metadata: { ...currentMetadata, comment_status: status },
      rowVersion,
    }, sql);
    if (!comment) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'doc_comment.update',
      resourceType: 'doc_comment',
      resourceId: comment.id,
      metadata: { doc_id: doc.id, comment_status: status, row_version: comment.row_version },
    }, sql);
    const outbox = await createFlightDeckPgDocOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: comment.scope_id,
      channelId: comment.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.doc_comment.updated',
      entityType: 'doc_comment',
      entityId: comment.id,
      operation: 'updated',
      entityRowVersion: comment.row_version,
      payload: { doc_id: doc.id, comment_id: comment.id, comment_status: status },
    }, sql);
    return { comment, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Doc comment row_version is stale', identity);

  return c.json({
    identity,
    comment: serializeFlightDeckPgDocComment(payload.comment),
    audit: { event_id: payload.auditId, operation: 'doc_comment.update', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/docs/:docId/comments/:commentId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const doc = await resolveFlightDeckPgDoc(context.workspace.id, c.req.param('docId'));
  if (!doc) return jsonError(c, 404, 'doc_not_found', 'Flight Deck PG doc not found', identity);

  const existing = await resolveFlightDeckPgDocComment(context.workspace.id, doc.id, c.req.param('commentId'));
  if (!existing) return jsonError(c, 404, 'doc_comment_not_found', 'Flight Deck PG doc comment not found', identity);
  const rowVersion = optionalRowVersion({ row_version: c.req.query('row_version') });
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'doc',
    channelId: doc.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const comment = await deleteFlightDeckPgDocComment({
      workspaceId: context.workspace.id,
      docId: doc.id,
      commentId: existing.id,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!comment) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'doc_comment.delete',
      resourceType: 'doc_comment',
      resourceId: comment.id,
      metadata: { doc_id: doc.id, parent_comment_id: comment.parent_comment_id, row_version: comment.row_version },
    }, sql);
    const outbox = await createFlightDeckPgDocOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: comment.scope_id,
      channelId: comment.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.doc_comment.deleted',
      entityType: 'doc_comment',
      entityId: comment.id,
      operation: 'deleted',
      entityRowVersion: comment.row_version,
      payload: { doc_id: doc.id, comment_id: comment.id, parent_comment_id: comment.parent_comment_id },
    }, sql);
    return { comment, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Doc comment row_version is stale', identity);

  return c.json({
    identity,
    comment: serializeFlightDeckPgDocComment(payload.comment),
    audit: { event_id: payload.auditId, operation: 'doc_comment.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/file-folders', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.read or channel.read');

  const folders = await listFlightDeckPgChannelFileFolders({
    workspaceId: context.workspace.id,
    channelId,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    channel_id: channelId,
    folders: folders.map((folder) => serializeFlightDeckPgFileFolder(folder)),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/file-folders', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const parentFolderId = body.parent_folder_id === undefined || body.parent_folder_id === null
    ? null
    : String(body.parent_folder_id || '').trim() || null;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.write or channel.write');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  const parentPlacement = await resolveFileFolderPlacement({
    workspaceId: context.workspace.id,
    scopeId: channel.scope_id,
    channelId: channel.id,
    folderId: parentFolderId,
  });
  if (parentPlacement.invalid) return jsonError(c, 400, 'folder_scope_mismatch', 'Parent folder must belong to the same scope and channel', identity);

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const folder = await createFlightDeckPgFileFolder({
      ...(getSyncRewrite(c)?.recordId ? { id: getSyncRewrite(c)!.recordId } : {}),
      workspaceId: context.workspace.id,
      channel,
      title,
      parentFolderId: parentPlacement.folderId,
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'file_folder.create',
      resourceType: 'file_folder',
      resourceId: folder.id,
      metadata: { channel_id: folder.channel_id, scope_id: folder.scope_id, parent_folder_id: folder.parent_folder_id },
    }, sql);
    const outbox = await createFlightDeckPgFileFolderOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: folder.scope_id,
      channelId: folder.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.file_folder.created',
      entityId: folder.id,
      operation: 'created',
      entityRowVersion: folder.row_version,
      payload: { folder_id: folder.id, parent_folder_id: folder.parent_folder_id },
    }, sql);
    return { folder, auditId, outbox };
  });

  return c.json({
    identity,
    folder: serializeFlightDeckPgFileFolder(payload.folder),
    audit: { event_id: payload.auditId, operation: 'file_folder.create', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/file-folders/:folderId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const folder = await resolveFlightDeckPgFileFolder(context.workspace.id, c.req.param('folderId'));
  if (!folder) return jsonError(c, 404, 'folder_not_found', 'Flight Deck PG file folder not found', identity);

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: folder.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.read or channel.read');

  return c.json({ identity, folder: serializeFlightDeckPgFileFolder(folder) });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/file-folders/:folderId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const folderId = c.req.param('folderId');
  const existing = await resolveFlightDeckPgFileFolder(context.workspace.id, folderId);
  if (!existing) return jsonError(c, 404, 'folder_not_found', 'Flight Deck PG file folder not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const rowVersion = optionalRowVersion(body);
  const title = body.title === undefined ? undefined : String(body.title || '').trim();
  const parentFolderId = body.parent_folder_id === undefined
    ? undefined
    : (body.parent_folder_id === null ? null : String(body.parent_folder_id || '').trim() || null);
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (body.title !== undefined && !title) fields.push({ path: 'title', code: 'invalid', message: 'title must be non-empty when provided' });
  if (parentFolderId && parentFolderId === existing.id) fields.push({ path: 'parent_folder_id', code: 'invalid', message: 'folder cannot be its own parent' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: existing.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.write or channel.write');

  const parentPlacement = await resolveFileFolderPlacement({
    workspaceId: context.workspace.id,
    scopeId: existing.scope_id,
    channelId: existing.channel_id,
    folderId: parentFolderId,
  });
  if (parentPlacement.invalid) return jsonError(c, 400, 'folder_scope_mismatch', 'Parent folder must belong to the same scope and channel', identity);

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const folder = await updateFlightDeckPgFileFolder({
      workspaceId: context.workspace.id,
      folderId,
      actorId: context.actor.id,
      rowVersion,
      patch: {
        title,
        parentFolderId: parentFolderId === undefined ? undefined : parentPlacement.folderId,
        metadata: metadata ?? undefined,
      },
    }, sql);
    if (!folder) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'file_folder.update',
      resourceType: 'file_folder',
      resourceId: folder.id,
      metadata: { channel_id: folder.channel_id, scope_id: folder.scope_id, parent_folder_id: folder.parent_folder_id, row_version: folder.row_version },
    }, sql);
    const outbox = await createFlightDeckPgFileFolderOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: folder.scope_id,
      channelId: folder.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.file_folder.updated',
      entityId: folder.id,
      operation: 'updated',
      entityRowVersion: folder.row_version,
      payload: { folder_id: folder.id, parent_folder_id: folder.parent_folder_id },
    }, sql);
    return { folder, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Folder row_version is stale', identity);

  return c.json({
    identity,
    folder: serializeFlightDeckPgFileFolder(payload.folder),
    audit: { event_id: payload.auditId, operation: 'file_folder.update', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/file-folders/:folderId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const folderId = c.req.param('folderId');
  const existing = await resolveFlightDeckPgFileFolder(context.workspace.id, folderId);
  if (!existing) return jsonError(c, 404, 'folder_not_found', 'Flight Deck PG file folder not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const rowVersion = optionalRowVersion(body);
  const mode = body.mode === undefined || body.mode === null ? 'empty-only' : String(body.mode || '').trim();
  const clientMutationId = typeof body.client_mutation_id === 'string' && body.client_mutation_id.trim()
    ? body.client_mutation_id.trim()
    : null;
  const fields: { path: string; code: string; message: string }[] = [];
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (mode !== 'empty-only') fields.push({ path: 'mode', code: 'unsupported', message: 'mode must be empty-only' });
  if (body.client_mutation_id !== undefined && (typeof body.client_mutation_id !== 'string' || !body.client_mutation_id.trim())) {
    fields.push({ path: 'client_mutation_id', code: 'invalid', message: 'client_mutation_id must be a non-empty string when provided' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: existing.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.write or channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const deleted = await deleteFlightDeckPgFileFolder({
      workspaceId: context.workspace.id,
      folderId,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (deleted.status !== 'deleted') return deleted;
    const folder = deleted.folder;
    const tombstone = {
      entity_type: 'folder',
      entity_id: folder.id,
      workspace_id: folder.workspace_id,
      scope_id: folder.scope_id,
      channel_id: folder.channel_id,
      parent_folder_id: folder.parent_folder_id,
      name: folder.title,
      row_version: folder.row_version,
      deleted_at: folder.deleted_at,
      deleted_by_actor_id: folder.deleted_by_actor_id,
      client_mutation_id: clientMutationId,
    };
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'file_folder.delete',
      resourceType: 'file_folder',
      resourceId: folder.id,
      metadata: { channel_id: folder.channel_id, scope_id: folder.scope_id, parent_folder_id: folder.parent_folder_id, row_version: folder.row_version, client_mutation_id: clientMutationId },
    }, sql);
    const outbox = await createFlightDeckPgFileFolderOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: folder.scope_id,
      channelId: folder.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.file_folder.deleted',
      entityId: folder.id,
      operation: 'deleted',
      entityRowVersion: folder.row_version,
      payload: { folder_id: folder.id, tombstone },
    }, sql);
    return { status: 'deleted' as const, folder, tombstone, auditId, outbox };
  });

  if (payload.status === 'not_found') return jsonError(c, 404, 'folder_not_found', 'Flight Deck PG file folder not found', identity);
  if (payload.status === 'stale') {
    return jsonError(c, 409, 'stale_row_version', 'Folder row_version is stale', identity, {
      folder: serializeFlightDeckPgFileFolder(payload.folder),
    });
  }
  if (payload.status === 'not_empty') {
    return jsonError(c, 409, 'folder_not_empty', 'Folder contains active files or child folders', identity, {
      active_file_count: payload.activeFileCount,
      active_folder_count: payload.activeFolderCount,
      folder: serializeFlightDeckPgFileFolder(payload.folder),
    });
  }

  return c.json({
    identity,
    folder: serializeFlightDeckPgFileFolder(payload.folder),
    tombstone: payload.tombstone,
    audit: { event_id: payload.auditId, operation: 'file_folder.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/files', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.read or channel.read');

  const originMessageQuery = c.req.query('origin_message_id');
  const originStorageQuery = c.req.query('origin_storage_object_id');
  const lineageRequested = originMessageQuery !== undefined || originStorageQuery !== undefined;
  const originMessageId = originMessageQuery?.trim().toLowerCase();
  const originStorageObjectId = originStorageQuery?.trim().toLowerCase();
  if (lineageRequested && (!originMessageId || !isUuid(originMessageId) || !originStorageObjectId || !isUuid(originStorageObjectId))) {
    return validationError(c, identity, [{ path: 'query', code: 'invalid', message: 'origin_message_id and origin_storage_object_id must be supplied together as UUIDs' }]);
  }

  const artefactType = c.req.query('artefact_type');
  if (artefactType !== undefined && artefactType !== 'html' && artefactType !== 'excalidraw') {
    return validationError(c, identity, [{ path: 'artefact_type', code: 'invalid', message: 'artefact_type must be html or excalidraw' }]);
  }
  const files = await listFlightDeckPgChannelFiles({
    artefactType,
    workspaceId: context.workspace.id,
    channelId,
    originMessageId,
    originStorageObjectId,
    limit: parseLimit(c),
    archived: c.req.query('archived') === 'true',
  });
  return c.json({
    identity,
    channel_id: channelId,
    files: files.map((file) => serializeFlightDeckPgFile(file)),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/files', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const storageObjectId = String(body.storage_object_id || '').trim();
  const displayName = typeof body.display_name === 'string' && body.display_name.trim() ? body.display_name.trim() : null;
  const description = typeof body.description === 'string' ? body.description : null;
  const folderId = body.folder_id === undefined || body.folder_id === null ? null : String(body.folder_id || '').trim();
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!storageObjectId) fields.push({ path: 'storage_object_id', code: 'required', message: 'storage_object_id must be a storage object UUID' });
  if (body.display_name !== undefined && typeof body.display_name !== 'string') {
    fields.push({ path: 'display_name', code: 'invalid', message: 'display_name must be a string when provided' });
  }
  if (body.display_name !== undefined && typeof body.display_name === 'string' && !body.display_name.trim()) {
    fields.push({ path: 'display_name', code: 'invalid', message: 'display_name must be non-empty when provided' });
  }
  if (body.description !== undefined && typeof body.description !== 'string') {
    fields.push({ path: 'description', code: 'invalid', message: 'description must be a string when provided' });
  }
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  const versionSummary = fileVersionSummaryField(body, fields);
  const rawLineage = metadata?.text_attachment_lineage;
  const lineage = rawLineage === undefined ? null : parseTextAttachmentLineage(rawLineage, fields);
  const originNotificationId = parseOriginNotificationId(body);
  if (originNotificationId === null) fields.push(originValidationError);
  if (fields.length) return validationError(c, identity, fields);
  const storedMetadata = lineage && metadata ? { ...metadata, text_attachment_lineage: lineage.stored } : metadata;

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.write or channel.write');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  if (lineage) {
    // The origin must be an attachment of an undeleted message in this channel.
    const origin = await resolveFlightDeckPgMessage(context.workspace.id, lineage.origin_message_id);
    const originAttachments = Array.isArray(origin?.metadata?.attachments) ? origin!.metadata.attachments as Array<Record<string, unknown>> : [];
    if (!origin || origin.channel_id !== channel.id
      || !originAttachments.some((attachment) => String(attachment?.storage_object_id || '').toLowerCase() === lineage.origin_storage_object_id)) {
      return jsonError(c, 400, 'lineage_origin_invalid', 'Lineage origin message attachment was not found in this channel', identity);
    }
    // Text lineage only: both the new bytes and the pinned original must be text/plain.
    const isPlainText = async (objectId: string) => String((await getStorageObject(objectId))?.content_type || '').toLowerCase().startsWith('text/plain');
    if (!(await isPlainText(storageObjectId)) || !(await isPlainText(lineage.origin_storage_object_id))) {
      return jsonError(c, 400, 'lineage_content_type_invalid', 'Text attachment lineage requires text/plain storage objects', identity);
    }
  }
  const folderPlacement = await resolveFileFolderPlacement({
    workspaceId: context.workspace.id,
    scopeId: channel.scope_id,
    channelId: channel.id,
    folderId,
  });
  if (folderPlacement.invalid) return jsonError(c, 400, 'folder_scope_mismatch', 'Folder must belong to the same scope and channel as the file', identity);

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      if (lineage) {
        const canonical = await lockAndFindTextLineageFile({
          workspaceId: context.workspace.id,
          originMessageId: lineage.origin_message_id,
          originStorageObjectId: lineage.origin_storage_object_id,
        }, sql);
        if (canonical) {
          const [held] = await sql<{ id: string }[]>`
            SELECT id FROM flightdeck_pg_file_versions
            WHERE workspace_id = ${context.workspace.id} AND file_id = ${canonical.id} AND storage_object_id = ${storageObjectId}
            LIMIT 1`;
          return { lineageCanonical: canonical, replay: Boolean(held) };
        }
      }
      const file = await createFlightDeckPgFile({
        ...(getSyncRewrite(c)?.recordId ? { id: getSyncRewrite(c)!.recordId } : {}),
        workspaceId: context.workspace.id,
        channel,
        storageObjectId,
        folderId: folderPlacement.folderId,
        displayName,
        description,
        metadata: storedMetadata ?? undefined,
        actorId: context.actor.id,
        versionSummary,
      }, sql);
      const link = await createFlightDeckPgStorageLink({
        workspaceId: context.workspace.id,
        channelId: channel.id,
        entityType: 'file',
        entityId: file.id,
        storageObjectId,
        metadata: { file_id: file.id, display_name: file.display_name, folder_id: file.folder_id },
        createdByActorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'file.create',
        resourceType: 'file',
        resourceId: file.id,
        metadata: { channel_id: channel.id, scope_id: channel.scope_id, folder_id: file.folder_id, storage_object_id: storageObjectId, storage_link_id: link.id },
      }, sql);
      const outbox = await createFlightDeckPgFileOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: file.scope_id,
        channelId: file.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.file.created',
        entityId: file.id,
        operation: 'created',
        entityRowVersion: file.row_version,
        payload: { file_id: file.id, folder_id: file.folder_id, storage_object_id: storageObjectId },
      }, sql);
      // Receipts cover only a file THIS request created (never an adopted lineage file): its exact first version.
      const workReceipt = await mintNamedReceipt(sql, {
        originNotificationId, workspaceId: context.workspace.id, actorId: context.actor.id, channelId: channel.id, entityType: 'file', entityId: file.id,
        versionId: (await sql<{ current_version_id: string | null }[]>`SELECT current_version_id FROM flightdeck_pg_files WHERE workspace_id = ${context.workspace.id} AND id = ${file.id}`)[0]?.current_version_id ?? null,
        bodySha256Hex: (await getStorageObject(storageObjectId))?.sha256_hex ?? null,
      });
      return { file, link, auditId, outbox, workReceipt };
    });

    if ('lineageCanonical' in payload) {
      // Another creator already owns this lineage: hand back the canonical file
      // so the client adopts it and rebases with a normal version POST.
      const canonical = payload.lineageCanonical;
      // Writing is not reading: canonical metadata needs file.read on its own channel.
      const readAccess = await authorizeFlightDeckPgStorageRead({
        actorNpub: auth.userNpub,
        appNpub: context.workspace.app_npub,
        workspaceId: context.workspace.id,
        entityType: 'file',
        channelId: canonical.channel_id,
      });
      if (!readAccess.allowed) return storageAuthorizationError(c, readAccess, identity, 'file.read or channel.read');
      const currentVersion = canonical.current_version_id
        ? await resolveFlightDeckPgFileVersion({ workspaceId: context.workspace.id, versionId: canonical.current_version_id })
        : null;
      const currentObject = currentVersion ? await getStorageObject(currentVersion.storage_object_id) : null;
      const serialized = serializeFlightDeckPgFile(canonical, {
        storageObject: currentObject ? serializeFlightDeckPgStorageObjectMetadata(currentObject) : null,
        currentVersion,
        currentVersionStorageObject: currentObject,
      });
      const lineageBody = {
        file: serialized,
        current_version: currentVersion ? serializeFlightDeckPgFileVersion(currentVersion, { storageObject: currentObject }) : null,
        lineage: lineage ? { origin_message_id: lineage.origin_message_id, origin_storage_object_id: lineage.origin_storage_object_id } : null,
      };
      if (payload.replay) return c.json({ identity, ...lineageBody, idempotent_replay: true }, 200);
      return jsonError(c, 409, 'lineage_file_exists', 'A file already exists for this text attachment lineage', identity, lineageBody);
    }

    return c.json({
      identity,
      file: serializeFlightDeckPgFile(payload.file),
      storage_link: { id: payload.link.id, storage_object_id: payload.link.storage_object_id },
      audit: { event_id: payload.auditId, operation: 'file.create', actor_npub: auth.userNpub },
      outbox: payload.outbox,
      ...(payload.workReceipt ? { work_receipt: payload.workReceipt } : {}),
    }, 201);
  } catch (error) {
    if (error instanceof Error && error.message === 'managed_content_fenced') return jsonError(c,409,'managed_content_fenced','This content is managed by a registered application',identity);
    const refusal = workReceiptResponse(c, identity, error);
    if (refusal) return refusal;
    const sqlCode = (error as { code?: string }).code;
    if (sqlCode === '23505') {
      return jsonError(c, 409, 'file_storage_object_conflict', 'Storage object is already attached to an active Flight Deck PG file', identity);
    }
    if (error instanceof Error && error.message === 'storage_integrity_unavailable') return c.json({ code: error.message }, 503);
    const message = error instanceof Error ? error.message : 'Flight Deck PG file could not be created';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/files/:fileId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const file = await resolveFlightDeckPgFile(context.workspace.id, c.req.param('fileId'));
  if (!file) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);

  const readable = await resolveReadableFlightDeckPgStorageObject({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    storageObjectId: file.storage_object_id,
  });
  if (!readable.ok) {
    if (readable.reason === 'permission-denied' && readable.access) {
      return storageAuthorizationError(c, readable.access, identity, 'file.read or channel.read');
    }
    return jsonError(c, 404, 'file_object_not_found', 'Flight Deck PG file storage object was not found', identity);
  }
  if (readable.link.entity_type !== 'file' || readable.link.entity_id !== file.id || readable.link.channel_id !== file.channel_id) {
    return jsonError(c, 404, 'file_object_not_found', 'Flight Deck PG file storage link was not found', identity);
  }
  const receiptRefusal = await receiptReadGuard(c, identity, 'file', file.id, { rowVersion: file.row_version, bodySha256Hex: readable.storageObject.sha256_hex ?? null });
  if (receiptRefusal) return receiptRefusal;

  const writeAccess = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub, appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id, entityType: 'file', channelId: file.channel_id,
  });
  return c.json({
    identity,
    file: serializeFlightDeckPgFile(file, {
      storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
      contentType: readable.storageObject.content_type,
      canWrite: writeAccess.allowed && !file.archived_at,
    }),
  });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/files/:fileId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  const existing = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!existing) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const rowVersion = optionalRowVersion(body);
  const channelId = body.channel_id === undefined ? undefined : String(body.channel_id || '').trim();
  const folderId = body.folder_id === undefined ? undefined : (body.folder_id === null ? null : String(body.folder_id || '').trim());
  const displayName = body.display_name === undefined ? undefined : String(body.display_name || '').trim();
  const description = body.description === undefined ? undefined : (body.description === null ? null : String(body.description));
  const metadata = optionalObject(body.metadata);
  const archived = body.archived === undefined ? undefined : body.archived;
  const fields: { path: string; code: string; message: string }[] = [];
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (body.channel_id !== undefined && !channelId) fields.push({ path: 'channel_id', code: 'invalid', message: 'channel_id must be non-empty when provided' });
  if (body.display_name !== undefined && !displayName) fields.push({ path: 'display_name', code: 'invalid', message: 'display_name must be non-empty when provided' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (archived !== undefined && typeof archived !== 'boolean') fields.push({ path: 'archived', code: 'invalid', message: 'archived must be a boolean when provided' });
  if (fields.length) return validationError(c, identity, fields);

  // Text attachment lineage is the first-edit uniqueness key: it can neither be
  // added, changed, removed nor moved to another channel. Other metadata is free.
  const existingLineage = (existing.metadata as Record<string, unknown> | null)?.text_attachment_lineage;
  let patchMetadata = metadata ?? undefined;
  if (metadata) {
    const incoming = metadata.text_attachment_lineage;
    if (existingLineage !== undefined) {
      const canonicalIncoming = incoming === undefined ? null : parseTextAttachmentLineage(incoming, []);
      const current = existingLineage as Record<string, unknown>;
      // jsonb does not keep key order, so compare the identifying fields only.
      if (incoming !== undefined && (!canonicalIncoming
        || canonicalIncoming.origin_message_id !== current.origin_message_id
        || canonicalIncoming.origin_storage_object_id !== current.origin_storage_object_id)) {
        return jsonError(c, 400, 'lineage_immutable', 'Text attachment lineage cannot be changed', identity);
      }
      patchMetadata = { ...metadata, text_attachment_lineage: existingLineage };
    } else if (incoming !== undefined) {
      return jsonError(c, 400, 'lineage_immutable', 'Text attachment lineage can only be set when the file is created', identity);
    }
  }
  if (existingLineage !== undefined && channelId && channelId !== existing.channel_id) {
    return jsonError(c, 400, 'lineage_immutable', 'A text attachment lineage file cannot move channels', identity);
  }

  let targetChannel = null;
  if (channelId && channelId !== existing.channel_id) {
    targetChannel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
    if (!targetChannel) return jsonError(c, 404, 'channel_not_found', 'Target channel not found', identity);
  }

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: existing.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.write or channel.write');
  if (targetChannel) {
    const targetAccess = await authorizeFlightDeckPgStorageAttach({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'file',
      channelId: targetChannel.id,
    });
    if (!targetAccess.allowed) return storageAuthorizationError(c, targetAccess, identity, 'file.write or channel.write');
  }
  const effectiveScopeId = targetChannel?.scope_id || existing.scope_id;
  const effectiveChannelId = targetChannel?.id || existing.channel_id;
  const folderPlacement = await resolveFileFolderPlacement({
    workspaceId: context.workspace.id,
    scopeId: effectiveScopeId,
    channelId: effectiveChannelId,
    folderId: folderId === undefined && !targetChannel ? existing.folder_id : folderId,
  });
  if (folderPlacement.invalid) return jsonError(c, 400, 'folder_scope_mismatch', 'Folder must belong to the same scope and channel as the file', identity);

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const file = await updateFlightDeckPgFile({
        workspaceId: context.workspace.id,
        fileId,
        actorId: context.actor.id,
        rowVersion,
        patch: {
          scopeId: targetChannel?.scope_id,
          channelId: targetChannel?.id,
          folderId: folderId === undefined && !targetChannel ? undefined : folderPlacement.folderId,
          displayName,
          description,
          metadata: patchMetadata,
          archived,
        },
      }, sql);
      if (!file) return null;
      if (targetChannel) {
        await sql`
          UPDATE flightdeck_pg_storage_links
          SET
            scope_id = ${targetChannel.scope_id},
            channel_id = ${targetChannel.id},
            metadata = metadata || ${sql.json(asDbJson({ file_id: file.id, display_name: file.display_name, folder_id: file.folder_id }))}::jsonb
          WHERE workspace_id = ${context.workspace.id}
            AND entity_type = 'file'
            AND entity_id = ${file.id}
            AND storage_object_id = ${file.storage_object_id}
            AND deleted_at IS NULL
        `;
      }
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'file.update',
        resourceType: 'file',
        resourceId: file.id,
        metadata: { channel_id: file.channel_id, scope_id: file.scope_id, folder_id: file.folder_id, row_version: file.row_version },
      }, sql);
      const outbox = await createFlightDeckPgFileOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: file.scope_id,
        channelId: file.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.file.updated',
        entityId: file.id,
        operation: 'updated',
        entityRowVersion: file.row_version,
        payload: { file_id: file.id, folder_id: file.folder_id, storage_object_id: file.storage_object_id },
      }, sql);
      return { file, auditId, outbox };
    });
    if (!payload) return jsonError(c, 409, 'stale_row_version', 'File row_version is stale', identity);

    return c.json({
      identity,
      file: serializeFlightDeckPgFile(payload.file),
      audit: { event_id: payload.auditId, operation: 'file.update', actor_npub: auth.userNpub },
      outbox: payload.outbox,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'managed_content_fenced') return jsonError(c,409,'managed_content_fenced','This content is managed by a registered application',identity);
    const message = error instanceof Error ? error.message : 'Flight Deck PG file could not be updated';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/files/:fileId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  const existing = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!existing) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const rowVersion = optionalRowVersion(body);
  const clientMutationId = typeof body.client_mutation_id === 'string' && body.client_mutation_id.trim()
    ? body.client_mutation_id.trim()
    : null;
  const fields: { path: string; code: string; message: string }[] = [];
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (body.client_mutation_id !== undefined && (typeof body.client_mutation_id !== 'string' || !body.client_mutation_id.trim())) {
    fields.push({ path: 'client_mutation_id', code: 'invalid', message: 'client_mutation_id must be a non-empty string when provided' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: existing.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.write or channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const deleted = await deleteFlightDeckPgFile({
      workspaceId: context.workspace.id,
      fileId,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (deleted.status !== 'deleted') return deleted;
    const file = deleted.file;
    const storageLinks = await tombstoneFlightDeckPgStorageLinksForEntity({
      workspaceId: context.workspace.id,
      entityType: 'file',
      entityId: file.id,
    }, sql);
    const tombstone = {
      entity_type: 'file',
      entity_id: file.id,
      workspace_id: file.workspace_id,
      scope_id: file.scope_id,
      channel_id: file.channel_id,
      parent_folder_id: file.folder_id,
      name: file.display_name,
      row_version: file.row_version,
      deleted_at: file.deleted_at,
      deleted_by_actor_id: file.deleted_by_actor_id,
      current_version_id: file.current_version_id,
      storage_object_id: file.storage_object_id,
      file_version_id: deleted.version.id,
      client_mutation_id: clientMutationId,
    };
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'file.delete',
      resourceType: 'file',
      resourceId: file.id,
      metadata: { channel_id: file.channel_id, scope_id: file.scope_id, folder_id: file.folder_id, row_version: file.row_version, file_version_id: deleted.version.id, storage_links_tombstoned: storageLinks.length, client_mutation_id: clientMutationId },
    }, sql);
    const outbox = await createFlightDeckPgFileOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: file.scope_id,
      channelId: file.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.file.deleted',
      entityId: file.id,
      operation: 'deleted',
      entityRowVersion: file.row_version,
      payload: { file_id: file.id, folder_id: file.folder_id, storage_object_id: file.storage_object_id, file_version_id: deleted.version.id, tombstone },
    }, sql);
    return { status: 'deleted' as const, file, version: deleted.version, tombstone, storageLinks, auditId, outbox };
  });

  if (payload.status === 'not_found') return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  if (payload.status === 'stale') {
    return jsonError(c, 409, 'stale_row_version', 'File row_version is stale', identity, {
      file: serializeFlightDeckPgFile(payload.file, { currentVersion: payload.currentVersion }),
      current_version: payload.currentVersion ? serializeFlightDeckPgFileVersion(payload.currentVersion) : null,
    });
  }

  return c.json({
    identity,
    file: serializeFlightDeckPgFile(payload.file, { currentVersion: payload.version }),
    version: serializeFlightDeckPgFileVersion(payload.version),
    tombstone: payload.tombstone,
    storage_links_tombstoned: payload.storageLinks.length,
    audit: { event_id: payload.auditId, operation: 'file.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/files/:fileId/versions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const file = await resolveFlightDeckPgFile(
    context.workspace.id,
    c.req.param('fileId'),
    undefined,
    { includeDeleted: true },
  );
  if (!file) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: file.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.read or channel.read');

  const versions = await listFlightDeckPgFileVersions({
    workspaceId: context.workspace.id,
    fileId: file.id,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    file_id: file.id,
    current_version_id: file.current_version_id,
    versions: versions.map((version) => serializeFlightDeckPgFileVersion(version)),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/files/:fileId/versions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  const existing = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!existing) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const baseVersionId = String(body.base_version_id || '').trim();
  const storageObjectId = String(body.storage_object_id || '').trim();
  const clientMutationId = typeof body.client_mutation_id === 'string' && body.client_mutation_id.trim()
    ? body.client_mutation_id.trim()
    : null;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!baseVersionId) fields.push({ path: 'base_version_id', code: 'required', message: 'base_version_id is required for optimistic conflict detection' });
  else if (!isUuid(baseVersionId)) fields.push({ path: 'base_version_id', code: 'invalid', message: 'base_version_id must be a UUID' });
  if (!storageObjectId) fields.push({ path: 'storage_object_id', code: 'required', message: 'storage_object_id must be a storage object UUID' });
  else if (!isUuid(storageObjectId)) fields.push({ path: 'storage_object_id', code: 'invalid', message: 'storage_object_id must be a UUID' });
  if (body.client_mutation_id !== undefined && (typeof body.client_mutation_id !== 'string' || !body.client_mutation_id.trim())) {
    fields.push({ path: 'client_mutation_id', code: 'invalid', message: 'client_mutation_id must be a non-empty string when provided' });
  }
  const summary = fileVersionSummaryField(body, fields);
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: existing.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'file.write or channel.write');

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const replacement = await replaceFlightDeckPgFileContent({
        workspaceId: context.workspace.id,
        fileId,
        actorId: context.actor.id,
        baseVersionId,
        storageObjectId,
        summary,
      }, sql);
      if (replacement.status !== 'replaced') return replacement;

      const link = await createFlightDeckPgStorageLink({
        workspaceId: context.workspace.id,
        channelId: replacement.file.channel_id,
        entityType: 'file',
        entityId: replacement.file.id,
        storageObjectId,
        metadata: {
          file_id: replacement.file.id,
          display_name: replacement.file.display_name,
          folder_id: replacement.file.folder_id,
          file_version_id: replacement.version.id,
          base_version_id: baseVersionId,
          client_mutation_id: clientMutationId,
        },
        createdByActorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'file.version.create',
        resourceType: 'file',
        resourceId: replacement.file.id,
        metadata: {
          channel_id: replacement.file.channel_id,
          scope_id: replacement.file.scope_id,
          folder_id: replacement.file.folder_id,
          storage_object_id: storageObjectId,
          storage_link_id: link.id,
          file_version_id: replacement.version.id,
          base_version_id: baseVersionId,
          client_mutation_id: clientMutationId,
        },
      }, sql);
      const outbox = await createFlightDeckPgFileOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: replacement.file.scope_id,
        channelId: replacement.file.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.file.version.created',
        entityId: replacement.file.id,
        operation: 'updated',
        entityRowVersion: replacement.file.row_version,
        payload: {
          file_id: replacement.file.id,
          folder_id: replacement.file.folder_id,
          storage_object_id: storageObjectId,
          file_version_id: replacement.version.id,
          base_version_id: baseVersionId,
          operation: replacement.version.operation,
          client_mutation_id: clientMutationId,
        },
      }, sql);
      return { ...replacement, link, auditId, outbox };
    });

    if (payload.status === 'not_found') return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
    if (payload.status === 'stale') {
      const currentStorageObject = payload.currentVersion
        ? await getStorageObject(payload.currentVersion.storage_object_id)
        : null;
      return jsonError(c, 409, 'stale_base_version', 'File base_version_id is stale', identity, {
        file: serializeFlightDeckPgFile(payload.file, {
          storageObject: currentStorageObject ? serializeFlightDeckPgStorageObjectMetadata(currentStorageObject) : null,
          currentVersion: payload.currentVersion,
          currentVersionStorageObject: currentStorageObject,
        }),
        current_version: payload.currentVersion
          ? serializeFlightDeckPgFileVersion(payload.currentVersion, { storageObject: currentStorageObject })
          : null,
      });
    }

    const storageObject = await getStorageObject(payload.version.storage_object_id);
    return c.json({
      identity,
      file: serializeFlightDeckPgFile(payload.file, {
        storageObject: storageObject ? serializeFlightDeckPgStorageObjectMetadata(storageObject) : null,
        currentVersion: payload.version,
        currentVersionStorageObject: storageObject,
      }),
      version: serializeFlightDeckPgFileVersion(payload.version, { storageObject }),
      storage_link: { id: payload.link.id, storage_object_id: payload.link.storage_object_id },
      audit: { event_id: payload.auditId, operation: 'file.version.create', actor_npub: auth.userNpub },
      outbox: payload.outbox,
    }, 201);
  } catch (error) {
    if (error instanceof Error && error.message === 'storage_integrity_unavailable') return c.json({ code: error.message }, 503);
    if (error instanceof Error && error.message === 'managed_content_fenced') return jsonError(c,409,'managed_content_fenced','This content is managed by a registered application',identity);
    const sqlCode = (error as { code?: string }).code;
    if (sqlCode === '23505') {
      return jsonError(c, 409, 'file_storage_object_conflict', 'Storage object is already attached to an active Flight Deck PG object', identity);
    }
    const message = error instanceof Error ? error.message : 'Flight Deck PG file version could not be created';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

// Direct File projection shares the Canvas resolver; a Canvas grants no authority.
flightDeckPgRouter.get('/workspaces/:workspaceId/files/:fileId/html', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  const requestedVersionId = String(c.req.query('version_id') || '').trim() || null;
  const unavailable = () => jsonError(c, 404, 'file_html_unavailable', 'HTML File is unavailable', identity);
  if (!isUuid(fileId) || (requestedVersionId && !isUuid(requestedVersionId))) return unavailable();
  // Unlike the legacy Canvas resolver, the direct route accepts only a File ID.
  const file = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!file) return unavailable();
  const artifact = await resolveFlightDeckPgHtmlArtifact({
    workspaceId: context.workspace.id, appNpub: context.workspace.app_npub,
    actorNpub: auth.userNpub, sourceId: file.id, requestedVersionId,
  });
  if (!artifact) return unavailable();
  const receiptRefusal = await receiptReadGuard(c, identity, 'file', file.id, { versionId: artifact.content.version_id });
  if (receiptRefusal) return receiptRefusal;
  const versions = await listFlightDeckPgFileVersions({ workspaceId: context.workspace.id, fileId: artifact.fileId, limit: 200 });
  c.header('Cache-Control', 'private, no-store');
  return c.json({
    workspace_id: context.workspace.id, identity, title: artifact.title,
    source: { type: 'html', id: artifact.fileId, version_id: null },
    content: artifact.content,
    versions: versions.filter((version) => version.operation !== 'deleted').map((version) => ({
      id: version.id, version_number: Number(version.version_number), created_at: version.created_at,
      created_by_actor_npub: version.created_by_actor_npub ?? null,
      content_type: version.content_type ?? null,
      size_bytes: version.size_bytes === undefined || version.size_bytes === null ? null : Number(version.size_bytes),
    })),
  });
});

async function resolveFileCommentCapabilities(input: {
  actorId: string;
  actorNpub: string;
  appNpub: string;
  workspaceId: string;
  channelId: string;
  scopeId: string;
}): Promise<FileCommentViewerCapabilities> {
  const [commentCreate, writeAccess, channelManage, workspaceManage] = await Promise.all([
    authorizeFlightDeckPgOperation({
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      permission: 'comment.create',
      resource: { type: 'channel', channelId: input.channelId },
    }),
    authorizeFlightDeckPgStorageAttach({
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      entityType: 'file',
      channelId: input.channelId,
    }),
    authorizeFlightDeckPgOperation({
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      permission: 'channel.manage',
      resource: { type: 'channel', channelId: input.channelId },
    }),
    authorizeFlightDeckPgOperation({
      actorNpub: input.actorNpub,
      appNpub: input.appNpub,
      workspaceId: input.workspaceId,
      permission: 'workspace.manage',
      resource: { type: 'workspace' },
    }),
  ]);
  const canEditSource = writeAccess.allowed;
  const canModerate = channelManage.allowed || workspaceManage.allowed;
  const canComment = commentCreate.allowed || canEditSource || canModerate;
  return { actorId: input.actorId, canComment, canEditSource, canModerate };
}

flightDeckPgRouter.get('/workspaces/:workspaceId/files/:fileId/comments', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  if (!isUuid(fileId)) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  const file = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!file) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  if (receiptAdmission(c.req.raw, 'file', file.id)) return c.json({ identity, ...ORIGIN_INVALID }, 403);

  const readAccess = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: file.channel_id,
  });
  if (!readAccess.allowed) return storageAuthorizationError(c, readAccess, identity, 'file.read or channel.read');

  const rawVersionId = String(c.req.query('version_id') || '').trim() || null;
  if (rawVersionId) {
    if (!isUuid(rawVersionId)) return validationError(c, identity, [{ path: 'version_id', code: 'invalid', message: 'version_id must be a UUID' }]);
    const version = await resolveFlightDeckPgFileVersion({ workspaceId: context.workspace.id, versionId: rawVersionId });
    if (!version || version.file_id !== file.id || version.operation === 'deleted') {
      return jsonError(c, 404, 'file_version_not_found', 'Flight Deck PG file version not found', identity);
    }
  }
  const rawStatus = String(c.req.query('status') || '').trim() || null;
  if (rawStatus && rawStatus !== 'open' && rawStatus !== 'resolved') {
    return validationError(c, identity, [{ path: 'status', code: 'invalid', message: 'status must be open or resolved' }]);
  }

  const cursor = decodeFlightDeckPgMessageCursor(c.req.query('cursor'));
  if (!cursor) return c.json({ error: 'invalid_cursor' }, 400);
  const limit = parseLimit(c);
  const [comments, capabilities] = await Promise.all([
    listFlightDeckPgFileComments({
      workspaceId: context.workspace.id,
      fileId: file.id,
      versionId: rawVersionId,
      status: rawStatus as FileCommentStatus | null,
      limit: limit + 1,
      afterCreatedAt: cursor.createdAt,
      afterId: cursor.id,
    }),
    resolveFileCommentCapabilities({
      actorId: context.actor.id,
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      channelId: file.channel_id,
      scopeId: file.scope_id,
    }),
  ]);

  return c.json({
    identity,
    file_id: file.id,
    current_version_id: file.current_version_id,
    permissions: {
      can_read: true,
      can_comment: capabilities.canComment,
      can_resolve_any: capabilities.canEditSource || capabilities.canModerate,
      can_edit_source: capabilities.canEditSource,
      can_moderate: capabilities.canModerate,
    },
    comments: comments.slice(0, limit).map((comment) => serializeFlightDeckPgFileComment(comment, capabilities)),
    next_cursor: comments.length > limit ? encodeFlightDeckPgMessageCursor(comments[limit - 1]!) : null,
    has_more: comments.length > limit,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/files/:fileId/comments', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  if (!isUuid(fileId)) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  const file = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!file) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  if (receiptAdmission(c.req.raw, 'file', file.id)) return c.json({ identity, ...ORIGIN_INVALID }, 403);

  const readAccess = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: file.channel_id,
  });
  if (!readAccess.allowed) return storageAuthorizationError(c, readAccess, identity, 'file.read or channel.read');

  const capabilities = await resolveFileCommentCapabilities({
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    channelId: file.channel_id,
    scopeId: file.scope_id,
  });
  if (!capabilities.canComment) {
    return jsonError(c, 403, 'permission_denied', 'comment.create, file.write, or channel.write permission required', identity);
  }

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const spoofErrors = findSpoofedFileCommentAuthorFields(body);
  const commentBody = String(body.body || '').trim();
  const parentCommentId = typeof body.parent_comment_id === 'string' && body.parent_comment_id.trim()
    ? body.parent_comment_id.trim()
    : null;
  const fileVersionId = typeof body.file_version_id === 'string' && body.file_version_id.trim()
    ? body.file_version_id.trim()
    : null;
  const clientRequestId = typeof body.client_request_id === 'string' && body.client_request_id.trim()
    ? body.client_request_id.trim()
    : null;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [...spoofErrors];
  if (!commentBody) fields.push({ path: 'body', code: 'required', message: 'body must be a non-empty string' });
  if (parentCommentId && !isUuid(parentCommentId)) fields.push({ path: 'parent_comment_id', code: 'invalid', message: 'parent_comment_id must be a UUID' });
  if (fileVersionId && !isUuid(fileVersionId)) fields.push({ path: 'file_version_id', code: 'invalid', message: 'file_version_id must be a UUID' });
  if (clientRequestId && clientRequestId.length > 128) fields.push({ path: 'client_request_id', code: 'too_long', message: 'client_request_id must be at most 128 characters' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);

  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const canonicalMentions = await canonicalCommentMentions({
    permission: 'file.read',
    value: mentionSource,
    path: body.mentions !== undefined ? 'mentions' : 'metadata.mentions',
    workspaceId: context.workspace.id,
    appNpub: context.workspace.app_npub,
    channelId: file.channel_id,
  });
  if (canonicalMentions.errors.length) return validationError(c, identity, canonicalMentions.errors);
  const commentMetadata = { ...(metadata ?? {}), ...(mentionSource !== undefined ? { mentions: canonicalMentions.mentions } : {}) };

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const created = await createFlightDeckPgFileComment({
        ...(getSyncRewrite(c)?.recordId ? { id: getSyncRewrite(c)!.recordId } : {}),
        workspaceId: context.workspace.id,
        file,
        fileVersionId,
        parentCommentId,
        body: commentBody,
        anchor: body.anchor,
        metadata: commentMetadata,
        clientRequestId,
        actorId: context.actor.id,
      }, sql);
      if (created.status !== 'created') return created;
      if (created.replayed) return { ...created, auditId: null, outbox: null };

      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'file_comment.create',
        resourceType: 'file_comment',
        resourceId: created.comment.id,
        metadata: {
          file_id: file.id,
          file_version_id: created.comment.file_version_id,
          parent_comment_id: created.comment.parent_comment_id,
        },
      }, sql);
      const outbox = await createFlightDeckPgFileOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: file.scope_id,
        channelId: file.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.file_comment.created',
        entityId: file.id,
        operation: 'updated',
        entityRowVersion: file.row_version,
        payload: {
          file_id: file.id,
          file_version_id: created.comment.file_version_id,
          comment_id: created.comment.id,
          parent_comment_id: created.comment.parent_comment_id,
          comment_status: created.comment.comment_status,
          mentions: canonicalMentions.mentions,
          author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub },
        },
      }, sql);
      return { ...created, auditId, outbox };
    });

    if (payload.status === 'idempotency_conflict') {
      return jsonError(c, 409, 'client_request_id_conflict', 'client_request_id was already used with a different comment payload', identity);
    }
    if (payload.status === 'parent_not_found') {
      return jsonError(c, 404, 'parent_comment_not_found', 'Parent file comment was not found on this file', identity);
    }
    if (payload.status === 'nested_reply_not_allowed') {
      return jsonError(c, 400, 'nested_reply_not_allowed', 'Replies must target a root comment on this file', identity);
    }
    if (payload.status === 'version_not_found') {
      return jsonError(c, 404, 'file_version_not_found', 'Target file version was not found on this file', identity);
    }
    if (payload.status === 'validation_error') {
      return validationError(c, identity, payload.fields);
    }

    return c.json({
      identity,
      comment: serializeFlightDeckPgFileComment(payload.comment, capabilities),
      replayed: payload.replayed,
      ...(payload.auditId ? { audit: { event_id: payload.auditId, operation: 'file_comment.create', actor_npub: auth.userNpub } } : {}),
      ...(payload.outbox ? { outbox: payload.outbox } : {}),
    }, payload.replayed ? 200 : 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Flight Deck PG file comment could not be created';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/files/:fileId/comments/:commentId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  const commentId = c.req.param('commentId');
  if (!isUuid(fileId)) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  const file = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!file) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  if (receiptAdmission(c.req.raw, 'file', file.id)) return c.json({ identity, ...ORIGIN_INVALID }, 403);

  const readAccess = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: file.channel_id,
  });
  if (!readAccess.allowed) return storageAuthorizationError(c, readAccess, identity, 'file.read or channel.read');

  const capabilities = await resolveFileCommentCapabilities({
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    channelId: file.channel_id,
    scopeId: file.scope_id,
  });
  if (!capabilities.canComment) {
    return jsonError(c, 403, 'permission_denied', 'comment.create, file.write, or channel.write permission required', identity);
  }

  const existing = await resolveFlightDeckPgFileComment(context.workspace.id, file.id, commentId);
  if (!existing) return jsonError(c, 404, 'file_comment_not_found', 'Flight Deck PG file comment not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const spoofErrors = findSpoofedFileCommentAuthorFields(body);
  const rowVersion = optionalRowVersion(body);
  const hasBodyEdit = body.body !== undefined;
  const nextBody = hasBodyEdit ? String(body.body || '').trim() : undefined;
  const hasStatusEdit = body.comment_status !== undefined;
  const nextStatus = hasStatusEdit ? String(body.comment_status || '').trim() : undefined;

  const fields: { path: string; code: string; message: string }[] = [...spoofErrors];
  if (rowVersion === null) fields.push({ path: 'row_version', code: 'required', message: 'row_version is required for file comment updates' });
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (!hasBodyEdit && !hasStatusEdit) fields.push({ path: 'body', code: 'required', message: 'body or comment_status must be provided' });
  if (hasBodyEdit && !nextBody) fields.push({ path: 'body', code: 'required', message: 'body must be a non-empty string' });
  if (hasStatusEdit && nextStatus !== 'open' && nextStatus !== 'resolved') {
    fields.push({ path: 'comment_status', code: 'invalid', message: 'comment_status must be open or resolved' });
  }
  if (hasStatusEdit && existing.parent_comment_id !== null) {
    fields.push({ path: 'comment_status', code: 'reply_status_not_supported', message: 'Only root comment threads can be resolved or reopened' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const isAuthor = existing.created_by_actor_id === context.actor.id;
  if (hasBodyEdit && !isAuthor && !capabilities.canModerate) {
    return jsonError(c, 403, 'permission_denied', 'Only the comment author or a channel moderator can edit comment text', identity);
  }
  if (hasStatusEdit && !isAuthor && !capabilities.canEditSource && !capabilities.canModerate) {
    return jsonError(c, 403, 'permission_denied', 'Only the thread author, a file editor, or a channel moderator can resolve or reopen this thread', identity);
  }

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const comment = await updateFlightDeckPgFileComment({
      workspaceId: context.workspace.id,
      fileId: file.id,
      commentId: existing.id,
      actorId: context.actor.id,
      rowVersion: rowVersion!,
      body: nextBody,
      commentStatus: nextStatus as FileCommentStatus | undefined,
    }, sql);
    if (!comment) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'file_comment.update',
      resourceType: 'file_comment',
      resourceId: comment.id,
      metadata: {
        file_id: file.id,
        file_version_id: comment.file_version_id,
        comment_status: comment.comment_status,
        row_version: comment.row_version,
      },
    }, sql);
    const outbox = await createFlightDeckPgFileOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: file.scope_id,
      channelId: file.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.file_comment.updated',
      entityId: file.id,
      operation: 'updated',
      entityRowVersion: file.row_version,
      payload: {
        file_id: file.id,
        file_version_id: comment.file_version_id,
        comment_id: comment.id,
        comment_status: comment.comment_status,
        row_version: comment.row_version,
      },
    }, sql);
    return { comment, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'File comment row_version is stale', identity);

  return c.json({
    identity,
    comment: serializeFlightDeckPgFileComment(payload.comment, capabilities),
    audit: { event_id: payload.auditId, operation: 'file_comment.update', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/files/:fileId/comments/:commentId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId');
  const commentId = c.req.param('commentId');
  if (!isUuid(fileId)) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  const file = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!file) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);
  if (receiptAdmission(c.req.raw, 'file', file.id)) return c.json({ identity, ...ORIGIN_INVALID }, 403);

  const readAccess = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'file',
    channelId: file.channel_id,
  });
  if (!readAccess.allowed) return storageAuthorizationError(c, readAccess, identity, 'file.read or channel.read');

  const capabilities = await resolveFileCommentCapabilities({
    actorId: context.actor.id,
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    channelId: file.channel_id,
    scopeId: file.scope_id,
  });
  if (!capabilities.canComment) {
    return jsonError(c, 403, 'permission_denied', 'comment.create, file.write, or channel.write permission required', identity);
  }

  const existing = await resolveFlightDeckPgFileComment(context.workspace.id, file.id, commentId);
  if (!existing) return jsonError(c, 404, 'file_comment_not_found', 'Flight Deck PG file comment not found', identity);
  const rowVersion = optionalRowVersion({ row_version: c.req.query('row_version') });
  if (rowVersion === null) {
    return validationError(c, identity, [{ path: 'row_version', code: 'required', message: 'row_version query parameter is required for file comment deletion' }]);
  }
  if (Number.isNaN(rowVersion)) {
    return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);
  }

  const isAuthor = existing.created_by_actor_id === context.actor.id;
  if (!isAuthor && !capabilities.canModerate) {
    return jsonError(c, 403, 'permission_denied', 'Only the comment author or a channel moderator can delete a file comment', identity);
  }

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const deleted = await deleteFlightDeckPgFileComment({
      workspaceId: context.workspace.id,
      fileId: file.id,
      commentId: existing.id,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!deleted) return null;
    const { comment, cascadedReplyCount } = deleted;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'file_comment.delete',
      resourceType: 'file_comment',
      resourceId: comment.id,
      metadata: {
        file_id: file.id,
        file_version_id: comment.file_version_id,
        parent_comment_id: comment.parent_comment_id,
        cascaded_reply_count: cascadedReplyCount,
        row_version: comment.row_version,
      },
    }, sql);
    const outbox = await createFlightDeckPgFileOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: file.scope_id,
      channelId: file.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.file_comment.deleted',
      entityId: file.id,
      operation: 'updated',
      entityRowVersion: file.row_version,
      payload: {
        file_id: file.id,
        file_version_id: comment.file_version_id,
        comment_id: comment.id,
        parent_comment_id: comment.parent_comment_id,
        cascaded_reply_count: cascadedReplyCount,
      },
    }, sql);
    return { comment, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'File comment row_version is stale', identity);

  return c.json({
    identity,
    comment: serializeFlightDeckPgFileComment(payload.comment, capabilities),
    audit: { event_id: payload.auditId, operation: 'file_comment.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/files/:fileId/versions/:versionId/object', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId'), versionId = c.req.param('versionId');
  const notFound = () => jsonError(c, 404, 'file_version_object_not_found', 'Flight Deck PG file version object was not found', identity);
  if (!isUuid(fileId) || !isUuid(versionId)) return notFound();
  const file = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!file) return notFound();
  // Same channel file.read policy as HTML artifact naplets; checked before the
  // version relation, storage metadata or bytes are disclosed.
  const access = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'file.read', resource: { type: 'channel', channelId: file.channel_id } });
  // Denied and missing share one response so File identities are not probed.
  if (!access.allowed) return notFound();
  const resolved = await resolveFlightDeckPgFileVersionObject({ workspaceId: context.workspace.id, fileId: file.id, versionId });
  if (!resolved) return notFound();
  // Through a receipt only the receipted version's (immutable) bytes are served.
  const receiptRefusal = await receiptReadGuard(c, identity, 'file', file.id, { versionId: resolved.version.id });
  if (receiptRefusal) return receiptRefusal;
  if (resolved.object.pg_transfer_channel_id) {
    return transferResponse(() => streamChannelTransfer(resolved.object, context.workspace.id, file.channel_id, c.req.raw.headers, resolved.version.id));
  }
  const content = await getStorageObjectContent(resolved.object.id);
  const digest = String(resolved.object.sha256_hex || '').toLowerCase();
  if (!content || !htmlArtifactDigestMatches(content.bytes, digest)) {
    return jsonError(c, 409, 'file_version_object_integrity', 'Stored bytes do not match the recorded sha256', identity);
  }
  const etag = `"${digest}"`;
  const headers: Record<string, string> = {
    'Content-Type': resolved.object.content_type || 'application/octet-stream',
    'Content-Length': String(content.bytes.byteLength),
    // Version bytes are immutable (ETag = sha256) but private: never shared caches.
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
    ETag: etag,
    'X-Wingman-Sha256': digest,
    'X-Wingman-File-Version-Id': resolved.version.id,
  };
  if (c.req.header('if-none-match') === etag) return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': headers['Cache-Control']! } });
  return new Response(Buffer.from(content.bytes), { status: 200, headers });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/files/:fileId/object', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const file = await resolveFlightDeckPgFile(context.workspace.id, c.req.param('fileId'));
  if (!file) return jsonError(c, 404, 'file_not_found', 'Flight Deck PG file not found', identity);

  const readable = await resolveReadableFlightDeckPgStorageObject({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    storageObjectId: file.storage_object_id,
  });
  if (!readable.ok) {
    if (readable.reason === 'permission-denied' && readable.access) {
      return storageAuthorizationError(c, readable.access, identity, 'file.read or channel.read');
    }
    return jsonError(c, 404, 'file_object_not_found', 'Flight Deck PG file storage object was not found', identity);
  }
  if (readable.link.entity_type !== 'file' || readable.link.entity_id !== file.id || readable.link.channel_id !== file.channel_id) {
    return jsonError(c, 404, 'file_object_not_found', 'Flight Deck PG file storage link was not found', identity);
  }
  const receiptRefusal = await receiptReadGuard(c, identity, 'file', file.id, { rowVersion: file.row_version, bodySha256Hex: readable.storageObject.sha256_hex ?? null });
  if (receiptRefusal) return receiptRefusal;
  if (!readable.storageObject.completed_at) {
    return jsonError(c, 409, 'file_object_upload_incomplete', 'Flight Deck PG file storage object upload is not completed', identity, {
      file: serializeFlightDeckPgFile(file, {
        storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
      }),
    });
  }

  if (readable.storageObject.pg_transfer_channel_id) {
    return transferResponse(() => streamChannelTransfer(readable.storageObject, context.workspace.id, file.channel_id, c.req.raw.headers, file.current_version_id ?? undefined));
  }
  const content = await getStorageObjectContent(file.storage_object_id);
  if (!content) return jsonError(c, 404, 'file_object_content_missing', 'Flight Deck PG file content is missing', identity);

  const etag = storageObjectEtag(readable.storageObject.sha256_hex);
  const commonHeaders: Record<string, string> = {
    'Accept-Ranges': 'bytes',
  };
  if (etag) commonHeaders.ETag = etag;

  const byteRange = parseSingleByteRange(c.req.header('range'), content.size);
  if (byteRange && !byteRange.ok) {
    for (const [name, value] of Object.entries(commonHeaders)) c.header(name, value);
    c.header('Content-Range', `bytes */${content.size}`);
    return jsonError(c, 416, 'range_not_satisfiable', 'Requested byte range is not satisfiable for this file object', identity, {
      object_id: readable.storageObject.id,
      size_bytes: content.size,
    });
  }

  if (byteRange?.ok) {
    const partial = content.bytes.slice(byteRange.start, byteRange.end + 1);
    return new Response(partial, {
      status: 206,
      headers: {
        ...commonHeaders,
        'Content-Type': readable.storageObject.content_type || 'application/octet-stream',
        'Content-Length': String(partial.byteLength),
        'Content-Range': `bytes ${byteRange.start}-${byteRange.end}/${content.size}`,
        'Content-Disposition': inlineContentDisposition(readable.storageObject.file_name || `${readable.storageObject.id}.bin`),
      },
    });
  }

  c.header('Accept-Ranges', 'bytes');
  if (etag) c.header('ETag', etag);
  return c.json({
    identity,
    file: serializeFlightDeckPgFile(file, {
      storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
    }),
    object: {
      object_id: readable.storageObject.id,
      content_type: readable.storageObject.content_type,
      file_name: readable.storageObject.file_name,
      size_bytes: content.size,
      sha256_hex: readable.storageObject.sha256_hex,
      encoding: 'base64',
      base64_data: Buffer.from(content.bytes).toString('base64'),
    },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/audio-notes', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const access = await authorizeFlightDeckPgStorageRead({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'audio_note',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'audio_note.read or channel.read');

  const audioNotes = await listFlightDeckPgChannelAudioNotes({
    workspaceId: context.workspace.id,
    channelId,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    channel_id: channelId,
    audio_notes: audioNotes.map((audioNote) => serializeFlightDeckPgAudioNote(audioNote)),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/audio-notes', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const storageObjectId = String(body.storage_object_id || '').trim();
  const mimeType = String(body.mime_type || '').trim();
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : null;
  const targetType = typeof body.target_type === 'string' && body.target_type.trim()
    ? body.target_type.trim() as FlightDeckPgReactionTargetType
    : null;
  const targetId = typeof body.target_id === 'string' && body.target_id.trim() ? body.target_id.trim() : null;
  const requestedThreadId = typeof body.thread_id === 'string' && body.thread_id.trim() ? body.thread_id.trim() : null;
  const durationSeconds = optionalNonNegativeNumber(body.duration_seconds);
  const sizeBytes = optionalNonNegativeNumber(body.size_bytes);
  const mediaEncryption = optionalObject(body.media_encryption);
  const metadata = optionalObject(body.metadata);
  const waveformPreview = body.waveform_preview === undefined ? undefined : body.waveform_preview;
  const transcriptPreview = typeof body.transcript_preview === 'string' ? body.transcript_preview : null;
  const recordState = String(body.record_state || 'active').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!storageObjectId) fields.push({ path: 'storage_object_id', code: 'required', message: 'storage_object_id must be a storage object UUID' });
  if (!mimeType) fields.push({ path: 'mime_type', code: 'required', message: 'mime_type must be a non-empty string' });
  if (body.title !== undefined && typeof body.title !== 'string') fields.push({ path: 'title', code: 'invalid', message: 'title must be a string when provided' });
  if (body.title !== undefined && typeof body.title === 'string' && !body.title.trim()) fields.push({ path: 'title', code: 'invalid', message: 'title must be non-empty when provided' });
  if ((targetType && !targetId) || (!targetType && targetId)) fields.push({ path: 'target_id', code: 'invalid', message: 'target_type and target_id must be provided together' });
  if (targetType && !reactionTargetTypes.has(targetType)) fields.push({ path: 'target_type', code: 'invalid', message: reactionTargetTypesMessage });
  if (body.thread_id !== undefined && (!requestedThreadId || typeof body.thread_id !== 'string')) fields.push({ path: 'thread_id', code: 'invalid', message: 'thread_id must be a non-empty thread UUID when provided' });
  if (Number.isNaN(durationSeconds)) fields.push({ path: 'duration_seconds', code: 'invalid', message: 'duration_seconds must be non-negative when provided' });
  if (Number.isNaN(sizeBytes)) fields.push({ path: 'size_bytes', code: 'invalid', message: 'size_bytes must be non-negative when provided' });
  if (mediaEncryption === null) fields.push({ path: 'media_encryption', code: 'invalid', message: 'media_encryption must be an object when provided' });
  if (waveformPreview !== undefined && !Array.isArray(waveformPreview)) fields.push({ path: 'waveform_preview', code: 'invalid', message: 'waveform_preview must be an array when provided' });
  if (body.transcript_preview !== undefined && typeof body.transcript_preview !== 'string') fields.push({ path: 'transcript_preview', code: 'invalid', message: 'transcript_preview must be a string when provided' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (!['active', 'archived'].includes(recordState)) fields.push({ path: 'record_state', code: 'invalid', message: 'record_state must be active or archived' });
  const originNotificationId = parseOriginNotificationId(body);
  if (originNotificationId === null) fields.push(originValidationError);
  if (fields.length) return validationError(c, identity, fields);

  const access = await authorizeFlightDeckPgStorageAttach({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    entityType: 'audio_note',
    channelId,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, 'audio_note.write or channel.write');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

  const target = targetType && targetId
    ? await resolveFlightDeckPgReactionTarget(context.workspace.id, targetType, targetId)
    : null;
  if (targetType && targetId && !target) {
    return jsonError(c, 404, 'audio_note_target_not_found', 'Flight Deck PG audio note target was not found', identity);
  }
  if (target && target.channelId !== channel.id) {
    return jsonError(c, 400, 'audio_note_target_channel_mismatch', 'Audio note target must belong to the target channel', identity);
  }
  const requestedThread = requestedThreadId ? await resolveFlightDeckPgThread(context.workspace.id, requestedThreadId) : null;
  if (requestedThreadId && !requestedThread) {
    return jsonError(c, 404, 'audio_note_thread_not_found', 'Flight Deck PG audio note thread was not found', identity);
  }
  if (requestedThread && requestedThread.channel_id !== channel.id) {
    return jsonError(c, 400, 'audio_note_thread_channel_mismatch', 'Audio note thread must belong to the target channel', identity);
  }
  if (target?.threadId && requestedThreadId && target.threadId !== requestedThreadId) {
    return jsonError(c, 400, 'audio_note_thread_target_mismatch', 'Audio note thread_id must match the target thread', identity);
  }
  const threadId = target?.threadId ?? requestedThread?.id ?? null;

  if (!await isResolvedAuthCurrent(auth)) {
    return jsonError(c, 403, 'permission_denied', 'Audio note authorization changed', identity);
  }
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const audioNote = await createFlightDeckPgAudioNote({
        workspaceId: context.workspace.id,
        channel,
        storageObjectId,
        targetType,
        targetId,
        threadId,
        title,
        mimeType,
        durationSeconds,
        sizeBytes,
        mediaEncryption: mediaEncryption ?? undefined,
        waveformPreview: Array.isArray(waveformPreview) ? waveformPreview : undefined,
        transcriptText: typeof body.transcript_text === 'string' ? body.transcript_text : null,
        transcriptPreview,
        transcriptStatus: typeof body.transcript_status === 'string' ? body.transcript_status : null,
        summary: typeof body.summary === 'string' ? body.summary : null,
        recordState: recordState as 'active' | 'archived',
        metadata: metadata ?? undefined,
        actorId: context.actor.id,
      }, sql);
      const link = await createFlightDeckPgStorageLink({
        workspaceId: context.workspace.id,
        channelId: channel.id,
        entityType: 'audio_note',
        entityId: audioNote.id,
        storageObjectId,
        metadata: { audio_note_id: audioNote.id, title: audioNote.title, mime_type: audioNote.mime_type },
        createdByActorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'audio_note.create',
        resourceType: 'audio_note',
        resourceId: audioNote.id,
        metadata: { channel_id: channel.id, scope_id: channel.scope_id, storage_object_id: storageObjectId, storage_link_id: link.id },
      }, sql);
      const outbox = await createFlightDeckPgAudioNoteOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: audioNote.scope_id,
        channelId: audioNote.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.audio_note.created',
        entityId: audioNote.id,
        operation: 'created',
        entityRowVersion: audioNote.row_version,
        payload: { audio_note_id: audioNote.id, storage_object_id: storageObjectId, target_type: targetType, target_id: targetId },
      }, sql);
      const workReceipt = await mintNamedReceipt(sql, {
        originNotificationId, workspaceId: context.workspace.id, actorId: context.actor.id, channelId: audioNote.channel_id, entityType: 'audio_note', entityId: audioNote.id,
        bodySha256Hex: (await getStorageObject(storageObjectId))?.sha256_hex ?? null,
      });
      return { audioNote, link, auditId, outbox, workReceipt };
    });

    return c.json({
      identity,
      audio_note: serializeFlightDeckPgAudioNote(payload.audioNote),
      storage_link: { id: payload.link.id, storage_object_id: payload.link.storage_object_id },
      audit: { event_id: payload.auditId, operation: 'audio_note.create', actor_npub: auth.userNpub },
      outbox: payload.outbox,
      ...(payload.workReceipt ? { work_receipt: payload.workReceipt } : {}),
    }, 201);
  } catch (error) {
    const refusal = workReceiptResponse(c, identity, error);
    if (refusal) return refusal;
    const sqlCode = (error as { code?: string }).code;
    if (sqlCode === '23505') {
      return jsonError(c, 409, 'audio_note_storage_object_conflict', 'Storage object is already attached to an active Flight Deck PG audio note', identity);
    }
    if (error instanceof Error && error.message === 'storage_integrity_unavailable') {
      return jsonError(c, 503, 'storage_integrity_unavailable', 'Audio integrity could not be verified', identity);
    }
    const message = error instanceof Error ? error.message : 'Flight Deck PG audio note could not be created';
    return jsonError(c, 400, 'validation_error', message, identity);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/audio-notes/:audioNoteId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const audioNote = await resolveFlightDeckPgAudioNote(context.workspace.id, c.req.param('audioNoteId'));
  if (!audioNote) return jsonError(c, 404, 'audio_note_not_found', 'Flight Deck PG audio note not found', identity);

  const readable = await resolveReadableFlightDeckPgStorageObject({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    storageObjectId: audioNote.storage_object_id,
  });
  if (!readable.ok) {
    if (readable.reason === 'permission-denied' && readable.access) {
      return storageAuthorizationError(c, readable.access, identity, 'audio_note.read or channel.read');
    }
    return jsonError(c, 404, 'audio_note_media_not_found', 'Flight Deck PG audio note media storage object was not found', identity);
  }
  if (readable.link.entity_type !== 'audio_note' || readable.link.entity_id !== audioNote.id || readable.link.channel_id !== audioNote.channel_id) {
    return jsonError(c, 404, 'audio_note_media_not_found', 'Flight Deck PG audio note media storage link was not found', identity);
  }
  const receiptRefusal = await receiptReadGuard(c, identity, 'audio_note', audioNote.id, { rowVersion: audioNote.row_version, bodySha256Hex: readable.storageObject.sha256_hex ?? null });
  if (receiptRefusal) return receiptRefusal;

  return c.json({
    identity,
    audio_note: serializeFlightDeckPgAudioNote(audioNote, {
      storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
    }),
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/audio-notes/:audioNoteId/media', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const audioNote = await resolveFlightDeckPgAudioNote(context.workspace.id, c.req.param('audioNoteId'));
  if (!audioNote) return jsonError(c, 404, 'audio_note_not_found', 'Flight Deck PG audio note not found', identity);

  const readable = await resolveReadableFlightDeckPgStorageObject({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    storageObjectId: audioNote.storage_object_id,
  });
  if (!readable.ok) {
    if (readable.reason === 'permission-denied' && readable.access) {
      return storageAuthorizationError(c, readable.access, identity, 'audio_note.read or channel.read');
    }
    return jsonError(c, 404, 'audio_note_media_not_found', 'Flight Deck PG audio note media storage object was not found', identity);
  }
  if (readable.link.entity_type !== 'audio_note' || readable.link.entity_id !== audioNote.id || readable.link.channel_id !== audioNote.channel_id) {
    return jsonError(c, 404, 'audio_note_media_not_found', 'Flight Deck PG audio note media storage link was not found', identity);
  }
  const receiptRefusal = await receiptReadGuard(c, identity, 'audio_note', audioNote.id, { rowVersion: audioNote.row_version, bodySha256Hex: readable.storageObject.sha256_hex ?? null });
  if (receiptRefusal) return receiptRefusal;
  if (!readable.storageObject.completed_at) {
    return jsonError(c, 409, 'audio_note_media_upload_incomplete', 'Flight Deck PG audio note media storage object upload is not completed', identity, {
      audio_note: serializeFlightDeckPgAudioNote(audioNote, {
        storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
      }),
    });
  }

  if (readable.storageObject.core_resource_bound || readable.storageObject.pg_transfer_channel_id) {
    return transferResponse(() => streamChannelTransfer(readable.storageObject, context.workspace.id, audioNote.channel_id, c.req.raw.headers));
  }

  const content = await getStorageObjectContent(audioNote.storage_object_id);
  if (!content) return jsonError(c, 404, 'audio_note_media_content_missing', 'Flight Deck PG audio note media content is missing', identity);

  return c.json({
    identity,
    audio_note: serializeFlightDeckPgAudioNote(audioNote, {
      storageObject: serializeFlightDeckPgStorageObjectMetadata(readable.storageObject),
    }),
    media: {
      object_id: readable.storageObject.id,
      content_type: readable.storageObject.content_type,
      file_name: readable.storageObject.file_name,
      size_bytes: content.size,
      sha256_hex: readable.storageObject.sha256_hex,
      encoding: 'base64',
      base64_data: Buffer.from(content.bytes).toString('base64'),
    },
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/reactions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const targetType = String(c.req.query('target_type') || '').trim() as FlightDeckPgReactionTargetType;
  const targetId = String(c.req.query('target_id') || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!targetType || !reactionTargetTypes.has(targetType)) fields.push({ path: 'target_type', code: 'invalid', message: reactionTargetTypesMessage });
  if (!targetId) fields.push({ path: 'target_id', code: 'required', message: 'target_id must be a typed Flight Deck PG record UUID' });
  if (fields.length) return validationError(c, identity, fields);

  const target = await resolveFlightDeckPgReactionTarget(context.workspace.id, targetType, targetId);
  if (!target) return jsonError(c, 404, 'reaction_target_not_found', 'Flight Deck PG reaction target was not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId: target.channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');

  const reactions = await listFlightDeckPgReactionsForTarget({
    workspaceId: context.workspace.id,
    targetType: target.targetType,
    targetId: target.targetId,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    target_type: target.targetType,
    target_id: target.targetId,
    target: { target_type: target.targetType, target_id: target.targetId, channel_id: target.channelId },
    reactions: reactions.map(serializeFlightDeckPgReaction),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/reactions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const targetType = String(body.target_type || '').trim() as FlightDeckPgReactionTargetType;
  const targetId = String(body.target_id || '').trim();
  const emoji = String(body.emoji || '').trim();
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!targetType || !reactionTargetTypes.has(targetType)) fields.push({ path: 'target_type', code: 'invalid', message: reactionTargetTypesMessage });
  if (!targetId) fields.push({ path: 'target_id', code: 'required', message: 'target_id must be a typed Flight Deck PG record UUID' });
  if (!emoji) fields.push({ path: 'emoji', code: 'required', message: 'emoji must be a non-empty string' });
  if (emoji && !reactionEmojis.has(emoji as FlightDeckPgReactionEmoji)) fields.push({ path: 'emoji', code: 'invalid', message: 'emoji must be one of thumbs_up, smile, heart, eyes, party, or white_check_mark' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);

  const target = await resolveFlightDeckPgReactionTarget(context.workspace.id, targetType, targetId);
  if (!target) return jsonError(c, 404, 'reaction_target_not_found', 'Flight Deck PG reaction target was not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: target.channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const reaction = await createFlightDeckPgReaction({
      ...(getSyncRewrite(c)?.envelope ? { syncEnc: getSyncRewrite(c)!.envelope as unknown as Record<string, unknown>, ...(getSyncRewrite(c)!.recordId ? { id: getSyncRewrite(c)!.recordId } : {}) } : {}),
      workspaceId: context.workspace.id,
      target,
      emoji: emoji as FlightDeckPgReactionEmoji,
      emojiShortcode: reactionEmojiShortcodes[emoji as FlightDeckPgReactionEmoji],
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'reaction.create',
      resourceType: 'reaction',
      resourceId: reaction.id,
      metadata: { channel_id: target.channelId, scope_id: target.scopeId, target_type: target.targetType, target_id: target.targetId },
    }, sql);
    const outbox = await createFlightDeckPgReactionOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: reaction.scope_id,
      channelId: reaction.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.reaction.created',
      entityId: reaction.id,
      operation: 'created',
      entityRowVersion: reaction.row_version,
      payload: { reaction_id: reaction.id, target_type: reaction.target_type, target_id: reaction.target_id, emoji: reaction.emoji },
    }, sql);
    return { reaction, auditId, outbox };
  });

  return c.json({
    identity,
    reaction: serializeFlightDeckPgReaction(payload.reaction),
    audit: { event_id: payload.auditId, operation: 'reaction.create', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  }, 201);
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/reactions/:reactionId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const reaction = await resolveFlightDeckPgReaction(context.workspace.id, c.req.param('reactionId'));
  if (!reaction) return jsonError(c, 404, 'reaction_not_found', 'Flight Deck PG reaction not found', identity);

  if (reaction.created_by_actor_id !== context.actor.id) {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.manage',
      resource: { type: 'channel', channelId: reaction.channel_id },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.manage');
  }

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const deleted = await deleteFlightDeckPgReaction({
      workspaceId: context.workspace.id,
      reactionId: reaction.id,
      actorId: context.actor.id,
    }, sql);
    if (!deleted) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'reaction.delete',
      resourceType: 'reaction',
      resourceId: deleted.id,
      metadata: { channel_id: deleted.channel_id, scope_id: deleted.scope_id, target_type: deleted.target_type, target_id: deleted.target_id },
    }, sql);
    const outbox = await createFlightDeckPgReactionOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: deleted.scope_id,
      channelId: deleted.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.reaction.deleted',
      entityId: deleted.id,
      operation: 'deleted',
      entityRowVersion: deleted.row_version,
      payload: { reaction_id: deleted.id, target_type: deleted.target_type, target_id: deleted.target_id, emoji: deleted.emoji },
    }, sql);
    return { reaction: deleted, auditId, outbox };
  });
  if (!payload) return jsonError(c, 404, 'reaction_not_found', 'Flight Deck PG reaction not found', identity);

  return c.json({
    identity,
    reaction: serializeFlightDeckPgReaction(payload.reaction),
    audit: { event_id: payload.auditId, operation: 'reaction.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/agent-activities', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const channelId = String(c.req.query('channel_id') || '').trim();
  const threadId = String(c.req.query('thread_id') || '').trim();
  const activityId = String(c.req.query('activity_id') || '').trim();
  if (!channelId) return validationError(c, identity, [{ path: 'channel_id', code: 'required', message: 'channel_id is required' }]);
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  const cursor = decodeFlightDeckPgMessageCursor(c.req.query('cursor'));
  const historyLimit = Number(c.req.query('history_limit') ?? 50);
  const afterCommentaryCursor = c.req.query('after_commentary_cursor') ?? null;
  const afterSequence = c.req.query('after_sequence') === undefined ? null : Number(c.req.query('after_sequence'));
  const beforeSequence = c.req.query('before_sequence') === undefined ? null : Number(c.req.query('before_sequence'));
  if (afterCommentaryCursor !== null && (!activityId || !/^(0|[1-9][0-9]{0,18})$/.test(afterCommentaryCursor)
      || BigInt(afterCommentaryCursor) > 9223372036854775807n || beforeSequence !== null || afterSequence !== null)) {
    return validationError(c, identity, [{ path: 'after_commentary_cursor', code: 'invalid', message: 'Delivery cursor must be a non-negative bigint, requires activity_id and excludes sequence cursors' }]);
  }
  if (!cursor || !Number.isSafeInteger(historyLimit) || historyLimit < 0 || historyLimit > 200
      || (afterSequence !== null && (!activityId || !Number.isSafeInteger(afterSequence) || afterSequence < -1 || beforeSequence !== null))
      || (beforeSequence !== null && (!activityId || !Number.isSafeInteger(beforeSequence) || beforeSequence < 0))) {
    return validationError(c, identity, [{ path: 'pagination', code: 'invalid', message: 'Invalid cursor, history_limit (0..200), or mutually exclusive sequence cursors (require activity_id)' }]);
  }
  const limit = parseLimit(c);
  const activities = await listFlightDeckPgAgentActivities({
    workspaceId: context.workspace.id,
    channelId,
    threadId: threadId || null,
    activityId: activityId || null,
    limit: limit + 1, historyLimit, beforeSequence, afterSequence, afterCommentaryCursor, beforeCreatedAt: cursor.createdAt, beforeId: cursor.id,
  });
  const page = activities.slice(0, limit);
  return c.json({ identity, server_time: new Date().toISOString(), agent_activities: page.map(serializeFlightDeckPgAgentActivity), next_cursor: activities.length > limit ? encodeFlightDeckPgMessageCursor(page.at(-1)!) : null });
});

flightDeckPgRouter.put('/workspaces/:workspaceId/agent-activities/:activityId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const activityId = c.req.param('activityId').trim();
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const channelId = String(body.channel_id || '').trim();
  const threadId = String(body.thread_id || '').trim();
  const triggerMessageId = String(body.trigger_message_id || '').trim();
  const turnId = String(body.turn_id || '').trim();
  const sessionId = String(body.session_id || '').trim();
  const agentNpub = String(body.agent_npub || '').trim();
  const state = String(body.state || '').trim() as FlightDeckPgAgentActivityState;
  const visibility = String(body.visibility || '').trim();
  const sequence = Number(body.sequence);
  const label = normalizeOptionalText(body.label);
  const summary = normalizeOptionalText(body.summary);
  const activityBody = normalizeOptionalText(body.body);
  const blockedByTurnId = normalizeOptionalText(body.blocked_by_turn_id);
  const queuePosition = body.queue_position == null ? null : Number(body.queue_position);
  const contractVersion = body.contract === 'agent-activity/v2' ? 2 : 1;
  const observedAt = body.observed_at == null ? null : new Date(String(body.observed_at));
  const fields: { path: string; code: string; message: string }[] = [];
  if (body.contract != null && body.contract !== 'agent-activity/v1' && body.contract !== 'agent-activity/v2') {
    fields.push({ path: 'contract', code: 'invalid', message: 'contract must be agent-activity/v1 or agent-activity/v2' });
  }
  if (observedAt && Number.isNaN(observedAt.getTime())) fields.push({ path: 'observed_at', code: 'invalid', message: 'observed_at must be an ISO timestamp' });
  if (!activityId) fields.push({ path: 'activity_id', code: 'required', message: 'activity_id is required' });
  if (!channelId) fields.push({ path: 'channel_id', code: 'required', message: 'channel_id is required' });
  if (!threadId) fields.push({ path: 'thread_id', code: 'required', message: 'thread_id is required' });
  if (!triggerMessageId) fields.push({ path: 'trigger_message_id', code: 'required', message: 'trigger_message_id is required' });
  if (!turnId) fields.push({ path: 'turn_id', code: 'required', message: 'turn_id is required' });
  if (turnId.length > 255) fields.push({ path: 'turn_id', code: 'too_long', message: 'turn_id must be at most 255 characters' });
  if (!sessionId) fields.push({ path: 'session_id', code: 'required', message: 'session_id is required' });
  if (!agentNpub) fields.push({ path: 'agent_npub', code: 'required', message: 'agent_npub is required' });
  if (agentNpub && agentNpub !== auth.userNpub) fields.push({ path: 'agent_npub', code: 'mismatch', message: 'agent_npub must match the authenticated publisher' });
  if (!agentActivityStates.has(state)) fields.push({ path: 'state', code: 'invalid', message: 'state must be one of accepted, queued, working, waiting, completed, failed, or cancelled' });
  if (visibility !== 'user_visible') fields.push({ path: 'visibility', code: 'invalid', message: 'visibility must be user_visible' });
  if (!Number.isSafeInteger(sequence) || sequence < 0) fields.push({ path: 'sequence', code: 'invalid', message: 'sequence must be a non-negative safe integer' });
  if (label && label.length > 120) fields.push({ path: 'label', code: 'too_long', message: 'label must be at most 120 characters' });
  if (summary && summary.length > 500) fields.push({ path: 'summary', code: 'too_long', message: 'summary must be at most 500 characters' });
  if (activityBody && activityBody.length > 8000) fields.push({ path: 'body', code: 'too_long', message: 'body must be at most 8000 characters' });
  if (blockedByTurnId && blockedByTurnId.length > 255) fields.push({ path: 'blocked_by_turn_id', code: 'too_long', message: 'blocked_by_turn_id must be at most 255 characters' });
  if (queuePosition !== null && (!Number.isSafeInteger(queuePosition) || queuePosition < 1)) fields.push({ path: 'queue_position', code: 'invalid', message: 'queue_position must be a positive integer' });
  if (state !== 'queued' && (blockedByTurnId || queuePosition !== null)) fields.push({ path: 'state', code: 'invalid_queue_metadata', message: 'queue metadata requires queued state' });
  if (fields.length) return validationError(c, identity, fields);

  const thread = await resolveFlightDeckPgThread(context.workspace.id, threadId);
  const triggerMessage = await resolveFlightDeckPgMessage(context.workspace.id, triggerMessageId);
  if (!thread || thread.deleted_at || thread.channel_id !== channelId) return jsonError(c, 404, 'agent_activity_thread_not_found', 'Agent activity thread not found in channel', identity);
  if (!triggerMessage || triggerMessage.deleted_at || triggerMessage.channel_id !== channelId || triggerMessage.thread_id !== threadId) {
    return jsonError(c, 404, 'agent_activity_trigger_message_not_found', 'Trigger message not found in thread', identity);
  }
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const leaseTtlSeconds = clampAgentActivityLeaseTtl(body.expires_in_seconds, contractVersion);
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const upsert = await upsertFlightDeckPgAgentActivity({
      workspaceId: context.workspace.id,
      scopeId: thread.scope_id,
      channelId,
      threadId,
      triggerMessageId,
      turnId,
      sessionId,
      activityId,
      agentNpub,
      publisherActorId: context.actor.id,
      state,
      label,
      summary,
      body: activityBody,
      sequence,
      contractVersion,
      leaseTtlSeconds,
      observedAt,
      blockedByTurnId: state === 'queued' ? blockedByTurnId : null,
      queuePosition: state === 'queued' ? queuePosition : null,
    }, sql);
    if (upsert.outcome === 'stale' || upsert.outcome === 'terminal' || upsert.outcome === 'identity_mismatch') return { ...upsert, auditId: null, outbox: null };
    if (upsert.outcome === 'idempotent') return { ...upsert, auditId: null, outbox: null };
    const serialized = serializeFlightDeckPgAgentActivity(upsert.activity);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'agent_activity.upsert',
      resourceType: 'agent_activity',
      resourceId: upsert.activity.id,
      metadata: { activity_id: activityId, turn_id: turnId, sequence, state, channel_id: channelId, thread_id: threadId },
    }, sql);
    const outbox = await createFlightDeckPgAgentActivityOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: thread.scope_id,
      channelId,
      actorId: context.actor.id,
      entityId: upsert.activity.id,
      operation: upsert.outcome,
      sequence,
      payload: { agent_activity: serialized, activity_id: activityId, turn_id: turnId, thread_id: threadId, trigger_message_id: triggerMessageId },
    }, sql);
    return { ...upsert, auditId, outbox };
  });
  if (payload.outcome === 'stale' || payload.outcome === 'terminal' || payload.outcome === 'identity_mismatch') {
    const identityMismatch = payload.outcome === 'identity_mismatch';
    return c.json({
      error: identityMismatch ? 'agent_activity_turn_identity_mismatch' : payload.outcome === 'terminal' ? 'agent_activity_terminal' : 'stale_agent_activity_sequence',
      code: identityMismatch ? 'agent_activity_turn_identity_mismatch' : payload.outcome === 'terminal' ? 'agent_activity_terminal' : 'stale_agent_activity_sequence',
      message: identityMismatch ? 'Agent activity turn_id is immutable' : payload.outcome === 'terminal' ? 'Terminal agent activity cannot be changed' : 'Agent activity sequence must increase',
      identity,
      server_time: new Date().toISOString(),
      current: serializeFlightDeckPgAgentActivity(payload.activity),
    }, 409);
  }
  return c.json({
    identity,
    server_time: new Date().toISOString(),
    agent_activity: serializeFlightDeckPgAgentActivity(payload.activity),
    idempotent: payload.outcome === 'idempotent',
    audit: payload.auditId ? { event_id: payload.auditId, operation: 'agent_activity.upsert', actor_npub: auth.userNpub } : null,
    outbox: payload.outbox,
  }, payload.outcome === 'created' ? 201 : 200);
});

const agentActivityLeaseActions = new Set<FlightDeckPgAgentActivityLeaseAction>(['renew', 'resume_challenge', 'resume']);
const agentActivityLeaseRejections: Record<string, { status: 404 | 409; code: string; message: string }> = {
  not_found: { status: 404, code: 'agent_activity_not_found', message: 'Agent activity not found for this publisher' },
  identity_mismatch: { status: 409, code: 'agent_activity_turn_identity_mismatch', message: 'Agent activity turn_id and session_id are immutable' },
  terminal: { status: 409, code: 'agent_activity_terminal', message: 'Terminal agent activity has no lease' },
  stale_lease_epoch: { status: 409, code: 'stale_lease_epoch', message: 'lease_epoch does not match the current lease' },
  stale_lease_sequence: { status: 409, code: 'stale_lease_sequence', message: 'lease_sequence must increase within the epoch' },
  heartbeat_too_old: { status: 409, code: 'heartbeat_too_old', message: 'observed_at is older than one heartbeat interval plus skew' },
  lease_expired: { status: 409, code: 'agent_activity_lease_expired', message: 'Lease deadline passed; resume with a fresh challenge' },
  lease_live: { status: 409, code: 'agent_activity_lease_live', message: 'Lease is live; renew instead of resuming' },
  resume_challenge_invalid: { status: 409, code: 'agent_activity_resume_challenge_invalid', message: 'Resume challenge is missing, expired, or already used' },
};

// Lease v2: renew / resume_challenge / resume, checked against database time.
flightDeckPgRouter.post('/workspaces/:workspaceId/agent-activities/:activityId/lease', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const activityId = c.req.param('activityId').trim();
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const action = String(body.action || '').trim() as FlightDeckPgAgentActivityLeaseAction;
  const turnId = String(body.turn_id || '').trim();
  const sessionId = String(body.session_id || '').trim();
  const agentNpub = String(body.agent_npub || '').trim();
  const leaseEpoch = body.lease_epoch == null ? null : Number(body.lease_epoch);
  const leaseSequence = body.lease_sequence == null ? null : Number(body.lease_sequence);
  const observedAt = body.observed_at == null ? null : new Date(String(body.observed_at));
  const challenge = body.challenge == null ? null : String(body.challenge).trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!activityId) fields.push({ path: 'activity_id', code: 'required', message: 'activity_id is required' });
  if (!agentActivityLeaseActions.has(action)) fields.push({ path: 'action', code: 'invalid', message: 'action must be renew, resume_challenge, or resume' });
  if (!turnId) fields.push({ path: 'turn_id', code: 'required', message: 'turn_id is required' });
  if (!sessionId) fields.push({ path: 'session_id', code: 'required', message: 'session_id is required' });
  if (!agentNpub) fields.push({ path: 'agent_npub', code: 'required', message: 'agent_npub is required' });
  if (agentNpub && agentNpub !== auth.userNpub) fields.push({ path: 'agent_npub', code: 'mismatch', message: 'agent_npub must match the authenticated publisher' });
  if (action !== 'resume_challenge' && (leaseEpoch === null || !Number.isSafeInteger(leaseEpoch) || leaseEpoch < 1)) {
    fields.push({ path: 'lease_epoch', code: 'invalid', message: 'lease_epoch must be a positive integer' });
  }
  if ((action === 'renew' || leaseSequence !== null) && (leaseSequence === null || !Number.isSafeInteger(leaseSequence) || leaseSequence < 0)) {
    fields.push({ path: 'lease_sequence', code: 'invalid', message: 'lease_sequence must be a non-negative safe integer' });
  }
  if (observedAt && Number.isNaN(observedAt.getTime())) fields.push({ path: 'observed_at', code: 'invalid', message: 'observed_at must be an ISO timestamp' });
  if (action === 'resume' && (!challenge || !/^[0-9a-f]{64}$/.test(challenge))) {
    fields.push({ path: 'challenge', code: 'invalid', message: 'resume requires the challenge issued by resume_challenge' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const [existing] = await getDb()<{ channel_id: string; publisher_actor_id: string; agent_npub: string }[]>`
    SELECT channel_id, publisher_actor_id, agent_npub FROM flightdeck_pg_agent_activities
    WHERE workspace_id = ${context.workspace.id} AND activity_id = ${activityId}
  `;
  const notFound = agentActivityLeaseRejections.not_found;
  if (!existing || existing.publisher_actor_id !== context.actor.id || existing.agent_npub !== agentNpub) {
    return jsonError(c, notFound.status, notFound.code, notFound.message, identity);
  }
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: existing.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const ttlSeconds = clampAgentActivityLeaseTtl(body.expires_in_seconds, 2);
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const lease = await applyFlightDeckPgAgentActivityLease({
      workspaceId: context.workspace.id,
      activityId,
      publisherActorId: context.actor.id,
      agentNpub,
      turnId,
      sessionId,
      action,
      leaseEpoch,
      leaseSequence,
      observedAt,
      ttlSeconds,
      challenge,
    }, sql);
    const leaseEvent = lease.outcome === 'renewed' || lease.outcome === 'resumed' ? lease.outcome
      : lease.outcome === 'lease_expired' && lease.expiredNow ? 'expired' : null;
    if (!leaseEvent || !('activity' in lease)) return { lease, auditId: null, outbox: null };
    const auditId = leaseEvent === 'expired' ? null : await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: `agent_activity.lease_${leaseEvent === 'renewed' ? 'renew' : 'resume'}`,
      resourceType: 'agent_activity',
      resourceId: lease.activity.id,
      metadata: { activity_id: activityId, turn_id: turnId, lease_epoch: Number(lease.activity.lease_epoch),
        lease_sequence: Number(lease.activity.lease_sequence), channel_id: lease.activity.channel_id, thread_id: lease.activity.thread_id },
    }, sql);
    const outbox = await createFlightDeckPgAgentActivityOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: lease.activity.scope_id,
      channelId: lease.activity.channel_id,
      actorId: context.actor.id,
      entityId: lease.activity.id,
      operation: 'updated',
      sequence: Number(lease.activity.sequence),
      payload: buildFlightDeckPgAgentActivityLeaseEventPayload(lease.activity, leaseEvent, lease.serverTime),
    }, sql);
    return { lease, auditId, outbox };
  });
  const { lease } = payload;
  const serverTime = 'serverTime' in lease ? lease.serverTime.toISOString() : new Date().toISOString();
  if (lease.outcome === 'not_found') return jsonError(c, notFound.status, notFound.code, notFound.message, identity);
  const rejection = agentActivityLeaseRejections[lease.outcome];
  if (rejection) {
    return c.json({
      error: rejection.code,
      code: rejection.code,
      message: rejection.message,
      identity,
      server_time: serverTime,
      // Only reached after the publisher check: this is always the caller's own lifecycle, so even a
      // notification-only caller may see it (needed to adopt epoch/sequence).
      current: serializeFlightDeckPgAgentActivity(lease.activity),
    }, rejection.status);
  }
  return c.json({
    identity,
    server_time: serverTime,
    agent_activity: serializeFlightDeckPgAgentActivity(lease.activity),
    idempotent: lease.outcome === 'idempotent',
    ...(lease.outcome === 'challenge_issued' ? {
      challenge: {
        value: lease.challenge.value,
        lease_epoch: Number(lease.activity.lease_epoch),
        next_lease_epoch: Number(lease.activity.lease_epoch) + 1,
        expires_at: lease.challenge.expiresAt,
      },
    } : {}),
    audit: payload.auditId ? { event_id: payload.auditId, operation: `agent_activity.lease_${lease.outcome === 'renewed' ? 'renew' : 'resume'}`, actor_npub: auth.userNpub } : null,
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/response-activities', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const targetType = String(c.req.query('target_type') || '').trim() as FlightDeckPgResponseActivityTargetType;
  const targetId = String(c.req.query('target_id') || '').trim();
  const channelId = String(c.req.query('channel_id') || '').trim();
  const includeCleared = c.req.query('include_cleared') === 'true';
  const fields: { path: string; code: string; message: string }[] = [];
  if (targetType && !responseActivityTargetTypes.has(targetType)) {
    fields.push({ path: 'target_type', code: 'invalid', message: 'target_type must be one of chat_thread, task_comment, or doc_comment' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const readChannelId = channelId || (targetType && targetId
    ? (await resolveFlightDeckPgResponseActivityTarget(context.workspace.id, targetType, targetId))?.channelId || ''
    : '');
  if (readChannelId) {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.read',
      resource: { type: 'channel', channelId: readChannelId },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  } else {
    const workspaceDecision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'workspace.read',
      resource: { type: 'workspace' },
    });
    if (!workspaceDecision.allowed) return authorizationError(c, workspaceDecision, identity, 'workspace.read');
  }

  const activities = await listFlightDeckPgResponseActivities({
    workspaceId: context.workspace.id,
    targetType: targetType || null,
    targetId: targetId || null,
    channelId: channelId || null,
    includeCleared,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    response_activities: activities.map(serializeFlightDeckPgResponseActivity),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/response-activities', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const targetType = String(body.target_type || '').trim() as FlightDeckPgResponseActivityTargetType;
  const targetId = String(body.target_id || body.thread_id || body.parent_comment_id || '').trim();
  const status = String(body.status || '').trim() as FlightDeckPgResponseActivityStatus;
  const severity = String(body.severity || '').trim() as FlightDeckPgResponseActivitySeverity;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!responseActivityTargetTypes.has(targetType)) fields.push({ path: 'target_type', code: 'invalid', message: 'target_type must be one of chat_thread, task_comment, or doc_comment' });
  if (!targetId) fields.push({ path: 'target_id', code: 'required', message: 'target_id must be a non-empty UUID string' });
  if (!responseActivityStatuses.has(status)) fields.push({ path: 'status', code: 'invalid', message: 'status must be one of queued, thinking, drafting, publishing, failed, or cleared' });
  if (severity && !responseActivitySeverities.has(severity)) fields.push({ path: 'severity', code: 'invalid', message: 'severity must be one of info, warning, or error' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);

  const target = await resolveFlightDeckPgResponseActivityTarget(context.workspace.id, targetType, targetId);
  if (!target) return jsonError(c, 404, 'response_activity_target_not_found', 'Flight Deck PG response activity target not found', identity);

  if (target.targetType === 'task_comment') {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'task.comment',
      resource: { type: 'channel', channelId: target.channelId || '' },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'task.comment');
  } else if (target.targetType === 'doc_comment') {
    const access = await authorizeFlightDeckPgStorageAttach({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      entityType: 'doc',
      channelId: target.channelId || '',
    });
    if (!access.allowed) return storageAuthorizationError(c, access, identity, 'doc.write or channel.write');
  } else {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'channel.write',
      resource: { type: 'channel', channelId: target.channelId || '' },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  }

  const expiresInSeconds = Math.max(5, Math.min(600, Math.floor(Number(body.expires_in_seconds || 90))));
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
  const activityType = normalizeOptionalText(body.activity_type) || 'agent_response';
  const label = normalizeOptionalText(body.label);
  const message = normalizeOptionalText(body.message);
  const pipelineRunId = normalizeOptionalText(body.pipeline_run_id);
  const sourceMessageId = normalizeOptionalText(body.source_message_id);

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const activity = await upsertFlightDeckPgResponseActivity({
      workspaceId: context.workspace.id,
      target,
      actorId: context.actor.id,
      actorNpub: auth.userNpub,
      activityType,
      status,
      severity: severity || null,
      label,
      message,
      pipelineRunId,
      sourceMessageId,
      metadata: metadata ?? undefined,
      expiresAt,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'response_activity.upsert',
      resourceType: 'response_activity',
      resourceId: activity.id,
      metadata: { target_type: target.targetType, target_id: target.targetId, status },
    }, sql);
    const serialized = serializeFlightDeckPgResponseActivity(activity);
    const outbox = await createFlightDeckPgResponseActivityOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: activity.scope_id,
      channelId: activity.channel_id,
      actorId: context.actor.id,
      eventType: status === 'cleared' ? 'flightdeck_pg.response_activity.cleared' : 'flightdeck_pg.response_activity.upserted',
      entityId: activity.id,
      operation: status === 'cleared' ? 'cleared' : 'upserted',
      entityRowVersion: activity.row_version,
      payload: { response_activity: serialized, target_type: target.targetType, target_id: target.targetId },
    }, sql);
    return { activity, auditId, outbox };
  });

  return c.json({
    identity,
    response_activity: serializeFlightDeckPgResponseActivity(payload.activity),
    audit: { event_id: payload.auditId, operation: 'response_activity.upsert', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  }, 201);
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/response-activities/:activityId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const activityId = c.req.param('activityId');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const activity = await clearFlightDeckPgResponseActivity({
      workspaceId: context.workspace.id,
      activityId,
      actorId: context.actor.id,
    }, sql);
    if (!activity) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'response_activity.clear',
      resourceType: 'response_activity',
      resourceId: activity.id,
      metadata: { target_type: activity.target_type, target_id: activity.target_id },
    }, sql);
    const serialized = serializeFlightDeckPgResponseActivity(activity);
    const outbox = await createFlightDeckPgResponseActivityOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: activity.scope_id,
      channelId: activity.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.response_activity.cleared',
      entityId: activity.id,
      operation: 'cleared',
      entityRowVersion: activity.row_version,
      payload: { response_activity: serialized, target_type: activity.target_type, target_id: activity.target_id },
    }, sql);
    return { activity, auditId, outbox };
  });
  if (!payload) return jsonError(c, 404, 'response_activity_not_found', 'Flight Deck PG response activity not found', identity);

  return c.json({
    identity,
    response_activity: serializeFlightDeckPgResponseActivity(payload.activity),
    audit: { event_id: payload.auditId, operation: 'response_activity.clear', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/daily-notes', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const notes = await listFlightDeckPgDailyNotes({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId: c.req.query('owner_actor_id') || null,
    ownerNpub: c.req.query('owner_npub') || c.req.query('owner_actor_npub') || null,
    noteDate: c.req.query('date') || c.req.query('note_date') || null,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    daily_notes: notes.map(serializeFlightDeckPgDailyNote),
    next_cursor: null,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/daily-notes', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const noteDate = String(body.note_date || body.date || '').trim();
  const title = String(body.title || 'Daily note').trim();
  const status = String(body.status || 'active').trim();
  const metadata = optionalObject(body.metadata);
  const scopeId = String(body.scope_id || '').trim() || null;
  const channelId = String(body.channel_id || '').trim() || null;
  let items: unknown[] = [];
  const fields: { path: string; code: string; message: string }[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(noteDate)) fields.push({ path: 'note_date', code: 'invalid', message: 'note_date must be YYYY-MM-DD' });
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (!['active', 'archived'].includes(status)) fields.push({ path: 'status', code: 'invalid', message: 'status must be active or archived' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  try {
    items = normalizeDailyScopeItems(body.items);
  } catch (error) {
    fields.push({ path: 'items', code: 'invalid', message: error instanceof Error ? error.message : 'items are invalid' });
  }
  if (fields.length) return validationError(c, identity, fields);

  const ownerActorId = await resolveDailyScopeOwnerActor(context, body);
  if (!ownerActorId) return jsonError(c, 404, 'daily_scope_owner_not_found', 'Daily Scope owner is not a workspace member', identity);
  let contextScopeId = scopeId;
  let contextChannelId = channelId;
  if (channelId) {
    const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
    if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
    if (scopeId && channel.scope_id !== scopeId) {
      return validationError(c, identity, [{ path: 'scope_id', code: 'invalid', message: 'scope_id must match the daily note channel scope' }]);
    }
    contextScopeId = channel.scope_id;
    contextChannelId = channel.id;
  }
  const canWrite = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId,
    access: 'write',
  });
  if (!canWrite) return dailyScopePermissionDenied(c, identity, 'daily_note.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const previous = await resolveFlightDeckPgDailyNoteForOwnerDate({
      workspaceId: context.workspace.id,
      ownerActorId,
      noteDate,
    }, sql);
    const note = await upsertFlightDeckPgDailyNote({
      workspaceId: context.workspace.id,
      ownerActorId,
      scopeId: contextScopeId,
      channelId: contextChannelId,
      noteDate,
      title,
      body: typeof body.body === 'string' ? body.body : null,
      focus: typeof body.focus === 'string' ? body.focus : null,
      items,
      status: status as 'active' | 'archived',
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
    }, sql);
    const previousFingerprint = previous ? dailyNoteVersionContentFingerprint(previous) : null;
    const nextFingerprint = dailyNoteVersionContentFingerprint(note);
    if (!previous || previousFingerprint !== nextFingerprint) {
      await snapshotFlightDeckPgDailyNoteVersion({
        note,
        actorId: context.actor.id,
        operation: !previous ? 'created' : 'updated',
      }, sql);
    }
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'daily_note.upsert',
      resourceType: 'daily_note',
      resourceId: note.id,
      metadata: { note_date: noteDate, owner_actor_id: ownerActorId, scope_id: contextScopeId, channel_id: contextChannelId, updated_by_actor_id: context.actor.id },
    }, sql);
    const outbox = await createFlightDeckPgDailyNoteOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: contextScopeId,
      channelId: contextChannelId,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.daily_note.updated',
      entityId: note.id,
      operation: note.row_version > 1 ? 'updated' : 'created',
      entityRowVersion: note.row_version,
      payload: { daily_note_id: note.id, owner_actor_id: ownerActorId, note_date: noteDate, scope_id: contextScopeId, channel_id: contextChannelId, updated_by_actor_id: context.actor.id },
    }, sql);
    return { note, auditId, outbox };
  });

  return c.json({
    identity,
    daily_note: serializeFlightDeckPgDailyNote(payload.note),
    audit: { event_id: payload.auditId, operation: 'daily_note.upsert', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  }, payload.note.row_version > 1 ? 200 : 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/daily-notes/:dailyNoteId/versions', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const note = await resolveFlightDeckPgDailyNote(context.workspace.id, c.req.param('dailyNoteId'));
  if (!note) return jsonError(c, 404, 'daily_note_not_found', 'Flight Deck PG daily note not found', identity);

  const canRead = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId: note.owner_actor_id,
    access: 'read',
  });
  if (!canRead) return dailyScopePermissionDenied(c, identity, 'daily_note.read');

  const versions = await listFlightDeckPgDailyNoteVersions({
    workspaceId: context.workspace.id,
    dailyNoteId: note.id,
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    daily_note_id: note.id,
    versions: versions.map(serializeFlightDeckPgDailyNoteVersion),
    next_cursor: null,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/daily-notes/:dailyNoteId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const note = await resolveFlightDeckPgDailyNote(context.workspace.id, c.req.param('dailyNoteId'));
  if (!note) return jsonError(c, 404, 'daily_note_not_found', 'Flight Deck PG daily note not found', identity);

  const canRead = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId: note.owner_actor_id,
    access: 'read',
  });
  if (!canRead) return dailyScopePermissionDenied(c, identity, 'daily_note.read');
  return c.json({ identity, daily_note: serializeFlightDeckPgDailyNote(note) });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/daily-scope/agent-access', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const ownerActorId = c.req.query('owner_actor_id') || context.actor.id;
  if (ownerActorId !== context.actor.id) return dailyScopePermissionDenied(c, identity, 'daily_note.write');
  const access = await listFlightDeckPgDailyScopeAgentAccess({ workspaceId: context.workspace.id, ownerActorId });
  return c.json({ identity, access });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/daily-scope/agent-access', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const agentActorId = String(body.agent_actor_id || '').trim();
  const agentNpub = String(body.agent_npub || body.agent_actor_npub || '').trim();
  const agent = agentActorId
    ? { id: agentActorId }
    : agentNpub
      ? await resolveFlightDeckPgActorByNpub(agentNpub)
      : null;
  if (!agent?.id) return validationError(c, identity, [{ path: 'agent_actor_id', code: 'required', message: 'agent_actor_id or agent_npub is required' }]);
  const membership = await getFlightDeckPgWorkspaceMembership(context.workspace.id, agent.id);
  if (!membership) return jsonError(c, 404, 'daily_scope_agent_not_found', 'Daily Scope agent is not a workspace member', identity);
  if (agent.id === context.actor.id) return validationError(c, identity, [{ path: 'agent_actor_id', code: 'invalid', message: 'agent must be different from owner' }]);
  const row = await upsertFlightDeckPgDailyScopeAgentAccess({
    workspaceId: context.workspace.id,
    ownerActorId: context.actor.id,
    agentActorId: agent.id,
    canRead: body.can_read !== false,
    canWrite: body.can_write !== false,
    actorId: context.actor.id,
  });
  return c.json({ identity, access: row }, 201);
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/daily-scope/agent-access/:agentActorId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const row = await revokeFlightDeckPgDailyScopeAgentAccess({
    workspaceId: context.workspace.id,
    ownerActorId: context.actor.id,
    agentActorId: c.req.param('agentActorId'),
    actorId: context.actor.id,
  });
  return c.json({ identity, revoked: Boolean(row), access: row });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/canvases', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvases = await listVisibleFlightDeckPgCanvases(await canvasViewerInput(context, auth.userNpub));
  return c.json({ workspace_id: context.workspace.id, identity, complete: true, canvases: canvases.map(serializeFlightDeckPgCanvas) });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/canvases', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const title = String(body.title || '').trim();
  const visibility = canvasVisibilityFromBody(body.visibility ?? { mode: 'workspace', actor_ids: [], group_ids: [] });
  const fields = [...visibility.fields];
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (title.length > 200) fields.push({ path: 'title', code: 'too_long', message: 'title must be at most 200 characters' });
  if (body.viewport !== undefined && (!body.viewport || typeof body.viewport !== 'object' || Array.isArray(body.viewport))) fields.push({ path: 'viewport', code: 'invalid', message: 'viewport must be an object' });
  if (fields.length || !visibility.value) return validationError(c, identity, fields);
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const canvas = await createFlightDeckPgCanvas({ workspaceId: context.workspace.id, actorId: context.actor.id, title, visibility: visibility.value!, viewport: body.viewport === undefined ? undefined : normalizeFlightDeckPgCanvasViewport(body.viewport) }, sql);
      const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas.create', resourceType: 'canvas', resourceId: canvas.id, metadata: { visibility_mode: canvas.visibility_mode, row_version: canvas.row_version } }, sql);
      const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas.created', entityType: 'canvas', entityId: canvas.id, operation: 'created', entityRowVersion: canvas.row_version, payload: { canvas_id: canvas.id } }, sql);
      const visible = await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub, sql)), canvasId: canvas.id }, sql);
      return { canvas: visible!, auditId, outbox };
    });
    return c.json({ workspace_id: context.workspace.id, identity, canvas: serializeFlightDeckPgCanvas(payload.canvas), audit: { event_id: payload.auditId, operation: 'canvas.create', actor_npub: auth.userNpub }, outbox: payload.outbox }, 201);
  } catch (error) {
    if (error instanceof FlightDeckPgCanvasValidationError) return validationError(c, identity, [{ path: 'visibility', code: 'invalid', message: error.message }]);
    throw error;
  }
});

flightDeckPgRouter.put('/workspaces/:workspaceId/canvases/order', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const canvasIds = Array.isArray(body.canvas_ids) ? body.canvas_ids.map((id) => String(id || '').trim()) : [];
  if (!Array.isArray(body.canvas_ids) || canvasIds.some((id) => !isUuid(id)) || new Set(canvasIds).size !== canvasIds.length) {
    return validationError(c, identity, [{ path: 'canvas_ids', code: 'invalid', message: 'canvas_ids must be the unique complete visible Canvas UUID order' }]);
  }
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const viewer = await canvasViewerInput(context, auth.userNpub, sql);
      const canvases = await reorderVisibleFlightDeckPgCanvases({ ...viewer, canvasIds }, sql);
      const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas.reorder', resourceType: 'canvas_order', resourceId: context.actor.id, metadata: { canvas_ids: canvasIds } }, sql);
      const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas.reordered', entityType: 'canvas_order', entityId: context.actor.id, operation: 'updated', payload: { viewer_actor_id: context.actor.id } }, sql);
      return { canvases, auditId, outbox };
    });
    return c.json({ workspace_id: context.workspace.id, identity, complete: true, canvases: payload.canvases.map(serializeFlightDeckPgCanvas), audit: { event_id: payload.auditId, operation: 'canvas.reorder', actor_npub: auth.userNpub }, outbox: payload.outbox });
  } catch (error) {
    if (error instanceof FlightDeckPgCanvasConflictError) return jsonError(c, 409, 'stale_canvas_order', error.message, identity);
    throw error;
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/canvases/:canvasId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId');
  if (!isUuid(canvasId)) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  const canvas = await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId });
  if (!canvas) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  return c.json({ workspace_id: context.workspace.id, identity, canvas: serializeFlightDeckPgCanvas(canvas) });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/canvases/:canvasId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId');
  if (!isUuid(canvasId)) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  const existing = await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId });
  if (!existing) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!existing.can_manage) return jsonError(c, 403, 'permission_denied', 'Actor cannot manage this Canvas', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const expectedRowVersion = Number(body.expected_row_version);
  const visibility = body.visibility === undefined ? { value: undefined, fields: [] as { path: string; code: string; message: string }[] } : canvasVisibilityFromBody(body.visibility);
  const title = body.title === undefined ? undefined : String(body.title || '').trim();
  const fields = [...visibility.fields];
  if (!Number.isInteger(expectedRowVersion) || expectedRowVersion < 1) fields.push({ path: 'expected_row_version', code: 'required', message: 'expected_row_version must be a positive integer' });
  if (body.title !== undefined && !title) fields.push({ path: 'title', code: 'required', message: 'title must be non-empty' });
  if (title && title.length > 200) fields.push({ path: 'title', code: 'too_long', message: 'title must be at most 200 characters' });
  if (body.viewport !== undefined && (!body.viewport || typeof body.viewport !== 'object' || Array.isArray(body.viewport))) fields.push({ path: 'viewport', code: 'invalid', message: 'viewport must be an object' });
  if (body.title === undefined && body.viewport === undefined && body.visibility === undefined) fields.push({ path: 'body', code: 'empty', message: 'title, viewport, or visibility is required' });
  if (fields.length) return validationError(c, identity, fields);
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const canvas = await updateFlightDeckPgCanvas({ workspaceId: context.workspace.id, canvasId, actorId: context.actor.id, expectedRowVersion, title, viewport: body.viewport === undefined ? undefined : normalizeFlightDeckPgCanvasViewport(body.viewport), visibility: visibility.value ?? undefined }, sql);
      const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas.update', resourceType: 'canvas', resourceId: canvas.id, metadata: { row_version: canvas.row_version, visibility_mode: canvas.visibility_mode } }, sql);
      const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas.updated', entityType: 'canvas', entityId: canvas.id, operation: 'updated', entityRowVersion: canvas.row_version, payload: { canvas_id: canvas.id } }, sql);
      const visible = await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub, sql)), canvasId }, sql);
      return { canvas: visible!, auditId, outbox };
    });
    return c.json({ workspace_id: context.workspace.id, identity, canvas: serializeFlightDeckPgCanvas(payload.canvas), audit: { event_id: payload.auditId, operation: 'canvas.update', actor_npub: auth.userNpub }, outbox: payload.outbox });
  } catch (error) {
    if (error instanceof FlightDeckPgCanvasConflictError) return jsonError(c, 409, 'stale_row_version', error.message, identity);
    if (error instanceof FlightDeckPgCanvasValidationError) return validationError(c, identity, [{ path: 'visibility', code: 'invalid', message: error.message }]);
    throw error;
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/canvases/:canvasId/snapshot', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId');
  if (!isUuid(canvasId)) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  const canvas = await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId });
  if (!canvas) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  const rows = await listFlightDeckPgCanvasNaplets(context.workspace.id, canvasId);
  const naplets = await Promise.all(rows.map((naplet) => serializeAuthorizedFlightDeckPgCanvasNaplet({ workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, naplet })));
  const elements = await listFlightDeckPgCanvasElements(context.workspace.id, canvasId);
  const projectedElements = elements.map(serializeFlightDeckPgCanvasElement);
  return c.json({
    workspace_id: context.workspace.id, identity, complete: true,
    canvas: serializeFlightDeckPgCanvas(canvas), naplets, elements: projectedElements,
    spatial_context: canvasSpatialContext(naplets, projectedElements),
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/canvases/:canvasId/naplets', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId');
  if (!isUuid(canvasId)) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  const existing = await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId });
  if (!existing) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!existing.can_manage) return jsonError(c, 403, 'permission_denied', 'Actor cannot manage this Canvas', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const source = body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source as Record<string, unknown> : {};
  const sourceType = String(source.type || '').trim() as FlightDeckPgCanvasSourceType;
  const sourceId = String(source.id || '').trim();
  const sourceVersionId = source.version_id === undefined || source.version_id === null ? null : String(source.version_id).trim();
  const displayTitle = body.title === undefined ? null : String(body.title || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!canvasSourceTypes.has(sourceType)) fields.push({ path: 'source.type', code: 'invalid', message: 'source.type must be document, task_list, chat_thread, html, excalidraw, or canvas' });
  if (sourceType === 'canvas' && sourceId.toLowerCase() === canvasId.toLowerCase()) fields.push({ path: 'source.id', code: 'invalid', message: 'Choose another accessible canvas' });
  if (!isUuid(sourceId)) fields.push({ path: 'source.id', code: 'invalid', message: 'source.id must be a canonical record or package UUID' });
  if (sourceVersionId !== null && (sourceType !== 'html' || !isUuid(sourceVersionId))) fields.push({ path: 'source.version_id', code: 'invalid', message: 'source.version_id must be null or a version UUID of the html File' });
  if (body.title !== undefined && !displayTitle) fields.push({ path: 'title', code: 'invalid', message: 'title must be non-empty when provided' });
  if (displayTitle && displayTitle.length > 200) fields.push({ path: 'title', code: 'too_long', message: 'title must be at most 200 characters' });
  if (!body.layout || typeof body.layout !== 'object' || Array.isArray(body.layout)) fields.push({ path: 'layout', code: 'invalid', message: 'layout must be an object' });
  if (fields.length) return validationError(c, identity, fields);
  const authorizedSource = await resolveFlightDeckPgCanvasSource({ workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, sourceType, sourceId, sourceVersionId });
  if (!authorizedSource) return jsonError(c, 400, 'canvas_source_unavailable', 'Canvas source is unavailable', identity);
  // HTML naplets always persist the File id; a legacy version id becomes a pin.
  const storedSourceId = sourceType === 'html' ? authorizedSource.source!.id : sourceId;
  const storedVersionId = sourceType === 'html' ? authorizedSource.source!.version_id ?? null : null;
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const naplet = await createFlightDeckPgCanvasNaplet({ workspaceId: context.workspace.id, canvasId, actorId: context.actor.id, sourceType, sourceId: storedSourceId, sourceVersionId: storedVersionId, displayTitle, layout: normalizeFlightDeckPgCanvasLayout(body.layout) }, sql);
    const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas_naplet.create', resourceType: 'canvas_naplet', resourceId: naplet.id, metadata: { canvas_id: canvasId, source_type: sourceType, source_id: storedSourceId, source_version_id: storedVersionId, row_version: naplet.row_version } }, sql);
    const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas_naplet.created', entityType: 'canvas_naplet', entityId: naplet.id, operation: 'created', entityRowVersion: naplet.row_version, payload: { canvas_id: canvasId, naplet_id: naplet.id } }, sql);
    return { naplet, auditId, outbox };
  });
  const naplet = await serializeAuthorizedFlightDeckPgCanvasNaplet({ workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, naplet: payload.naplet });
  return c.json({ workspace_id: context.workspace.id, identity, naplet, audit: { event_id: payload.auditId, operation: 'canvas_naplet.create', actor_npub: auth.userNpub }, outbox: payload.outbox }, 201);
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/canvases/:canvasId/naplets/:napletId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId');
  const napletId = c.req.param('napletId');
  if (!isUuid(canvasId)) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!isUuid(napletId)) return jsonError(c, 409, 'stale_row_version', 'Canvas naplet row_version is stale', identity);
  const existing = await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId });
  if (!existing) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!existing.can_manage) return jsonError(c, 403, 'permission_denied', 'Actor cannot manage this Canvas', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const expectedRowVersion = Number(body.expected_row_version);
  const displayTitle = body.title === undefined ? undefined : body.title === null ? null : String(body.title || '').trim();
  const fields: { path: string; code: string; message: string }[] = [];
  if (!Number.isInteger(expectedRowVersion) || expectedRowVersion < 1) fields.push({ path: 'expected_row_version', code: 'required', message: 'expected_row_version must be a positive integer' });
  if (body.title !== undefined && body.title !== null && !displayTitle) fields.push({ path: 'title', code: 'invalid', message: 'title must be non-empty or null' });
  if (displayTitle && displayTitle.length > 200) fields.push({ path: 'title', code: 'too_long', message: 'title must be at most 200 characters' });
  if (body.layout !== undefined && (!body.layout || typeof body.layout !== 'object' || Array.isArray(body.layout))) fields.push({ path: 'layout', code: 'invalid', message: 'layout must be an object' });
  const versionPolicyProvided = body.source_version_id !== undefined;
  const requestedPin = body.source_version_id === null || body.source_version_id === undefined ? null : String(body.source_version_id).trim();
  if (requestedPin !== null && !isUuid(requestedPin)) fields.push({ path: 'source_version_id', code: 'invalid', message: 'source_version_id must be null (follow latest) or a version UUID' });
  if (body.layout === undefined && body.title === undefined && !versionPolicyProvided && body.tree_channel_id === undefined) fields.push({ path: 'body', code: 'empty', message: 'layout, title or source_version_id is required' });
  if (fields.length) return validationError(c, identity, fields);
  let treeChannelId: string | undefined;
  if (body.tree_channel_id !== undefined) {
    const current = (await listFlightDeckPgCanvasNaplets(context.workspace.id,canvasId)).find(row=>row.id===napletId);
    treeChannelId = String(body.tree_channel_id);
    if (current?.source_type !== 'task_tree' || !isUuid(treeChannelId) || !await resolveFlightDeckPgCanvasSource({workspaceId:context.workspace.id,appNpub:context.workspace.app_npub,actorNpub:auth.userNpub,sourceType:'task_tree',sourceId:treeChannelId})) return jsonError(c,400,'canvas_source_unavailable','Task destination unavailable',identity);
    body.layout = {...current.layout,...(body.layout as object || {}),task_tree:{root_task_id:null,collapsed:[],upstream:[],viewport:{x:0,y:0,scale:1}}};
  }
  let htmlSource: { fileId: string; versionId: string | null } | undefined;
  if (versionPolicyProvided) {
    const current = (await listFlightDeckPgCanvasNaplets(context.workspace.id, canvasId)).find((row) => row.id === napletId);
    if (!current) return jsonError(c, 409, 'stale_row_version', 'Canvas naplet row_version is stale', identity);
    if (current.source_type !== 'html') return validationError(c, identity, [{ path: 'source_version_id', code: 'invalid', message: 'source_version_id applies only to html naplets' }]);
    const existingSource = await resolveFlightDeckPgCanvasSource({ workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, sourceType: 'html', sourceId: current.source_id, sourceVersionId: current.source_version_id ?? null });
    const fileId = existingSource?.source?.id;
    const nextSource = fileId ? await resolveFlightDeckPgCanvasSource({ workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, sourceType: 'html', sourceId: fileId, sourceVersionId: requestedPin }) : null;
    if (!fileId || !nextSource) return jsonError(c, 400, 'canvas_source_unavailable', 'Canvas source is unavailable', identity);
    htmlSource = { fileId, versionId: requestedPin };
  }
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const naplet = await updateFlightDeckPgCanvasNaplet({ workspaceId: context.workspace.id, canvasId, napletId, actorId: context.actor.id, expectedRowVersion, displayTitle, displayTitleProvided: body.title !== undefined, layout: body.layout === undefined ? undefined : normalizeFlightDeckPgCanvasLayout(body.layout), htmlSource, treeChannelId }, sql);
      const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas_naplet.update', resourceType: 'canvas_naplet', resourceId: naplet.id, metadata: { canvas_id: canvasId, row_version: naplet.row_version, ...(htmlSource ? { source_id: htmlSource.fileId, source_version_id: htmlSource.versionId } : {}) } }, sql);
      const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas_naplet.updated', entityType: 'canvas_naplet', entityId: naplet.id, operation: 'updated', entityRowVersion: naplet.row_version, payload: { canvas_id: canvasId, naplet_id: naplet.id } }, sql);
      return { naplet, auditId, outbox };
    });
    const naplet = await serializeAuthorizedFlightDeckPgCanvasNaplet({ workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, naplet: payload.naplet });
    return c.json({ workspace_id: context.workspace.id, identity, naplet, audit: { event_id: payload.auditId, operation: 'canvas_naplet.update', actor_npub: auth.userNpub }, outbox: payload.outbox });
  } catch (error) {
    if (error instanceof FlightDeckPgCanvasConflictError) return jsonError(c, 409, 'stale_row_version', error.message, identity);
    throw error;
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/canvases/:canvasId/naplets/:napletId/html', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId'), napletId = c.req.param('napletId');
  const requestedVersionId = String(c.req.query('version_id') || '').trim() || null;
  const unavailable = () => jsonError(c, 404, 'canvas_source_unavailable', 'Canvas source is unavailable', identity);
  const canvas = isUuid(canvasId) ? await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId }) : null;
  if (!canvas) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!isUuid(napletId) || (requestedVersionId && !isUuid(requestedVersionId))) return unavailable();
  const naplet = (await listFlightDeckPgCanvasNaplets(context.workspace.id, canvasId)).find((row) => row.id === napletId);
  if (!naplet || naplet.source_type !== 'html') return unavailable();
  // The resolver authorizes the File before reading versions, metadata or bytes,
  // and rejects versions that belong to another File or workspace.
  const artifact = await resolveFlightDeckPgHtmlArtifact({ workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, actorNpub: auth.userNpub, sourceId: naplet.source_id, sourceVersionId: naplet.source_version_id ?? null, requestedVersionId });
  if (!artifact) return unavailable();
  const versions = await listFlightDeckPgFileVersions({ workspaceId: context.workspace.id, fileId: artifact.fileId, limit: 200 });
  return c.json({
    workspace_id: context.workspace.id,
    identity,
    naplet_id: naplet.id,
    title: naplet.display_title || artifact.title,
    source: { type: 'html', id: artifact.fileId, version_id: artifact.pinnedVersionId },
    content: artifact.content,
    versions: versions.filter((version) => version.operation !== 'deleted').map((version) => ({
      id: version.id,
      version_number: Number(version.version_number),
      created_at: version.created_at,
      created_by_actor_npub: version.created_by_actor_npub ?? null,
      content_type: version.content_type ?? null,
      size_bytes: version.size_bytes === undefined || version.size_bytes === null ? null : Number(version.size_bytes),
    })),
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/canvases/:canvasId/naplets/:napletId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId'), napletId = c.req.param('napletId');
  const canvas = isUuid(canvasId) ? await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId }) : null;
  if (!canvas) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!canvas.can_manage) return jsonError(c, 403, 'permission_denied', 'Actor cannot manage this Canvas', identity);
  const body = await readJsonBody(c);
  const expectedRowVersion = Number(body?.expected_row_version);
  if (!Number.isInteger(expectedRowVersion) || expectedRowVersion < 1 || !isUuid(napletId)) return validationError(c, identity, [{ path: 'expected_row_version', code: 'required', message: 'expected_row_version must be a positive integer' }]);
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const naplet = await deleteFlightDeckPgCanvasNaplet({ workspaceId: context.workspace.id, canvasId, napletId, actorId: context.actor.id, expectedRowVersion }, sql);
      const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas_naplet.delete', resourceType: 'canvas_naplet', resourceId: naplet.id, metadata: { canvas_id: canvasId, row_version: naplet.row_version } }, sql);
      const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas_naplet.deleted', entityType: 'canvas_naplet', entityId: naplet.id, operation: 'deleted', entityRowVersion: naplet.row_version, payload: { canvas_id: canvasId, naplet_id: naplet.id } }, sql);
      return { naplet, auditId, outbox };
    });
    return c.json({ workspace_id: context.workspace.id, identity, deleted: true, id: payload.naplet.id, audit: { event_id: payload.auditId, operation: 'canvas_naplet.delete', actor_npub: auth.userNpub }, outbox: payload.outbox });
  } catch (error) {
    if (error instanceof FlightDeckPgCanvasConflictError) return jsonError(c, 409, 'stale_row_version', error.message, identity);
    throw error;
  }
});

flightDeckPgRouter.post('/workspaces/:workspaceId/canvases/:canvasId/elements', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId');
  const canvas = isUuid(canvasId) ? await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId }) : null;
  if (!canvas) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!canvas.can_manage) return jsonError(c, 403, 'permission_denied', 'Actor cannot manage this Canvas', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const kind = String(body.kind || '').trim() as FlightDeckPgCanvasElementKind;
  const data = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data as Record<string, unknown> : null;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!canvasElementKinds.has(kind)) fields.push({ path: 'kind', code: 'invalid', message: 'kind is not a supported Canvas element' });
  if (!body.layout || typeof body.layout !== 'object' || Array.isArray(body.layout)) fields.push({ path: 'layout', code: 'invalid', message: 'layout must be an object' });
  if (!data || JSON.stringify(data).length > 200000) fields.push({ path: 'data', code: 'invalid', message: 'data must be an object no larger than 200 KB' });
  if (kind === 'text' && !String(data?.text || '').trim()) fields.push({ path: 'data.text', code: 'required', message: 'text elements require text' });
  if (fields.length || !data) return validationError(c, identity, fields);
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const element = await createFlightDeckPgCanvasElement({ workspaceId: context.workspace.id, canvasId, actorId: context.actor.id, kind, layout: normalizeFlightDeckPgCanvasElementLayout(body.layout), data }, sql);
    const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas_element.create', resourceType: 'canvas_element', resourceId: element.id, metadata: { canvas_id: canvasId, kind, row_version: element.row_version } }, sql);
    const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas_element.created', entityType: 'canvas_element', entityId: element.id, operation: 'created', entityRowVersion: element.row_version, payload: { canvas_id: canvasId, element_id: element.id } }, sql);
    return { element, auditId, outbox };
  });
  return c.json({ workspace_id: context.workspace.id, identity, element: serializeFlightDeckPgCanvasElement(payload.element), audit: { event_id: payload.auditId, operation: 'canvas_element.create', actor_npub: auth.userNpub }, outbox: payload.outbox }, 201);
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/canvases/:canvasId/elements/:elementId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId'), elementId = c.req.param('elementId');
  const canvas = isUuid(canvasId) ? await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId }) : null;
  if (!canvas) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!canvas.can_manage) return jsonError(c, 403, 'permission_denied', 'Actor cannot manage this Canvas', identity);
  const body = await readJsonBody(c);
  const expectedRowVersion = Number(body?.expected_row_version);
  const data = body?.data === undefined ? undefined : body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data as Record<string, unknown> : null;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!isUuid(elementId)) fields.push({ path: 'elementId', code: 'invalid', message: 'elementId must be a UUID' });
  if (!Number.isInteger(expectedRowVersion) || expectedRowVersion < 1) fields.push({ path: 'expected_row_version', code: 'required', message: 'expected_row_version must be a positive integer' });
  if (body?.layout !== undefined && (!body.layout || typeof body.layout !== 'object' || Array.isArray(body.layout))) fields.push({ path: 'layout', code: 'invalid', message: 'layout must be an object' });
  if (body?.data !== undefined && (!data || JSON.stringify(data).length > 200000)) fields.push({ path: 'data', code: 'invalid', message: 'data must be an object no larger than 200 KB' });
  if (body?.layout === undefined && body?.data === undefined) fields.push({ path: 'body', code: 'empty', message: 'layout or data is required' });
  if (fields.length) return validationError(c, identity, fields);
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const element = await updateFlightDeckPgCanvasElement({ workspaceId: context.workspace.id, canvasId, elementId, actorId: context.actor.id, expectedRowVersion, layout: body.layout === undefined ? undefined : normalizeFlightDeckPgCanvasElementLayout(body.layout), data: data ?? undefined }, sql);
      const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas_element.update', resourceType: 'canvas_element', resourceId: element.id, metadata: { canvas_id: canvasId, row_version: element.row_version } }, sql);
      const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas_element.updated', entityType: 'canvas_element', entityId: element.id, operation: 'updated', entityRowVersion: element.row_version, payload: { canvas_id: canvasId, element_id: element.id } }, sql);
      return { element, auditId, outbox };
    });
    return c.json({ workspace_id: context.workspace.id, identity, element: serializeFlightDeckPgCanvasElement(payload.element), audit: { event_id: payload.auditId, operation: 'canvas_element.update', actor_npub: auth.userNpub }, outbox: payload.outbox });
  } catch (error) {
    if (error instanceof FlightDeckPgCanvasConflictError) return jsonError(c, 409, 'stale_row_version', error.message, identity);
    throw error;
  }
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/canvases/:canvasId/elements/:elementId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const canvasId = c.req.param('canvasId'), elementId = c.req.param('elementId');
  const canvas = isUuid(canvasId) ? await resolveVisibleFlightDeckPgCanvas({ ...(await canvasViewerInput(context, auth.userNpub)), canvasId }) : null;
  if (!canvas) return jsonError(c, 404, 'canvas_unavailable', 'Canvas unavailable', identity);
  if (!canvas.can_manage) return jsonError(c, 403, 'permission_denied', 'Actor cannot manage this Canvas', identity);
  const body = await readJsonBody(c);
  const expectedRowVersion = Number(body?.expected_row_version);
  if (!isUuid(elementId) || !Number.isInteger(expectedRowVersion) || expectedRowVersion < 1) return validationError(c, identity, [{ path: 'expected_row_version', code: 'required', message: 'expected_row_version must be a positive integer' }]);
  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const element = await deleteFlightDeckPgCanvasElement({ workspaceId: context.workspace.id, canvasId, elementId, actorId: context.actor.id, expectedRowVersion }, sql);
      const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'canvas_element.delete', resourceType: 'canvas_element', resourceId: element.id, metadata: { canvas_id: canvasId, row_version: element.row_version } }, sql);
      const outbox = await createFlightDeckPgCanvasOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, eventType: 'flightdeck_pg.canvas_element.deleted', entityType: 'canvas_element', entityId: element.id, operation: 'deleted', entityRowVersion: element.row_version, payload: { canvas_id: canvasId, element_id: element.id } }, sql);
      return { element, auditId, outbox };
    });
    return c.json({ workspace_id: context.workspace.id, identity, deleted: true, id: payload.element.id, audit: { event_id: payload.auditId, operation: 'canvas_element.delete', actor_npub: auth.userNpub }, outbox: payload.outbox });
  } catch (error) {
    if (error instanceof FlightDeckPgCanvasConflictError) return jsonError(c, 409, 'stale_row_version', error.message, identity);
    throw error;
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/personal-wapps', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const ownerActorId = c.req.query('owner_actor_id') || null;
  const ownerNpub = c.req.query('owner_npub') || c.req.query('owner_actor_npub') || null;
  const wapps = await listFlightDeckPgPersonalWapps({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId,
    ownerNpub,
    includeArchived: c.req.query('include_archived') === 'true',
    limit: parseLimit(c),
  });
  return c.json({
    identity,
    personal_wapps: wapps.map(serializeFlightDeckPgPersonalWapp),
    next_cursor: null,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/personal-wapps/origin-policy', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const origin = String(c.req.query('origin') || '').trim();
  if (!origin || !isHttpUrl(origin)) {
    return validationError(c, identity, [{ path: 'origin', code: 'invalid', message: 'origin must be an http(s) origin' }]);
  }

  const wapps = await listFlightDeckPgPersonalWapps({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    includeArchived: false,
  });
  return c.json({
    identity,
    policy: resolveFlightDeckPgPersonalWappOriginPolicy(origin, wapps),
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/personal-wapps', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const title = String(body.title || '').trim();
  const launchUrl = String(body.launch_url || body.launchUrl || '').trim();
  const status = String(body.status || 'active').trim();
  let metadata = optionalObject(body.metadata);
  const sortOrder = parsePersonalWappSortOrder(body.sort_order);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (!launchUrl || !isHttpUrl(launchUrl)) fields.push({ path: 'launch_url', code: 'invalid', message: 'launch_url must be an http(s) URL' });
  if (!['active', 'archived'].includes(status)) fields.push({ path: 'status', code: 'invalid', message: 'status must be active or archived' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (body.sort_order !== undefined && sortOrder === null) fields.push({ path: 'sort_order', code: 'invalid', message: 'sort_order must be a non-negative integer' });
  if (metadata && fields.length === 0) {
    const signerValidation = normalizeFlightDeckPgPersonalWappSignerMetadata({
      metadata,
      launchUrl,
    });
    fields.push(...signerValidation.errors);
    metadata = signerValidation.metadata;
  }
  if (fields.length) return validationError(c, identity, fields);

  const ownerActorId = await resolveDailyScopeOwnerActor(context, body);
  if (!ownerActorId) return jsonError(c, 404, 'personal_wapp_owner_not_found', 'Personal WApp owner is not a workspace member', identity);
  let canWrite = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId,
    access: 'write',
  });
  if (!canWrite) {
    try {
      await evaluateWappManagement({ workspaceId: context.workspace.id, actorId: context.actor.id, ownerActorId, request: { wapp_installation_id: String(body.wapp_installation_id || body.wapp_id || ''), app_id: String(body.app_id || ''), scope_id: String(body.scope_id || ''), channel_id: String(body.channel_id || ''), registered_open_origins: [new URL(launchUrl).origin] } });
      canWrite = true;
    } catch (error) { if (!(error instanceof WappManagementError)) throw error; }
  }
  if (!canWrite) return personalWappPermissionDenied(c, identity, 'personal_wapp.write');

  const explicitIconUrl = normalizeOptionalText(body.icon_url || body.iconUrl);
  const iconUrl = explicitIconUrl || await resolveInheritedPersonalWappIcon(launchUrl);
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const wapp = await upsertFlightDeckPgPersonalWapp({
      workspaceId: context.workspace.id,
      ownerActorId,
      scopeId: String(body.scope_id || '').trim() || null,
      channelId: String(body.channel_id || '').trim() || null,
      title,
      description: normalizeOptionalText(body.description),
      launchUrl,
      iconUrl,
      appId: normalizeOptionalText(body.app_id || body.appId),
      externalWappId: normalizeOptionalText(body.wapp_id || body.wappId),
      sourceWingmanUrl: normalizeOptionalText(body.source_wingman_url || body.sourceWingmanUrl),
      sortOrder,
      status: status as 'active' | 'archived',
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'personal_wapp.create',
      resourceType: 'personal_wapp',
      resourceId: wapp.id,
      metadata: { owner_actor_id: ownerActorId, title, updated_by_actor_id: context.actor.id },
    }, sql);
    const outbox = await createFlightDeckPgPersonalWappOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: wapp.scope_id,
      channelId: wapp.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.personal_wapp.created',
      entityId: wapp.id,
      operation: 'created',
      entityRowVersion: wapp.row_version,
      payload: { personal_wapp_id: wapp.id, owner_actor_id: ownerActorId, updated_by_actor_id: context.actor.id },
    }, sql);
    return { wapp, auditId, outbox };
  });

  return c.json({
    identity,
    personal_wapp: serializeFlightDeckPgPersonalWapp(payload.wapp),
    audit: { event_id: payload.auditId, operation: 'personal_wapp.create', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/personal-wapps/:personalWappId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const wapp = await resolveFlightDeckPgPersonalWapp(context.workspace.id, c.req.param('personalWappId'));
  if (!wapp) return jsonError(c, 404, 'personal_wapp_not_found', 'Flight Deck PG personal WApp not found', identity);
  const canRead = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId: wapp.owner_actor_id,
    access: 'read',
  });
  if (!canRead) return personalWappPermissionDenied(c, identity, 'personal_wapp.read');
  return c.json({ identity, personal_wapp: serializeFlightDeckPgPersonalWapp(wapp) });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/personal-wapps/:personalWappId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const existing = await resolveFlightDeckPgPersonalWapp(context.workspace.id, c.req.param('personalWappId'));
  if (!existing) return jsonError(c, 404, 'personal_wapp_not_found', 'Flight Deck PG personal WApp not found', identity);
  let canWrite = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId: existing.owner_actor_id,
    access: 'write',
  });
  if (!canWrite) {
    try {
      await evaluateWappManagement({ workspaceId: context.workspace.id, actorId: context.actor.id, ownerActorId: existing.owner_actor_id, request: { wapp_installation_id: existing.wapp_id || '', app_id: existing.app_id || '', scope_id: String(body.scope_id ?? existing.scope_id ?? ''), channel_id: String(body.channel_id ?? existing.channel_id ?? ''), registered_open_origins: [new URL(String(body.launch_url || body.launchUrl || existing.launch_url)).origin] } });
      canWrite = true;
    } catch (error) { if (!(error instanceof WappManagementError)) throw error; }
  }
  if (!canWrite) return personalWappPermissionDenied(c, identity, 'personal_wapp.write');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const title = body.title === undefined ? existing.title : String(body.title || '').trim();
  const launchUrl = body.launch_url === undefined && body.launchUrl === undefined
    ? existing.launch_url
    : String(body.launch_url || body.launchUrl || '').trim();
  const status = body.status === undefined ? existing.status : String(body.status || '').trim();
  let metadata = body.metadata === undefined ? existing.metadata : optionalObject(body.metadata);
  const sortOrder = body.sort_order === undefined ? existing.sort_order : parsePersonalWappSortOrder(body.sort_order);
  const iconProvided = body.icon_url !== undefined || body.iconUrl !== undefined;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (!launchUrl || !isHttpUrl(launchUrl)) fields.push({ path: 'launch_url', code: 'invalid', message: 'launch_url must be an http(s) URL' });
  if (!['active', 'archived'].includes(status)) fields.push({ path: 'status', code: 'invalid', message: 'status must be active or archived' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (body.sort_order !== undefined && sortOrder === null) fields.push({ path: 'sort_order', code: 'invalid', message: 'sort_order must be a non-negative integer' });
  if (metadata && fields.length === 0) {
    const signerValidation = normalizeFlightDeckPgPersonalWappSignerMetadata({
      metadata,
      launchUrl,
    });
    fields.push(...signerValidation.errors);
    metadata = signerValidation.metadata;
  }
  if (fields.length) return validationError(c, identity, fields);

  const explicitIconUrl = iconProvided ? normalizeOptionalText(body.icon_url || body.iconUrl) : existing.icon_url;
  const launchUrlChanged = launchUrl !== existing.launch_url;
  const iconUrl = explicitIconUrl || (launchUrlChanged || !existing.icon_url ? await resolveInheritedPersonalWappIcon(launchUrl) : existing.icon_url);
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const wapp = await upsertFlightDeckPgPersonalWapp({
      workspaceId: context.workspace.id,
      wappId: existing.id,
      ownerActorId: existing.owner_actor_id,
      scopeId: body.scope_id === undefined ? existing.scope_id : String(body.scope_id || '').trim() || null,
      channelId: body.channel_id === undefined ? existing.channel_id : String(body.channel_id || '').trim() || null,
      title,
      description: body.description === undefined ? existing.description : normalizeOptionalText(body.description),
      launchUrl,
      iconUrl,
      appId: body.app_id === undefined && body.appId === undefined ? existing.app_id : normalizeOptionalText(body.app_id || body.appId),
      externalWappId: body.wapp_id === undefined && body.wappId === undefined ? existing.wapp_id : normalizeOptionalText(body.wapp_id || body.wappId),
      sourceWingmanUrl: body.source_wingman_url === undefined && body.sourceWingmanUrl === undefined ? existing.source_wingman_url : normalizeOptionalText(body.source_wingman_url || body.sourceWingmanUrl),
      sortOrder,
      status: status as 'active' | 'archived',
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'personal_wapp.update',
      resourceType: 'personal_wapp',
      resourceId: wapp.id,
      metadata: { owner_actor_id: wapp.owner_actor_id, title, updated_by_actor_id: context.actor.id },
    }, sql);
    const outbox = await createFlightDeckPgPersonalWappOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: wapp.scope_id,
      channelId: wapp.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.personal_wapp.updated',
      entityId: wapp.id,
      operation: 'updated',
      entityRowVersion: wapp.row_version,
      payload: { personal_wapp_id: wapp.id, owner_actor_id: wapp.owner_actor_id, updated_by_actor_id: context.actor.id },
    }, sql);
    return { wapp, auditId, outbox };
  });

  return c.json({
    identity,
    personal_wapp: serializeFlightDeckPgPersonalWapp(payload.wapp),
    audit: { event_id: payload.auditId, operation: 'personal_wapp.update', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/personal-wapps/:personalWappId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const existing = await resolveFlightDeckPgPersonalWapp(context.workspace.id, c.req.param('personalWappId'));
  if (!existing) return jsonError(c, 404, 'personal_wapp_not_found', 'Flight Deck PG personal WApp not found', identity);
  let canWrite = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId: existing.owner_actor_id,
    access: 'write',
  });
  if (!canWrite) {
    try {
      await evaluateWappManagement({ workspaceId: context.workspace.id, actorId: context.actor.id, ownerActorId: existing.owner_actor_id, request: { wapp_installation_id: existing.wapp_id || '', app_id: existing.app_id || '', scope_id: existing.scope_id || '', channel_id: existing.channel_id || '', registered_open_origins: [new URL(existing.launch_url).origin] } });
      canWrite = true;
    } catch (error) { if (!(error instanceof WappManagementError)) throw error; }
  }
  if (!canWrite) return personalWappPermissionDenied(c, identity, 'personal_wapp.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const wapp = await archiveFlightDeckPgPersonalWapp({
      workspaceId: context.workspace.id,
      ownerActorId: existing.owner_actor_id,
      wappId: existing.id,
      actorId: context.actor.id,
    }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'personal_wapp.archive',
      resourceType: 'personal_wapp',
      resourceId: existing.id,
      metadata: { owner_actor_id: existing.owner_actor_id, updated_by_actor_id: context.actor.id },
    }, sql);
    const outbox = await createFlightDeckPgPersonalWappOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: existing.scope_id,
      channelId: existing.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.personal_wapp.deleted',
      entityId: existing.id,
      operation: 'deleted',
      entityRowVersion: wapp?.row_version ?? existing.row_version + 1,
      payload: { personal_wapp_id: existing.id, owner_actor_id: existing.owner_actor_id, updated_by_actor_id: context.actor.id },
    }, sql);
    return { wapp, auditId, outbox };
  });

  return c.json({
    identity,
    deleted: Boolean(payload.wapp),
    personal_wapp: payload.wapp ? serializeFlightDeckPgPersonalWapp(payload.wapp) : null,
    audit: { event_id: payload.auditId, operation: 'personal_wapp.archive', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/personal-wapps/reorder', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const orderedIds = Array.isArray(body.ordered_ids)
    ? body.ordered_ids.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) {
    return validationError(c, identity, [{ path: 'ordered_ids', code: 'invalid', message: 'ordered_ids must contain unique personal WApp ids' }]);
  }
  const ownerActorId = await resolveDailyScopeOwnerActor(context, body);
  if (!ownerActorId) return jsonError(c, 404, 'personal_wapp_owner_not_found', 'Personal WApp owner is not a workspace member', identity);
  const canWrite = await actorCanAccessFlightDeckPgDailyScope({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    ownerActorId,
    access: 'write',
  });
  if (!canWrite) return personalWappPermissionDenied(c, identity, 'personal_wapp.write');

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const wapps = await reorderFlightDeckPgPersonalWapps({
        workspaceId: context.workspace.id,
        ownerActorId,
        orderedIds,
        actorId: context.actor.id,
      }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'personal_wapp.reorder',
        resourceType: 'personal_wapp',
        resourceId: ownerActorId,
        metadata: { owner_actor_id: ownerActorId, ordered_ids: orderedIds, updated_by_actor_id: context.actor.id },
      }, sql);
      const outbox = await createFlightDeckPgPersonalWappOutboxEvent({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.personal_wapp.reordered',
        entityId: ownerActorId,
        operation: 'updated',
        entityRowVersion: null,
        payload: { owner_actor_id: ownerActorId, ordered_ids: orderedIds, updated_by_actor_id: context.actor.id },
      }, sql);
      return { wapps, auditId, outbox };
    });
    return c.json({
      identity,
      personal_wapps: payload.wapps.map(serializeFlightDeckPgPersonalWapp),
      audit: { event_id: payload.auditId, operation: 'personal_wapp.reorder', actor_npub: auth.userNpub },
      outbox: payload.outbox,
    });
  } catch (error) {
    return validationError(c, identity, [{ path: 'ordered_ids', code: 'invalid', message: error instanceof Error ? error.message : 'ordered_ids are invalid' }]);
  }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/threads/:threadId/workroom-context', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');
  const threadId = c.req.param('threadId');
  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.read',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  const thread = await resolveFlightDeckPgThread(context.workspace.id, threadId);
  if (!thread || thread.channel_id !== channelId) return c.json({ identity, isWorkroom: false });
  const workroom = await resolveFlightDeckPgWorkroomByThread({ workspaceId: context.workspace.id, channelId, threadId });
  if (!workroom) return c.json({ identity, isWorkroom: false });

  const participantNpub = c.req.query('participant_npub') || c.req.query('actor_npub') || auth.userNpub;
  const limit = parseLimit(c);
  const [participants, events, links, approvals] = await Promise.all([
    listFlightDeckPgWorkroomParticipants({ workspaceId: context.workspace.id, workroomId: workroom.id }),
    listFlightDeckPgWorkroomEvents({ workspaceId: context.workspace.id, workroomId: workroom.id, limit }),
    listFlightDeckPgWorkroomLinks({ workspaceId: context.workspace.id, workroomId: workroom.id, limit }),
    listFlightDeckPgTypedApprovals({ workspaceId: context.workspace.id, targetType: 'workroom', targetId: workroom.id, status: null, limit }),
  ]);
  const participant = participants.find((item) => item.actor_npub === participantNpub) ?? null;
  const repo = objectValue(workroom.repo);
  const branches = objectValue(workroom.branches);
  return c.json({
    identity,
    isWorkroom: true,
    workroom: {
      id: workroom.id,
      workspaceId: workroom.workspace_id,
      scopeId: workroom.scope_id,
      channelId: workroom.channel_id,
      threadId: workroom.thread_id ?? threadId,
      name: workroom.title,
      goal: workroom.goal,
      state: typedWorkroomState(workroom.status),
      repo: {
        provider: repo.provider ?? null,
        owner: repo.owner ?? null,
        name: repo.name ?? null,
        url: repo.url ?? null,
        integrationBranch: branches.integration ?? null,
        productionBranch: branches.production ?? null,
      },
    },
    participant: participant ? typedParticipantMetadata(participant) : null,
    appTargets: typedAppTargets(workroom.app_targets, branches),
    recentEvents: events.map(serializeFlightDeckPgWorkroomEvent),
    recentLinks: links.map(serializeFlightDeckPgWorkroomLink),
    openApprovals: approvals.filter((approval) => approval.status === 'requested' || approval.status === 'in_review').map(serializeFlightDeckPgTypedApproval),
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workrooms/search', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const workrooms = await listVisibleFlightDeckPgWorkrooms({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    limit: parseLimit(c),
    scopeId: c.req.query('scope_id') || null,
    channelId: c.req.query('channel_id') || null,
    query: c.req.query('q') || c.req.query('query') || null,
  });
  return c.json({ identity, workrooms: workrooms.map(serializeFlightDeckPgWorkroom), next_cursor: null });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workrooms', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const status = c.req.query('status') as FlightDeckPgWorkroomStatus | undefined;
  if (status && !workroomStatuses.has(status)) {
    return validationError(c, identity, [{ path: 'status', code: 'invalid', message: 'status is not a valid workroom status' }]);
  }

  const workrooms = await listVisibleFlightDeckPgWorkrooms({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    limit: parseLimit(c),
    scopeId: c.req.query('scope_id') || null,
    channelId: c.req.query('channel_id') || null,
    status: status ?? null,
  });
  return c.json({ identity, workrooms: workrooms.map(serializeFlightDeckPgWorkroom), next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const title = String(body.title || '').trim();
  const goal = String(body.goal || '').trim();
  const channelId = String(body.channel_id || '').trim();
  const repo = optionalObject(body.repo);
  const branches = optionalObject(body.branches);
  const appTargets = optionalObject(body.app_targets);
  const approvalPolicy = optionalObject(body.approval_policy);
  const archivePolicy = optionalObject(body.archive_policy);
  const metadata = optionalObject(body.metadata);
  const rawParticipants = Array.isArray(body.participants) ? body.participants : [];
  const fields: { path: string; code: string; message: string }[] = [];
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (!goal) fields.push({ path: 'goal', code: 'required', message: 'goal must be a non-empty string' });
  if (!channelId) fields.push({ path: 'channel_id', code: 'required', message: 'channel_id is required' });
  if (repo === null) fields.push({ path: 'repo', code: 'invalid', message: 'repo must be an object when provided' });
  if (branches === null) fields.push({ path: 'branches', code: 'invalid', message: 'branches must be an object when provided' });
  if (appTargets === null) fields.push({ path: 'app_targets', code: 'invalid', message: 'app_targets must be an object when provided' });
  if (approvalPolicy === null) fields.push({ path: 'approval_policy', code: 'invalid', message: 'approval_policy must be an object when provided' });
  if (archivePolicy === null) fields.push({ path: 'archive_policy', code: 'invalid', message: 'archive_policy must be an object when provided' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (body.participants !== undefined && !Array.isArray(body.participants)) fields.push({ path: 'participants', code: 'invalid', message: 'participants must be an array when provided' });
  const participants = rawParticipants.map((item, index) => {
    const participant = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null;
    const actorNpub = String(participant?.actor_npub || participant?.npub || '').trim();
    const kind = String(participant?.kind || 'human').trim() as FlightDeckPgWorkroomParticipantKind;
    const role = String(participant?.role || 'contributor').trim() as FlightDeckPgWorkroomParticipantRole;
    const status = String(participant?.status || 'invited').trim() as FlightDeckPgWorkroomParticipantStatus;
    const accessStatus = participant?.access_status === undefined ? undefined : String(participant.access_status).trim() as FlightDeckPgWorkroomAccessStatus;
    const participantMetadata = optionalObject(participant?.metadata);
    if (!participant) fields.push({ path: `participants.${index}`, code: 'invalid', message: 'participant must be an object' });
    if (!actorNpub) fields.push({ path: `participants.${index}.actor_npub`, code: 'required', message: 'actor_npub is required' });
    if (!workroomParticipantKinds.has(kind)) fields.push({ path: `participants.${index}.kind`, code: 'invalid', message: 'kind is not valid' });
    if (!workroomParticipantRoles.has(role)) fields.push({ path: `participants.${index}.role`, code: 'invalid', message: 'role is not valid' });
    if (!workroomParticipantStatuses.has(status)) fields.push({ path: `participants.${index}.status`, code: 'invalid', message: 'status is not valid' });
    if (accessStatus && !workroomAccessStatuses.has(accessStatus)) fields.push({ path: `participants.${index}.access_status`, code: 'invalid', message: 'access_status is not valid' });
    if (participantMetadata === null) fields.push({ path: `participants.${index}.metadata`, code: 'invalid', message: 'metadata must be an object when provided' });
    return { actorNpub, kind, role, label: typeof participant?.label === 'string' ? participant.label : null, status, accessStatus, metadata: participantMetadata ?? {} };
  });
  if (fields.length) return validationError(c, identity, fields);

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);
  if (body.scope_id && String(body.scope_id) !== channel.scope_id) {
    return validationError(c, identity, [{ path: 'scope_id', code: 'mismatch', message: 'scope_id does not match channel scope' }]);
  }
  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'channel.write',
    resource: { type: 'channel', channelId: channel.id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const workroom = await createFlightDeckPgWorkroom({
      workspaceId: context.workspace.id,
      channel,
      title,
      goal,
      integrationAutopilotNpub: typeof body.integration_autopilot_npub === 'string' ? body.integration_autopilot_npub.trim() || null : null,
      repo: repo ?? undefined,
      branches: branches ?? undefined,
      appTargets: appTargets ?? undefined,
      approvalPolicy: approvalPolicy ?? undefined,
      archivePolicy: archivePolicy ?? undefined,
      metadata: metadata ?? undefined,
      actorId: context.actor.id,
    }, sql);
    const event = await createFlightDeckPgWorkroomEvent({
      workspaceId: context.workspace.id,
      workroom,
      event: { eventType: 'created', actorNpub: auth.userNpub, actorId: context.actor.id, title: 'Workroom created' },
    }, sql);
    const createdParticipants = [];
    const failedParticipants = [];
    for (const participant of participants) {
      const created = await createFlightDeckPgWorkroomParticipant({ workspaceId: context.workspace.id, workroomId: workroom.id, participant }, sql);
      createdParticipants.push(created);
      if (created.access_status === 'failed') {
        failedParticipants.push(created);
        await createFlightDeckPgWorkroomEvent({
          workspaceId: context.workspace.id,
          workroom,
          event: {
            eventType: 'access_grant_failed',
            actorNpub: auth.userNpub,
            actorId: context.actor.id,
            targetType: 'participant',
            targetRef: created.actor_npub,
            title: 'Participant access failed',
            payload: { actor_npub: created.actor_npub, access_issue: created.access_issue },
          },
        }, sql);
      }
    }
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'workroom.create',
      resourceType: 'workroom',
      resourceId: workroom.id,
      metadata: { channel_id: channel.id, scope_id: channel.scope_id, failed_participants: failedParticipants.length },
    }, sql);
    const outbox = await createFlightDeckPgWorkroomOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: workroom.scope_id,
      channelId: workroom.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.workroom.created',
      entityType: 'workroom',
      entityId: workroom.id,
      operation: 'created',
      entityRowVersion: workroom.row_version,
      payload: { workroom_id: workroom.id },
    }, sql);
    return { workroom, event, participants: createdParticipants, auditId, outbox };
  });

  return c.json({
    identity,
    workroom: serializeFlightDeckPgWorkroom(payload.workroom),
    participants: payload.participants.map(serializeFlightDeckPgWorkroomParticipant),
    event: serializeFlightDeckPgWorkroomEvent(payload.event),
    audit: { event_id: payload.auditId, operation: 'workroom.create', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workrooms/:workroomId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  const [participants, events, links] = await Promise.all([
    listFlightDeckPgWorkroomParticipants({ workspaceId: context.workspace.id, workroomId: workroom.id }),
    listFlightDeckPgWorkroomEvents({ workspaceId: context.workspace.id, workroomId: workroom.id, limit: parseLimit(c) }),
    listFlightDeckPgWorkroomLinks({ workspaceId: context.workspace.id, workroomId: workroom.id, limit: parseLimit(c) }),
  ]);
  return c.json({
    identity,
    workroom: serializeFlightDeckPgWorkroom(workroom),
    participants: participants.map(serializeFlightDeckPgWorkroomParticipant),
    events: events.map(serializeFlightDeckPgWorkroomEvent),
    links: links.map(serializeFlightDeckPgWorkroomLink),
  });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/workrooms/:workroomId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const existing = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!existing) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const rowVersion = optionalRowVersion(body);
  const status = body.status === undefined ? undefined : String(body.status).trim() as FlightDeckPgWorkroomStatus;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (body.title !== undefined && !String(body.title).trim()) fields.push({ path: 'title', code: 'invalid', message: 'title must be non-empty when provided' });
  if (body.goal !== undefined && !String(body.goal).trim()) fields.push({ path: 'goal', code: 'invalid', message: 'goal must be non-empty when provided' });
  if (status !== undefined && !workroomStatuses.has(status)) fields.push({ path: 'status', code: 'invalid', message: 'status is not valid' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.write', resource: { type: 'channel', channelId: existing.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  const updated = await updateFlightDeckPgWorkroom({
    workspaceId: context.workspace.id,
    workroomId: existing.id,
    actorId: context.actor.id,
    rowVersion,
    patch: {
      title: body.title === undefined ? undefined : String(body.title).trim(),
      goal: body.goal === undefined ? undefined : String(body.goal).trim(),
      status,
      integrationAutopilotNpub: body.integration_autopilot_npub === undefined ? undefined : String(body.integration_autopilot_npub || '').trim() || null,
      repo: optionalObject(body.repo) ?? undefined,
      branches: optionalObject(body.branches) ?? undefined,
      appTargets: optionalObject(body.app_targets) ?? undefined,
      approvalPolicy: optionalObject(body.approval_policy) ?? undefined,
      archivePolicy: optionalObject(body.archive_policy) ?? undefined,
      metadata: metadata ?? undefined,
    },
  });
  if (!updated) return jsonError(c, 409, 'stale_row_version', 'Workroom row_version is stale', identity);
  return c.json({ identity, workroom: serializeFlightDeckPgWorkroom(updated) });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms/:workroomId/start', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const existing = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!existing) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c) ?? {};
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.write', resource: { type: 'channel', channelId: existing.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  const rowVersion = optionalRowVersion(body);
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    let workroom = await updateFlightDeckPgWorkroom({ workspaceId: context.workspace.id, workroomId: existing.id, actorId: context.actor.id, rowVersion, patch: { status: 'active' } }, sql);
    if (!workroom) return null;
    const event = await createFlightDeckPgWorkroomEvent({ workspaceId: context.workspace.id, workroom, event: { eventType: 'started', actorNpub: auth.userNpub, actorId: context.actor.id, title: 'Workroom started' } }, sql);
    const channel = await resolveFlightDeckPgChannel(context.workspace.id, workroom.channel_id, sql);
    const link = `/api/v4/flightdeck-pg/workspaces/${context.workspace.id}/workrooms/${workroom.id}`;
    const announcementBody = `Workroom Started: ${workroom.title}, by ${auth.userNpub}.\nGoal: ${workroom.goal}`;
    const announcementMetadata = {
      kind: 'workroom_announcement',
      workroom_id: workroom.id,
      workroom_title: workroom.title,
      workroom_goal: workroom.goal,
      workroom_status: 'started',
      workroom_link: link,
      started_by_npub: auth.userNpub,
    };
    const thread = channel ? await createFlightDeckPgThread({
      workspaceId: context.workspace.id,
      channel,
      title: `Workroom: ${workroom.title}`.slice(0, 120),
      latest: announcementBody,
      metadata: { kind: 'workroom_thread', workroom_id: workroom.id },
      actorId: context.actor.id,
    }, sql) : null;
    const message = channel ? await createFlightDeckPgMessage({
      workspaceId: context.workspace.id,
      channel,
      body: announcementBody,
      threadId: thread?.id ?? null,
      metadata: { ...announcementMetadata, workroom_thread_id: thread?.id ?? null },
      actorId: context.actor.id,
    }, sql) : null;
    const announcementThread = thread && message ? await attachFlightDeckPgThreadSourceMessage({
      workspaceId: context.workspace.id,
      threadId: thread.id,
      sourceMessageId: message.id,
      latest: message.body,
      actorId: context.actor.id,
    }, sql) : thread;
    if (message) {
      const previousMetadata = workroom.metadata && typeof workroom.metadata === 'object' && !Array.isArray(workroom.metadata)
        ? workroom.metadata as Record<string, unknown>
        : {};
      workroom = await updateFlightDeckPgWorkroom({
        workspaceId: context.workspace.id,
        workroomId: workroom.id,
        actorId: context.actor.id,
        rowVersion: workroom.row_version,
        patch: {
          threadId: announcementThread?.id ?? thread?.id ?? null,
          metadata: {
            ...previousMetadata,
            announcement_message_id: message.id,
            announcement_thread_id: announcementThread?.id ?? thread?.id ?? null,
            announcement_channel_id: workroom.channel_id,
            announcement_link: link,
          },
        },
      }, sql) ?? workroom;
    }
    const chatOutbox = message ? await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: workroom.scope_id,
      channelId: workroom.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.message.created',
      entityType: 'message',
      entityId: message.id,
      operation: 'created',
      entityRowVersion: message.row_version,
      payload: { message_id: message.id, thread_id: announcementThread?.id ?? thread?.id ?? null, workroom_id: workroom.id },
    }, sql) : null;
    const threadOutbox = announcementThread ? await createFlightDeckPgChatOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: announcementThread.scope_id,
      channelId: announcementThread.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.thread.created',
      entityType: 'thread',
      entityId: announcementThread.id,
      operation: 'created',
      entityRowVersion: announcementThread.row_version,
      payload: { thread_id: announcementThread.id, source_message_id: announcementThread.source_message_id, workroom_id: workroom.id },
    }, sql) : null;
    const outbox = await createFlightDeckPgWorkroomOutboxEvent({ workspaceId: context.workspace.id, scopeId: workroom.scope_id, channelId: workroom.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.workroom.started', entityType: 'workroom', entityId: workroom.id, operation: 'started', entityRowVersion: workroom.row_version, payload: { workroom_id: workroom.id, announcement_message_id: message?.id ?? null, announcement_thread_id: announcementThread?.id ?? thread?.id ?? null } }, sql);
    return { workroom, event, message, thread: announcementThread, chatOutbox, threadOutbox, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Workroom row_version is stale', identity);
  return c.json({
    identity,
    workroom: serializeFlightDeckPgWorkroom(payload.workroom),
    event: serializeFlightDeckPgWorkroomEvent(payload.event),
    announcement_message: payload.message ? serializeFlightDeckPgMessage(payload.message) : null,
    announcement_thread: payload.thread ? serializeFlightDeckPgThread(payload.thread) : null,
    outbox: payload.outbox,
    ...(payload.threadOutbox ? { thread_outbox: payload.threadOutbox } : {}),
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms/:workroomId/archive', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const existing = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!existing) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c) ?? {};
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.manage', resource: { type: 'channel', channelId: existing.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.manage');
  const rowVersion = optionalRowVersion(body);
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);
  const workroom = await archiveFlightDeckPgWorkroom({ workspaceId: context.workspace.id, workroomId: existing.id, actorId: context.actor.id, rowVersion });
  if (!workroom) return jsonError(c, 409, 'stale_row_version', 'Workroom row_version is stale', identity);
  await createFlightDeckPgWorkroomEvent({ workspaceId: context.workspace.id, workroom, event: { eventType: 'archived', actorNpub: auth.userNpub, actorId: context.actor.id, title: 'Workroom archived' } });
  return c.json({ identity, workroom: serializeFlightDeckPgWorkroom(workroom) });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workrooms/:workroomId/participants', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  const participants = await listFlightDeckPgWorkroomParticipants({ workspaceId: context.workspace.id, workroomId: workroom.id });
  return c.json({ identity, participants: participants.map(serializeFlightDeckPgWorkroomParticipant) });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms/:workroomId/participants', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const actorNpub = String(body.actor_npub || body.npub || '').trim();
  const kind = String(body.kind || 'human').trim() as FlightDeckPgWorkroomParticipantKind;
  const role = String(body.role || 'contributor').trim() as FlightDeckPgWorkroomParticipantRole;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!actorNpub) fields.push({ path: 'actor_npub', code: 'required', message: 'actor_npub is required' });
  if (!workroomParticipantKinds.has(kind)) fields.push({ path: 'kind', code: 'invalid', message: 'kind is not valid' });
  if (!workroomParticipantRoles.has(role)) fields.push({ path: 'role', code: 'invalid', message: 'role is not valid' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.manage', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.manage');
  const participant = await createFlightDeckPgWorkroomParticipant({ workspaceId: context.workspace.id, workroomId: workroom.id, participant: { actorNpub, kind, role, label: typeof body.label === 'string' ? body.label : null, metadata: metadata ?? {} } });
  return c.json({ identity, participant: serializeFlightDeckPgWorkroomParticipant(participant) }, 201);
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/workrooms/:workroomId/participants/:participantId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const role = body.role === undefined ? undefined : String(body.role).trim() as FlightDeckPgWorkroomParticipantRole;
  const status = body.status === undefined ? undefined : String(body.status).trim() as FlightDeckPgWorkroomParticipantStatus;
  const accessStatus = body.access_status === undefined ? undefined : String(body.access_status).trim() as FlightDeckPgWorkroomAccessStatus;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (role !== undefined && !workroomParticipantRoles.has(role)) fields.push({ path: 'role', code: 'invalid', message: 'role is not valid' });
  if (status !== undefined && !workroomParticipantStatuses.has(status)) fields.push({ path: 'status', code: 'invalid', message: 'status is not valid' });
  if (accessStatus !== undefined && !workroomAccessStatuses.has(accessStatus)) fields.push({ path: 'access_status', code: 'invalid', message: 'access_status is not valid' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.manage', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.manage');
  const sql = getDb();
  const [participant] = await sql<any[]>`
    UPDATE flightdeck_pg_workroom_participants
    SET
      role = COALESCE(${role ?? null}, role),
      status = COALESCE(${status ?? null}, status),
      access_status = COALESCE(${accessStatus ?? null}, access_status),
      access_issue = CASE WHEN ${body.access_issue !== undefined} THEN ${typeof body.access_issue === 'string' ? body.access_issue : null} ELSE access_issue END,
      metadata = COALESCE(${metadata === undefined ? null : sql.json(asDbJson(metadata ?? {}))}, metadata),
      updated_at = NOW()
    WHERE workspace_id = ${context.workspace.id}
      AND workroom_id = ${workroom.id}
      AND id = ${c.req.param('participantId')}
    RETURNING *
  `;
  if (!participant) return jsonError(c, 404, 'participant_not_found', 'Flight Deck PG workroom participant not found', identity);
  return c.json({ identity, participant: serializeFlightDeckPgWorkroomParticipant(participant) });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workrooms/:workroomId/events', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  const events = await listFlightDeckPgWorkroomEvents({ workspaceId: context.workspace.id, workroomId: workroom.id, limit: parseLimit(c) });
  return c.json({ identity, events: events.map(serializeFlightDeckPgWorkroomEvent), next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms/:workroomId/events', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const eventType = String(body.event_type || 'note').trim() as FlightDeckPgWorkroomEventType;
  const visibility = String(body.visibility || 'room').trim() as FlightDeckPgWorkroomEventVisibility;
  const payloadObject = optionalObject(body.payload);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!workroomEventTypes.has(eventType)) fields.push({ path: 'event_type', code: 'invalid', message: 'event_type is not valid' });
  if (!workroomEventVisibilities.has(visibility)) fields.push({ path: 'visibility', code: 'invalid', message: 'visibility is not valid' });
  if (payloadObject === null) fields.push({ path: 'payload', code: 'invalid', message: 'payload must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.write', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  const event = await createFlightDeckPgWorkroomEvent({ workspaceId: context.workspace.id, workroom, event: { eventType, visibility, actorNpub: auth.userNpub, actorId: context.actor.id, targetType: typeof body.target_type === 'string' ? body.target_type : null, targetRef: typeof body.target_ref === 'string' ? body.target_ref : null, title: typeof body.title === 'string' ? body.title : null, body: typeof body.body === 'string' ? body.body : null, payload: payloadObject ?? {} } });
  return c.json({ identity, event: serializeFlightDeckPgWorkroomEvent(event) }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workrooms/:workroomId/links', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  const links = await listFlightDeckPgWorkroomLinks({ workspaceId: context.workspace.id, workroomId: workroom.id, limit: parseLimit(c) });
  return c.json({ identity, links: links.map(serializeFlightDeckPgWorkroomLink), next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms/:workroomId/links', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const linkType = String(body.link_type || '').trim() as FlightDeckPgWorkroomLinkType;
  const targetType = String(body.target_type || '').trim();
  const targetId = typeof body.target_id === 'string' && body.target_id.trim() ? body.target_id.trim() : null;
  const externalUrl = typeof body.external_url === 'string' && body.external_url.trim() ? body.external_url.trim() : null;
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!workroomLinkTypes.has(linkType)) fields.push({ path: 'link_type', code: 'invalid', message: 'link_type is not valid' });
  if (!targetType) fields.push({ path: 'target_type', code: 'required', message: 'target_type is required' });
  if (!targetId && !externalUrl) fields.push({ path: 'target_id', code: 'required', message: 'target_id or external_url is required' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.write', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  const link = await createFlightDeckPgWorkroomLink({ workspaceId: context.workspace.id, workroom, actorId: context.actor.id, link: { linkType, targetType, targetId, externalUrl, label: typeof body.label === 'string' ? body.label : null, status: typeof body.status === 'string' ? body.status : null, metadata: metadata ?? {} } });
  return c.json({ identity, link: serializeFlightDeckPgWorkroomLink(link) }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/autopilot-connections', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  const { context, identity } = result;
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.read', resource: { type: 'workspace' } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');
  const connections = await listAutopilotConnections(context.workspace.id, c.req.query('include_archived') === 'true');
  return c.json({ identity, autopilot_connections: connections.map(serializeAutopilotConnection), next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/autopilot-connections', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  const { context, identity } = result; const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.manage', resource: { type: 'workspace' } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.manage');
  const capabilities = stringArray(body.capabilities); const metadata = optionalObject(body.metadata) ?? {};
  const fipsEndpoint = connectionFipsEndpoint(body.fips_endpoint);
  const fipsTransportNpub = body.fips_transport_npub === undefined ? null : (validNpub(body.fips_transport_npub) ? String(body.fips_transport_npub).trim() : null);
  const httpsEndpoint = body.https_endpoint == null ? null : publicEndpoint(body.https_endpoint, ['https:']);
  const fields = [] as { path: string; code: string; message: string }[];
  for (const [path, value] of [['installation_id', body.installation_id], ['display_name', body.display_name], ['api_version', body.api_version ?? '1']] as const) if (typeof value !== 'string' || !value.trim()) fields.push({ path, code: 'required', message: `${path} is required` });
  if (!fipsEndpoint) fields.push({ path: 'fips_endpoint', code: 'invalid', message: 'fips_endpoint must be an exact http://<npub>.fips:<port> origin or a legacy public fips:// or https:// URL without credentials' });
  if (body.fips_transport_npub !== undefined && !fipsTransportNpub) fields.push({ path: 'fips_transport_npub', code: 'invalid', message: 'fips_transport_npub must be a valid npub' });
  if (fipsEndpoint?.transportNpub && !fipsTransportNpub) fields.push({ path: 'fips_transport_npub', code: 'required', message: 'fips_transport_npub is required for an HTTP FIPS origin' });
  if (fipsEndpoint?.transportNpub && fipsTransportNpub && fipsEndpoint.transportNpub !== fipsTransportNpub) fields.push({ path: 'fips_endpoint', code: 'identity_mismatch', message: 'fips_endpoint host must match fips_transport_npub' });
  if (body.https_endpoint != null && !httpsEndpoint) fields.push({ path: 'https_endpoint', code: 'invalid', message: 'https_endpoint must be an https:// URL without credentials' });
  if (!capabilities) fields.push({ path: 'capabilities', code: 'invalid', message: 'capabilities must be an array of non-empty strings' });
  if (optionalObject(body.metadata) === null || containsForbiddenConnectionMaterial(body)) fields.push({ path: 'body', code: 'secret_material_forbidden', message: 'connection records must not contain credentials or reusable secrets' });
  if (fields.length) return validationError(c, identity, fields);
  const payload = await getDb().begin(async (tx) => { const sql = tx as any;
    const created = await createAutopilotConnection({ workspaceId: context.workspace.id, installationId: String(body.installation_id), displayName: String(body.display_name).trim(), fipsEndpoint: fipsEndpoint!.endpoint, fipsTransportNpub, httpsEndpoint, apiVersion: String(body.api_version ?? '1').trim(), capabilities: capabilities!, metadata, actorId: context.actor.id }, sql);
    const outbox = created.created ? await createAutopilotRecordOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, entityType: 'autopilot_connection', entityId: created.row.id, operation: 'created', rowVersion: created.row.row_version, payload: { autopilot_connection: serializeAutopilotConnection(created.row), actor_npub: auth.userNpub } }, sql) : null;
    return { ...created, outbox };
  });
  return c.json({ identity, autopilot_connection: serializeAutopilotConnection(payload.row), normalized_duplicate: !payload.created, outbox: payload.outbox }, payload.created ? 201 : 200);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/autopilot-connections/:connectionId', async (c) => {
  const auth=await requireNip98AuthResolved(c); if(auth instanceof Response)return auth; const result=await requireFlightDeckPgContext(c,auth.userNpub); if('response'in result)return result.response; const {context,identity}=result;
  const decision=await authorizeFlightDeckPgOperation({actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,workspaceId:context.workspace.id,permission:'workspace.read',resource:{type:'workspace'}}); if(!decision.allowed)return authorizationError(c,decision,identity,'workspace.read');
  const row=await resolveAutopilotConnection(context.workspace.id,c.req.param('connectionId')); if(!row)return jsonError(c,404,'autopilot_connection_not_found','Connection not found',identity); return c.json({identity,autopilot_connection:serializeAutopilotConnection(row)});
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/autopilot-connections/:connectionId', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response;
  const { context, identity } = result; const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.manage', resource: { type: 'workspace' } }); if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.manage');
  const patch: any = {};
  if (body.display_name !== undefined) patch.displayName = String(body.display_name).trim();
  const existing = await resolveAutopilotConnection(context.workspace.id, c.req.param('connectionId'));
  const parsedFipsEndpoint = body.fips_endpoint === undefined ? undefined : connectionFipsEndpoint(body.fips_endpoint);
  if (body.fips_endpoint !== undefined) patch.fipsEndpoint = parsedFipsEndpoint?.endpoint ?? null;
  if (body.fips_transport_npub !== undefined) patch.fipsTransportNpub = validNpub(body.fips_transport_npub) ? String(body.fips_transport_npub).trim() : null;
  if (body.https_endpoint !== undefined) patch.httpsEndpoint = body.https_endpoint === null ? null : publicEndpoint(body.https_endpoint, ['https:']);
  if (body.api_version !== undefined) patch.apiVersion = String(body.api_version).trim();
  if (body.capabilities !== undefined) patch.capabilities = stringArray(body.capabilities);
  if (body.metadata !== undefined) patch.metadata = optionalObject(body.metadata);
  const resultingEndpoint = parsedFipsEndpoint === undefined ? connectionFipsEndpoint(existing?.fips_endpoint) : parsedFipsEndpoint;
  const resultingTransportNpub = patch.fipsTransportNpub === undefined ? existing?.fips_transport_npub ?? null : patch.fipsTransportNpub;
  const invalidPatch = containsForbiddenConnectionMaterial(body)
    || (body.display_name !== undefined && !patch.displayName)
    || (body.fips_endpoint !== undefined && !parsedFipsEndpoint)
    || (body.fips_transport_npub !== undefined && !patch.fipsTransportNpub)
    || (body.https_endpoint !== undefined && body.https_endpoint !== null && !patch.httpsEndpoint)
    || (body.api_version !== undefined && !patch.apiVersion)
    || (body.capabilities !== undefined && !patch.capabilities)
    || (body.metadata !== undefined && !patch.metadata);
  if (invalidPatch) return validationError(c, identity, [{ path: 'body', code: 'invalid', message: 'patch contains invalid public metadata, endpoint, identity, or secret material' }]);
  if (resultingEndpoint?.transportNpub && resultingEndpoint.transportNpub !== resultingTransportNpub) return validationError(c, identity, [{ path: 'fips_endpoint', code: 'identity_mismatch', message: 'fips_endpoint host must match fips_transport_npub' }]);
  const rowVersion = optionalRowVersion(body); if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be positive' }]);
  const payload = await getDb().begin(async (tx) => { const sql = tx as any; const row = await updateAutopilotConnection({ workspaceId: context.workspace.id, id: c.req.param('connectionId'), actorId: context.actor.id, rowVersion, patch }, sql); if (!row) return null; const outbox = await createAutopilotRecordOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, entityType: 'autopilot_connection', entityId: row.id, operation: 'updated', rowVersion: row.row_version, payload: { autopilot_connection: serializeAutopilotConnection(row), actor_npub: auth.userNpub } }, sql); return { row, outbox }; });
  if (!payload) return jsonError(c, 409, 'autopilot_connection_not_updated', 'Connection is missing, archived, or stale', identity);
  return c.json({ identity, autopilot_connection: serializeAutopilotConnection(payload.row), outbox: payload.outbox });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/autopilot-connections/:connectionId', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth; const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response; const { context, identity } = result;
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.manage', resource: { type: 'workspace' } }); if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.manage');
  if ((await listWorkspaceAgents(context.workspace.id, c.req.param('connectionId'))).length) return jsonError(c, 409, 'connection_has_active_agents', 'Archive installed agents before archiving their connection', identity);
  const payload = await getDb().begin(async (tx) => { const sql = tx as any; const row = await archiveAutopilotConnection({ workspaceId: context.workspace.id, id: c.req.param('connectionId'), actorId: context.actor.id }, sql); if (!row) return null; const outbox = await createAutopilotRecordOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, entityType: 'autopilot_connection', entityId: row.id, operation: 'archived', rowVersion: row.row_version, payload: { tombstone: { id: row.id }, actor_npub: auth.userNpub } }, sql); return { row, outbox }; });
  if (!payload) return jsonError(c, 404, 'autopilot_connection_not_found', 'Active connection not found', identity); return c.json({ identity, autopilot_connection: serializeAutopilotConnection(payload.row), outbox: payload.outbox });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workspace-agents', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth; const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response; const { context, identity } = result;
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.read', resource: { type: 'workspace' } }); if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.read');
  const rows = await listWorkspaceAgents(context.workspace.id, c.req.query('connection_id'), c.req.query('include_archived') === 'true'); return c.json({ identity, workspace_agents: rows.map(serializeWorkspaceAgent), next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workspace-agents', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth; const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response; const { context, identity } = result; const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]); const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.manage', resource: { type: 'workspace' } }); if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.manage');
  const connectionId = String(body.connection_id ?? ''); const connection = isUuid(connectionId) ? await resolveAutopilotConnection(context.workspace.id, connectionId) : null; const capabilities = stringArray(body.capabilities ?? []); const metadata = optionalObject(body.metadata) ?? {}; const sortOrder = body.sort_order === undefined ? 0 : Number(body.sort_order);
  const fields = [] as { path: string; code: string; message: string }[]; if (!connection || connection.archived_at) fields.push({ path: 'connection_id', code: 'invalid_reference', message: 'connection_id must reference an active workspace connection' }); for (const [path, value] of [['agent_id', body.agent_id], ['agent_npub', body.agent_npub], ['display_name', body.display_name]] as const) if (typeof value !== 'string' || !value.trim()) fields.push({ path, code: 'required', message: `${path} is required` }); if (typeof body.agent_npub === 'string' && body.agent_npub.trim() && !validNpub(body.agent_npub)) fields.push({ path: 'agent_npub', code: 'invalid', message: 'agent_npub must be a valid npub' }); if (!Number.isInteger(sortOrder)) fields.push({ path: 'sort_order', code: 'invalid', message: 'sort_order must be an integer' }); if (!capabilities || optionalObject(body.metadata) === null || containsForbiddenConnectionMaterial(body)) fields.push({ path: 'body', code: 'invalid', message: 'agent metadata must be public and contain no credentials' }); if (fields.length) return validationError(c, identity, fields);
  try { const payload = await getDb().begin(async (tx) => { const sql = tx as any; const row = await createWorkspaceAgent({ workspaceId: context.workspace.id, connectionId, agentId: String(body.agent_id), agentNpub: String(body.agent_npub).trim(), displayName: String(body.display_name).trim(), avatarUrl: typeof body.avatar_url === 'string' ? body.avatar_url.trim() : null, capabilities: capabilities!, sortOrder, isVisible: body.is_visible !== false, metadata, actorId: context.actor.id }, sql); const outbox = await createAutopilotRecordOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, entityType: 'workspace_agent', entityId: row.id, operation: 'created', rowVersion: row.row_version, payload: { workspace_agent: serializeWorkspaceAgent(row), actor_npub: auth.userNpub } }, sql); return { row, outbox }; }); return c.json({ identity, workspace_agent: serializeWorkspaceAgent(payload.row), outbox: payload.outbox }, 201); } catch (error: any) { if (error?.code === '23505') return jsonError(c, 409, 'workspace_agent_exists', 'This agent is already installed from this connection', identity); throw error; }
});

flightDeckPgRouter.get('/workspaces/:workspaceId/workspace-agents/:workspaceAgentId', async (c) => {
  const auth=await requireNip98AuthResolved(c); if(auth instanceof Response)return auth; const result=await requireFlightDeckPgContext(c,auth.userNpub); if('response'in result)return result.response; const {context,identity}=result;
  const decision=await authorizeFlightDeckPgOperation({actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,workspaceId:context.workspace.id,permission:'workspace.read',resource:{type:'workspace'}}); if(!decision.allowed)return authorizationError(c,decision,identity,'workspace.read');
  const row=await resolveWorkspaceAgent(context.workspace.id,c.req.param('workspaceAgentId')); if(!row)return jsonError(c,404,'workspace_agent_not_found','Workspace agent not found',identity); return c.json({identity,workspace_agent:serializeWorkspaceAgent(row)});
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/workspace-agents/:workspaceAgentId', async (c) => {
  const auth = await requireNip98AuthResolved(c); if (auth instanceof Response) return auth; const result = await requireFlightDeckPgContext(c, auth.userNpub); if ('response' in result) return result.response; const { context, identity } = result; const body = await readJsonBody(c); if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]); const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.manage', resource: { type: 'workspace' } }); if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.manage');
  const patch: any = {}; if (body.display_name !== undefined) patch.displayName=String(body.display_name).trim(); if (body.avatar_url !== undefined) patch.avatarUrl=body.avatar_url === null ? null : String(body.avatar_url).trim(); if (body.capabilities !== undefined) patch.capabilities=stringArray(body.capabilities); if (body.sort_order !== undefined) patch.sortOrder=Number(body.sort_order); if (body.is_visible !== undefined) patch.isVisible=body.is_visible; if (body.metadata !== undefined) patch.metadata=optionalObject(body.metadata); if (containsForbiddenConnectionMaterial(body) || (patch.capabilities === null) || (patch.metadata === null) || (patch.sortOrder !== undefined && !Number.isInteger(patch.sortOrder)) || (patch.isVisible !== undefined && typeof patch.isVisible !== 'boolean')) return validationError(c, identity, [{ path: 'body', code: 'invalid', message: 'workspace agent patch is invalid' }]); const rowVersion=optionalRowVersion(body);
  const payload = await getDb().begin(async (tx) => { const sql=tx as any; const row=await updateWorkspaceAgent({ workspaceId: context.workspace.id, id:c.req.param('workspaceAgentId'), actorId:context.actor.id, rowVersion, patch },sql); if(!row)return null; const outbox=await createAutopilotRecordOutboxEvent({workspaceId:context.workspace.id,actorId:context.actor.id,entityType:'workspace_agent',entityId:row.id,operation:'updated',rowVersion:row.row_version,payload:{workspace_agent:serializeWorkspaceAgent(row),actor_npub:auth.userNpub}},sql); return {row,outbox}; }); if(!payload)return jsonError(c,409,'workspace_agent_not_updated','Agent is missing, archived, or stale',identity); return c.json({identity,workspace_agent:serializeWorkspaceAgent(payload.row),outbox:payload.outbox});
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/workspace-agents/:workspaceAgentId', async (c) => {
  const auth=await requireNip98AuthResolved(c); if(auth instanceof Response)return auth; const result=await requireFlightDeckPgContext(c,auth.userNpub); if('response'in result)return result.response; const {context,identity}=result; const decision=await authorizeFlightDeckPgOperation({actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,workspaceId:context.workspace.id,permission:'workspace.manage',resource:{type:'workspace'}}); if(!decision.allowed)return authorizationError(c,decision,identity,'workspace.manage');
  const payload=await getDb().begin(async(tx)=>{const sql=tx as any;const row=await archiveWorkspaceAgent({workspaceId:context.workspace.id,id:c.req.param('workspaceAgentId'),actorId:context.actor.id},sql);if(!row)return null;const outbox=await createAutopilotRecordOutboxEvent({workspaceId:context.workspace.id,actorId:context.actor.id,entityType:'workspace_agent',entityId:row.id,operation:'archived',rowVersion:row.row_version,payload:{tombstone:{id:row.id},actor_npub:auth.userNpub}},sql);return{row,outbox};});if(!payload)return jsonError(c,404,'workspace_agent_not_found','Active workspace agent not found',identity);return c.json({identity,workspace_agent:serializeWorkspaceAgent(payload.row),outbox:payload.outbox});
});

flightDeckPgRouter.get('/workspaces/:workspaceId/approvals', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const targetType = c.req.query('target_type') || null;
  const targetId = c.req.query('target_id') || null;
  const action = c.req.query('action') || null;
  const status = c.req.query('status') as FlightDeckPgApprovalStatus | undefined;
  if (status && !typedApprovalStatuses.has(status)) return validationError(c, identity, [{ path: 'status', code: 'invalid', message: 'status is not valid' }]);
  if (targetType === 'workroom' && targetId) {
    const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, targetId);
    if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
    const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: workroom.channel_id } });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  } else {
    const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'workspace.manage', resource: { type: 'workspace' } });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'workspace.manage');
  }
  const approvals = await listFlightDeckPgTypedApprovals({ workspaceId: context.workspace.id, targetType, targetId, action, status: status ?? null, limit: parseLimit(c) });
  return c.json({ identity, approvals: approvals.map(serializeFlightDeckPgTypedApproval), next_cursor: null });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms/:workroomId/approvals', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const action = String(body.action || 'production_merge').trim();
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (action !== 'production_merge') fields.push({ path: 'action', code: 'invalid', message: 'only production_merge approvals are supported for workrooms' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  const approvalMetadata = metadata ?? {};
  if (typeof approvalMetadata.to_branch !== 'string' || !approvalMetadata.to_branch.trim()) fields.push({ path: 'metadata.to_branch', code: 'required', message: 'metadata.to_branch is required' });
  if (typeof approvalMetadata.commit !== 'string' || !approvalMetadata.commit.trim()) fields.push({ path: 'metadata.commit', code: 'required', message: 'metadata.commit is required' });
  if (fields.length) return validationError(c, identity, fields);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.write', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const approval = await createFlightDeckPgTypedApproval({
      workspaceId: context.workspace.id,
      workroom,
      targetType: 'workroom',
      action: 'production_merge',
      title: typeof body.title === 'string' ? body.title : 'Production merge approval',
      summary: typeof body.summary === 'string' ? body.summary : null,
      requestedByActorId: context.actor.id,
      requestedByNpub: auth.userNpub,
      reviewerNpub: typeof body.reviewer_npub === 'string' ? body.reviewer_npub : null,
      metadata: { ...approvalMetadata, requested_by: auth.userNpub },
    }, sql);
    const event = await createFlightDeckPgWorkroomEvent({ workspaceId: context.workspace.id, workroom, event: { eventType: 'approval_requested', actorNpub: auth.userNpub, actorId: context.actor.id, targetType: 'approval', targetRef: approval.id, title: 'Production merge approval requested', payload: { approval_id: approval.id, action: approval.action, metadata: approval.metadata } } }, sql);
    const outbox = await createFlightDeckPgWorkroomOutboxEvent({ workspaceId: context.workspace.id, scopeId: workroom.scope_id, channelId: workroom.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.approval.requested', entityType: 'workroom_event', entityId: event.id, operation: 'created', entityRowVersion: null, payload: { workroom_id: workroom.id, approval_id: approval.id } }, sql);
    return { approval, event, outbox };
  });
  return c.json({ identity, approval: serializeFlightDeckPgTypedApproval(payload.approval), event: serializeFlightDeckPgWorkroomEvent(payload.event), outbox: payload.outbox }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/approvals/:approvalId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const approval = await resolveFlightDeckPgTypedApproval(context.workspace.id, c.req.param('approvalId'));
  if (!approval) return jsonError(c, 404, 'approval_not_found', 'Flight Deck PG approval not found', identity);
  if (approval.target_type === 'workroom') {
    const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, approval.target_id);
    if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
    const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: workroom.channel_id } });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  }
  return c.json({ identity, approval: serializeFlightDeckPgTypedApproval(approval) });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/approvals/:approvalId/decision', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const approval = await resolveFlightDeckPgTypedApproval(context.workspace.id, c.req.param('approvalId'));
  if (!approval) return jsonError(c, 404, 'approval_not_found', 'Flight Deck PG approval not found', identity);
  const workroom = approval.target_type === 'workroom' ? await resolveFlightDeckPgWorkroom(context.workspace.id, approval.target_id) : null;
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const status = String(body.status || '').trim() as FlightDeckPgApprovalStatus;
  const rowVersion = optionalRowVersion(body);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!typedApprovalDecisionStatuses.has(status)) fields.push({ path: 'status', code: 'invalid', message: 'status must be approved, rejected, superseded, or cancelled' });
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (fields.length) return validationError(c, identity, fields);
  const policyApprovers = Array.isArray(workroom.approval_policy?.human_approver_npubs)
    ? workroom.approval_policy.human_approver_npubs.filter((value): value is string => typeof value === 'string')
    : [];
  const participants = await listFlightDeckPgWorkroomParticipants({ workspaceId: context.workspace.id, workroomId: workroom.id });
  const participantApprover = participants.some((participant) => (
    participant.actor_npub === auth.userNpub
    && participant.role === 'human_approver'
    && participant.access_status === 'granted'
    && participant.status !== 'removed'
  ));
  if (status === 'approved' && !policyApprovers.includes(auth.userNpub) && !participantApprover) {
    return jsonError(c, 403, 'approval_approver_required', 'Actor is not an allowed human approver for this workroom', identity);
  }
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.write', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.write');
  const updated = await decideFlightDeckPgTypedApproval({ workspaceId: context.workspace.id, approvalId: approval.id, actorId: context.actor.id, actorNpub: auth.userNpub, status: status as any, decisionNote: typeof body.decision_note === 'string' ? body.decision_note : null, rowVersion });
  if (!updated) return jsonError(c, 409, 'approval_not_decidable', 'Approval is not in a decidable state or row_version is stale', identity);
  const event = await createFlightDeckPgWorkroomEvent({ workspaceId: context.workspace.id, workroom, event: { eventType: 'approval_decided', actorNpub: auth.userNpub, actorId: context.actor.id, targetType: 'approval', targetRef: updated.id, title: `Approval ${updated.status}`, payload: { approval_id: updated.id, status: updated.status } } });
  return c.json({ identity, approval: serializeFlightDeckPgTypedApproval(updated), event: serializeFlightDeckPgWorkroomEvent(event) });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/workrooms/:workroomId/production-merge/check', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const workroom = await resolveFlightDeckPgWorkroom(context.workspace.id, c.req.param('workroomId'));
  if (!workroom) return jsonError(c, 404, 'workroom_not_found', 'Flight Deck PG workroom not found', identity);
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const toBranch = String(body.to_branch || '').trim();
  const commit = String(body.commit || '').trim();
  const repo = typeof body.repo === 'string' ? body.repo.trim() : null;
  const fields: { path: string; code: string; message: string }[] = [];
  if (!toBranch) fields.push({ path: 'to_branch', code: 'required', message: 'to_branch is required' });
  if (!commit) fields.push({ path: 'commit', code: 'required', message: 'commit is required' });
  if (fields.length) return validationError(c, identity, fields);
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission: 'channel.read', resource: { type: 'channel', channelId: workroom.channel_id } });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'channel.read');
  const approved = await hasApprovedFlightDeckPgProductionMergeApproval({ workspaceId: context.workspace.id, workroomId: workroom.id, toBranch, commit, repo });
  if (!approved) return jsonError(c, 409, 'production_merge_approval_required', 'Production merge requires an approved matching workroom approval', identity, { approved: false });
  return c.json({ identity, approved: true });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/search', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const query = String(c.req.query('q') || '').trim();
  const scopeId = String(c.req.query('scope_id') || '').trim() || null;
  const mode = String(c.req.query('mode') || (scopeId ? 'subtree' : 'workspace')).trim();
  const rawLimit = Number(c.req.query('limit') || 5);
  const fields: { path: string; code: string; message: string }[] = [];
  if (query.length < 2) fields.push({ path: 'q', code: 'too_short', message: 'q must contain at least two characters' });
  if (!['subtree', 'outside_subtree', 'workspace'].includes(mode)) fields.push({ path: 'mode', code: 'invalid', message: 'mode must be subtree, outside_subtree, or workspace' });
  if ((mode === 'subtree' || mode === 'outside_subtree') && !scopeId) fields.push({ path: 'scope_id', code: 'required', message: 'scope_id is required for scoped search modes' });
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 5) fields.push({ path: 'limit', code: 'invalid', message: 'limit must be an integer from 1 to 5' });
  if (fields.length) return validationError(c, identity, fields);

  const results = await searchVisibleFlightDeckPgRecords({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    query,
    scopeId,
    mode: mode as 'subtree' | 'outside_subtree' | 'workspace',
    limit: rawLimit,
  });
  return c.json({
    identity,
    query,
    scope_id: scopeId,
    mode,
    results: results.map((item) => ({
      ...item,
      updated_at: item.updated_at instanceof Date ? item.updated_at.toISOString() : item.updated_at,
    })),
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/resource-view-states', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const resourceTypeRaw = c.req.query('resource_type')?.trim() || null;
  if (resourceTypeRaw && !['thread', 'task', 'document', 'file'].includes(resourceTypeRaw)) {
    return validationError(c, identity, [{ path: 'resource_type', code: 'invalid', message: 'resource_type must be thread, task, document, or file' }]);
  }
  const cursor = decodeFlightDeckPgResourceViewStateCursor(c.req.query('cursor'));
  if (!cursor) return validationError(c, identity, [{ path: 'cursor', code: 'invalid', message: 'cursor must be a valid resource view-state cursor' }]);
  const limit = parseLimit(c);
  const payload = await listVisibleFlightDeckPgResourceViewStates({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    groupIds: context.groupIds,
    resourceType: resourceTypeRaw as FlightDeckPgResourceViewStateType | null,
    channelId: c.req.query('channel_id')?.trim() || null,
    after: c.req.query('cursor') ? cursor : null,
    limit: limit + 1,
  });
  const hasMore = payload.states.length > limit;
  const states = payload.states.slice(0, limit);
  return c.json({
    identity,
    states: states.map(serializeFlightDeckPgResourceViewState),
    baseline_created: payload.baselineCreated,
    next_cursor: hasMore && states.length ? encodeFlightDeckPgResourceViewStateCursor(states.at(-1)!) : null,
  });
});

flightDeckPgRouter.put('/workspaces/:workspaceId/resource-view-states/:resourceType/:resourceId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const resourceType = c.req.param('resourceType') as FlightDeckPgResourceViewStateType;
  if (!['thread', 'task', 'document', 'file'].includes(resourceType)) return jsonError(c, 404, 'resource_not_found', 'View-state resource not found', identity);
  const resource = await resolveFlightDeckPgResourceActivity(context.workspace.id, resourceType, c.req.param('resourceId'));
  if (!resource) return jsonError(c, 404, 'resource_not_found', 'View-state resource not found', identity);
  const permission = resourceType === 'thread' ? 'channel.read' : resourceType === 'task' ? 'task.read' : resourceType === 'file' ? 'file.read' : 'doc.read';
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission, resource: { type: 'channel', channelId: resource.channel_id } });
  if (!decision.allowed && !(resourceType === 'file' && (await authorizeFlightDeckPgStorageRead({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'file', channelId: resource.channel_id })).allowed)) return authorizationError(c, decision, identity, permission);
  if (resourceType === 'thread' && context.actor.kind !== 'human' && !(await isFlightDeckPgThreadParticipant({ workspaceId: context.workspace.id, threadId: resource.resource_id, actorId: context.actor.id, actorNpub: auth.userNpub }))) {
    return jsonError(c, 403, 'thread_participation_required', 'Bot must participate in the thread to update its view state', identity);
  }
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const requested = Number(body.viewed_activity_version);
  if (!Number.isSafeInteger(requested) || requested < 0) return validationError(c, identity, [{ path: 'viewed_activity_version', code: 'invalid', message: 'viewed_activity_version must be a non-negative safe integer' }]);
  if (requested > Number(resource.activity_version)) return jsonError(c, 409, 'activity_version_ahead', 'viewed_activity_version cannot exceed the resource activity_version', identity, { activity_version: Number(resource.activity_version) });
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const marked = await markFlightDeckPgResourceViewed({ workspaceId: context.workspace.id, actorId: context.actor.id, resource, viewedActivityVersion: requested }, sql);
    // Same server-owned attention/mention positions as the hydration list, so every surface carries the same fields.
    const projection = await resolveFlightDeckPgViewStateProjection({ workspaceId: context.workspace.id, actorId: context.actor.id, resource }, sql);
    const outbox = marked.changed ? await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: marked.state, activityVersion: Number(resource.activity_version), projection }, sql) : null;
    return { ...marked, projection, outbox };
  });
  return c.json({ identity, state: serializeFlightDeckPgResourceViewState({ ...payload.state, activity_version: resource.activity_version, ...payload.projection }), changed: payload.changed, outbox: payload.outbox });
});

// Actor-private Deck/Home inbox state (dismiss / restore / explicit unread).
// Only the caller's own view-state row is read or written; the actor comes from NIP-98 context.
// Writes are guarded by the inbox_version compare-and-set token.
flightDeckPgRouter.put('/workspaces/:workspaceId/resource-view-states/:resourceType/:resourceId/inbox', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const resourceType = c.req.param('resourceType') as FlightDeckPgResourceViewStateType;
  if (!['thread', 'task', 'document', 'file'].includes(resourceType)) return jsonError(c, 404, 'resource_not_found', 'View-state resource not found', identity);
  const resource = await resolveFlightDeckPgResourceActivity(context.workspace.id, resourceType, c.req.param('resourceId'));
  if (!resource) return jsonError(c, 404, 'resource_not_found', 'View-state resource not found', identity);
  const permission = resourceType === 'thread' ? 'channel.read' : resourceType === 'task' ? 'task.read' : resourceType === 'file' ? 'file.read' : 'doc.read';
  const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission, resource: { type: 'channel', channelId: resource.channel_id } });
  if (!decision.allowed && !(resourceType === 'file' && (await authorizeFlightDeckPgStorageRead({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'file', channelId: resource.channel_id })).allowed)) return authorizationError(c, decision, identity, permission);
  if (resourceType === 'thread' && context.actor.kind !== 'human' && !(await isFlightDeckPgThreadParticipant({ workspaceId: context.workspace.id, threadId: resource.resource_id, actorId: context.actor.id, actorNpub: auth.userNpub }))) {
    return jsonError(c, 403, 'thread_participation_required', 'Bot must participate in the thread to update its inbox state', identity);
  }
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const issues: Array<{ path: string; code: string; message: string }> = [];
  const isVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const expected = body.expected_inbox_version;
  if (!isVersion(expected)) issues.push({ path: 'expected_inbox_version', code: 'invalid', message: 'expected_inbox_version must be a non-negative safe integer' });
  // Omitted and explicit null are different: null restores, omitted leaves the dismissal untouched.
  const hasDismissed = Object.prototype.hasOwnProperty.call(body, 'dismissed_activity_version');
  const dismissed = body.dismissed_activity_version;
  if (hasDismissed && dismissed !== null && !isVersion(dismissed)) issues.push({ path: 'dismissed_activity_version', code: 'invalid', message: 'dismissed_activity_version must be null or a non-negative safe integer' });
  const hasUnread = Object.prototype.hasOwnProperty.call(body, 'unread');
  if (hasUnread && typeof body.unread !== 'boolean') issues.push({ path: 'unread', code: 'invalid', message: 'unread must be a boolean' });
  const hasViewed = Object.prototype.hasOwnProperty.call(body, 'viewed_activity_version');
  if (hasViewed && !isVersion(body.viewed_activity_version)) issues.push({ path: 'viewed_activity_version', code: 'invalid', message: 'viewed_activity_version must be a non-negative safe integer' });
  if (!hasDismissed && !hasUnread) issues.push({ path: 'body', code: 'invalid', message: 'provide dismissed_activity_version and/or unread' });
  if (body.unread === false && !hasViewed) issues.push({ path: 'viewed_activity_version', code: 'required', message: 'unread=false requires the viewed_activity_version the client saw' });
  if (hasViewed && body.unread !== false) issues.push({ path: 'viewed_activity_version', code: 'invalid', message: 'viewed_activity_version is only accepted with unread=false; dismiss never marks viewed' });
  if (body.unread === true && hasDismissed && dismissed !== null) issues.push({ path: 'dismissed_activity_version', code: 'invalid', message: 'unread=true clears the dismissal and cannot be combined with a dismissal' });
  if (issues.length) return validationError(c, identity, issues);
  const outcome = await mutateFlightDeckPgResourceInbox({
    workspaceId: context.workspace.id,
    actorId: context.actor.id,
    resourceType,
    resourceId: resource.resource_id,
    expectedInboxVersion: expected as number,
    dismissedActivityVersion: hasDismissed ? dismissed as number | null : undefined,
    unread: hasUnread ? body.unread as boolean : undefined,
    viewedActivityVersion: hasViewed ? body.viewed_activity_version as number : undefined,
  });
  if (outcome.status === 'not_found') return jsonError(c, 404, 'resource_not_found', 'View-state resource not found', identity);
  if (outcome.status === 'activity_version_ahead') return jsonError(c, 409, 'activity_version_ahead', 'Requested version cannot exceed the resource activity_version', identity, { activity_version: outcome.activityVersion });
  if (outcome.status === 'conflict') return jsonError(c, 409, 'inbox_version_conflict', 'expected_inbox_version is stale; rebase on the returned state', identity, { state: serializeFlightDeckPgResourceViewState(outcome.state) });
  return c.json({ identity, state: serializeFlightDeckPgResourceViewState(outcome.state), changed: outcome.changed, outbox: outcome.outbox });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/resource-view-states/mark-viewed', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const resourcesInput = Array.isArray(body.resources) ? body.resources : null;
  if (!resourcesInput || resourcesInput.length === 0 || resourcesInput.length > 500) return validationError(c, identity, [{ path: 'resources', code: 'invalid', message: 'resources must contain 1 to 500 explicit resources' }]);
  const resources: Array<NonNullable<Awaited<ReturnType<typeof resolveFlightDeckPgResourceActivity>>>> = [];
  for (const [index, item] of resourcesInput.entries()) {
    const value = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {};
    const resourceType = String(value.resource_type || '') as FlightDeckPgResourceViewStateType;
    const resourceId = String(value.resource_id || '').trim();
    if (!['thread', 'task', 'document', 'file'].includes(resourceType) || !resourceId) return validationError(c, identity, [{ path: `resources.${index}`, code: 'invalid', message: 'each resource needs resource_type and resource_id' }]);
    const resource = await resolveFlightDeckPgResourceActivity(context.workspace.id, resourceType, resourceId);
    if (!resource) return jsonError(c, 404, 'resource_not_found', 'A requested view-state resource was not found', identity, { index, resource_type: resourceType, resource_id: resourceId });
    const permission = resourceType === 'thread' ? 'channel.read' : resourceType === 'task' ? 'task.read' : resourceType === 'file' ? 'file.read' : 'doc.read';
    const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission, resource: { type: 'channel', channelId: resource.channel_id } });
    if (!decision.allowed && !(resourceType === 'file' && (await authorizeFlightDeckPgStorageRead({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'file', channelId: resource.channel_id })).allowed)) return authorizationError(c, decision, identity, permission);
    if (resourceType === 'thread' && context.actor.kind !== 'human' && !(await isFlightDeckPgThreadParticipant({ workspaceId: context.workspace.id, threadId: resourceId, actorId: context.actor.id, actorNpub: auth.userNpub }))) return jsonError(c, 403, 'thread_participation_required', 'Bot must participate in every requested thread', identity);
    resources.push(resource);
  }
  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const states = [];
    const outbox = [];
    for (const resource of resources) {
      const marked = await markFlightDeckPgResourceViewed({ workspaceId: context.workspace.id, actorId: context.actor.id, resource, viewedActivityVersion: Number(resource.activity_version) }, sql);
      const projection = await resolveFlightDeckPgViewStateProjection({ workspaceId: context.workspace.id, actorId: context.actor.id, resource }, sql);
      states.push({ ...marked.state, activity_version: resource.activity_version, ...projection });
      if (marked.changed) outbox.push(await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: marked.state, activityVersion: Number(resource.activity_version), projection }, sql));
    }
    return { states, outbox };
  });
  return c.json({ identity, states: payload.states.map(serializeFlightDeckPgResourceViewState), changed_count: payload.outbox.length, outbox: payload.outbox });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/channels/:channelId/tasks', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.read',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.read');

  const cursor = decodeFlightDeckPgMessageCursor(c.req.query('cursor'));
  if (!cursor) return c.json({ error: 'invalid_cursor' }, 400);
  const limit = parseLimit(c);
  const tasks = await listFlightDeckPgChannelTasks({
    workspaceId: context.workspace.id,
    channelId,
    limit: limit + 1,
    state: c.req.query('state'), beforeUpdatedAt: cursor.createdAt, afterId: cursor.id,
  });
  const tasksWithAssignments = await withFlightDeckPgTaskAssignments(context.workspace.id, tasks.slice(0, limit));
  return c.json({
    identity,
    channel_id: channelId,
    tasks: tasksWithAssignments.map(serializeFlightDeckPgTask),
    next_cursor: tasks.length > limit ? encodeFlightDeckPgMessageCursor({ id: tasks[limit - 1]!.id, created_at: tasks[limit - 1]!.updated_at, cursor_created_at: (tasks[limit - 1] as unknown as { cursor_updated_at: string }).cursor_updated_at }) : null,
    has_more: tasks.length > limit,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/channels/:channelId/tasks', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const channelId = c.req.param('channelId');

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (!e1State && body.e1 !== undefined) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not encrypted; E1 writes require a greenfield encrypted workspace', identity);
  }
  if (e1State) {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'task.create',
      resource: { type: 'channel', channelId },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'task.create');

    const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
    if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

    try {
      rejectE1PlaintextFields(body, ['e1', 'expected_policy_generation', 'expected_membership_revision', 'state']);
      if (!body.e1 || typeof body.e1 !== 'object' || Array.isArray(body.e1)) {
        throw new E1HttpError(422, 'plaintext_write_rejected', 'encrypted workspaces require e1 object');
      }
      const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
      const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
      const state = String(body.state || 'new').trim() as FlightDeckPgTaskState;
      if (!taskStates.has(state)) {
        return validationError(c, identity, [{ path: 'state', code: 'invalid', message: 'state is not a valid task state' }]);
      }

      const admission = await verifyE1ContentAdmission({
        e1: body.e1 as Record<string, unknown>,
        route: {
          workspaceId: context.workspace.id,
          family: 'task',
          channelId: channel.id,
          scopeId: channel.scope_id,
          operation: 'create',
          threadMode: 'none',
        },
        actorPubkey: npubToHex(auth.userNpub),
        state: e1State,
        nowSeconds: Math.floor(Date.now() / 1000),
      });

      const e1Payload = await getDb().begin(async (tx) => {
        const sql = asDbClient(tx);
        // Fence first: authorisation below sees any removal serialised ahead of this write.
        await lockWorkspaceE1(context.workspace.id, sql);
        const txDecision = await authorizeFlightDeckPgOperation({
          actorNpub: auth.userNpub,
          appNpub: context.workspace.app_npub,
          workspaceId: context.workspace.id,
          permission: 'task.create',
          resource: { type: 'channel', channelId: channel.id },
        }, sql);
        if (!txDecision.allowed) {
          throw new E1HttpError(403, 'permission_denied', 'Actor does not have task.create permission', {
            required_permission: 'task.create',
            reason: txDecision.reason,
          });
        }
        const writeState = await checkE1WriteState({
          workspaceId: context.workspace.id,
          appNpub: context.workspace.app_npub,
          channelId: channel.id,
          admission,
          expectedPolicyGeneration,
          expectedMembershipRevision,
          recordTable: 'flightdeck_pg_tasks',
        }, sql);
        if (writeState.kind === 'replay') {
          const existingTask = await resolveFlightDeckPgTask(context.workspace.id, writeState.recordId, sql);
          const [withAssign] = await withFlightDeckPgTaskAssignments(context.workspace.id, [existingTask!], sql);
          return {
            replayed: true as const,
            task: withAssign,
            receipts: { content: writeState.contentReceipt, instruction: writeState.instructionReceipt },
          };
        }

        const task = await createFlightDeckPgTask({
          taskId: admission.header.record_uuid,
          workspaceId: context.workspace.id,
          channel,
          title: E1_PLACEHOLDER,
          description: null,
          state,
          priority: 'sand',
          threadId: null,
          metadata: { e1: admission.metadataE1 },
          actorId: context.actor.id,
        }, sql);
        Object.assign(task, (await withFlightDeckPgTaskAssignments(context.workspace.id, [task], sql))[0]);

        const receipts = await persistE1Write({
          workspaceId: context.workspace.id,
          family: 'task',
          channelId: channel.id,
          scopeId: channel.scope_id,
          threadId: null,
          admission,
          recordRowVersion: task.row_version,
          actorId: context.actor.id,
          dispatchedRecipients: writeState.dispatchedRecipients,
        }, sql);

        const auditId = await writeFlightDeckPgAudit({
          workspaceId: context.workspace.id,
          actorId: context.actor.id,
          action: 'task.create',
          resourceType: 'task',
          resourceId: task.id,
          metadata: { channel_id: channel.id, scope_id: channel.scope_id, state: task.state, e1_encrypted: true },
        }, sql);
        const outbox = await createFlightDeckPgTaskOutboxEvent({
          workspaceId: context.workspace.id,
          scopeId: task.scope_id,
          channelId: task.channel_id,
          actorId: context.actor.id,
          eventType: 'flightdeck_pg.task.created',
          entityType: 'task',
          entityId: task.id,
          operation: 'created',
          entityRowVersion: task.row_version,
          payload: {
            e1_encrypted: true,
            task_id: task.id,
            state: task.state,
            actor_id: context.actor.id,
            actor_npub: auth.userNpub,
            e1: {
              v: 1,
              epoch: admission.header.epoch,
              key_id: admission.header.key_id,
              policy_generation: admission.header.policy_generation,
              revision_write_uuid: admission.header.revision_write_uuid,
              content_digest: admission.manifest.content_digest,
              m_event_id: admission.mEvent.id,
              ...(receipts.instructionReceipt
                ? {
                    instruction_uuid: receipts.instructionReceipt.instruction_uuid,
                    instruction_status: receipts.instructionReceipt.status,
                  }
                : {}),
            },
            e1_notify_pubkeys: admission.manifest.notify_pubkeys,
          },
        }, sql);
        return {
          replayed: false as const,
          task,
          receipts: { content: receipts.contentReceipt, instruction: receipts.instructionReceipt },
          auditId,
          outbox,
        };
      });

      if (e1Payload.replayed) {
        return c.json({
          identity,
          task: serializeFlightDeckPgTask(e1Payload.task),
          e1_receipts: e1Payload.receipts,
          created: false,
          replayed: true,
        }, 200);
      }

      return c.json({
        identity,
        task: serializeFlightDeckPgTask(e1Payload.task),
        e1_receipts: e1Payload.receipts,
        audit: { event_id: e1Payload.auditId, operation: 'task.create', actor_npub: auth.userNpub },
        outbox: e1Payload.outbox,
        created: true,
        replayed: false,
      }, 201);
    } catch (error) {
      return e1JsonError(c, error, identity);
    }
  }

  const requestId = body.client_request_id === undefined ? '' : String(body.client_request_id).trim();
  const syncCreate = getSyncRewrite(c);
  const creationId = syncCreate?.recordId ?? (requestId ? taskRequestIdentity(context.workspace.id, context.actor.id, requestId) : crypto.randomUUID());
  const requestHash = taskRequestHash({channel_id:channelId,body});
  const title = String(body.title || '').trim();
  const state = String(body.state || 'new').trim() as FlightDeckPgTaskState;
  const priority = String(body.priority || 'sand').trim() as FlightDeckPgTaskPriority;
  const metadata = optionalObject(body.metadata);
  const taskMetadata = taskMetadataFromBody(body, metadata ?? undefined);
  const fields: { path: string; code: string; message: string }[] = [];
  if (body.client_request_id !== undefined && (!requestId || requestId.length > 240)) fields.push({path:'client_request_id',code:'invalid',message:'client_request_id must contain 1–240 characters'});
  if (!title) fields.push({ path: 'title', code: 'required', message: 'title must be a non-empty string' });
  if (!taskStates.has(state)) fields.push({ path: 'state', code: 'invalid', message: 'state is not a valid task state' });
  if (!taskPriorities.has(priority)) fields.push({ path: 'priority', code: 'invalid', message: 'priority is not a valid task priority' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  fields.push(...await taskAssigneeErrors(body, taskMetadata, context.workspace.id));
  const originNotificationId = parseOriginNotificationId(body);
  if (originNotificationId === null) fields.push(originValidationError);
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.create',
    resource: { type: 'channel', channelId },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.create');

  const channel = await resolveFlightDeckPgChannel(context.workspace.id, channelId);
  if (!channel) return jsonError(c, 404, 'channel_not_found', 'Flight Deck PG channel not found', identity);

  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const canonicalMentions = await canonicalTaskMentions({ value: mentionSource, path: body.mentions !== undefined ? 'mentions' : 'metadata.mentions', workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, channelId });
  if (canonicalMentions.errors.length) return validationError(c, identity, canonicalMentions.errors);
  const canonicalTaskMetadata: Record<string, unknown> = { ...(taskMetadata ?? {}), ...(mentionSource !== undefined ? { mentions: canonicalMentions.mentions } : {}) };

  let payload;
  try { payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${context.workspace.id + ':task-relationships'},0))`;
    const [prior] = await sql<FlightDeckPgTask[]>`SELECT * FROM flightdeck_pg_tasks WHERE workspace_id=${context.workspace.id} AND id=${creationId}`;
    if (prior) return prior.metadata?._creation_request_hash === requestHash ? { replay: prior } : { conflict: true };
    const invalid = await validateTaskRelationships(sql, {workspaceId:context.workspace.id,taskId:creationId,actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,metadata:canonicalTaskMetadata});
    if (invalid.length) return {invalid};
    if (requestId) canonicalTaskMetadata._creation_request_hash = requestHash;
    const task = await createFlightDeckPgTask({
      taskId: creationId,
      workspaceId: context.workspace.id,
      channel,
      title,
      description: typeof body.description === 'string' ? body.description : null,
      state,
      priority,
      threadId: typeof body.thread_id === 'string' ? body.thread_id : null,
      metadata: canonicalTaskMetadata,
      actorId: context.actor.id,
    }, sql);
    Object.assign(task, (await withFlightDeckPgTaskAssignments(context.workspace.id, [task], sql))[0]);
    if (canonicalTaskMetadata.assigned_to_npub) {
      const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'task', resourceId: task.id }, sql);
      task.activity_version = activity.resource.activity_version;
      task.attention = (await resolveFlightDeckPgTask(context.workspace.id, task.id, sql))?.attention;
      await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
    }
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'task.create',
      resourceType: 'task',
      resourceId: task.id,
      metadata: { channel_id: channel.id, scope_id: channel.scope_id },
    }, sql);
    const outbox = await createFlightDeckPgTaskOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: task.scope_id,
      channelId: task.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.task.created',
      entityType: 'task',
      entityId: task.id,
      operation: 'created',
      entityRowVersion: task.row_version,
      payload: { task_id: task.id, task: serializeFlightDeckPgTask(task), mentions: canonicalMentions.mentions, author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
    }, sql);
    const workReceipt = await mintNamedReceipt(sql, {
      originNotificationId, workspaceId: context.workspace.id, actorId: context.actor.id, channelId: channel.id, entityType: 'task', entityId: task.id,
    });
    return { task, auditId, outbox, workReceipt };
  }); } catch (error) {
    const refusal = workReceiptResponse(c, identity, error);
    if (refusal) return refusal;
    throw error;
  }

  if (payload.invalid) return validationError(c, identity, payload.invalid);
  if ('conflict' in payload) return jsonError(c,409,'idempotency_conflict','client_request_id was reused with different input',identity);
  if (payload.replay) {
    const access = await authorizeFlightDeckPgOperation({actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,workspaceId:context.workspace.id,permission:'task.read',resource:{type:'channel',channelId:payload.replay.channel_id}});
    if (!access.allowed || payload.replay.deleted_at) return jsonError(c,404,'task_unavailable','Task unavailable',identity);
    // An idempotent replay returns the receipt minted by the original create (same actor), if any.
    const replayReceipt = originNotificationId
      ? await activeWorkReceipt(receiptSql(), { workspaceId: context.workspace.id, actorId: context.actor.id, entityType: 'task', entityId: payload.replay.id })
      : null;
    return c.json({identity,task:serializeFlightDeckPgTask((await withFlightDeckPgTaskAssignments(context.workspace.id,[payload.replay]))[0]),replayed:true,
      ...(replayReceipt ? { work_receipt: serializeWorkReceipt(replayReceipt) } : {})},200);
  }
  return c.json({
    identity,
    task: serializeFlightDeckPgTask(payload.task),
    audit: { event_id: payload.auditId, operation: 'task.create', actor_npub: auth.userNpub },
    outbox: payload.outbox,
    ...(payload.workReceipt ? { work_receipt: payload.workReceipt } : {}),
  }, 201);
});

flightDeckPgRouter.get('/workspaces/:workspaceId/scopes/:scopeId/tasks', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;

  const tasks = await listVisibleFlightDeckPgScopeTasks({
    workspaceId: context.workspace.id,
    scopeId: c.req.param('scopeId'),
    actorId: context.actor.id,
    groupIds: context.groupIds,
    limit: parseLimit(c),
  });
  const tasksWithAssignments = await withFlightDeckPgTaskAssignments(context.workspace.id, tasks);
  return c.json({
    identity,
    scope_id: c.req.param('scopeId'),
    tasks: tasksWithAssignments.map(serializeFlightDeckPgTask),
    next_cursor: null,
  });
});

// One adjacency page at a time. Hidden candidates advance the opaque cursor,
// but only a generic unavailable flag crosses the authorization boundary.
flightDeckPgRouter.get('/workspaces/:workspaceId/tasks/:taskId/relationships', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const {context, identity} = result;
  const taskId = c.req.param('taskId');
  if(!isUuid(taskId))return jsonError(c,404,'task_unavailable','Task unavailable',identity);
  const source = await resolveFlightDeckPgTask(context.workspace.id,taskId);
  if (!source) return jsonError(c,404,'task_unavailable','Task unavailable',identity);
  const permission = async (channelId: string, operation: 'task.read' | 'task.create') => authorizeFlightDeckPgOperation({actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,workspaceId:context.workspace.id,permission:operation,resource:{type:'channel',channelId}});
  if (!(await permission(source.channel_id,'task.read')).allowed) return jsonError(c,404,'task_unavailable','Task unavailable',identity);
  const cursor = c.req.query('cursor') || '';
  let after = '';
  try { if (cursor) after = Buffer.from(cursor,'base64url').toString(); } catch { return jsonError(c,400,'invalid_cursor','Invalid cursor',identity); }
  if (after && !isUuid(after)) return jsonError(c,400,'invalid_cursor','Invalid cursor',identity);
  const limit = parseLimit(c);
  const sql = getDb();
  const candidates = await sql<FlightDeckPgTask[]>`SELECT * FROM flightdeck_pg_tasks WHERE workspace_id=${context.workspace.id}
    AND (${after}='' OR id::text > ${after})
    AND (metadata->>'parent_task_id'=${taskId} OR (jsonb_typeof(metadata->'predecessor_task_ids')='array' AND metadata->'predecessor_task_ids' ? ${taskId}))
    ORDER BY id LIMIT ${limit+1}`;
  const tasks = []; let unavailable = false;
  const projection=async(row:FlightDeckPgTask)=>({...serializeFlightDeckPgTask((await withFlightDeckPgTaskAssignments(context.workspace.id,[row]))[0]),channel_title:(await resolveFlightDeckPgChannel(context.workspace.id,row.channel_id))?.name||'Channel'});
  for (const row of candidates.slice(0,limit)) {
    if (row.deleted_at || !(await permission(row.channel_id,'task.read')).allowed) { unavailable=true; continue; }
    tasks.push(await projection(row));
  }
  const hasMore = candidates.length > limit;
  return c.json({identity,workspace_id:context.workspace.id,task:await projection(source),tasks,unavailable,has_more:hasMore,next_cursor:hasMore ? Buffer.from(candidates[limit-1].id).toString('base64url') : null});
});

flightDeckPgRouter.get('/workspaces/:workspaceId/tasks/:taskId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const task = await resolveFlightDeckPgTask(context.workspace.id, c.req.param('taskId'));
  if (!task) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.read',
    resource: { type: 'channel', channelId: task.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.read');
  const receiptRefusal = await receiptReadGuard(c, identity, 'task', task.id, { rowVersion: task.row_version });
  if (receiptRefusal) return receiptRefusal;
  // Through a receipt only the receipted row itself: assignment rows can change without a task version change.
  if (receiptAdmission(c.req.raw, 'task', task.id)) return c.json({ identity, task: receiptView(c, 'task', task.id, serializeFlightDeckPgTask(task)) });

  const [taskWithAssignments] = await withFlightDeckPgTaskAssignments(context.workspace.id, [task]);
  return c.json({ identity, task: serializeFlightDeckPgTask(taskWithAssignments) });
});

flightDeckPgRouter.patch('/workspaces/:workspaceId/tasks/:taskId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const taskId = c.req.param('taskId');
  const existing = await resolveFlightDeckPgTask(context.workspace.id, taskId);
  if (!existing) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);

  const e1State = await resolveWorkspaceE1State(context.workspace.id);
  if (!e1State && body.e1 !== undefined) {
    return jsonError(c, 409, 'unsupported_crypto_capability', 'workspace is not encrypted; E1 writes require a greenfield encrypted workspace', identity);
  }
  if (e1State) {
    const decision = await authorizeFlightDeckPgOperation({
      actorNpub: auth.userNpub,
      appNpub: context.workspace.app_npub,
      workspaceId: context.workspace.id,
      permission: 'task.update',
      resource: { type: 'channel', channelId: existing.channel_id },
    });
    if (!decision.allowed) return authorizationError(c, decision, identity, 'task.update');

    try {
      rejectE1PlaintextFields(body, ['e1', 'expected_policy_generation', 'expected_membership_revision', 'state']);
      if (!body.e1 || typeof body.e1 !== 'object' || Array.isArray(body.e1)) {
        throw new E1HttpError(422, 'plaintext_write_rejected', 'encrypted workspaces require e1 object');
      }
      const expectedPolicyGeneration = parseExpectedIntField(body.expected_policy_generation, 'expected_policy_generation', true)!;
      const expectedMembershipRevision = parseExpectedIntField(body.expected_membership_revision, 'expected_membership_revision', false);
      const nextState = body.state === undefined ? undefined : (String(body.state).trim() as FlightDeckPgTaskState);
      if (nextState !== undefined && !taskStates.has(nextState)) {
        return validationError(c, identity, [{ path: 'state', code: 'invalid', message: 'state is not a valid task state' }]);
      }

      const admission = await verifyE1ContentAdmission({
        e1: body.e1 as Record<string, unknown>,
        route: {
          workspaceId: context.workspace.id,
          family: 'task',
          channelId: existing.channel_id,
          scopeId: existing.scope_id,
          operation: 'update',
          recordId: existing.id,
          threadMode: 'none',
        },
        actorPubkey: npubToHex(auth.userNpub),
        state: e1State,
        nowSeconds: Math.floor(Date.now() / 1000),
      });

      const e1Payload = await getDb().begin(async (tx) => {
        const sql = asDbClient(tx);
        // Fence first: authorisation below sees any removal serialised ahead of this write.
        await lockWorkspaceE1(context.workspace.id, sql);
        const txDecision = await authorizeFlightDeckPgOperation({
          actorNpub: auth.userNpub,
          appNpub: context.workspace.app_npub,
          workspaceId: context.workspace.id,
          permission: 'task.update',
          resource: { type: 'channel', channelId: existing.channel_id },
        }, sql);
        if (!txDecision.allowed) {
          throw new E1HttpError(403, 'permission_denied', 'Actor does not have task.update permission', {
            required_permission: 'task.update',
            reason: txDecision.reason,
          });
        }
        const [locked] = await sql<FlightDeckPgTask[]>`
          SELECT * FROM flightdeck_pg_tasks WHERE workspace_id = ${context.workspace.id} AND id = ${taskId} AND deleted_at IS NULL FOR UPDATE
        `;
        if (!locked) throw new E1HttpError(404, 'task_not_found', 'Flight Deck PG task not found');

        const writeState = await checkE1WriteState({
          workspaceId: context.workspace.id,
          appNpub: context.workspace.app_npub,
          channelId: locked.channel_id,
          admission,
          expectedPolicyGeneration,
          expectedMembershipRevision,
          currentRowVersion: Number(locked.row_version),
          recordTable: 'flightdeck_pg_tasks',
        }, sql);
        if (writeState.kind === 'replay') {
          const [withAssign] = await withFlightDeckPgTaskAssignments(context.workspace.id, [locked], sql);
          return {
            replayed: true as const,
            task: withAssign,
            receipts: { content: writeState.contentReceipt, instruction: writeState.instructionReceipt },
          };
        }

        const [updated] = await sql<FlightDeckPgTask[]>`
          UPDATE flightdeck_pg_tasks
          SET title = ${E1_PLACEHOLDER},
              description = NULL,
              state = ${nextState ?? locked.state},
              metadata = ${sql.json({ e1: admission.metadataE1 } as any)},
              row_version = row_version + 1,
              updated_by_actor_id = ${context.actor.id},
              updated_at = NOW()
          WHERE workspace_id = ${context.workspace.id} AND id = ${taskId}
            AND row_version = ${Number(locked.row_version)} AND deleted_at IS NULL
          RETURNING *
        `;
        if (!updated) throw new E1HttpError(409, 'stale_row_version', 'Task row_version is stale');
        const [task] = await withFlightDeckPgTaskAssignments(context.workspace.id, [updated], sql);

        const receipts = await persistE1Write({
          workspaceId: context.workspace.id,
          family: 'task',
          channelId: task.channel_id,
          scopeId: task.scope_id,
          threadId: null,
          admission,
          recordRowVersion: task.row_version,
          actorId: context.actor.id,
          dispatchedRecipients: writeState.dispatchedRecipients,
        }, sql);

        const auditId = await writeFlightDeckPgAudit({
          workspaceId: context.workspace.id,
          actorId: context.actor.id,
          action: 'task.update',
          resourceType: 'task',
          resourceId: task.id,
          metadata: { row_version: task.row_version, state: task.state, e1_encrypted: true },
        }, sql);
        const outbox = await createFlightDeckPgTaskOutboxEvent({
          workspaceId: context.workspace.id,
          scopeId: task.scope_id,
          channelId: task.channel_id,
          actorId: context.actor.id,
          eventType: 'flightdeck_pg.task.updated',
          entityType: 'task',
          entityId: task.id,
          operation: 'updated',
          entityRowVersion: task.row_version,
          payload: {
            e1_encrypted: true,
            task_id: task.id,
            state: task.state,
            actor_id: context.actor.id,
            actor_npub: auth.userNpub,
            e1: {
              v: 1,
              epoch: admission.header.epoch,
              key_id: admission.header.key_id,
              policy_generation: admission.header.policy_generation,
              revision_write_uuid: admission.header.revision_write_uuid,
              content_digest: admission.manifest.content_digest,
              m_event_id: admission.mEvent.id,
              ...(receipts.instructionReceipt
                ? {
                    instruction_uuid: receipts.instructionReceipt.instruction_uuid,
                    instruction_status: receipts.instructionReceipt.status,
                  }
                : {}),
            },
            e1_notify_pubkeys: admission.manifest.notify_pubkeys,
          },
        }, sql);
        return {
          replayed: false as const,
          task,
          receipts: { content: receipts.contentReceipt, instruction: receipts.instructionReceipt },
          auditId,
          outbox,
        };
      });

      if (e1Payload.replayed) {
        return c.json({
          identity,
          task: serializeFlightDeckPgTask(e1Payload.task),
          e1_receipts: e1Payload.receipts,
          replayed: true,
        }, 200);
      }

      return c.json({
        identity,
        task: serializeFlightDeckPgTask(e1Payload.task),
        e1_receipts: e1Payload.receipts,
        audit: { event_id: e1Payload.auditId, operation: 'task.update', actor_npub: auth.userNpub },
        outbox: e1Payload.outbox,
        replayed: false,
      }, 200);
    } catch (error) {
      return e1JsonError(c, error, identity);
    }
  }

  const rowVersion = optionalRowVersion(body);
  const priority = body.priority === undefined ? undefined : String(body.priority).trim() as FlightDeckPgTaskPriority;
  const metadata = optionalObject(body.metadata);
  const taskMetadata = taskMetadataFromBody(body, metadata ?? undefined);
  const fields: { path: string; code: string; message: string }[] = [];
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (body.title !== undefined && !String(body.title).trim()) fields.push({ path: 'title', code: 'invalid', message: 'title must be non-empty when provided' });
  if (priority !== undefined && !taskPriorities.has(priority)) fields.push({ path: 'priority', code: 'invalid', message: 'priority is not a valid task priority' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  fields.push(...await taskAssigneeErrors(body, taskMetadata, context.workspace.id));
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.update',
    resource: { type: 'channel', channelId: existing.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.update');
  const qualifyingTaskUpdate = body.title !== undefined || body.description !== undefined || body.priority !== undefined;

  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const effectiveMentionSource = mentionSource === undefined ? existing.metadata?.mentions : mentionSource;
  const canonicalMentions = await canonicalTaskMentions({ value: effectiveMentionSource, path: body.mentions !== undefined ? 'mentions' : 'metadata.mentions', workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, channelId: existing.channel_id });
  if (canonicalMentions.errors.length) return validationError(c, identity, canonicalMentions.errors);
  const previousMentions = Array.isArray(existing.metadata?.mentions) ? existing.metadata.mentions : [];
  const canonicalTaskMetadata = taskMetadata === undefined && mentionSource === undefined
    ? undefined
    : { ...(taskMetadata ?? {}), ...(mentionSource === undefined ? {} : { mentions: canonicalMentions.mentions }) };

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${context.workspace.id + ':task-relationships'},0))`;
    const [current] = await sql<FlightDeckPgTask[]>`SELECT * FROM flightdeck_pg_tasks WHERE workspace_id=${context.workspace.id} AND id=${taskId} FOR UPDATE`;
    if (!current || current.deleted_at) return null;
    if (hasTaskRelationships(taskMetadata)) {
      if (!rowVersion || current.row_version !== rowVersion) return null;
      const invalid = await validateTaskRelationships(sql,{workspaceId:context.workspace.id,taskId,actorNpub:auth.userNpub,appNpub:context.workspace.app_npub,metadata:{...current.metadata,...canonicalTaskMetadata}});
      if (invalid.length) return {invalid};
    }
    const task = await updateFlightDeckPgTask({
      workspaceId: context.workspace.id,
      taskId,
      actorId: context.actor.id,
      // Encrypted content is ciphertext: every sync-encrypted edit is compare-and-set on row_version.
      rowVersion: getSyncRewrite(c) || hasTaskRelationships(taskMetadata) || taskMetadata && Object.prototype.hasOwnProperty.call(taskMetadata, 'assigned_to_npub') ? rowVersion : null,
      patch: {
        title: body.title === undefined ? undefined : String(body.title).trim(),
        description: body.description === undefined ? undefined : (body.description === null ? null : String(body.description)),
        priority,
        metadata: canonicalTaskMetadata === undefined ? undefined : { ...current.metadata, ...canonicalTaskMetadata },
      },
    }, sql);
    if (!task) return null;
    Object.assign(task, (await withFlightDeckPgTaskAssignments(context.workspace.id, [task], sql))[0]);
    const assignmentChanged = (task.metadata?.assigned_to_npub ?? null) !== (current.metadata?.assigned_to_npub ?? null);
    const activity = qualifyingTaskUpdate || assignmentChanged ? await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'task', resourceId: task.id }, sql) : null;
    if (activity) { task.activity_version = activity.resource.activity_version; task.attention = (await resolveFlightDeckPgTask(context.workspace.id, task.id, sql))?.attention; }
    const viewStateOutbox = activity ? await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql) : null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'task.update',
      resourceType: 'task',
      resourceId: task.id,
      metadata: { row_version: task.row_version },
    }, sql);
    const outbox = await createFlightDeckPgTaskOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: task.scope_id,
      channelId: task.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.task.updated',
      entityType: 'task',
      entityId: task.id,
      operation: 'updated',
      entityRowVersion: task.row_version,
      payload: { task_id: task.id, task: serializeFlightDeckPgTask(task), mentions: { previous: previousMentions, current: canonicalMentions.mentions }, assignment: { previous_npub: current.metadata?.assigned_to_npub ?? null, current_npub: task.metadata?.assigned_to_npub ?? null }, activity_version: Number(task.activity_version), author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
    }, sql);
    return { task, auditId, outbox, viewStateOutbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Task row_version is stale', identity);

  if (payload.invalid) return validationError(c,identity,payload.invalid);
  return c.json({
    identity,
    task: serializeFlightDeckPgTask(payload.task),
    audit: { event_id: payload.auditId, operation: 'task.update', actor_npub: auth.userNpub },
    outbox: payload.outbox,
    ...(payload.viewStateOutbox ? { view_state_outbox: payload.viewStateOutbox } : {}),
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/tasks/:taskId/move', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const taskId = c.req.param('taskId');
  const existing = await resolveFlightDeckPgTask(context.workspace.id, taskId);
  if (!existing) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const destinationChannelId = String(body.destination_channel_id || '').trim();
  const destinationScopeId = body.destination_scope_id === undefined ? '' : String(body.destination_scope_id || '').trim();
  const rowVersion = optionalRowVersion(body);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!destinationChannelId) fields.push({ path: 'destination_channel_id', code: 'required', message: 'destination_channel_id is required' });
  else if (!isUuid(destinationChannelId)) fields.push({ path: 'destination_channel_id', code: 'invalid', message: 'destination_channel_id must be a UUID' });
  if (body.destination_scope_id !== undefined && (!destinationScopeId || !isUuid(destinationScopeId))) fields.push({ path: 'destination_scope_id', code: 'invalid', message: 'destination_scope_id must be a UUID when provided' });
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (fields.length) return validationError(c, identity, fields);
  if (destinationChannelId === existing.channel_id) return jsonError(c, 409, 'same_destination', 'Task is already in the destination channel', identity);

  const destinationChannel = await resolveFlightDeckPgChannel(context.workspace.id, destinationChannelId);
  if (!destinationChannel) return jsonError(c, 404, 'destination_channel_not_found', 'Destination channel was not found in this workspace', identity);
  if (destinationScopeId && destinationChannel.scope_id !== destinationScopeId) {
    return jsonError(c, 400, 'destination_scope_mismatch', 'Destination channel does not belong to destination_scope_id', identity);
  }

  for (const [permission, channelId] of [['task.read', existing.channel_id], ['task.update', existing.channel_id], ['channel.read', destinationChannel.id], ['task.create', destinationChannel.id]] as const) {
    const decision = await authorizeFlightDeckPgOperation({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, permission, resource: { type: 'channel', channelId } });
    if (!decision.allowed) return authorizationError(c, decision, identity, permission);
  }

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const task = await moveFlightDeckPgTask({ workspaceId: context.workspace.id, taskId, destinationChannel, actorId: context.actor.id, rowVersion }, sql);
    if (!task) return null;
    const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'task', resourceId: task.id }, sql);
    task.activity_version = activity.resource.activity_version;
    const movement = { from: { scope_id: existing.scope_id, channel_id: existing.channel_id }, to: { scope_id: task.scope_id, channel_id: task.channel_id } };
    const auditId = await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id, action: 'task.move', resourceType: 'task', resourceId: task.id, metadata: { ...movement, row_version: task.row_version } }, sql);
    const eventAuthor = { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub };
    const sourceOutbox = await createFlightDeckPgTaskOutboxEvent({ workspaceId: context.workspace.id, scopeId: existing.scope_id, channelId: existing.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.task.moved', entityType: 'task', entityId: task.id, operation: 'updated', entityRowVersion: task.row_version, payload: { task_id: task.id, movement, location_role: 'source', author: eventAuthor } }, sql);
    const destinationOutbox = await createFlightDeckPgTaskOutboxEvent({ workspaceId: context.workspace.id, scopeId: task.scope_id, channelId: task.channel_id, actorId: context.actor.id, eventType: 'flightdeck_pg.task.moved', entityType: 'task', entityId: task.id, operation: 'updated', entityRowVersion: task.row_version, payload: { task_id: task.id, task: serializeFlightDeckPgTask(task), movement, location_role: 'destination', activity_version: Number(task.activity_version), author: eventAuthor } }, sql);
    return { task, auditId, sourceOutbox, destinationOutbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Task row_version is stale', identity);
  const [taskWithAssignments] = await withFlightDeckPgTaskAssignments(context.workspace.id, [payload.task]);
  return c.json({ identity, task: serializeFlightDeckPgTask(taskWithAssignments), movement: { from: { scope_id: existing.scope_id, channel_id: existing.channel_id }, to: { scope_id: payload.task.scope_id, channel_id: payload.task.channel_id } }, audit: { event_id: payload.auditId, operation: 'task.move', actor_npub: auth.userNpub }, outbox: { source: payload.sourceOutbox, destination: payload.destinationOutbox } });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/tasks/:taskId/state', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const taskId = c.req.param('taskId');
  const existing = await resolveFlightDeckPgTask(context.workspace.id, taskId);
  if (!existing) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const state = String(body.state || '').trim() as FlightDeckPgTaskState;
  const rowVersion = optionalRowVersion(body);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!taskStates.has(state)) fields.push({ path: 'state', code: 'invalid', message: 'state is not a valid task state' });
  if (Number.isNaN(rowVersion)) fields.push({ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.update',
    resource: { type: 'channel', channelId: existing.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.update');
  const admittedReceipt = receiptAdmission(c.req.raw, 'task', taskId);

  let payload;
  try { payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    // Through a receipt: only the version the bot wrote may be advanced (concurrent updates serialize on the receipt).
    const lockedVersion = await receiptEntityRowVersion(sql, 'task', context.workspace.id, taskId, true);
    const receipt = lockedVersion === null ? null
      : await receiptForUpdate(c, sql, { workspaceId: context.workspace.id, actorId: context.actor.id, actorKind: context.actor.kind, entityType: 'task', entityId: taskId }, { rowVersion: lockedVersion, baseRowVersion: rowVersion });
    const task = await updateFlightDeckPgTaskState({
      workspaceId: context.workspace.id,
      taskId,
      actorId: context.actor.id,
      state,
      rowVersion: null,
    }, sql);
    if (!task) return null;
    const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'task', resourceId: task.id }, sql);
    task.activity_version = activity.resource.activity_version;
    const viewStateOutbox = await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'task.state',
      resourceType: 'task',
      resourceId: task.id,
      metadata: { state, row_version: task.row_version },
    }, sql);
    const outbox = await createFlightDeckPgTaskOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: task.scope_id,
      channelId: task.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.task.updated',
      entityType: 'task',
      entityId: task.id,
      operation: 'updated',
      entityRowVersion: task.row_version,
      payload: { task_id: task.id, state, activity_version: Number(task.activity_version) },
    }, sql);
    const workReceipt = receipt ? await advanceWorkReceipt(receiptSql(sql), receipt, { rowVersion: await receiptEntityRowVersion(sql, 'task', context.workspace.id, taskId) ?? task.row_version }) : null;
    return { task, auditId, outbox, viewStateOutbox, workReceipt };
  }); } catch (error) {
    const refusal = workReceiptResponse(c, identity, error);
    if (refusal) return refusal;
    throw error;
  }
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Task row_version is stale', identity);

  return c.json({
    identity,
    task: receiptView(c, 'task', taskId, serializeFlightDeckPgTask(payload.task)),
    audit: { event_id: payload.auditId, operation: 'task.state', actor_npub: auth.userNpub },
    ...receiptBookkeeping(c, 'task', taskId, { outbox: payload.outbox, view_state_outbox: payload.viewStateOutbox }),
    ...(payload.workReceipt ? { work_receipt: payload.workReceipt } : {}),
  });
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/tasks/:taskId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const taskId = c.req.param('taskId');
  const existing = await resolveFlightDeckPgTask(context.workspace.id, taskId);
  if (!existing) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);
  const rowVersion = optionalRowVersion({ row_version: c.req.query('row_version') });
  if (Number.isNaN(rowVersion)) return validationError(c, identity, [{ path: 'row_version', code: 'invalid', message: 'row_version must be a positive integer' }]);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.update',
    resource: { type: 'channel', channelId: existing.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.update');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const task = await deleteFlightDeckPgTask({
      workspaceId: context.workspace.id,
      taskId,
      actorId: context.actor.id,
      rowVersion,
    }, sql);
    if (!task) return null;
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'task.delete',
      resourceType: 'task',
      resourceId: task.id,
      metadata: { channel_id: task.channel_id, scope_id: task.scope_id, row_version: task.row_version },
    }, sql);
    const outbox = await createFlightDeckPgTaskOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: task.scope_id,
      channelId: task.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.task.deleted',
      entityType: 'task',
      entityId: task.id,
      operation: 'deleted',
      entityRowVersion: task.row_version,
      payload: { task_id: task.id },
    }, sql);
    return { task, auditId, outbox };
  });
  if (!payload) return jsonError(c, 409, 'stale_row_version', 'Task row_version is stale', identity);

  return c.json({
    identity,
    task: serializeFlightDeckPgTask(payload.task),
    audit: { event_id: payload.auditId, operation: 'task.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

flightDeckPgRouter.get('/workspaces/:workspaceId/tasks/:taskId/comments', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const task = await resolveFlightDeckPgTask(context.workspace.id, c.req.param('taskId'));
  if (!task) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.read',
    resource: { type: 'channel', channelId: task.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.read');

  const cursor = decodeFlightDeckPgMessageCursor(c.req.query('cursor'));
  if (!cursor) return c.json({ error: 'invalid_cursor' }, 400);
  const limit = parseLimit(c);
  const comments = await listFlightDeckPgTaskComments({
    workspaceId: context.workspace.id,
    taskId: task.id,
    limit: limit + 1,
    afterCreatedAt: cursor.createdAt, afterId: cursor.id,
  });
  return c.json({
    identity,
    task_id: task.id,
    comments: comments.slice(0, limit).map(serializeFlightDeckPgTaskComment),
    next_cursor: comments.length > limit ? encodeFlightDeckPgMessageCursor(comments[limit - 1]!) : null,
    has_more: comments.length > limit,
  });
});

flightDeckPgRouter.post('/workspaces/:workspaceId/tasks/:taskId/comments', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const task = await resolveFlightDeckPgTask(context.workspace.id, c.req.param('taskId'));
  if (!task) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const commentBody = String(body.body || '').trim();
  const metadata = optionalObject(body.metadata);
  const fields: { path: string; code: string; message: string }[] = [];
  if (!commentBody) fields.push({ path: 'body', code: 'required', message: 'body must be a non-empty string' });
  if (metadata === null) fields.push({ path: 'metadata', code: 'invalid', message: 'metadata must be an object when provided' });
  if (fields.length) return validationError(c, identity, fields);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.comment',
    resource: { type: 'channel', channelId: task.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.comment');
  // Through a receipt: append-only, on the unchanged receipted task; the response carries only the new comment.
  const taskReceiptRefusal = await receiptReadGuard(c, identity, 'task', task.id, { rowVersion: task.row_version });
  if (taskReceiptRefusal) return taskReceiptRefusal;

  const mentionSource = body.mentions !== undefined ? body.mentions : metadata?.mentions;
  const canonicalMentions = await canonicalCommentMentions({ permission: 'task.read', value: mentionSource, path: body.mentions !== undefined ? 'mentions' : 'metadata.mentions', workspaceId: context.workspace.id, appNpub: context.workspace.app_npub, channelId: task.channel_id });
  if (canonicalMentions.errors.length) return validationError(c, identity, canonicalMentions.errors);
  const commentMetadata = { ...(metadata ?? {}), ...(mentionSource !== undefined ? { mentions: canonicalMentions.mentions } : {}) };

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const comment = await createFlightDeckPgTaskComment({
      ...(getSyncRewrite(c)?.recordId ? { id: getSyncRewrite(c)!.recordId } : {}),
      workspaceId: context.workspace.id,
      task,
      body: commentBody,
      threadId: typeof body.thread_id === 'string' ? body.thread_id : null,
      metadata: commentMetadata,
      actorId: context.actor.id,
    }, sql);
    const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'task', resourceId: task.id, commentId: comment.id }, sql);
    const viewStateOutbox = await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'task_comment.create',
      resourceType: 'task_comment',
      resourceId: comment.id,
      metadata: { task_id: task.id },
    }, sql);
    const outbox = await createFlightDeckPgTaskOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: comment.scope_id,
      channelId: comment.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.task_comment.created',
      entityType: 'task_comment',
      entityId: comment.id,
      operation: 'created',
      entityRowVersion: comment.row_version,
      payload: { task_id: task.id, comment_id: comment.id, comment: serializeFlightDeckPgTaskComment(Object.assign(comment, { created_by_actor_npub: auth.userNpub })), mentions: canonicalMentions.mentions, activity_version: Number(activity.resource.activity_version), author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
    }, sql);
    return { comment, auditId, outbox, activityVersion: Number(activity.resource.activity_version), viewStateOutbox };
  });
  await evaluateFlightDeckPgNotificationOutboxEvent(payload.outbox.id).catch(() => undefined);

  return c.json({
    identity,
    comment: serializeFlightDeckPgTaskComment(Object.assign(payload.comment, { created_by_actor_npub: auth.userNpub })),
    audit: { event_id: payload.auditId, operation: 'task_comment.create', actor_npub: auth.userNpub },
    ...receiptBookkeeping(c, 'task', task.id, { outbox: payload.outbox, activity_version: payload.activityVersion, view_state_outbox: payload.viewStateOutbox }),
  }, 201);
});

flightDeckPgRouter.post('/workspaces/:workspaceId/tasks/:taskId/assignments', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const task = await resolveFlightDeckPgTask(context.workspace.id, c.req.param('taskId'));
  if (!task) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const body = await readJsonBody(c);
  if (!body) return validationError(c, identity, [{ path: 'body', code: 'invalid_json', message: 'body must be valid JSON' }]);
  const actorId = String(body.actor_id || '').trim();
  if (!actorId) return validationError(c, identity, [{ path: 'actor_id', code: 'required', message: 'actor_id must be a non-empty UUID string' }]);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.update',
    resource: { type: 'channel', channelId: task.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.update');

  try {
    const payload = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const assignmentResult = await assignFlightDeckPgTask({
        workspaceId: context.workspace.id,
        task,
        actorId: context.actor.id,
        assigneeActorId: actorId,
      }, sql);
      const assignment = assignmentResult.assignment;
      if (!assignmentResult.changed) {
        return { assignment, auditId: null, outbox: null, changed: false };
      }
      const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'task', resourceId: task.id }, sql);
      await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
      const auditId = await writeFlightDeckPgAudit({
        workspaceId: context.workspace.id,
        actorId: context.actor.id,
        action: 'task_assignment.create',
        resourceType: 'task_assignment',
        resourceId: task.id,
        metadata: { task_id: task.id, actor_id: actorId },
      }, sql);
      const outbox = await createFlightDeckPgTaskOutboxEvent({
        workspaceId: context.workspace.id,
        scopeId: task.scope_id,
        channelId: task.channel_id,
        actorId: context.actor.id,
        eventType: 'flightdeck_pg.task_assignment.assigned',
        entityType: 'task_assignment',
        entityId: task.id,
        operation: 'assigned',
        entityRowVersion: assignment.row_version,
        payload: { activity_version: Number(activity.resource.activity_version), task_id: task.id, actor_id: actorId, assignee: { actor_id: actorId, actor_npub: assignment.actor_npub ?? null }, transition: { previous: 'absent', current: 'present' }, assignment: serializeFlightDeckPgTaskAssignment(assignment), author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
      }, sql);
      return { assignment, auditId, outbox, changed: true };
    });
    if (payload.outbox) await evaluateFlightDeckPgNotificationOutboxEvent(payload.outbox.id).catch(() => undefined);

    return c.json({
      identity,
      assignment: serializeFlightDeckPgTaskAssignment(payload.assignment),
      changed: payload.changed,
      audit: payload.auditId ? { event_id: payload.auditId, operation: 'task_assignment.create', actor_npub: auth.userNpub } : null,
      outbox: payload.outbox,
    }, payload.changed ? 201 : 200);
  } catch (error) {
    return jsonError(c, 400, 'validation_error', error instanceof Error ? error.message : 'Task assignment could not be created', identity);
  }
});

flightDeckPgRouter.delete('/workspaces/:workspaceId/tasks/:taskId/assignments/:actorId', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;

  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const task = await resolveFlightDeckPgTask(context.workspace.id, c.req.param('taskId'));
  if (!task) return jsonError(c, 404, 'task_not_found', 'Flight Deck PG task not found', identity);

  const decision = await authorizeFlightDeckPgOperation({
    actorNpub: auth.userNpub,
    appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id,
    permission: 'task.update',
    resource: { type: 'channel', channelId: task.channel_id },
  });
  if (!decision.allowed) return authorizationError(c, decision, identity, 'task.update');

  const payload = await getDb().begin(async (tx) => {
    const sql = asDbClient(tx);
    const assignment = await unassignFlightDeckPgTask({
      workspaceId: context.workspace.id,
      task,
      actorId: context.actor.id,
      assigneeActorId: c.req.param('actorId'),
    }, sql);
    if (!assignment) return null;
    const activity = await advanceFlightDeckPgResourceActivity({ workspaceId: context.workspace.id, actorId: context.actor.id, resourceType: 'task', resourceId: task.id }, sql);
    await createFlightDeckPgResourceViewStateOutboxEvent({ workspaceId: context.workspace.id, actorId: context.actor.id, state: activity.state, activityVersion: Number(activity.resource.activity_version) }, sql);
    const auditId = await writeFlightDeckPgAudit({
      workspaceId: context.workspace.id,
      actorId: context.actor.id,
      action: 'task_assignment.delete',
      resourceType: 'task_assignment',
      resourceId: task.id,
      metadata: { task_id: task.id, actor_id: c.req.param('actorId') },
    }, sql);
    const outbox = await createFlightDeckPgTaskOutboxEvent({
      workspaceId: context.workspace.id,
      scopeId: task.scope_id,
      channelId: task.channel_id,
      actorId: context.actor.id,
      eventType: 'flightdeck_pg.task_assignment.unassigned',
      entityType: 'task_assignment',
      entityId: task.id,
      operation: 'unassigned',
      entityRowVersion: assignment.row_version,
      payload: { activity_version: Number(activity.resource.activity_version), task_id: task.id, actor_id: c.req.param('actorId'), assignee: { actor_id: assignment.actor_id, actor_npub: assignment.actor_npub ?? null }, transition: { previous: 'present', current: 'absent' }, assignment: serializeFlightDeckPgTaskAssignment(assignment), author: { actor_id: context.actor.id, actor_npub: auth.userNpub, signer_npub: auth.signerNpub } },
    }, sql);
    return { assignment, auditId, outbox };
  });
  if (!payload) return c.json({ identity, assignment: null, changed: false, audit: null, outbox: null });

  return c.json({
    identity,
    assignment: serializeFlightDeckPgTaskAssignment(payload.assignment),
    audit: { event_id: payload.auditId, operation: 'task_assignment.delete', actor_npub: auth.userNpub },
    outbox: payload.outbox,
  });
});

// Explicit public byte authority, independent of ordinary file/storage permissions.
flightDeckPgRouter.on(['GET', 'PUT', 'DELETE'], [
  '/workspaces/:workspaceId/files/:fileId/blossom',
  '/workspaces/:workspaceId/files/:fileId/versions/:versionId/blossom',
], async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const fileId = c.req.param('fileId') || '';
  const versionId = c.req.param('versionId');
  if (!isUuid(fileId) || (versionId && !isUuid(versionId)))
    return jsonError(c, 400, 'invalid_id', 'File and version ids must be UUIDs', identity);
  const file = await resolveFlightDeckPgFile(context.workspace.id, fileId);
  if (!file) return jsonError(c, 404, 'file_not_found', 'File is missing or deleted', identity);
  const mutation = c.req.method !== 'GET';
  if (!mutation && versionId) return jsonError(c, 400, 'method_not_allowed', 'Use the file publication status route', identity);
  if (mutation && !versionId) return jsonError(c, 400, 'version_required', 'Select an explicit file version', identity);
  const access = await (mutation ? authorizeFlightDeckPgStorageAttach : authorizeFlightDeckPgStorageRead)({
    actorNpub: auth.userNpub, appNpub: context.workspace.app_npub,
    workspaceId: context.workspace.id, entityType: 'file', channelId: file.channel_id,
  });
  if (!access.allowed) return storageAuthorizationError(c, access, identity, mutation ? 'file.write or channel.write' : 'file.read or channel.read');
  try {
    let changed = false;
    if (mutation) changed = await getDb().begin(async (tx) => {
      const sql = asDbClient(tx);
      const changed = await mutateBlossomPublication({ workspaceId: context.workspace.id, fileId,
        versionId: versionId!, actorId: context.actor.id, workspaceOwnerNpub: context.workspace.workspace_owner_npub,
        publish: c.req.method === 'PUT' }, sql);
      if (changed) await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id,
        action: c.req.method === 'PUT' ? 'file.blossom.publish' : 'file.blossom.unpublish', resourceType: 'file',
        resourceId: fileId, metadata: { version_id: versionId } }, sql);
      return changed;
    });
    c.header('Cache-Control', 'no-store');
    const publisherAccess = await authorizeFlightDeckPgStorageAttach({ actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id, entityType: 'file', channelId: file.channel_id });
    return c.json({ identity, changed, can_publish: publisherAccess.allowed, ...await fileBlossomPublications({
      workspaceId: context.workspace.id, fileId, actorId: context.actor.id,
      origin: blossomPublicOrigin(c.req.raw),
    }) });
  } catch (error) {
    if (error instanceof BlossomPublicationError) return jsonError(c, error.status, error.code, error.message, identity);
    throw error;
  }
});

flightDeckPgRouter.on(['GET', 'PUT', 'DELETE'], '/workspaces/:workspaceId/messages/:messageId/attachments/:storageObjectId/blossom', async (c) => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  const result = await requireFlightDeckPgContext(c, auth.userNpub);
  if ('response' in result) return result.response;
  const { context, identity } = result;
  const messageId = c.req.param('messageId'), storageObjectId = c.req.param('storageObjectId');
  if (!isUuid(messageId) || !isUuid(storageObjectId)) return jsonError(c, 400, 'invalid_id', 'Message and storage object ids must be UUIDs', identity);
  if (appNpubFromRequest(c, context.workspace.app_npub) !== context.workspace.app_npub)
    return jsonError(c, 404, 'attachment_not_found', 'Message attachment not found', identity);
  const input = { workspaceId: context.workspace.id, messageId, storageObjectId, actorId: context.actor.id,
    workspaceOwnerNpub: context.workspace.workspace_owner_npub };
  const source = await messageAttachmentSource(input);
  if (!source) return jsonError(c, 404, 'attachment_not_found', 'Message attachment is missing or removed', identity);
  const accessInput = { actorNpub: auth.userNpub, appNpub: context.workspace.app_npub, workspaceId: context.workspace.id,
    entityType: 'message' as const, channelId: source.channel_id };
  const read = await authorizeFlightDeckPgStorageRead(accessInput);
  if (!read.allowed) return storageAuthorizationError(c, read, identity, 'channel.read');
  if (source.thread_id && context.actor.kind !== 'human' && !await isFlightDeckPgThreadParticipant({
    workspaceId: context.workspace.id, threadId: source.thread_id, actorId: context.actor.id, actorNpub: auth.userNpub }))
    return jsonError(c, 404, 'attachment_not_found', 'Message attachment not found', identity);
  const write = await authorizeFlightDeckPgStorageAttach(accessInput);
  const mutation = c.req.method !== 'GET';
  if (mutation && !write.allowed) return storageAuthorizationError(c, write, identity, 'channel.write');
  const body = c.req.method === 'PUT' ? await readJsonBody(c) : null;
  if (c.req.method === 'PUT' && (!body || body.public !== true || !isUuid(String(body.expected_link_id ?? '')) || !/^[0-9a-f]{64}$/.test(String(body.expected_sha256 ?? ''))))
    return jsonError(c, 400, 'public_consent_required', 'Explicit public consent and the observed attachment link and SHA-256 are required', identity);
  try {
    let changed = false;
    if (mutation) changed = await getDb().begin(async tx => {
      const sql = asDbClient(tx);
      // Serialize with edits/deletion before resolving current source authority.
      await sql`SELECT id FROM flightdeck_pg_messages WHERE workspace_id=${input.workspaceId} AND id=${messageId} AND deleted_at IS NULL FOR UPDATE`;
      const current = await messageAttachmentSource(input, sql);
      if (!current || current.channel_id !== source.channel_id) throw new BlossomPublicationError('attachment_source_changed', 409, 'Attachment source changed; refresh status');
      const allowed = await authorizeFlightDeckPgStorageAttach(accessInput, sql);
      const readable = await authorizeFlightDeckPgStorageRead(accessInput, sql);
      const participates = !current.thread_id || context.actor.kind === 'human' || await isFlightDeckPgThreadParticipant({ workspaceId: context.workspace.id, threadId: current.thread_id, actorId: context.actor.id, actorNpub: auth.userNpub }, sql);
      if (!allowed.allowed || !readable.allowed || !participates) throw new BlossomPublicationError('attachment_source_changed', 409, 'Source authorization changed; refresh status');
      const changed = await mutateMessageAttachmentBlossom({ ...input, publish: c.req.method === 'PUT',
        expectedLinkId: body?.expected_link_id as string | undefined, expectedSha256: body?.expected_sha256 as string | undefined }, sql);
      if (changed) await writeFlightDeckPgAudit({ workspaceId: context.workspace.id, actorId: context.actor.id,
        action: c.req.method === 'PUT' ? 'message.attachment.blossom.publish' : 'message.attachment.blossom.unpublish',
        resourceType: 'message', resourceId: messageId, metadata: { storage_object_id: storageObjectId } }, sql);
      return changed;
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ identity, changed, can_publish: write.allowed,
      ...await messageAttachmentBlossom({ ...input, origin: blossomPublicOrigin(c.req.raw) }) });
  } catch (error) {
    if (error instanceof BlossomPublicationError) return jsonError(c, error.status, error.code, error.message, identity);
    throw error;
  }
});

async function transferResponse(run: () => Promise<Response>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppDbError) return Response.json({ code: error.code }, { status: error.status });
    return Response.json({ code: 'transfer_unavailable' }, { status: 503 });
  }
}

const channelObjects = '/workspaces/:workspaceId/channels/:channelId/objects';
function transferHandler(action: Parameters<typeof multipart>[3] | 'capabilities' | 'read') {
  return (c: Context) => transferResponse(async () => {
    const auth = await requireNip98AuthResolved(c);
    if (auth instanceof Response) return auth;
    const result = await requireFlightDeckPgContext(c, auth.userNpub);
    if ('response' in result) return result.response;
    const { workspace } = result.context;
    const channelId = (c.req.param('channelId') || '').toLowerCase();
    const id = c.req.param('objectId');
    if (!isUuid(channelId) || (id && !isUuid(id))) return c.json({ code: 'unavailable' }, 404);
    const channel = { workspaceId: workspace.id, channelId, actorNpub: auth.userNpub, appNpub: workspace.app_npub };
    if (action === 'read') return readChannelTransfer(channel, id!, c.req.raw.headers);
    const adapter = channelAdapter(channel, () => isResolvedAuthCurrent(auth));
    if (action === 'capabilities') {
      await adapter.authorize(getDb());
      return c.json({ features: [await multipartCapability(workspace.id)] });
    }
    if (await isE1EncryptedWorkspace(workspace.id)) return c.json({ code: 'encrypted_workspace_unsupported' }, 409);
    // Multipart bypasses blob validation; encrypted uploads use storage/prepare and the API PUT.
    if (await resolveSyncEncState(workspace.id)) return c.json({ code: 'unsupported_crypto_capability' }, 409);
    const input = c.req.method === 'POST' ? await readJsonBody(c) : undefined;
    const response = await multipart({ workspace: workspace.id, app: '@pg', actor: auth.userNpub },
      'channels', channelId, action, id, input, adapter);
    return Response.json(response);
  });
}

flightDeckPgRouter.get(channelObjects + '/capabilities', transferHandler('capabilities'));
flightDeckPgRouter.post(channelObjects + '/multipart', transferHandler('create'));
flightDeckPgRouter.get(channelObjects + '/multipart/:objectId', transferHandler('status'));
flightDeckPgRouter.post(channelObjects + '/multipart/:objectId/parts', transferHandler('sign'));
flightDeckPgRouter.post(channelObjects + '/multipart/:objectId/complete', transferHandler('complete'));
flightDeckPgRouter.delete(channelObjects + '/multipart/:objectId', transferHandler('abort'));
flightDeckPgRouter.get(channelObjects + '/:objectId', transferHandler('read'));
