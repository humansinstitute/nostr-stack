// UI contract between the workflow runner and the isolated web pilot.
//
// Every UI action the runner performs goes through a selector named here. A static check against the
// web checkout (no browser) reports which selectors exist, so a missing UI capability shows up as an
// exact blocked step instead of a runner workaround. Selectors are agreed with the web UI owner; the
// runner never falls back to store calls or console injection when one is missing.

export type SelectorSpec = {
  /** Playwright selector used at runtime. */
  selector: string;
  /** Literal the static check looks for in index.html. */
  marker: string;
  purpose: string;
  /** Contains an invitation secret, recovery backup or passphrase: always masked, never logged. */
  sensitive?: true;
  /** The marker must occur exactly once in index.html (otherwise the selector is ambiguous and the step is blocked). */
  unique?: true;
};

const testid = (id: string, purpose: string, extra: Partial<SelectorSpec> = {}): SelectorSpec => ({
  selector: `[data-testid="${id}"]`, marker: `data-testid="${id}"`, purpose, ...extra,
});

export const UI = {
  // Existing application controls.
  loginExtension: { selector: 'button.auth-extension', marker: 'auth-option auth-extension', purpose: 'normal NIP-07 sign-in' },
  logout: { selector: 'button:text-is("Log out")', marker: '>Log out</button>', purpose: 'sign out for account switch' },
  connectExisting: { selector: 'button.new-user-alternate:has-text("Connect an existing workspace")', marker: 'class="new-user-alternate"', purpose: 'new-user onboarding: open Connect for an existing workspace or server' },
  newUserOnboarding: { selector: 'section.new-user-onboarding', marker: 'class="modal new-user-onboarding"', purpose: 'signed-in identity without workspaces: opaque new-user onboarding modal' },
  connectClose: { selector: '.connect-modal > button.modal-close', marker: '<button class="modal-close" type="button" @click="$store.chat.closeConnectModal()">', purpose: 'Connect modal close control (normal ×)' },
  workspaceSwitcher: { selector: 'button.sidebar-workspace-trigger', marker: 'class="sidebar-workspace-trigger"', purpose: 'sidebar workspace switcher (opens the menu holding "Add workspace...")', unique: true },
  addWorkspace: { selector: 'button.sidebar-workspace-create', marker: 'class="sidebar-workspace-create"', purpose: 'normal opener of Connect for a signed-in identity after the invite landing closed it', unique: true },
  connectSessionIdentity: testid('connect-pg-session-identity', 'Connect workspace step: the signed-in npub the listed workspaces belong to', { unique: true }),
  connectByoSummary: { selector: 'summary.connect-byo-summary', marker: 'connect-byo-summary', purpose: 'PG mode: expand "Add an existing NStack" to show the URL form' },
  connectUrl: { selector: 'form.connect-manual-form input[type="text"]', marker: 'connect-manual-form', purpose: 'enter NStack URL' },
  connectSubmit: { selector: 'form.connect-manual-form button[type="submit"]', marker: 'connect-manual-form', purpose: 'connect to NStack' },
  connectConfirm: { selector: 'button:text-is("Confirm and verify workspace")', marker: 'Confirm and verify workspace', purpose: 'confirm previewed workspace' },
  createSubmit: { selector: 'footer.connect-modal-actions button.connect-primary-action', marker: 'connect-modal-actions', purpose: 'PG Connect footer primary (Create workspace at step 2; encrypted creates directly)', unique: true },
  workspaceRow: testid('connect-pg-workspace-row', 'select an existing workspace after connect (exact data-workspace-id UUID)'),
  accessGate: { selector: '.workspace-access-modal', marker: 'workspace-access-modal', purpose: 'post-create/join gate: "You\'ve been added" -> Continue loads workspace data' },
  accessGateContinue: testid('workspace-access-continue', 'review Continue: loads the chosen (or only) workspace'),
  accessGateChoice: testid('workspace-access-choice', 'gate workspace row (exact data-workspace-id; restore only, never for a new create)'),
  accessGateConnect: testid('workspace-access-connect', 'review escape: "Connect or create another workspace"'),
  accessGateErrorConnect: testid('workspace-access-error-connect', 'error-step escape (used only while the error step is visible)'),
  newDocScopeToggle: { selector: 'button.new-doc-combobox-toggle[aria-label="Show scope options"]', marker: 'aria-label="Show scope optio', purpose: 'new-document modal scope combobox toggle' },
  newDocChannelToggle: { selector: 'button.new-doc-combobox-toggle[aria-label="Show channel options"]', marker: 'aria-label="Show chann', purpose: 'new-document modal channel combobox toggle' },
  newDocOption: { selector: 'button.new-doc-combobox-option', marker: 'class="new-doc-combobox-option"', purpose: 'new-document combobox option (selects on mousedown)' },
  taskLaneCollapsedTitle: { selector: '.kanban-column.kanban-column-collapsed .kanban-column-title', marker: 'kanban-column-collapsed', purpose: 'collapsed kanban lane title (click bubbles to the header toggle; new tasks land in Backlog)' },
  taskBack: { selector: '.task-detail-panel button.task-back-btn', marker: 'class="task-back-btn"', purpose: 'leave the task detail view back to the board (returnFromTaskDetail)', unique: true },
  docBlockPlaceholder: { selector: '.doc-block-editor-surface .doc-block-placeholder', marker: 'doc-block doc-block-placeholder', purpose: 'empty document: "Start writing…" block placeholder (appendDocBlock)' },
  docBlock: { selector: '.doc-block-editor-surface .doc-block-row .doc-block:not(.doc-block-active)', marker: 'class="doc-block-row"', purpose: 'existing document block (startDocBlockEdit on click)' },
  docBlockEditor: { selector: 'textarea.doc-block-editor', marker: 'class="doc-block-editor"', purpose: 'block editor textarea (commit on Ctrl+Enter or blur)' },
  syncModal: { selector: '.sync-progress-modal-overlay:has(h2:text-is("Full workspace sync"))', marker: '<h2>Full workspace sync</h2>', purpose: 'manual full-sync progress modal: Check access/sync that finds the current key opens it via syncNow and it stays open after completion, intercepting clicks', unique: true },
  syncModalClose: { selector: '.sync-progress-modal-overlay:has(h2:text-is("Full workspace sync")) .sync-progress-modal-header button.modal-close', marker: `x-show="['idle', 'done', 'error'].includes($store.chat.syncSession.phase)"`, purpose: 'the manual sync modal × (shown only when the phase is idle/done/error)', unique: true },
  inboxChatCard: { selector: '.flightdeck-summary-card-chat[role="link"]', marker: 'flightdeck-summary-card flightdeck-summary-card-chat', purpose: 'Deck Inbox CHAT card, one per thread (openAutopilotOverviewThread -> openDeckThread); older originals keep their own card' },
  recentChannelRow: { selector: 'button.deck-recent-channel-row', marker: 'class="deck-recent-channel-row"', purpose: 'Deck Recent channels row: openDeckRecentChannel (chat view + channel + its thread)' },
  docHeader: { selector: '.doc-editor-header', marker: 'class="doc-editor-header"', purpose: 'open document header carrying the E1 markers (data-record-id/e1-state/author)' },
  docTitleDisplay: { selector: '.doc-title-block h1.doc-title-display', marker: 'class="doc-title-display"', purpose: 'open document title (outside the header)' },
  docListItem: { selector: '.doc-item', marker: 'class="doc-item"', purpose: 'Docs list row (no E1 markers; opened by exact title only when no document id is known)' },
  docListRow: { selector: '.doc-item[data-doc-row-type="document"]', marker: ':data-doc-row-type="row.type"', purpose: 'Docs list row identity (public record id + row type) for opening the exact document BEFORE its lazily decrypted title is shown; never a content claim', unique: true },
  threadClose: { selector: '.chat-thread-panel .thread-close-btn', marker: 'class="thread-close-btn"', purpose: 'close the open thread view (it opens after a new-thread send and covers the nav)' },
  threadComposer: { selector: '[data-chat-composer="thread"][contenteditable="true"]:visible', marker: 'data-chat-composer="thread"', purpose: 'reply inside the open thread (Enter sends)' },
  agentMentionRow: { selector: '.mention-result-item[data-mention-type="agent"]', marker: ':data-mention-type="result.type"', purpose: 'mention picker row public identity (type + full npub as data-mention-id) for selecting the exact agent; never a label match', unique: true },
  mentionResult: { selector: '.mention-result-item', marker: 'mention-result-item', purpose: 'structured mention picker result (adds the canonical body tag)' },
  threadCreatePanel: { selector: '.chat-thread-panel.thread-create-mode', marker: "'thread-create-mode': $store.chat.deckThreadComposerOpen", purpose: 'the open New thread composer panel (class bound to deckThreadComposerOpen)', unique: true },
  threadCreateComposer: { selector: '[data-chat-composer="thread"]', marker: 'data-chat-composer="thread"', purpose: 'thread composer element in any edit state (lock check reads its contenteditable)' },
  threadAttachmentInput: { selector: 'input[type="file"][aria-label="Choose photos or files to attach to reply"]', marker: 'aria-label="Choose photos or files to attach to reply"', purpose: 'reply/New-thread composer attachment input (inside the composer menu); disabled in encrypted workspaces', unique: true },
  composer: { selector: '[data-chat-composer][contenteditable="true"]:visible', marker: 'data-chat-composer=', purpose: 'message composer (Enter sends)' },
  newTask: { selector: 'form.task-create-bar [data-new-task-input]', marker: 'data-new-task-input', purpose: 'create task by title (Enter submits)' },
  newDocument: testid('new-doc-button', 'open the new-document modal'),
  newDocTitle: testid('new-doc-title-input', 'new-document modal title'),
  newDocSubmit: testid('new-doc-submit', 'create document from the modal'),
  docModeChip: testid('doc-edit-toggle', 'enter edit mode (lease) and, clicked again, save and exit'),
  docEditor: { selector: '[data-testid="doc-body-input"] .ProseMirror', marker: 'data-testid="doc-body-input"', purpose: 'document body editor' },
  taskDescriptionEdit: testid('task-description-edit', 'open the task description editor'),
  taskDescriptionEditor: { selector: '[data-testid="task-description-input"] .ProseMirror', marker: 'data-testid="task-description-input"', purpose: 'task description editor' },
  taskSave: testid('task-save', 'commit task edits (no blur/Enter commit)'),
  manageWorkspace: testid('manage-workspace-open', 'open workspace settings (avatar menu or sidebar)'),
  avatarMenu: { selector: '[aria-controls="profile-avatar-menu"]', marker: 'aria-controls="profile-avatar-menu"', purpose: 'open the profile/workspace avatar menu' },
  navChat: { selector: 'button.sol-nav-button[aria-label="Chat"]', marker: 'aria-label="Chat"', purpose: 'chat view (only when chat navigation is enabled)' },
  navDeck: { selector: 'button.sol-nav-button[aria-label="Deck"]', marker: 'class="sol-nav-button" aria-label="Deck"', purpose: 'Deck home (threads; New thread)' },
  navTasks: { selector: 'button.sol-nav-button[aria-label="Tasks"]', marker: 'class="sol-nav-button" aria-label="Tasks"', purpose: 'Tasks view (task create bar, task rows)' },
  navDocs: { selector: 'button.sol-nav-button[aria-label="Artefacts"]', marker: 'class="sol-nav-button" aria-label="Artefacts"', purpose: 'Artefacts view (documents)' },
  groupsMembersTab: { selector: 'button:text-is("Groups & Members")', marker: 'Groups &amp; Members', purpose: 'Settings tab holding the members list (admins)' },
  membersTab: { selector: '#access-tab-members', marker: 'access-tab-members', purpose: 'members sub-tab' },
  // Harness 35 writer-permission fixture (selectors proven live by the driver, agents-enroll/RESULT.md).
  groupsTab: { selector: '#access-tab-groups', marker: 'id="access-tab-groups"', purpose: 'Groups & Members -> Groups sub-tab', unique: true },
  groupCard: { selector: 'li.access-group-card', marker: 'access-card access-group-card', purpose: 'one group card (h4 = group name)', unique: true },
  groupMemberSelect: { selector: 'select[id^="access-group-member-"]', marker: ':id="`access-group-member-${group.group_id}`"', purpose: 'per-group select of existing workspace members (option value = exact npub)', unique: true },
  groupMemberAdd: { selector: 'button:text-is("Add")', marker: '@click="$store.chat.addPgGroupMember(group.group_id)"', purpose: 'Add in the same group member row (normal addPgGroupMember)', unique: true },
  memberRemovePreview: { selector: '[data-testid="workspace-member-admin"] button:text-is("Preview removal")', marker: 'Preview removal', purpose: 'preview affected access before removal' },
  memberRemoveNpub: { selector: '[data-testid="workspace-member-admin"] label:has-text("to confirm removal") input.access-member-npub', marker: 'to confirm removal<input class="new-group-input access-member-npub"', purpose: 'type the member full npub to confirm removal (not the agent-manager confirm input)', unique: true },
  memberRemoveConfirm: { selector: '[data-testid="workspace-member-admin"] button.btn-danger', marker: 'confirmPgMemberRemoval', purpose: 'confirm removal' },
  notice: testid('e1-notice', 'Encryption card result text'),
  settingsTabEncryption: testid('settings-tab-encryption', 'Settings > Encryption (key holders incl. non-admins)'),
  paletteOpen: testid('command-palette-open', 'open the command palette (search)'),
  newThread: { selector: 'button[aria-label="New thread"]', marker: 'aria-label="New thread"', purpose: 'open thread composer' },
  writeContext: { selector: '.write-context-modal', marker: 'write-context-modal', purpose: 'New thread from the All view: choose scope + writable channel' },
  writeContextScope: { selector: '.write-context-modal select[x-model="$store.chat.writeContextScopeId"]', marker: 'x-model="$store.chat.writeContextScopeId"', purpose: 'thread scope select' },
  writeContextChannel: { selector: '.write-context-modal select[x-ref="writeContextChannelSelect"]', marker: 'x-ref="writeContextChannelSelect"', purpose: 'thread channel select' },
  writeContextContinue: { selector: '.write-context-modal button.btn-confirm', marker: 'confirmWriteContextModal()', purpose: 'confirm the chosen scope/channel' },
  memberAdmin: testid('workspace-member-admin', 'member list for API removal'),
  // Encrypted workspace controls present in the UI owner's in-progress source.
  createEncrypted: testid('connect-create-encrypted', 'choose encrypted on workspace creation'),
  joinBanner: testid('e1-join-banner', 'invite link landing'),
  acceptInvite: testid('e1-accept-invite', 'recipient accepts invite'),
  checkAccess: testid('e1-check-access', 'recipient re-checks grant'),
  accessCard: testid('e1-access-card', 'encryption panel'),
  status: testid('e1-status', 'custody state text'),
  sync: testid('e1-sync', 'reconcile with server state'),
  unlock: testid('e1-unlock', 'unlock on this device'),
  lock: testid('e1-lock', 'lock on this device'),
  rotate: testid('e1-rotate', 'manual key rotation: opens the recipient preview'),
  rotationPreview: testid('e1-rotation-preview', 'rotation recipients preview'),
  rotateConfirm: testid('e1-rotate-confirm', 'confirm rotation'),
  retrySharing: testid('e1-retry-sharing', 'undelivered roll grants (count); gone after delivery'),
  retry: testid('e1-retry', 'retry unconfirmed policy change'),
  // H62: manual Resend of the author's own failed message (web index.html chat/thread message actions; chat-message-manager.js canResendMessage).
  messageActionsToggle: { selector: 'button.chat-msg-actions-toggle', marker: 'class="chat-msg-actions-toggle"', purpose: 'message actions menu (⋮) of one message row' },
  messageResend: { selector: '.chat-msg-actions-popover button:text-is("Resend")', marker: '$store.chat.resendFailedMessage(', purpose: 'normal Resend of the own failed message (replays the frozen command)' },
  threadCreateError: { selector: 'p.thread-create-error[role="alert"]', marker: 'thread-create-error', purpose: 'Deck new-thread composer error line (shown while the composer is open and a send failed)' },
  messageFailed: { selector: '.chat-status-dot-failed, .thread-status-dot-failed', marker: 'chat-status-dot-failed', purpose: 'failed send indicator of one message row' },
  inviteForm: testid('e1-invite-form', 'invite form'),
  inviteLink: testid('e1-invite-link', 'invite link value (secret fragment)', { sensitive: true }),
  refreshPending: testid('e1-refresh-pending', 'refresh pending recipients'),
  confirmAccess: testid('e1-confirm-access', 'confirm recipient and share'),
  exportBackup: testid('e1-export-backup', 'create recovery backup'),
  restoreBackup: testid('e1-restore-backup', 'restore recovery backup'),
  // Requested from the UI owner (S1-S13 in the handoff PATH.md).
  inviteNpub: testid('e1-invite-npub', 'S1 recipient npub input'),
  inviteKindAgent: testid('e1-invite-kind-agent', 'invite an agent (member kind agent; default is person)'),
  inviteSubmit: testid('e1-invite-submit', 'S1 create invite link'),
  pendingItem: testid('e1-pending-item', 'S2 pending recipient row with data-recipient-npub'),
  shareHistory: testid('e1-share-history', 'S2 share history checkbox'),
  backupPassphrase: testid('e1-backup-passphrase', 'S3 backup passphrase', { sensitive: true }),
  backupText: testid('e1-backup-text', 'S3 exported backup', { sensitive: true }),
  restoreText: testid('e1-restore-text', 'S3 restore input', { sensitive: true }),
  // Harness 48: the backup/restore controls sit inside the Encryption card's native <details class="e1-recovery"> (closed by default; web index.html).
  recoveryBackupSummary: { selector: '[data-testid="e1-access-card"] details.e1-recovery > summary', marker: '<details class="e1-recovery">', purpose: 'H48 Recovery backup disclosure (opened before the passphrase)', unique: true },
  workspaceIdAttr: { selector: '[data-testid="e1-access-card"][data-workspace-id]', marker: 'data-workspace-id', purpose: 'S4 non-secret workspace UUID for evidence' },
  recordRow: { selector: '[data-e1-state]', marker: 'syncE1RowAttrs', purpose: 'S5 rendered record: syncE1RowAttrs reactively projects data-record-id, data-e1-state and (verified only) data-author-npub' },
  unsupported: testid('e1-unsupported', 'S6 reason shown for disabled encrypted actions'),
  staleInstruction: testid('e1-stale-instruction', 'S7 server stale instruction notice (time expiry; must NOT appear after a roll)'),
  withheldInstruction: testid('e1-withheld-instruction', 'S7 local notice: content re-sealed after a key change, agent request held back'),
  withheldAskAgain: testid('e1-withheld-ask-again', 'S7 explicit same-author Ask again for a held-back request (one deferred initial instruction)'),
  composerLocked: testid('e1-composer-locked', 'S8 composer disabled while locked or without grant'),
  memberRemove: testid('member-remove', 'S9 remove member with data-member-npub'),
  pendingChange: testid('e1-pending-change', 'S10 uncertain prepared policy indicator'),
  // Harness 47 (rotation completion fence): Encryption card state the app already renders (web index.html e1-access-card section; no testids there).
  panelBusy: { selector: '[data-testid="e1-access-card"] p[role="status"][x-show="$store.chat.e1PanelBusy"]', marker: 'x-show="$store.chat.e1PanelBusy">', purpose: 'H47 Encryption card busy ("Working…") while an E1 action runs', unique: true },
  panelError: { selector: '[data-testid="e1-access-card"] p[role="alert"][x-show="$store.chat.e1PanelError"]', marker: 'x-show="$store.chat.e1PanelError"', purpose: 'H47 Encryption card action error (e1Run catch)' },
  securityAlert: { selector: '[data-testid="e1-access-card"] p[role="alert"][x-show="$store.chat.e1SecurityAlert"]', marker: 'x-show="$store.chat.e1SecurityAlert"', purpose: 'H47 Encryption card security alert', unique: true },
  verifyFailed: testid('e1-verify-failed', 'S11 placeholder for unverifiable records'),
  searchInput: testid('global-search-input', 'S12 search input'),

} as const satisfies Record<string, SelectorSpec>;
export type UiKey = keyof typeof UI;

export const SENSITIVE_SELECTORS: readonly string[] = Object.values(UI).filter((spec) => 'sensitive' in spec && spec.sensitive).map((spec) => spec.selector);

/** Static presence check against the web checkout's index.html (read-only). */
export function checkSelectors(indexHtml: string): { present: UiKey[]; missing: UiKey[] } {
  const present: UiKey[] = [];
  const missing: UiKey[] = [];
  for (const [key, spec] of Object.entries(UI) as [UiKey, SelectorSpec][]) {
    const count = indexHtml.split(spec.marker).length - 1;
    (count > 0 && (!spec.unique || count === 1) ? present : missing).push(key);
  }
  return { present, missing };
}

export type StepStatus = 'pass' | 'fail' | 'blocked' | 'untested';
export type StepSpec = { id: string; milestone: 1 | 2 | 3; title: string; needs: UiKey[]; assertion: string; after?: string[] };

// Milestone 3 = deliberate failure scenarios after the happy flow.
export const STEPS: readonly StepSpec[] = [
  { id: 'M1.1', milestone: 1, title: 'A creates new encrypted workspace through Connect', needs: ['loginExtension', 'connectExisting', 'connectByoSummary', 'connectUrl', 'connectSubmit', 'createEncrypted', 'createSubmit', 'accessGate', 'accessGateContinue', 'accessGateConnect', 'accessGateErrorConnect', 'manageWorkspace', 'settingsTabEncryption', 'accessCard', 'status', 'workspaceIdAttr'], assertion: 'status unlocked; server workspace name neutral; canaries absent server-side' },
  { id: 'M1.2', after: ['M1.1'], milestone: 1, title: 'A sends message, creates task and doc with private canaries', needs: ['newThread', 'writeContext', 'writeContextScope', 'writeContextChannel', 'writeContextContinue', 'composer', 'threadClose', 'taskLaneCollapsedTitle', 'taskBack', 'newDocScopeToggle', 'newDocChannelToggle', 'newDocOption', 'newTask', 'taskDescriptionEdit', 'taskDescriptionEditor', 'taskSave', 'newDocument', 'newDocTitle', 'newDocSubmit', 'docModeChip', 'docEditor', 'docBlockPlaceholder', 'docBlock', 'docBlockEditor', 'recordRow', 'docHeader', 'docTitleDisplay', 'docListItem', 'docListRow'], assertion: 'rendered content equals canaries; verified author A' },
  { id: 'M1.3', after: ['M1.2'], milestone: 1, title: 'A invites B; B opens link and stays locked', needs: ['loginExtension', 'inviteNpub', 'inviteSubmit', 'inviteLink', 'newUserOnboarding', 'connectExisting', 'connectClose', 'joinBanner', 'acceptInvite', 'composerLocked', 'workspaceSwitcher', 'addWorkspace', 'connectByoSummary', 'connectUrl', 'connectSubmit', 'connectSessionIdentity', 'workspaceRow', 'accessGate', 'accessGateChoice', 'accessGateContinue', 'manageWorkspace', 'settingsTabEncryption', 'accessCard', 'navDeck', 'newThread', 'writeContext', 'writeContextScope', 'writeContextChannel', 'writeContextContinue', 'threadCreatePanel', 'threadCreateComposer', 'threadClose', 'threadAttachmentInput', 'groupsMembersTab', 'groupsTab', 'groupCard', 'groupMemberSelect', 'groupMemberAdd', 'inviteKindAgent', 'notice', 'refreshPending'], assertion: 'B holds effective People Contribute (channel.write, task.update, doc.write) before any key grant; B composers disabled; no canary in B DOM or storage' },
  { id: 'M1.4', after: ['M1.3'], milestone: 1, title: 'A confirms B with history; B unlocks and reads history', needs: ['refreshPending', 'pendingItem', 'shareHistory', 'confirmAccess', 'notice', 'checkAccess', 'recordRow', 'docHeader', 'docTitleDisplay', 'docListItem', 'sync', 'manageWorkspace', 'settingsTabEncryption', 'accessCard', 'inboxChatCard', 'navDeck', 'newThread', 'threadClose', 'syncModal', 'syncModalClose', 'docListRow'], assertion: 'B renders all earlier canaries with verified author A' },
  { id: 'M1.5', after: ['M1.4'], milestone: 1, title: 'B edits task description and document body; A sees both edits by B', needs: ['taskDescriptionEdit', 'taskDescriptionEditor', 'taskSave', 'docModeChip', 'docEditor', 'docBlockPlaceholder', 'docBlock', 'docBlockEditor', 'recordRow', 'docHeader', 'docTitleDisplay', 'docListItem', 'docListRow'], assertion: 'A renders editByB canary authored by B' },
  { id: 'M1.6', after: ['M1.2'], milestone: 1, title: 'Member-without-grant profile C (invited, never confirmed) cannot read, compose, use workspace composer attachments or search', needs: ['loginExtension', 'inviteNpub', 'inviteSubmit', 'inviteLink', 'newUserOnboarding', 'connectExisting', 'connectClose', 'joinBanner', 'acceptInvite', 'composerLocked', 'paletteOpen', 'searchInput', 'workspaceSwitcher', 'addWorkspace', 'connectByoSummary', 'connectUrl', 'connectSubmit', 'connectSessionIdentity', 'workspaceRow', 'accessGate', 'accessGateChoice', 'accessGateContinue', 'manageWorkspace', 'settingsTabEncryption', 'accessCard', 'navDeck', 'newThread', 'writeContext', 'writeContextScope', 'writeContextChannel', 'writeContextContinue', 'threadCreatePanel', 'threadCreateComposer', 'threadClose', 'threadAttachmentInput', 'groupsMembersTab', 'groupsTab', 'groupCard', 'groupMemberSelect', 'groupMemberAdd', 'inviteKindAgent', 'notice', 'refreshPending'], assertion: 'C holds effective People Contribute (channel.write) and NO key grant; no canary in C DOM, IndexedDB or localStorage; composer disabled; workspace composer attachment controls unavailable (Files UI is gate-enforced, not UI-guarded; no runtime file upload qualified)' },
  { id: 'M1.7', after: ['M1.4'], milestone: 1, title: 'B locks then switches account; local plaintext purged', needs: ['lock', 'unlock', 'logout', 'avatarMenu', 'connectClose', 'syncModal', 'syncModalClose', 'loginExtension', 'recordRow', 'inboxChatCard', 'navDeck', 'newThread', 'threadClose', 'accessGate', 'accessGateChoice', 'accessGateContinue', 'manageWorkspace', 'settingsTabEncryption', 'accessCard', 'workspaceSwitcher', 'addWorkspace', 'connectExisting', 'connectByoSummary', 'connectUrl', 'connectSubmit', 'connectSessionIdentity', 'workspaceRow'], assertion: 'no canary plaintext in B IndexedDB, localStorage or search' },
  { id: 'M1.8', after: ['M1.4'], milestone: 1, title: 'A rotates while B offline; B accepts single missed roll', needs: ['rotate', 'rotationPreview', 'rotateConfirm', 'retrySharing', 'sync', 'notice', 'navChat', 'recordRow', 'recentChannelRow', 'syncModal', 'syncModalClose', 'accessCard', 'workspaceIdAttr', 'status', 'pendingChange', 'retry', 'panelBusy', 'panelError', 'securityAlert'], assertion: 'B (offline during roll) gets the durable roll grant: status "Key held on this device", renders postRollMessage verified; A shows no undelivered roll grants' },
  { id: 'M1.9', after: ['M1.2'], milestone: 1, title: 'A exports backup; fresh profile A2 restores', needs: ['accessGate', 'accessGateChoice', 'accessGateContinue', 'backupPassphrase', 'exportBackup', 'backupText', 'workspaceRow', 'restoreText', 'restoreBackup', 'recordRow', 'docHeader', 'docTitleDisplay', 'docListItem', 'inboxChatCard', 'navDeck', 'newThread', 'threadClose', 'docListRow', 'manageWorkspace', 'settingsTabEncryption', 'accessCard', 'recoveryBackupSummary', 'accessGateErrorConnect', 'avatarMenu'], assertion: 'A2 renders history canaries' },
  { id: 'M1.10', after: ['M1.4'], milestone: 1, title: 'A removes B without rotation; B fresh API denied', needs: ['sync', 'groupsMembersTab', 'membersTab', 'memberRemove', 'memberAdmin', 'memberRemovePreview', 'memberRemoveNpub', 'memberRemoveConfirm', 'syncModal', 'syncModalClose'], assertion: 'no fresh 2xx naming any protected id; >=1 denial; no streams used (else dedicated probe); no forced roll; afterRevokeByA never renders on B; retained earlier DOM copy accepted' },
  { id: 'M1.11', milestone: 1, title: 'Server-side canary scan, signer audit, live/sibling diff', needs: [], assertion: 'zero server-visible canary hits; no key material in pages' },
  { id: 'M2.0', milestone: 2, title: 'AP boot gate: restricted executor, real Pi + pinned model, private tmpfs, no swap, fresh egress', needs: [], assertion: 'env flag + model env; tmpfs noexec 0700 at executor dir; memory == memory-swap; pi present; not the deterministic executor; model-smoke passed after AP start' },
  { id: 'M2.1', after: ['M2.0'], milestone: 2, title: 'Bot joins: UI invite (membership), token over stdin to AP accept-invite, holder confirms exact bot npub, AP self-installs', needs: ['loginExtension', 'createEncrypted', 'inviteKindAgent', 'inviteNpub', 'inviteSubmit', 'inviteLink', 'refreshPending', 'pendingItem', 'shareHistory', 'confirmAccess', 'groupsMembersTab', 'groupsTab', 'groupCard', 'groupMemberSelect', 'groupMemberAdd'], assertion: 'bot invited as kind agent (actor kind agent); AP subscription via supported nstack-connect observed active before accept-invite; token matches workspace/inviter/Tower; body keys exactly botNpub+inviteToken; pending invite state installed; bot holds effective Agents Contribute (channel.write) through the normal Groups UI' },
  { id: 'M2.2', after: ['M2.1'], milestone: 2, title: 'Bot answers from the earlier encrypted thread fact via thread_read', needs: ['newThread', 'composer', 'threadComposer', 'mentionResult', 'recordRow', 'agentMentionRow'], assertion: 'one verified bot reply carrying the fact suffix; binding judge (single claim/session, audit execution_id, digest, broker count) and emission counts clean; audit actions only thread_read' },
  { id: 'M2.3', after: ['M2.2'], milestone: 2, title: 'Egress re-proved after an owned AP restart with the model active', needs: [], assertion: 'new StartedAt later; fresh egress-probe zero failures incl model and gate namespaces' },
  { id: 'F.1', after: ['M1.1'], milestone: 3, title: 'Tampered ciphertext/author/route/metadata on pulled rows is never rendered as verified', needs: ['recordRow', 'syncModal', 'syncModalClose', 'accessCard', 'refreshPending', 'pendingItem', 'confirmAccess', 'notice', 'inviteKindAgent', 'inviteLink', 'inviteNpub', 'inviteSubmit', 'loginExtension', 'joinBanner', 'newUserOnboarding', 'connectExisting', 'connectClose', 'acceptInvite', 'checkAccess', 'workspaceSwitcher', 'addWorkspace', 'connectByoSummary', 'connectUrl', 'connectSubmit', 'connectSessionIdentity', 'workspaceRow', 'accessGate', 'accessGateChoice', 'accessGateContinue', 'accessGateErrorConnect', 'avatarMenu', 'manageWorkspace', 'settingsTabEncryption', 'status', 'unlock', 'inboxChatCard', 'navDeck', 'newThread', 'threadClose', 'composer', 'writeContext', 'writeContextScope', 'writeContextChannel', 'writeContextContinue'], assertion: 'tampered record shows unverifiable/verify-failed, its canary never renders, no follow-up write; clean pull restores' },
  { id: 'F.2', after: ['M1.1'], milestone: 3, title: 'Accepted new-thread write whose response is lost reconciles without a duplicate after the manual Send again', needs: ['composer', 'recordRow', 'threadComposer', 'threadCreateError', 'messageActionsToggle', 'messageFailed'], assertion: 'manual retry contract (no automatic recovery claimed): the retained Deck new-thread composer (open, error shown) is the exact lost write (request id = M record, M channel, workspace, same body) and the failed draft row (no thread id) keeps its frozen E1 command (synced before the click = healed-without-resend); afterwards the composer is closed and the opened thread is the M thread; ONE normal Send again sends exactly one identical POST; Tower answers 200 replayed:true with the original receipt; one server revision, one verified record, no failed row, no duplicate after the window' },
  { id: 'F.3', after: ['M1.1'], milestone: 3, title: 'Browser crash after an accepted rotation POST whose response is lost', needs: ['rotate', 'rotationPreview', 'rotateConfirm', 'pendingChange', 'retry', 'retrySharing', 'syncModal', 'syncModalClose', 'accessCard', 'status', 'unlock', 'sync', 'notice'], assertion: 'reopened profile returns to the exact workspace (Unlock if locked; current key NOT required before the Retry) and shows the pending change + Retry; ONE Retry either replays the identical frozen policy bytes (2xx, accepted_policy_event_id = held) or reconciles with zero policy POSTs; head policy_event_id = the held signed event, held id once in policies[], one policy and generation exactly +1, one server commit, pending/Retry/retry-sharing hidden; current key only after the Retry (Check access notice + Key held)' },
  { id: 'F.6a', after: ['M2.2'], milestone: 3, title: 'Offline instruction while another device of the same identity rolls the key: content re-sealed under the new key, agent request withheld locally (no Tower instruction, no claim); explicit Ask again sends one deferred initial instruction; exactly one reply', needs: ['accessGate', 'accessGateChoice', 'accessGateContinue', 'threadComposer', 'mentionResult', 'backupPassphrase', 'exportBackup', 'backupText', 'restoreText', 'restoreBackup', 'workspaceRow', 'rotate', 'rotateConfirm', 'staleInstruction', 'withheldInstruction', 'withheldAskAgain', 'sync', 'syncModal', 'syncModalClose', 'agentMentionRow', 'accessCard', 'workspaceIdAttr', 'status', 'notice', 'rotationPreview', 'pendingChange', 'retry', 'panelBusy', 'panelError', 'securityAlert', 'manageWorkspace', 'settingsTabEncryption', 'recoveryBackupSummary', 'accessGateErrorConnect', 'threadClose', 'avatarMenu'], assertion: 'after a 409 authority_changed and a receipt check (404), exactly one revision of the question at the rolled generation/epoch with zero instructions; withheld notice on that row, no stale notice; no claim, outcome or model connection; one Ask again gives exactly one admitted deferred initial instruction (empty parent) for that message, its claim completes and exactly one bot reply (needs web 2811 / WEB44)' },
  { id: 'F.6b', after: ['M2.2'], milestone: 3, title: 'Policy roll after admission while the bot is paused: refused, no claim, no reply', needs: ['threadComposer', 'mentionResult', 'rotate', 'rotateConfirm', 'agentMentionRow', 'accessCard', 'workspaceIdAttr', 'status', 'notice', 'rotationPreview', 'pendingChange', 'retry', 'panelBusy', 'panelError', 'securityAlert'], assertion: 'AP refusal outcome for the instruction; no completed claim; no bot reply in the observation window' },
  { id: 'F.4', after: ['M2.2'], milestone: 3, title: 'AP restart mid-claim (Pi: model held; deterministic: AP reasoner hold); same execution resumes once', needs: ['threadComposer', 'mentionResult', 'agentMentionRow'], assertion: 'Pi: claim lease 1 observed under the model hold; deterministic: TTL > hold bound + restart margin, then claim lease 1 + exactly one hold-observed for that execution + zero tool audits/bot revisions + no model connection before the restart. After the real restart: same execution_id, lease 2 completes, (deterministic: exactly one thread_read bound to it, no hold record, hold file gone), exactly one bot reply; fresh egress after restart' },
  { id: 'F.5', after: ['M2.2'], milestone: 3, title: 'Queued instruction, then bot removal before execution: nothing runs', needs: ['threadComposer', 'mentionResult', 'groupsMembersTab', 'membersTab', 'memberRemove', 'memberRemovePreview', 'memberRemoveNpub', 'memberRemoveConfirm', 'agentMentionRow'], assertion: 'instruction admitted and unclaimed while locked; after removal and release: no claim, no model connection, no reply' },
];

/** A step runs only when every prerequisite passed; otherwise it is blocked by that prerequisite. */
export function prerequisiteBlock(step: StepSpec, results: ReadonlyMap<string, StepStatus>): string | null {
  const unmet = (step.after ?? []).filter((id) => results.get(id) !== 'pass');
  return unmet.length ? `prerequisite not passed: ${unmet.map((id) => `${id}=${results.get(id) ?? 'not run'}`).join(', ')}` : null;
}

type TimedUrl = { at: string; url: string };
type SocketOpen = { at: string; url: string; allowed: boolean };
type TimedResponse = TimedUrl & { status: number };

// Tower routes that are public by design and carry no workspace data.
export const PUBLIC_TOWER_PATHS: readonly RegExp[] = [/^\/health$/, /^\/version$/, /^\/\.well-known\/nstack\.json$/, /^\/openapi\.json$/, /^\/docs$/, /^\/setup$/, /^\/ui(\/|$)/];

const ID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64}/gi;

/**
 * Identifiers that name the workspace's protected resources: the workspace UUID plus every UUID or
 * 64-hex id (records, documents, storage objects, groups) seen in URLs that addressed the workspace
 * before removal.
 */
export function protectedIds(seen: readonly TimedUrl[], workspaceId: string, revokedAt: string): Set<string> {
  const ids = new Set<string>([workspaceId.toLowerCase()]);
  for (const row of seen) {
    if (row.at > revokedAt || !row.url.toLowerCase().includes(workspaceId.toLowerCase())) continue;
    for (const match of row.url.matchAll(ID_PATTERN)) ids.add(match[0].toLowerCase());
  }
  return ids;
}

/** After removal, every fresh 2xx naming any protected id is a leak (retained earlier copies are accepted). */
export function postRevocationLeaks(responses: readonly TimedResponse[], ids: ReadonlySet<string>, revokedAt: string): { url: string; status: number }[] {
  return responses
    .filter((r) => r.at > revokedAt && r.status >= 200 && r.status < 300 && [...ids].some((id) => r.url.toLowerCase().includes(id)))
    .map((r) => ({ url: new URL(r.url).pathname, status: r.status }));
}

/** Fresh 2xx that are neither public nor addressed to a protected id: recorded for review, not judged. */
export function unclassifiedAfterRevocation(responses: readonly TimedResponse[], ids: ReadonlySet<string>, revokedAt: string): string[] {
  return responses
    .filter((r) => r.at > revokedAt && r.status >= 200 && r.status < 300)
    .map((r) => new URL(r.url))
    .filter((u) => !PUBLIC_TOWER_PATHS.some((re) => re.test(u.pathname)) && ![...ids].some((id) => u.toString().toLowerCase().includes(id)))
    .map((u) => u.pathname);
}

/** Positive evidence: at least one fresh request naming a protected id was denied after removal. */
export function postRevocationDenials(responses: readonly TimedResponse[], ids: ReadonlySet<string>, revokedAt: string): number {
  return responses.filter((r) => r.at > revokedAt && (r.status === 401 || r.status === 403 || r.status === 404) && [...ids].some((id) => r.url.toLowerCase().includes(id))).length;
}

/** Socket URL for evidence: scheme, host, path and query KEYS only (values, e.g. the Vite dev ws token, are never kept). */
export function redactSocketUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const keys = [...url.searchParams.keys()];
    return `${url.protocol}//${url.host}${url.pathname}${keys.length ? `?${keys.map((k) => `${encodeURIComponent(k)}=<redacted>`).join('&')}` : ''}${url.hash ? '#<redacted>' : ''}`;
  } catch { return 'unparseable'; }
}

/** The only frames the Vite dev client exchanges on an idle socket (web 9d24b23 served by web-server.mjs; vite 6.4.1 /@vite/client). Exact bytes. */
const DEV_CLIENT_FRAMES: Readonly<Record<string, string>> = { received: '{"type":"connected"}', sent: '{"type":"ping"}' };
const DEV_CLIENT_TOKEN = /^[A-Za-z0-9_-]{8,64}$/;
type SocketFrame = { at: string; url: string; direction: string; payload: string };

/**
 * Harness 49 rev2: judges WebSockets from the route layer's OPEN log, cross-checked with captured frames, both keyed by exact full URL.
 * Denied opens (closed by the egress boundary before connecting) are counted separately, not as streams. An allowed URL is dev-client
 * housekeeping ONLY IF: it is the profile's own web origin mapped http->ws / https->wss, path exactly "/", no credentials or hash, the query is
 * exactly one `token` parameter (Vite dev ws token); it has at least one frame; EVERY frame is exactly {"type":"connected"} received or
 * {"type":"ping"} sent; and the received "connected" count equals the number of allowed opens (one per connection). Frames on a URL without an
 * observed allowed open, zero-frame allowed sockets and everything else are unverified (fail-closed). Reports carry redacted URLs only.
 */
export function classifySockets(opens: readonly SocketOpen[], frames: readonly SocketFrame[], webOrigin: string): {
  unverified: string[]; housekeeping: { socket: string; opens: number; received: number; sent: number }[]; egressDenied: Record<string, number>;
} {
  const web = new URL(webOrigin);
  const expectedProtocol = web.protocol === 'https:' ? 'wss:' : web.protocol === 'http:' ? 'ws:' : '';
  const egressDenied: Record<string, number> = {};
  const allowedOpens = new Map<string, number>();
  for (const open of opens) {
    if (open.allowed) allowedOpens.set(open.url, (allowedOpens.get(open.url) ?? 0) + 1);
    else { const label = redactSocketUrl(open.url); egressDenied[label] = (egressDenied[label] ?? 0) + 1; }
  }
  const framesByUrl = new Map<string, SocketFrame[]>();
  for (const frame of frames) framesByUrl.set(frame.url, [...(framesByUrl.get(frame.url) ?? []), frame]);
  const unverified: string[] = [];
  const housekeeping: { socket: string; opens: number; received: number; sent: number }[] = [];
  for (const url of framesByUrl.keys()) if (!allowedOpens.has(url)) unverified.push(`${redactSocketUrl(url)} (frames without an observed allowed open)`);
  for (const [raw, count] of allowedOpens) {
    const label = redactSocketUrl(raw);
    const seen = framesByUrl.get(raw) ?? [];
    let url: URL;
    try { url = new URL(raw); } catch { unverified.push(`${label} (unparseable socket URL)`); continue; }
    const params = [...url.searchParams];
    const received = seen.filter((f) => f.direction === 'received').length;
    const problem = !expectedProtocol || url.protocol !== expectedProtocol || url.host !== web.host ? 'not the profile web origin'
      : url.pathname !== '/' ? 'path is not /'
      : url.username || url.password || url.hash ? 'credentials or hash'
      : params.length !== 1 || params[0]![0] !== 'token' || !DEV_CLIENT_TOKEN.test(params[0]![1]) ? 'query is not exactly the dev ws token'
      : seen.length === 0 ? 'opened, no frames'
      : seen.some((f) => !Object.hasOwn(DEV_CLIENT_FRAMES, f.direction) || DEV_CLIENT_FRAMES[f.direction] !== f.payload) ? 'frame is not exact dev-client connected/ping'
      : received !== count ? `connected frames ${received} != allowed opens ${count}`
      : '';
    if (problem) { unverified.push(`${label} (${problem})`); continue; }
    housekeeping.push({ socket: label, opens: count, received, sent: seen.length - received });
  }
  return { unverified, housekeeping, egressDenied };
}

/** Streaming endpoints the profile opened at any time (SSE/WebSocket); frames are not inspectable here. */
export function streamsUsed(responses: readonly TimedUrl[], socketUrls: readonly string[]): string[] {
  return [...new Set([...responses.filter((r) => /\/(events|stream)(\/|$|\?)/.test(new URL(r.url).pathname)).map((r) => new URL(r.url).pathname), ...socketUrls])];
}

/**
 * Removal must not roll the key: no policy POST by anyone after removal, and the policy generation the
 * remaining holder observes after removal equals the one before. Needs at least one state body on each side.
 */
export function forcedRollProblems(requests: readonly (TimedUrl & { method: string })[], stateBodies: readonly (TimedUrl & { body: string })[], revokedAt: string): string[] {
  const problems: string[] = [];
  const posts = requests.filter((r) => r.at > revokedAt && r.method === 'POST' && /\/encryption\/policy(\?|$)/.test(new URL(r.url).pathname));
  if (posts.length) problems.push(`${posts.length} policy change request(s) after removal (forced roll)`);
  const generation = (body: string) => { const m = body.match(/"policy_generation"\s*:\s*(\d+)/); return m ? Number(m[1]) : null; };
  const before = stateBodies.filter((b) => b.at <= revokedAt).map((b) => generation(b.body)).filter((g): g is number => g !== null).at(-1);
  const after = stateBodies.filter((b) => b.at > revokedAt).map((b) => generation(b.body)).filter((g): g is number => g !== null).at(-1);
  if (before === undefined || after === undefined) problems.push('policy generation not observed both before and after removal');
  else if (after !== before) problems.push(`policy generation changed on removal (${before} -> ${after})`);
  return problems;
}

export function blockedSteps(missing: readonly UiKey[]): { id: string; missing: UiKey[] }[] {
  return STEPS.map((step) => ({ id: step.id, missing: step.needs.filter((key) => missing.includes(key)) })).filter((row) => row.missing.length > 0);
}
