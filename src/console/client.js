import { getPublicKey, nip19, finalizeEvent, nip44 } from '/ui/assets/crypto.js?v=2';
let API_BASE = "__API_BASE__";
let apiTransport=null, shellConnection=null, shellTransport=null, shellVerifier=null;
let signerQueue = Promise.resolve();
let consoleSigner=null, consoleSecret, resumeTimer, loginCompleted=false;
let adminContinuation;
try{adminContinuation=JSON.parse(sessionStorage.getItem('nstack.admin-continuation')||'null');sessionStorage.removeItem('nstack.admin-continuation');if(!adminContinuation||nip19.decode(adminContinuation.npub).type!=='npub')adminContinuation=null;}catch{adminContinuation=null;}
const currentSigner=()=>consoleSigner||window.nostr;
function clearConsoleSecret(){consoleSecret?.fill(0);consoleSecret=undefined;consoleSigner=null;$('loginSecret').value='';}
window.addEventListener('pagehide',clearConsoleSecret);
window.addEventListener('pageshow',event=>{if(event.persisted)disconnect();});
function withSigner(action) {
  const result = signerQueue.then(action);
  // A denied request must not prevent a later explicit approval attempt.
  signerQueue = result.catch(() => {});
  return result;
}
const $ = (id) => document.getElementById(id);
const state = { pubkey: null, npub: null, workspaces: [], active: null, generation: 0, session: 0, view: 'overview', apps: [], offset: 0, review: null, connecting: false, backendMode: null };
const ownerOf = (w) => w?.kind === 'core' ? 'core:' + w.workspace_id : w?.kind === 'typed' ? 'typed:' + w.workspace_id : w?.workspace_owner_npub;
const text = (tag, value, className) => { const el = document.createElement(tag); el.textContent = value ?? ''; if (className) el.className = className; return el; };
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function bytes(value) { if (value == null || !Number.isFinite(Number(value))) return 'Unavailable'; const n = Number(value); return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
function details(entries) { const dl = document.createElement('dl'); for (const [label, value] of entries) { dl.append(text('dt', label), text('dd', value ?? 'Unavailable')); } return dl; }
function empty(target, message) { $(target).replaceChildren(text('p', message, 'empty')); }
function button(label, action, className) { const b = text('button', label, className); b.type = 'button'; b.addEventListener('click', () => run(b, action)); return b; }
async function run(control, action) {
  if (control.disabled) return;
  const session = state.session, generation = state.generation;
  control.disabled = true;
  try { await action(); }
  catch (e) {
    if (control.id === 'connect' || (session === state.session && still(generation))) {
      const message = e.message || 'Request failed. Try again.';
      status(message, true);
      const dialog = control.closest('dialog');
      if (dialog?.open) {
        let error = dialog.querySelector('.action-error');
        if (!error) { error = text('p', '', 'action-error'); error.setAttribute('role', 'alert'); dialog.append(error); }
        error.textContent = message;
      }
    }
  } finally { control.disabled = false; }
}
const still = (generation) => state.generation === generation;
function showView(view) {
  state.view = view;
  document.querySelectorAll('.view').forEach(el => el.hidden = el.id !== 'view-' + view);
  document.querySelectorAll('[data-view]').forEach(el => { if (el.dataset.view === view) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current'); });
  $('heading').textContent = ({ overview: state.active?.name || 'A workspace for your apps.', apps: state.backendMode === 'core' ? 'Apps' : 'Apps and namespaces', permissions: 'Agent app permissions', storage: 'Storage', allApps: 'Apps across workspaces' })[view];
  $('context').textContent = view === 'allApps' ? 'All accessible workspaces' : state.active ? 'Active workspace · ' + state.active.name : 'Welcome to NStack';
}
async function digest(raw) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw)))).map(b => b.toString(16).padStart(2, '0')).join(''); }
async function transportFetch(url,init) {
  const target=new URL(url);
  if(target.hostname.endsWith('.fips')){
    if(!apiTransport||apiTransport.endpoint!==target.origin)throw Error('Open the packaged NStack shell in a supported native FIPS browser and approve this exact endpoint. No HTTPS fallback is used.');
    return apiTransport.fetch(url,init);
  }
  if(apiTransport)throw Error('Selected FIPS requests must stay on the approved endpoint.');
  if(API_BASE&&target.origin!==new URL(API_BASE).origin)throw Error('Request escaped the selected backend.');
  return fetch(url,{...init,redirect:'error',credentials:'omit'});
}
async function connectShellTransport(){
  if(!shellConnection||shellTransport!=='fips'||apiTransport)return;
  if(!window.fipsTransport?.available||window.fipsTransport.version<2)throw Error('This runtime does not provide the approved native FIPS transport. Use a supported NStack shell.');
  const fips=shellConnection.transports.fips;
  apiTransport=await window.fipsTransport.connect({endpoint:API_BASE,peerNpub:fips.peer_npub,purpose:'tower'});
  if(apiTransport.endpoint!==API_BASE||apiTransport.peerNpub!==fips.peer_npub){await apiTransport.disconnect();apiTransport=null;throw Error('Native transport endpoint mismatch');}
}
async function verifyShellWorkspace(){
  if(!shellConnection)return;
  const nonce=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
  const path='/api/v4/flightdeck-pg/workspaces/'+shellConnection.workspace_id+'/connection-proof?nonce='+nonce;
  const response=await signedFetch(path);if(!response.ok)throw Error('This identity cannot access the exact scanned workspace. No other workspace will be selected.');
  const result=await response.json();shellVerifier.verifyProof(shellConnection,result.proof,nonce,API_BASE+path);
  const pinKey='nstack.shell.service.'+API_BASE,pinned=localStorage.getItem(pinKey);
  if(pinned&&pinned!==shellConnection.service_npub)throw Error('Stored backend identity mismatch');
  const authorityKey='nstack.shell.workspace.'+API_BASE+'.'+shellConnection.workspace_id,authorityPin=localStorage.getItem(authorityKey);
  if(authorityPin&&authorityPin!==shellConnection.workspace_service_npub)throw Error('Stored workspace authority mismatch');
  localStorage.setItem(pinKey,shellConnection.service_npub);localStorage.setItem(authorityKey,shellConnection.workspace_service_npub);
}
async function signedFetch(path, method = 'GET', body) {
  const session = state.session, generation = state.generation;
  if (!state.pubkey || !currentSigner()?.signEvent) throw new Error('Connect a Nostr browser signer first.');
  const expected = state.pubkey;
  const url = API_BASE + path, raw = body === undefined ? '' : JSON.stringify(body);
  const tags = [['u', url], ['method', method]];
  if (raw) tags.push(['payload', await digest(raw)]);
  const event = await withSigner(async () => {
    if (session !== state.session || state.pubkey !== expected) throw new Error('Connection changed. Try again with the current signer.');
    if (await currentSigner().getPublicKey() !== expected) throw new Error('Your signer identity changed. Disconnect and connect again.');
    if (session !== state.session || state.pubkey !== expected) throw new Error('Connection changed. Try again with the current signer.');
    return currentSigner().signEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: '' });
  });
  if (session !== state.session || event.pubkey !== expected) throw new Error('Connection changed. Try again with the current signer.');
  if (method !== 'GET' && !still(generation)) throw Error('The workspace changed while awaiting your signer. Review the request again.');
  return transportFetch(url, { method, cache: 'no-store', headers: { Authorization: 'Nostr ' + btoa(JSON.stringify(event)), ...(raw ? { 'Content-Type': 'application/json' } : {}) }, ...(raw ? { body: raw } : {}) });
}
async function api(path, method = 'GET', body) {
  const session = state.session;
  const response = await signedFetch(path, method, body);
  let result; try { result = await response.json(); } catch { throw new Error('The backend returned an unreadable response (' + response.status + ').'); }
  if (session !== state.session) throw new Error('Connection changed. Discarding the previous response.');
  if (!response.ok) { const messages = { app_data_not_configured: 'This backend is not ready to install apps. Ask its administrator to enable app storage.', app_data_unavailable: 'App storage is unavailable. No approval was confirmed; retry the same request or cancel and refresh.', installation_conflict: 'The installed app version changed. Cancel and review the latest installation before approving again.', manifest_digest_mismatch: 'The reviewed app schema does not match its digest. Cancel and start a new review.' }; const e = new Error(messages[result.code] || (response.status === 403 ? result.error || 'Administrator access required or access is no longer available.' : result.error || result.code || 'Request failed (' + response.status + ').')); e.status = response.status; e.code = result.code; throw e; }
  return result;
}
const workspacePath = (w, tail) => '/api/v4/workspaces/' + encodeURIComponent(w.workspace_owner_npub) + tail;
function resetWorkspace() {
  $('permissionForm').hidden = true; $('permissionForm').reset(); $('permissionScope').textContent = ''; empty('permissionList', 'Choose a workspace to check permissions.'); $('permissionAccess').textContent = 'Choose a workspace to check access.';
  state.generation++; state.active = null; state.apps = []; state.offset = 0;
  $('overview').hidden = true; $('welcome').hidden = false; $('addApp').disabled = true;
  $('previous').disabled = true; $('next').disabled = true; $('pageLabel').textContent = '';
  for (const id of ['apps', 'storage', 'inventory', 'appInventory']) empty(id, 'Choose a workspace to continue.');
  $('workspaceIdentity').replaceChildren(); $('workspaceName').textContent = ''; $('workspaceDescription').textContent = '';
  $('editName').value = ''; $('editDescription').value = ''; $('visibility').value = ''; $('completion').value = '';
  $('objectDialog').close(); $('objectDetails').replaceChildren(); $('editWorkspace').hidden = true; $('manageHint').textContent = 'Checking workspace management access…'; empty('usage', 'Measurements unavailable until a workspace is loaded.');
  $('reviewDialog').close(); $('setupDialog').close(); $('appDialog').close(); state.review = null; empty('allApps', 'Use Apps across workspaces to refresh this view.');
}
function renderWorkspaceOptions() {
  $('workspace').replaceChildren(new Option('Choose a workspace', ''));
  for (const w of state.workspaces) $('workspace').add(new Option(w.name + (w.kind === 'core' ? '' : w.kind === 'typed' ? ' · App workspace' : ' · Encrypted records'), ownerOf(w)));
  $('workspace').value = ownerOf(state.active) || '';
  $('workspace').disabled = !state.npub;
}
async function loadWorkspaces(preferred) {
  const session = state.session;
  if (state.backendMode === 'core') {
    const payload = await api('/api/v5/workspaces?limit=200');
    if (session !== state.session) return;
    state.workspaces = (payload.workspaces || []).map(w => ({ ...w, kind: 'core' }));
    $('workspaceCoverage').textContent = payload.has_more ? 'Showing the first 200 accessible workspaces.' : 'Workspaces accessible to your current identity.';
    renderWorkspaceOptions();
    const chosen = state.workspaces.find(w => ownerOf(w) === preferred) || state.workspaces[0];
    if (chosen) await selectWorkspace(ownerOf(chosen));
    else { resetWorkspace(); showView('overview'); status('No accessible workspaces yet. Create your first workspace to get started.'); }
    return;
  }
  const [legacy, typed] = await Promise.allSettled([api('/api/v4/workspaces?member_npub=' + encodeURIComponent(state.npub)), api('/api/v4/flightdeck-pg/workspaces?limit=500')]);
  if (legacy.status === 'rejected' && typed.status === 'rejected') throw legacy.reason;
  const payload = legacy.status === 'fulfilled' ? legacy.value : { workspaces: [] };
  if (session !== state.session) return;
  // Keep only public workspace information in UI state; never persist wrapped keys.
  state.workspaces = (payload.workspaces || []).map(w => ({ workspace_id: w.workspace_id, workspace_owner_npub: w.workspace_owner_npub, name: w.name, description: w.description, creator_npub: w.creator_npub, default_group_id: w.default_group_id, admin_group_id: w.admin_group_id }));
  if (typed.status === 'fulfilled') for (const w of typed.value.workspaces || []) {
    if (!w.identity?.workspace_id || !w.identity?.app_npub) continue;
    state.workspaces.push({ kind: 'typed', workspace_id: w.identity.workspace_id, workspace_owner_npub: w.identity.workspace_owner_npub, workspace_service_npub: w.identity.workspace_service_npub, app_npub: w.identity.app_npub, name: w.label, description: w.description, v4_workspace_id: w.v4_workspace_id });
  }
  $('workspaceCoverage').textContent = (legacy.status === 'rejected' ? 'Encrypted-record list unavailable. ' : '') + (typed.status === 'rejected' ? 'App workspace list unavailable. ' : '') + 'Lists are limited to workspaces accessible to your current identity; app workspace list is capped at 500.';
  renderWorkspaceOptions();
  const chosen=shellConnection?state.workspaces.find(w=>w.kind==='typed'&&w.workspace_id===shellConnection.workspace_id&&w.workspace_service_npub===shellConnection.workspace_service_npub):state.workspaces.find(w => ownerOf(w) === preferred) || state.workspaces[0];
  if(shellConnection&&!chosen)throw Error('The exact scanned workspace is unavailable; no substitute was selected.');
  if (chosen) await selectWorkspace(ownerOf(chosen));
  else { resetWorkspace(); showView('overview'); status('No accessible workspaces yet. Create your first workspace to get started.'); }
}
async function connect() {
  clearTimeout(resumeTimer);
  if(state.connecting)throw Error('A sign-in is already in progress.');
  state.connecting=true;
  const session=++state.session;
  const ensureCurrent=()=>{if(session!==state.session)throw Error('Sign-in cancelled. Connect again.');};
  try{
  if (!currentSigner()?.getPublicKey || !currentSigner()?.signEvent) throw new Error('A Nostr browser signer is needed. Enable your signer, then choose Connect with Nostr again.');
  await connectShellTransport();ensureCurrent();
  const pubkey=await currentSigner().getPublicKey(),npub=nip19.npubEncode(pubkey);ensureCurrent();
  if(adminContinuation&&npub!==adminContinuation.npub)throw Error('Use the administrator identity shown after setup: '+adminContinuation.npub);
  state.pubkey=pubkey;state.npub=npub;
  const healthResponse = await transportFetch(API_BASE + '/health', { cache: 'no-store' });
  if (!healthResponse.ok) throw Error('The backend is not ready. Try connecting again after recovery.');
  const health = await healthResponse.json();ensureCurrent();
  if (health.status !== 'ok' || health.installation?.mode && !['core', 'existing_apps'].includes(health.installation.mode)) throw Error('The backend returned an unsupported installation state.');
  state.backendMode = health.installation?.mode || 'existing_apps';
  document.querySelector('[data-view="apps"]').textContent = state.backendMode === 'core' ? 'Apps' : 'Apps and namespaces';
  for (const id of ['inventory', 'appInventory']) { const heading = $(id).closest('.panel')?.querySelector('h2'); if (heading) heading.textContent = state.backendMode === 'core' ? 'Installed apps' : id === 'inventory' ? 'Namespace inventory' : 'Namespace inventory and coverage'; }
  const appsIntro = document.querySelector('#view-apps .section-head p');
  if (!appsIntro.dataset.originalCopy) appsIntro.dataset.originalCopy = appsIntro.textContent;
  appsIntro.textContent = state.backendMode === 'core' ? 'Install or update an app using the identity and schema supplied by that app. Review the exact changes before signing approval.' : appsIntro.dataset.originalCopy;
  if(adminContinuation){
    try{const response=await signedFetch('/api/v4/installation/settings');const result=await response.json();ensureCurrent();if(!(response.ok||(response.status===409&&result.error==='controller_not_configured')))throw Error('Administrator sign-in was not accepted ('+response.status+').');}
    catch(e){state.pubkey=null;state.npub=null;throw e;}
    adminContinuation=null;
  }
  $('connect').hidden = true; $('loginNsec').hidden=true; $('disconnect').hidden = false; $('newWorkspace').disabled = false; $('refresh').disabled = false;
  await verifyShellWorkspace();ensureCurrent();
  status('Connected. Loading accessible workspaces…');
  await loadWorkspaces();ensureCurrent();
  }finally{state.connecting=false;}
}
function disconnect() {
  clearTimeout(resumeTimer);
  clearConsoleSecret();
  const priorTransport=apiTransport;apiTransport=null;priorTransport?.disconnect().catch(()=>{});
  state.session++; resetWorkspace(); state.npub = null; state.pubkey = null; state.workspaces = []; state.backendMode = null;
  renderWorkspaceOptions(); $('workspaceCoverage').textContent = ''; $('connect').hidden = false; $('loginNsec').hidden=false; $('disconnect').hidden = true;
  $('newWorkspace').disabled = true; $('refresh').disabled = true; empty('allApps', 'Connect to load accessible workspaces.');
  $('setupDialog').close(); $('appDialog').close(); $('appForm').reset(); $('setupForm').reset(); showView('overview');
  status('Disconnected from this console. Your signer and existing app permissions are unchanged.');
}
async function selectWorkspace(owner) {
  resetWorkspace();
  state.active = state.workspaces.find(w => ownerOf(w) === owner) || null;
  renderWorkspaceOptions(); showView(state.view);
  if (!state.active) { status('Choose a workspace to continue.'); return; }
  const w = state.active, generation = state.generation;
  if (w.kind === 'core') {
    const result = await api('/api/v5/workspaces/' + encodeURIComponent(w.workspace_id));
    if (!still(generation)) return;
    Object.assign(w, result.workspace);
    $('welcome').hidden = true; $('overview').hidden = false;
    $('workspaceName').textContent = w.name; $('workspaceDescription').textContent = w.description || 'A workspace for your apps.';
    $('workspaceIdentity').replaceChildren(details([['Workspace ID', w.workspace_id], ['Backend', API_BASE], ['Owner identity', w.workspace_owner_npub]]));
    $('addApp').disabled = w.workspace_owner_npub !== state.npub; $('editWorkspace').hidden = true;
    $('manageHint').textContent = 'You are connected to this workspace. Apps request their own installation and access.';
    await loadCoreApps(w, generation);
    if (!still(generation)) return;
    empty('usage', 'Workspace storage measurements are not available on this backend.');
    empty('storage', 'No application files are provisioned by creating a workspace.');
    if (state.view === 'permissions') await loadPermissions();
    if (state.view === 'allApps') await loadAllApps();
    status('Viewing ' + w.name + '.'); return;
  }
  $('welcome').hidden = true; $('overview').hidden = false;
  $('workspaceName').textContent = w.name; $('workspaceDescription').textContent = w.description || 'Add a description to help people recognise this workspace.';
  $('workspaceIdentity').replaceChildren(details([['Workspace ID', w.workspace_id], ['Data model', w.kind === 'typed' ? 'App workspace' : 'Encrypted records · workspace service address'], ['Backing workspace mapping (not authority)', w.v4_workspace_id || 'None declared'], ['Workspace service identity', w.workspace_service_npub || w.workspace_owner_npub], [w.kind === 'typed' ? 'Owner identity' : 'Creator identity', w.kind === 'typed' ? w.workspace_owner_npub : w.creator_npub]]));
  $('editName').value = w.name; $('editDescription').value = w.description || '';
  status('Loading ' + w.name + '…');
  await Promise.all([loadApps(w, generation), loadStorage(w, generation), loadUsage(w, generation), loadInventory(w, generation)]);
  if (still(generation)) { if (state.view === 'permissions') await loadPermissions(); status('Viewing ' + w.name + '. Some operations require workspace administrator access.'); if (state.view === 'allApps') await loadAllApps(); }
}
function appCard(app, w, allowActions) {
  const card = document.createElement('article');
  card.append(text('span', app.enabled ? 'Namespace enabled' : 'Namespace disabled', 'badge'), text('h3', app.app_name || 'Unnamed app'), text('p', app.app_npub, 'app-id'));
  card.append(text('p', 'Declared capabilities: ' + (app.capabilities?.join(', ') || 'None declared'), 'hint'));
  card.append(text('p', 'Access still depends on the app’s supported consent, membership and data permissions.', 'hint'));
  if (allowActions) {
    const actions = document.createElement('div'); actions.className = 'actions';
    actions.append(button('Connection instructions', () => connectionDetails(app, w)), button(app.enabled ? 'Disable namespace' : 'Enable namespace', () => reviewNamespace(app, w), app.enabled ? 'danger' : ''));
    card.append(actions);
  }
  return card;
}
async function loadCoreApps(w, generation) {
  try {
    const payload = await api('/api/v5/workspaces/' + encodeURIComponent(w.workspace_id) + '/installations');
    if (!still(generation)) return;
    state.apps = payload.apps || [];
    $('apps').replaceChildren(...state.apps.map(app => { const card = document.createElement('article'), update = button('Review app update', () => coreInstallationForm(w, app.app_npub)); update.disabled = w.workspace_owner_npub !== state.npub; card.append(text('h3', app.app_slug), details([['App identity', app.app_npub], ['Installed version', app.manifest_version], ['Schema digest', app.manifest_sha256]]), update); return card; }));
    if (!state.apps.length) empty('apps', 'No apps installed. Connect an app to review its schema and access before approval.');
    for (const id of ['inventory', 'appInventory']) empty(id, state.apps.length ? state.apps.length + ' apps installed in this workspace. Installation does not confirm a connected app is online.' : 'No apps installed in this workspace.');
  } catch (error) { if (still(generation)) { for (const id of ['apps', 'inventory', 'appInventory']) empty(id, 'App installation list unavailable. ' + error.message + ' This is not an empty list.'); } }
}
async function loadApps(w = state.active, generation = state.generation) {
  if (!w) return;
  if (w.kind === 'core') return loadCoreApps(w, generation);
  if (w.kind === 'typed') {
    $('apps').replaceChildren(typedAppCard(w)); $('addApp').disabled = true; $('editWorkspace').hidden = true;
    $('manageHint').textContent = 'Manage app workspace details and permissions in its owning app. This console does not infer legacy namespace authority.';
    return;
  }
  empty('apps', 'Loading registered apps…');
  try {
    const payload = await api(workspacePath(w, '/apps'));
    if (!still(generation)) return;
    state.apps = payload.apps || []; $('apps').replaceChildren(); $('addApp').disabled = false; $('editWorkspace').hidden = false; $('manageHint').textContent = 'You can manage this workspace.';
    if (!state.apps.length) empty('apps', 'No apps registered in ' + w.name + '. Choose Connect an app to review a new connection.');
    else for (const app of state.apps) $('apps').append(appCard(app, w, true));
  } catch (e) { if (still(generation)) { empty('apps', 'App list unavailable. ' + e.message + ' Use Refresh to try again.'); $('addApp').disabled = true; $('editWorkspace').hidden = true; $('manageHint').textContent = 'Management unavailable. ' + e.message; } }
}
async function loadUsage(w, generation) {
  empty('usage', 'Loading stored-byte counters…');
  try {
    if (w.kind === 'typed') {
      const usage = await api('/api/v4/flightdeck-pg/workspaces/' + encodeURIComponent(w.workspace_id) + '/storage-usage?app_npub=' + encodeURIComponent(w.app_npub));
      if (!still(generation)) return;
      $('usage').replaceChildren(details((usage.categories || []).map(c => [c.label + ' · ' + c.status, bytes(c.bytes) + ' — ' + (c.reason || c.measurement || '')])), text('p', usage.total_description || 'Partial covered subtotal; not total backend disk usage.', 'hint'));
      return;
    }
    const usage = await api(workspacePath(w, '/usage'));
    if (!still(generation)) return;
    $('usage').replaceChildren(details([['Encrypted record bytes (all versions)', bytes(usage.record_bytes)], ['Completed object bytes (registered metadata)', bytes(usage.object_bytes)]]));
  } catch (e) { if (still(generation)) empty('usage', 'Measurements unavailable. ' + e.message); }
}
const inventoryPath = (w) => workspacePath(w, '/namespace-inventory');
function inventoryContent(payload, w) {
  const container = document.createElement('div');
  container.append(text('p', 'Owner/app namespace scope · ' + payload.workspace_owner_npub, 'app-id'));
  if (w.kind === 'typed') container.append(text('p', 'These registrations belong to the owner address and may be shared across workspaces. They are not installations in this workspace. Access is checked independently of workspace membership and backing mappings.', 'hint'));
  container.append(text('p', 'Source: ' + payload.provenance, 'hint'));
  const archivedCount = (payload.apps || []).filter(a => a.archived).length;
  const toggleLabel = text('label', 'Show archived entries (' + archivedCount + ')', 'archive-toggle');
  const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggleLabel.prepend(toggle);
  container.append(toggleLabel);
  const grid = document.createElement('div'); grid.className = 'cards'; container.append(grid);
  function render() {
    grid.replaceChildren();
    for (const app of payload.apps || []) {
      const active = app.active_installations > 0 || app.active_grants > 0 || app.active_launchers > 0;
      if (app.archived && !toggle.checked && !active) continue;
      const card = document.createElement('article');
      card.append(text('span', app.archived ? 'Archived from console' : app.enabled ? 'Registered · enabled' : 'Registered · disabled', 'badge'), text('h3', app.app_name || app.app_slug || 'Unnamed registration'), text('p', app.app_npub, 'app-id'));
      card.append(details([['Declared capabilities / services', app.capabilities?.join(', ') || 'None declared'], ['Graph data', 'Not measured here · declared capabilities do not establish quantity'], ['Registration source', 'workspace_apps'], ['Created', app.created_at ? new Date(app.created_at).toLocaleString() : 'Unavailable'], ['Publisher role at this owner', app.current_publishers > 0 ? 'Current publisher' : app.previous_publishers > 0 ? 'Previous publisher · history retained' : 'No publisher reference measured'], ['Active installation / grant / launcher', [app.active_installations, app.active_grants, app.active_launchers].map(v => v ?? 'Unavailable').join(' / ')], ['Shared app rows · workspace_app_rows', app.shared_rows ?? 'Unavailable'], ['Shared app collections', app.shared_collections == null ? 'Unavailable' : String(app.shared_collections)], ['WApp database schema', app.schema_name || 'No allocated schema recorded'], ['App tables in allocated schema', app.database_tables == null ? 'Not applicable' : String(app.database_tables)], ['Stored bytes', 'Unavailable — not measured by this inventory']]));
      if (active && app.archived) card.append(text('p', 'Active publisher is shown despite its earlier archive preference. Restore entry to clear that preference.', 'hint'));
      if (active && !app.archived) card.append(text('p', 'Archive protected: current publisher has active installation, grant or launcher references.', 'hint'));
      else card.append(button(app.archived ? 'Restore entry' : 'Archive from console', () => reviewInventoryArchive(app, w)));
      grid.append(card);
    }
    if (!grid.children.length) grid.append(text('p', archivedCount ? 'No unarchived registrations. Use Show archived entries to restore them.' : 'No registrations at this owner address. This does not prove no app data or files exist.', 'hint'));
  }
  toggle.addEventListener('change', render); render();
  if (payload.truncated) container.append(text('p', 'Inventory truncated at 500 registrations; additional entries are not shown.', 'hint'));
  container.append(text('p', payload.coverage, 'hint'));
  return container;
}
async function reviewInventoryArchive(app, w) {
  const session = state.session, generation = state.generation;
  const action = app.archived ? 'restore' : 'archive';
  const path = inventoryPath(w) + '/' + encodeURIComponent(app.app_npub);
  const preview = await api(path + '/preview', 'POST', { action });
  if (session !== state.session || !still(generation)) return;
  const checkTarget = () => { if (session !== state.session || !still(generation)) throw new Error('Workspace or signer changed. Start a new review.'); };
  checkTarget();
  const entry = preview.entry;
  const label = text('label', 'Type this exact confirmation: ' + preview.confirmation);
  const input = document.createElement('input'); input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false;
  input.id = 'archiveConfirmation'; label.htmlFor = input.id;
  review(action === 'archive' ? 'Archive from console?' : 'Restore entry?', [
    details([['Owner address · shared across workspaces', preview.workspace_owner_npub], ['Exact app identity', preview.app_npub], ['Name', entry.app_name], ['Created', entry.created_at], ['Shared rows retained', entry.shared_rows], ['Custom tables retained', entry.database_tables ?? 'No allocated schema'], ['Schema manifests retained', entry.schema_manifests], ['App workspace references retained', entry.typed_workspaces], ['Current / previous publisher references retained', entry.current_publishers + ' / ' + entry.previous_publishers], ['Active installation / grant / launcher', [entry.active_installations, entry.active_grants, entry.active_launchers].join(' / ')]]),
    text('p', preview.impact), ...(preview.blocked_reason ? [text('p', preview.blocked_reason)] : []), label, input,
  ], action === 'archive' ? 'Archive from console' : 'Restore entry', async () => {
    checkTarget();
    if (!preview.allowed || input.value !== preview.confirmation) throw new Error('Exact confirmation required.');
    await api(path + '/visibility', 'POST', { action, preview_token: preview.preview_token, confirmation: input.value });
    if (session === state.session) {
      await loadInventory(state.active, state.generation);
      if (state.view === 'allApps') await loadAllApps();
      status(action === 'archive' ? 'Entry archived from console. All data and access retained.' : 'Entry restored to console. All data and access retained.');
    }
  });
  const check = () => { $('approveReview').disabled = !preview.allowed || input.value !== preview.confirmation; };
  input.addEventListener('input', check); check(); input.focus();
}
async function loadInventory(w, generation) {
  for (const id of ['inventory', 'appInventory']) empty(id, 'Loading namespace inventory…');
  try {
    const payload = await api(inventoryPath(w));
    if (!still(generation)) return;
    for (const id of ['inventory', 'appInventory']) $(id).replaceChildren(...(w.kind === 'typed' ? [typedAppCard(w)] : []), inventoryContent(payload, w));
  } catch (e) {
    if (still(generation)) for (const id of ['inventory', 'appInventory']) $(id).replaceChildren(...(w.kind === 'typed' ? [typedAppCard(w)] : []), text('p', 'Namespace inventory unavailable. ' + e.message + ' This is not an empty inventory.', 'empty'));
  }
}
function typedAppCard(w) {
  const card = document.createElement('article');
  card.append(text('span', 'Workspace app identity', 'badge'), text('h3', w.app_npub === 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5' ? 'Ambulando / Flight Deck namespace' : 'App namespace'), text('p', w.app_npub, 'app-id'), text('p', 'Source: flightdeck_pg_workspaces.app_npub. Shared public flightdeck_pg_* tables hold app data partitioned by workspace UUID. Several workspaces and clients can use the same app identity. Client branding does not establish a separate namespace. This is not an installed-app or online-connection inventory.', 'hint'));
  card.append(button('Connect to this workspace · QR', () => workspaceConnectionQr(w)));
  return card;
}
async function loadAllApps() {
  if (!state.npub) return;
  const session = state.session, generation = state.generation;
  empty('allApps', 'Loading apps across accessible workspaces…');
  if (state.backendMode === 'core') {
    const sections = [];
    for (const w of state.workspaces) {
      const section = document.createElement('section'); section.append(text('h2', w.name));
      try { const result = await api('/api/v5/workspaces/' + encodeURIComponent(w.workspace_id) + '/installations'); if (session !== state.session || !still(generation)) return; for (const app of result.apps || []) section.append(text('p', app.app_slug + ' · version ' + app.manifest_version), text('p', app.app_npub, 'app-id')); if (!result.apps?.length) section.append(text('p', 'No apps installed.')); } catch (error) { section.append(text('p', 'App installation list unavailable. ' + error.message)); }
      section.append(button('Open workspace', () => selectWorkspace(ownerOf(w)))); sections.push(section);
    }
    if (session !== state.session || !still(generation)) return; $('allApps').replaceChildren(...sections);
    if (!state.workspaces.length) empty('allApps', 'No accessible workspaces. Create a workspace first.');
    return;
  }
  const cards = [], seenOwners = new Map();
  for (const w of state.workspaces) {
    if (session !== state.session || !still(generation)) return;
    const section = document.createElement('section'); section.className = 'workspace-apps'; section.append(text('h2', w.name));
    if (w.kind === 'typed') section.append(typedAppCard(w));
    const previousOwner = seenOwners.get(w.workspace_owner_npub);
    if (previousOwner) section.append(text('p', 'Shared owner/app inventory shown under ' + previousOwner + '. The same owner scope is not counted again.', 'hint'));
    else try {
      seenOwners.set(w.workspace_owner_npub, w.name);
      const result = await api(inventoryPath(w));
      if (session !== state.session || !still(generation)) return;
      section.append(inventoryContent(result, w));
    } catch (e) { section.append(text('p', 'App list unavailable. Namespace inventory unavailable. ' + e.message + ' This is not an empty inventory.', 'hint')); }
    section.append(button('Open workspace', async () => { showView('apps'); await selectWorkspace(ownerOf(w)); })); cards.push(section);
  }
  if (session !== state.session || !still(generation)) return;
  $('allApps').replaceChildren(...cards);
  if (!cards.length) empty('allApps', 'No accessible workspaces. Create a workspace first.');
}
function review(title, content, label, action) {
  state.review = action; $('reviewTitle').textContent = title; $('reviewBody').replaceChildren(...content); $('approveReview').textContent = label; $('reviewError').textContent = ''; $('approveReview').disabled = false; $('cancelReview').disabled = false; $('reviewDialog').showModal();
}
function guard(w, session) { if (session !== state.session || ownerOf(state.active) !== ownerOf(w)) throw new Error('The active workspace or signer changed. Start again.'); }
async function reviewApp(event) {
  event.preventDefault(); $('appError').textContent = '';
  if (!state.active) return status('Choose a workspace first.', true);
  const w = state.active, session = state.session, name = $('appName').value.trim(), npub = $('appIdentity').value.trim();
  try { if (nip19.decode(npub).type !== 'npub') throw new Error(); } catch { return $('appError').textContent = 'Enter a valid public app identity beginning with npub.'; }
  if (!name) return;
  if (state.apps.some(a => a.app_npub === npub)) return $('appError').textContent = 'This app is already registered. Manage it from the app list.';
  $('appDialog').close();
  review('Register ' + name + '?', [details([['Workspace', w.name], ['Workspace service identity', ownerOf(w)], ['App public identity', npub], ['Declared capabilities', 'None — start with no capabilities']]), text('p', 'This registers an app namespace. It does not grant private data access, publish files, or approve browser signing on the app’s behalf. Complete the app’s own supported consent flow separately.'), text('p', 'Verify this public identity against the app before approving.', 'hint')], 'Register app', async () => {
    guard(w, session);
    // Check fresh registration state before writing: never silently re-enable an existing app.
    const fresh = await api(workspacePath(w, '/apps')); guard(w, session);
    if ((fresh.apps || []).some(a => a.app_npub === npub)) throw new Error('This app was registered elsewhere. Cancel and refresh to review its current state.');
    await api(workspacePath(w, '/apps'), 'POST', { app_npub: npub, app_name: name, capabilities: [], enabled: true });
    if (session === state.session) { $('appForm').reset(); await loadApps(); status('App namespace registered. Open Connection instructions to continue in the app.'); }
  });
}
function canonicalSchema(value) {
  return JSON.stringify(Array.isArray(value) ? value.map(v => JSON.parse(canonicalSchema(v))) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, JSON.parse(canonicalSchema(value[k]))])) : value);
}
function coreInstallationForm(w, appNpub = '') {
  const session = state.session, generation = state.generation;
  if (w.workspace_owner_npub !== state.npub) throw Error('Only the workspace owner can approve an app installation.');
  const form = document.createElement('form'); form.id = 'coreInstallationForm';
  const identity = document.createElement('input'); identity.id = 'coreAppIdentity'; identity.required = true; identity.value = appNpub; identity.autocomplete = 'off'; identity.spellcheck = false;
  const identityLabel = text('label', 'App public identity (npub)'); identityLabel.htmlFor = identity.id;
  const schema = document.createElement('textarea'); schema.id = 'coreAppManifest'; schema.required = true; schema.rows = 14; schema.spellcheck = false;
  const schemaLabel = text('label', 'App schema JSON'); schemaLabel.htmlFor = schema.id;
  const failure = text('p', ''); failure.id = 'coreInstallationError'; failure.setAttribute('role', 'alert');
  const submit = text('button', 'Review app installation', 'primary'); submit.type = 'submit';
  form.append(text('p', 'Use the public identity and schema supplied by the app. NStack checks the requested changes before you approve this exact workspace, app and version. Never paste private keys.'), identityLabel, identity, schemaLabel, schema, failure, submit);
  form.addEventListener('submit', event => { event.preventDefault(); run(submit, async () => {
    failure.textContent = ''; guard(w, session); if (!still(generation)) throw Error('The workspace changed. Start a new review.');
    const npub = identity.value.trim(); try { if (nip19.decode(npub).type !== 'npub') throw Error(); } catch { throw Error('Enter the public app identity beginning with npub.'); }
    let manifest; try { if (new TextEncoder().encode(schema.value).byteLength > 900000) throw Error(); manifest = JSON.parse(schema.value); if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw Error(); } catch { throw Error('Enter the app’s bounded schema JSON document.'); }
    const path = '/api/v5/workspaces/' + encodeURIComponent(w.workspace_id) + '/apps/' + encodeURIComponent(npub) + '/installation';
    const preview = await api(path + '/preview', 'POST', { manifest }); guard(w, session);
    if (!still(generation)) throw Error('The workspace changed. Start a new review.');
    const checksum = await digest(canonicalSchema(manifest));
    if (preview.workspace_id !== w.workspace_id || preview.app_npub !== npub || canonicalSchema(preview.manifest) !== canonicalSchema(manifest) || preview.manifest_sha256 !== checksum || !Number.isSafeInteger(preview.expected_version) || preview.expected_version < 0 || (preview.expected_version === 0 ? preview.expected_sha256 !== null : !/^[a-f0-9]{64}$/.test(preview.expected_sha256))) throw Error('The backend preview did not match this app and workspace. Start a new review.');
    const approval = { manifest, manifest_sha256: checksum, expected_version: preview.expected_version, expected_sha256: preview.expected_sha256 };
    const changes = (preview.changes || []).map(change => {
      const section = document.createElement('section'); section.append(text('h3', change.table + ' · ' + (change.created ? 'new table' : 'existing table')));
      if (change.added_columns?.length) section.append(text('p', 'Added fields: ' + change.added_columns.join(', ')));
      for (const column of change.changed_columns || []) {
        const comparison = text('pre', JSON.stringify({ before: column.before, after: column.after }, null, 2)); comparison.style.whiteSpace = 'pre-wrap'; comparison.style.overflowWrap = 'anywhere';
        section.append(text('p', 'Changed field: ' + column.column), comparison);
      }
      for (const index of change.added_indexes || []) section.append(text('p', 'Added index: ' + index.join(', ')));
      if (change.revision_history && change.revision_history.before !== change.revision_history.after) section.append(text('p', 'Revision history: ' + (change.revision_history.before ? 'required' : 'not required') + ' → ' + (change.revision_history.after ? 'required' : 'not required')));
      return section;
    });
    for (const [verb, permission] of Object.entries(preview.added_verbs || {})) changes.push(text('p', 'Added permission mapping: ' + verb + ' → ' + permission));
    const schemaDetails = document.createElement('details'), schemaText = text('pre', JSON.stringify(manifest, null, 2)); schemaText.style.whiteSpace = 'pre-wrap'; schemaText.style.overflowWrap = 'anywhere'; schemaDetails.append(text('summary', 'Complete app schema'), schemaText);
    $('objectDialog').close();
    review('Approve ' + manifest.app_slug + ' version ' + manifest.version + '?', [details([['Backend', API_BASE], ['Workspace', w.name], ['Workspace ID', w.workspace_id], ['App identity', npub], ['Current version', preview.expected_version], ['Current schema digest', preview.expected_sha256 || 'None installed'], ['Requested version', manifest.version], ['Requested schema digest', checksum]]), text('p', 'Your signature authorizes only this exact schema change. Creating tables does not confirm that the app is connected or fully usable.'), ...changes, schemaDetails], preview.expected_version ? 'Approve app update' : 'Install app', async () => {
      guard(w, session); if (!still(generation)) throw Error('The workspace changed. Cancel and review again.');
      const result = await api(path, 'POST', approval); guard(w, session);
      if (result.manifest_version !== manifest.version || result.checksum !== checksum || result.approved !== true) throw Error('The backend did not confirm the reviewed installation. Retry the same approval to recover its result.');
      await loadCoreApps(w, generation); status('App schema version ' + manifest.version + ' installed in ' + w.name + '.');
    });
  }).catch(error => { failure.textContent = error.message; }); });
  $('objectTitle').textContent = 'Install or update an app'; $('objectDetails').replaceChildren(form); $('objectDialog').showModal();
}
function reviewNamespace(app, w) {
  const session = state.session;
  review((app.enabled ? 'Disable ' : 'Enable ') + app.app_name + ' namespace?', [details([['Workspace', w.name], ['App identity', app.app_npub], ['New namespace state', app.enabled ? 'Disabled' : 'Enabled']]), text('p', 'This changes only the namespace enabled flag. It does not revoke browser consent, device keys, membership, or independently granted app access. Manage those permissions in the app or browser that issued them.'), text('p', 'Existing data is retained. You can change this flag again.', 'hint')], app.enabled ? 'Disable namespace' : 'Enable namespace', async () => {
    guard(w, session);
    await api(workspacePath(w, '/apps'), 'POST', { app_npub: app.app_npub, app_name: app.app_name, enabled: !app.enabled });
    if (session === state.session) { await loadApps(); status('Namespace flag updated. Independent access grants are unchanged.'); }
  });
}
async function connectionDetails(app, w) {
  const generation = state.generation;
  const result = await api(workspacePath(w, '/apps/' + encodeURIComponent(app.app_npub) + '/descriptor'));
  if (!still(generation)) return;
  const d = result.descriptor;
  $('objectTitle').textContent = 'Continue in ' + app.app_name;
  $('objectDetails').replaceChildren(text('p', 'Use the app’s own Connect backend flow. Verify these public details, then review the access it requests in your browser. This console does not approve that consent.'), details([['Backend URL', d.tower_base_url], ['Workspace service identity', d.workspace_service_npub], ['App identity', d.app_npub], ['Schema ready', d.enabled ? 'Published and enabled' : 'Not ready — the app may need to publish its schema']]), text('p', 'For apps that accept the existing NStack connection token, get it below and paste it into their Connect backend screen. Some apps require their own workspace setup. Never share a private key.', 'hint'));
  const controls = document.createElement('div'); controls.className = 'actions';
  controls.append(button('Get connection token', async () => {
    const result = await api(workspacePath(w, '/apps/' + encodeURIComponent(app.app_npub) + '/connection-token'));
    if (!still(generation)) return;
    const label = text('label', 'Connection token — public locator, not an access grant'); label.htmlFor = 'connectionToken';
    const output = document.createElement('textarea'); output.id = 'connectionToken'; output.readOnly = true; output.value = result.connection_token;
    controls.replaceChildren(label, output, button('Copy token', async () => { await navigator.clipboard.writeText(output.value); status('Connection token copied. Review access separately in the app.'); }));
  }));
  $('objectDetails').append(controls);
  $('objectDialog').showModal();
}
function reviewWorkspace(event) {
  event.preventDefault(); $('setupError').textContent = '';
  const name = $('newName').value.trim(), description = $('newDescription').value.trim(), session = state.session;
  if (!name) return;
  if (!state.npub) return status('Connect your signer first.', true);
  const workspaceId = crypto.randomUUID();
  $('setupDialog').close();
  review('Create workspace '+name+'?', [details([['Name',name],['Description',description||'No description'],['Owner and first member',state.npub]]),text('p','Create a workspace for your team and apps. You will be its owner and first member.'),text('p','Only an NStack administrator can create a workspace. Connecting an app does not give other people access.','hint')], 'Create workspace',async()=>{
    if(session!==state.session)throw Error('Signer changed. Start again.');
    const result=state.backendMode === 'core'
      ? await api('/api/v5/workspaces','POST',{workspace_id:workspaceId,name,description})
      : await api('/api/v4/admin/flightdeck-pg/workspaces','POST',{workspace_name:name,workspace_description:description,creator_npub:state.npub});
    if(session!==state.session)return;
    $('setupForm').reset();showView('overview');await loadWorkspaces(state.backendMode === 'core' ? 'core:'+result.workspace.workspace_id : 'typed:'+result.workspace_id);
    status(state.backendMode === 'core' ? 'Workspace created. Connect your app to this backend and review its installation request.' : 'Workspace created. Use Connect to this workspace · QR to connect your apps.');
  });
}
async function loadStorage(w = state.active, generation = state.generation) {
  if (!w) return;
  if (w.kind === 'core') { empty('storage', 'Application files use the app’s approved storage contract.'); return; }
  if (w.kind === 'typed') { empty('storage', 'Workspace files are managed in the owning app. The generic object-metadata API does not list files by this workspace UUID. See Stored data on the overview for available covered measurements.'); return; }
  const offset = state.offset;
  empty('storage', 'Loading object metadata…'); $('previous').disabled = true; $('next').disabled = true; $('pageLabel').textContent = '';
  const params = new URLSearchParams({ limit: '20', offset: String(offset) });
  if ($('visibility').value) params.set('public', $('visibility').value);
  if ($('completion').value) params.set('completed', $('completion').value);
  try {
    const result = await api(workspacePath(w, '/storage/metadata?' + params));
    if (!still(generation) || offset !== state.offset) return;
    $('storage').replaceChildren();
    const objects = result.objects || [];
    if (!objects.length) empty('storage', 'No objects match these filters in ' + w.name + '.');
    for (const obj of objects) {
      const card = document.createElement('article');
      card.append(text('span', (obj.is_public ? 'Public' : 'Private') + ' · ' + (obj.completed_at ? 'Upload complete' : 'Upload pending'), 'badge'), text('h3', obj.file_name || 'Unnamed object'), text('p', bytes(obj.size_bytes) + ' · ' + (obj.content_type || 'Unknown type'), 'hint'), text('p', obj.object_id, 'app-id'));
      const actions = document.createElement('div'); actions.className = 'actions';
      actions.append(button('Inspect access', () => inspectObject(obj.object_id)));
      if (obj.completed_at) actions.append(button('Download file', () => downloadObject(obj)));
      card.append(actions); $('storage').append(card);
    }
    $('pageLabel').textContent = objects.length ? 'Objects ' + (offset + 1) + '–' + (offset + objects.length) + ' · 20 per page' : 'No objects on this page';
    $('previous').disabled = offset === 0; $('next').disabled = Number.isFinite(result.total) ? offset + objects.length >= result.total : objects.length < 20;
  } catch (e) { if (still(generation)) empty('storage', 'Storage list unavailable. ' + e.message + ' Use Refresh to try again.'); }
}
async function inspectObject(id) {
  const generation = state.generation;
  const o = await api('/api/v4/storage/' + encodeURIComponent(id));
  if (!still(generation)) return;
  $('objectTitle').textContent = o.file_name || 'Object access details';
  $('objectDetails').replaceChildren(details([['Object ID', o.object_id], ['Owner identity', o.owner_npub], ['Owner group ID', o.owner_group_id || 'None'], ['Access group IDs', o.access_group_ids?.join('\n') || 'None listed'], ['Visibility', o.is_public ? 'Public — anonymous reads permitted' : 'Private — server checks access'], ['Upload', o.completed_at ? 'Completed' : 'Pending'], ['Size', bytes(o.size_bytes)], ['Content type', o.content_type], ['SHA-256', o.sha256_hex || 'Not supplied']]), text('p', 'Workspace management does not automatically grant file-content access. Access rules are enforced by the server.', 'hint'));
  $('objectDialog').showModal();
}
async function downloadObject(obj) {
  const generation = state.generation;
  status('Checking access and downloading…');
  const response = await signedFetch('/api/v4/storage/' + encodeURIComponent(obj.object_id) + '/content');
  if (!response.ok) throw new Error('Download unavailable (' + response.status + '). Your identity may not have permission to read this object.');
  const blob = await response.blob();
  if (!still(generation)) return;
  const url = URL.createObjectURL(blob), anchor = document.createElement('a');
  anchor.href = url; anchor.download = (obj.file_name || obj.object_id).replace(/[\\/]/g, '_'); document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  status('Download requested. Encrypted content remains encrypted.');
}
$('backend').textContent = API_BASE;
$('connect').addEventListener('click', () => run($('connect'), connect));
$('disconnect').addEventListener('click', disconnect);
$('workspace').addEventListener('change', () => selectWorkspace($('workspace').value).catch(e => status(e.message, true)));
$('refresh').addEventListener('click', () => run($('refresh'), async () => { const current = ownerOf(state.active); resetWorkspace(); await loadWorkspaces(current); if (state.view === 'allApps') await loadAllApps(); }));
$('newWorkspace').addEventListener('click', () => $('setupDialog').showModal());
$('addApp').addEventListener('click', () => state.active?.kind === 'core' ? coreInstallationForm(state.active) : $('appDialog').showModal());
$('setupForm').addEventListener('submit', reviewWorkspace); $('appForm').addEventListener('submit', reviewApp);
$('editWorkspace').addEventListener('submit', event => { event.preventDefault(); const b = event.submitter; run(b, async () => {
  const w = state.active, generation = state.generation; if (!w) throw new Error('Choose a workspace first.');
  const result = await api(workspacePath(w, ''), 'PATCH', { name: $('editName').value.trim(), description: $('editDescription').value.trim() });
  if (!still(generation)) return;
  Object.assign(w, { name: result.name, description: result.description }); renderWorkspaceOptions(); $('workspaceName').textContent = w.name; $('workspaceDescription').textContent = w.description; showView(state.view); status('Workspace details saved.');
}); });
$('approveReview').addEventListener('click', async () => {
  const action = state.review; if (!action || $('approveReview').disabled) return;
  $('approveReview').disabled = true; $('cancelReview').disabled = true; $('reviewError').textContent = 'Waiting for your signer and backend…';
  try { await action(); $('reviewDialog').close(); state.review = null; }
  catch (e) { $('reviewError').textContent = (e.message || 'Could not complete the request.') + ' You can cancel and refresh. Retrying uses the same reviewed request; a changed preview requires a new review.'; $('approveReview').textContent = 'Check result & retry'; }
  finally { $('approveReview').disabled = !state.review; $('cancelReview').disabled = false; }
});
$('cancelReview').addEventListener('click', () => { $('reviewDialog').close(); state.review = null; });
// Do not close a mutation review while its signer/backend operation is pending.
$('reviewDialog').addEventListener('cancel', event => { if ($('cancelReview').disabled) event.preventDefault(); });
$('reviewDialog').addEventListener('close', () => { if (!$('reviewDialog').open) { state.review = null; $('approveReview').disabled = true; } });
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => { if (b.closest('dialog').id === 'reviewDialog' && $('cancelReview').disabled) return; b.closest('dialog').close(); });
for (const b of document.querySelectorAll('[data-view], [data-go]')) b.addEventListener('click', () => { const view = b.dataset.view || b.dataset.go; showView(view); if (view === 'permissions') loadPermissions().catch(e => status(e.message, true)); if (view === 'allApps') loadAllApps().catch(e => status(e.message, true)); });
for (const id of ['visibility', 'completion']) $(id).addEventListener('change', () => { state.offset = 0; state.generation++; loadStorage(); });
$('previous').addEventListener('click', () => { state.offset = Math.max(0, state.offset - 20); state.generation++; loadStorage(); });
$('next').addEventListener('click', () => { state.offset += 20; state.generation++; loadStorage(); });

async function workspaceConnectionQr(w) {
  const generation=state.generation;
  const result=await api('/api/v4/flightdeck-pg/workspaces/'+encodeURIComponent(w.workspace_id)+'/connection-envelope');
  if(!still(generation))return;
  const intro=text('p','Connect to this workspace in Alexandria or Ambulando. This code identifies the backend and exact workspace; it grants no access. It may disclose the workspace name.');
  const output=document.createElement('textarea');output.readOnly=true;output.value=result.envelope;output.setAttribute('aria-label','Workspace connection envelope');
  const children=[intro,details([['Workspace',w.name],['Workspace UUID',w.workspace_id],['Workspace authority',w.workspace_service_npub]])];
  if(result.qr_available&&result.qr_svg){const img=document.createElement('img');img.alt='Connect to this workspace';img.style.width='100%';img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(result.qr_svg);children.push(img);}
  else children.push(text('p','This connection is too large for a QR. Copy and paste the envelope.'));
  children.push(output,button('Copy connection',()=>navigator.clipboard.writeText(result.envelope)));
  $('objectDetails').replaceChildren(...children);$('objectDialog').showModal();
}

async function installationSettings() {
  const result=await api('/api/v4/installation/settings');
  const root=document.createElement('div');root.append(text('h2','Installation settings'),text('p',result.interruption));
  root.append(details([['Local UI',result.reachability.local],['FIPS',result.reachability.fips],['HTTPS',result.reachability.https],['Last operation',result.operation?.state||'No changes applied']]));
  root.append(text('p','FIPS is enabled by default as a desired setting. A host daemon and tested ingress are required before remote use. HTTPS needs DNS and TLS configured externally; saving an address does not issue a certificate.','hint'));
  const label=text('label','Public HTTPS origin (optional)'),https=document.createElement('input');https.type='url';https.placeholder='https://nstack.example';https.value=result.settings.https_origin;https.disabled=result.locked?.https_origin;label.append(https);root.append(label);
  const fipsLabel=text('label','Enable FIPS'),fips=document.createElement('input');fips.type='checkbox';fips.checked=result.settings.fips_desired;fips.disabled=result.locked?.fips_desired;fipsLabel.append(fips);root.append(fipsLabel);
  const detected=result.host?.state==='ready'?{peer_npub:result.host.peer_npub,mesh_address:result.host.mesh_address,port:result.settings.fips?.port||43110}:result.settings.fips;
  root.append(text('h3','FIPS transport'),text('p',result.host?.state==='ready'?'Host daemon ready. NStack will reuse its persistent identity.':result.host?.requirement||'Host readiness has not been checked.'));
  if(result.host?.state==='install_required')root.append(button('Set up FIPS on this computer',async()=>{
    notify('Install the supported host FIPS runtime using the normal OS authorization dialog? Existing daemon identities will be preserved.');
    feedback.append(button('Install host runtime',async()=>{await perform(async()=>{notify('Waiting for your signer and host setup…');await api('/api/v4/installation/host/install','POST',{});notify('Host setup queued. Complete the OS authorization dialog, then reopen Services and setup.');});}));
  }));
  const advanced=document.createElement('details');advanced.append(text('summary','Advanced transport details'));
  const inputs={};for(const [key,title,value] of [['peer_npub','Host daemon public npub',detected?.peer_npub||''],['mesh_address','Host daemon mesh IPv6',detected?.mesh_address||''],['port','Mesh service port',detected?.port||43110]]){const l=text('label',title),i=document.createElement('input');i.value=String(value);i.disabled=result.locked?.fips;i.autocomplete='off';l.append(i);advanced.append(l);inputs[key]=i;}
  root.append(advanced);
  const moduleDefaults={graph:{enabled:false},relay:{enabled:false,origin:'',publishers:[]},blossom:{enabled:false,origin:'',publisher:''},git:{enabled:false,origin:'',members:[],maintainers:[],repository_readers:{}}};
  const modules=structuredClone(result.settings.modules||moduleDefaults),moduleInputs={};
  const keyText=keys=>(keys||[]).map(k=>nip19.npubEncode(k)).join(', ');
  for(const [name,title,port,scheme] of [['graph','Graph memory',0,''],['relay','Nostr relay',43112,'ws'],['blossom','Blossom files',43113,'http'],['git','Private Git',43114,'http']]){
    const card=document.createElement('section');card.className='panel';const current=modules[name],fields={};
    const report=(result.modules||[]).find(m=>m.module===name);
    card.append(text('h3',title),text('p',report?report.runtime:'Not enabled or not checked','hint'));
    const enable=document.createElement('input');enable.type='checkbox';enable.checked=current.enabled;const label=text('label','Enable '+title);label.append(enable);card.append(label);fields.enabled=enable;
    if(name!=='graph'){
      const origin=document.createElement('input');origin.value=current.origin|| (detected?.peer_npub?scheme+'://'+detected.peer_npub+'.fips:'+port:'');origin.placeholder='Service root address';const l=text('label','Service address');l.append(origin);card.append(l);fields.origin=origin;
      const keys=document.createElement('textarea');keys.value=keyText(name==='relay'?current.publishers:name==='blossom'?(current.publisher?[current.publisher]:[]):current.members);const k=text('label',name==='git'?'Members (public npubs, comma separated)':'Allowed publisher public npub'+(name==='relay'?'s':''));k.append(keys);card.append(k);fields.keys=keys;
      card.append(text('p','Enabling this service authorizes only the listed identities. Instance administration does not grant publishing, repository membership or file access.','hint'));
      if(name==='git'){
        const maintainers=document.createElement('textarea');maintainers.value=keyText(current.maintainers);const m=text('label','Maintainer public npubs');m.append(maintainers);card.append(m);fields.maintainers=maintainers;
        const readers=document.createElement('textarea');readers.value=JSON.stringify(current.repository_readers,null,2);const r=text('label','Repository reader policy (advanced public-key JSON)');r.append(readers);card.append(r);fields.readers=readers;
      }
    }else card.append(text('p','Graph database stays private. Credentials are generated and retained; no database port is published.','hint'));
    moduleInputs[name]=fields;root.append(card);
  }
  root.append(text('p','Environment-controlled settings are locked. Generated credentials and service identity are protected and cannot be rotated here. Optional services apply independently and retain their data when disabled.','hint'));
  if(result.operation?.state==='recovery_required')root.append(button('Retry recovery',async()=>{await perform(async()=>{notify('Waiting for your signer and requesting recovery…');const recovered=await api('/api/v4/installation/settings/recover','POST',{});submittedId=recovered.operation.id;notify('Recovery queued. Check apply status after this installation reconnects.');});feedback.append(checkStatus);}));
  const feedback=document.createElement('section');feedback.className='settings-feedback';feedback.hidden=true;
  const message=text('p','');message.setAttribute('role','status');message.setAttribute('aria-live','polite');
  const notify=(value,error=false)=>{feedback.hidden=false;feedback.replaceChildren(message);message.textContent=value;message.classList.toggle('error',error);message.setAttribute('role',error?'alert':'status');feedback.scrollIntoView({block:'nearest'});};
  const perform=async(action)=>{try{await action();}catch(e){notify(e.message||'Request failed. Check apply status before retrying.',true);}};
  let submittedId=null,submittedDesired=null,attempted=false;
  let reviewedInputs=[];
  const editableInputs=disabled=>reviewedInputs.forEach(el=>el.disabled=disabled);
  const checkStatus=button('Check apply status',async()=>{await perform(async()=>{
    notify('Waiting for your signer and checking saved apply status…');
    const latest=await api('/api/v4/installation/settings'),op=latest.operation;
    if(!op){notify('No saved apply operation was found. You can validate and apply again.');validate.hidden=false;validate.disabled=false;editableInputs(false);return;}
    if(attempted&&!submittedId&&op.id===result.operation?.id){notify('No new saved apply operation was found. The previous operation is '+op.state+'. You can review and retry.');validate.hidden=false;validate.disabled=false;editableInputs(false);return;}
    if(submittedId&&op.id!==submittedId){notify('Another settings operation is now current. Reopen Services and setup to review it.',true);return;}
    if(attempted&&submittedDesired&&JSON.stringify(op.desired)!==JSON.stringify(submittedDesired)){notify('The saved operation has different settings. Reopen Services and setup to review the current configuration.',true);return;}
    if(op.state==='committed'){
      notify('Settings applied. The controller committed the change. Refresh the connection code to check current transport readiness.');
      feedback.append(button('Show connection QR / code',async()=>{$('objectDialog').close();$('instanceDialog').showModal();await loadInstanceConnection();}));
    }else if(op.state==='rolled_back'){notify('Apply failed and previous settings were restored.'+(op.error?' Reason: '+op.error:''),true);validate.hidden=false;validate.disabled=false;editableInputs(false);}
    else if(op.state==='recovery_required')notify('Apply failed and recovery is required. Reopen Services and setup and retry recovery.',true);
    else notify('Apply is '+op.state+'. Wait for this installation to reconnect, then check apply status again.');
  });feedback.append(checkStatus);});
  const validate=button('Validate and apply',async()=>{await perform(async()=>{
    notify('Validating settings…');
    const publicKeys=value=>value.split(/[\s,]+/).filter(Boolean).map(k=>{if(/^[a-f0-9]{64}$/.test(k))return k;const d=nip19.decode(k);if(d.type!=='npub')throw Error('Use public npubs only.');return d.data;});
    for(const [name,fields] of Object.entries(moduleInputs)){
      modules[name].enabled=fields.enabled.checked;
      if(name!=='graph'){
        modules[name].origin=fields.origin.value.trim();const keys=publicKeys(fields.keys.value);
        if(name==='relay')modules[name].publishers=keys;
        if(name==='blossom'){if(keys.length>1)throw Error('Blossom takes one publisher identity.');modules[name].publisher=keys[0]||'';}
        if(name==='git'){modules[name].members=keys;modules[name].maintainers=publicKeys(fields.maintainers.value);modules[name].repository_readers=JSON.parse(fields.readers.value);}
      }
    }
    const desired={version:1,https_origin:https.value.trim(),fips_desired:fips.checked,modules,...(result.settings.fips_service_ports?{fips_service_ports:result.settings.fips_service_ports}:{})};
    if(inputs.peer_npub.value.trim()||inputs.mesh_address.value.trim())desired.fips={peer_npub:inputs.peer_npub.value.trim(),mesh_address:inputs.mesh_address.value.trim(),port:Number(inputs.port.value)};
    reviewedInputs=[...root.querySelectorAll('input,textarea')].filter(el=>!el.disabled);
    editableInputs(true);validate.hidden=true;
    notify(result.interruption+' Review the settings above, then apply or cancel. No change has been sent.');
    const cancel=button('Cancel settings change',()=>{editableInputs(false);validate.hidden=false;notify('Cancelled. No settings change was sent.');});
    const approve=button('Apply settings',async()=>{
      attempted=true;submittedDesired=desired;cancel.disabled=true;validate.disabled=true;
      notify('Waiting for your signer and submitting settings…');feedback.setAttribute('aria-busy','true');
      try{
        const applied=await api('/api/v4/installation/settings/apply','POST',desired);submittedId=applied.operation.id;
        notify('Change queued ('+applied.operation.state+'). This installation may disconnect briefly. Check apply status after it reconnects.');
      }catch(e){notify((e.message||'Apply response unavailable.')+' Check apply status before sending another change.',true);}
      finally{feedback.removeAttribute('aria-busy');feedback.append(checkStatus);}
    },'primary');
    feedback.append(cancel,approve);approve.focus();
  });},'primary');
  root.append(validate,feedback);
  if(result.operation){feedback.hidden=false;message.textContent='Last saved operation: '+result.operation.state+'. Check apply status for the current result.';feedback.append(message,checkStatus);}
  $('objectDetails').replaceChildren(root);$('objectDialog').showModal();
}
$('installationSettings').addEventListener('click',()=>run($('installationSettings'),installationSettings));

if(window.__NSTACK_PACKAGED_SHELL__===true){
  shellVerifier=await import('/ui/assets/shell.js');
  const panel=document.createElement('section');panel.className='panel';
  const title=text('h2','Connect NStack'),input=document.createElement('textarea');input.setAttribute('aria-label','Shared workspace connection');input.placeholder='Paste nstack:workspace:v3:…';
  const preview=document.createElement('div');panel.append(title,text('p','Paste the signed workspace connection from your NStack. This packaged shell uses its approved native transport; no HTTPS bootstrap is required.'),input,button('Preview connection',async()=>{
    const parsed=shellVerifier.parse(input.value.trim());
    preview.replaceChildren(details([['Workspace',parsed.name||parsed.workspace_id],['Workspace UUID',parsed.workspace_id],['Service identity',parsed.service_npub],['Workspace authority',parsed.workspace_service_npub]]),text('p','Trust the QR source and compare the full identities. A connection grants no workspace access. Your own signer and exact workspace are checked before use.'));
    for(const transport of ['fips','https'])if(parsed.transports[transport])preview.append(button('Use '+transport.toUpperCase(),async()=>{
      const f=parsed.transports.fips;const endpoint=transport==='fips'?'http://'+f.host+':'+f.port:parsed.transports.https.url;
      // Keep confirmation inside this document: native JS dialogs can revoke
      // transport capabilities when the WebView loses foreground focus.
      review('Connect using '+transport.toUpperCase()+'?', [details([['Backend',endpoint],['Workspace UUID',parsed.workspace_id],['Service identity',parsed.service_npub],['Workspace authority',parsed.workspace_service_npub]]),text('p','Confirm this exact backend, workspace and transport. Your signer and native endpoint consent remain separate.')], 'Connect using '+transport.toUpperCase(),async()=>{
      const pinned=localStorage.getItem('nstack.shell.service.'+endpoint);if(pinned&&pinned!==parsed.service_npub)throw Error('Stored backend identity mismatch');
      disconnect();shellConnection=parsed;shellTransport=transport;API_BASE=endpoint;$('backend').textContent=endpoint;
      try{await connect();}catch(error){disconnect();status(error.message,true);throw error;}
      for(const link of document.querySelectorAll('.advanced a')){const path=link.dataset.nstackApiPath||new URL(link.href).pathname;link.href=endpoint+path;link.target='_blank';link.rel='noopener';}
      status('Verified the selected backend and exact workspace.');
      });
    }));
  }),preview);document.querySelector('main').prepend(panel);
  $('connect').disabled=true; // The explicit preview choice performs connection and proof.
}
window.addEventListener('pagehide',()=>{const prior=apiTransport;apiTransport=null;prior?.disconnect().catch(()=>{});});

// These permissions use the displayed owner/app namespace, independently of workspace membership.
async function loadPermissions(before) {
  const w = state.active, generation = state.generation;
  $('permissionForm').hidden = true;
  if (!w) return;
  if (w.kind === 'core') { $('permissionScope').textContent = 'Workspace: ' + w.name; $('permissionAccess').textContent = 'App permissions are reviewed with each supported app installation.'; empty('permissionList', 'No app permissions are granted by creating a workspace.'); return; }
  $('permissionScope').textContent = 'Owner/app namespace address: ' + w.workspace_owner_npub;
  $('permissionAccess').textContent = 'Checking owner authority…';
  if (!before) empty('permissionList', 'Loading permissions…');
  try {
    const result = await api(workspacePath(w, '/app-permissions' + (before ? '?before=' + encodeURIComponent(before) : '')));
    if (!still(generation)) return;
    $('permissionForm').hidden = false;
    $('permissionAccess').textContent = 'Your signer can grant and revoke exact-app namespace permissions.';
    if (!before) $('permissionList').replaceChildren();
    $('permissionMore')?.remove();
    for (const grant of result.grants || []) {
      const card = document.createElement('article');
      const active = !grant.revoked_at && new Date(grant.expires_at) > new Date();
      card.append(text('h3', grant.revoked_at ? 'Revoked' : active ? 'Active permission' : 'Expired'), details([['Agent identity', grant.agent_npub], ['App identity', grant.app_npub], ['Permission', 'Register and manage this app namespace'], ['Expires', new Date(grant.expires_at).toLocaleString()], ['Approved by', grant.created_by_npub]]));
      if (active) card.append(button('Revoke permission', () => {
        const session = state.session;
        review('Revoke this agent’s app permission?', [details([['Namespace address', w.workspace_owner_npub], ['Agent', grant.agent_npub], ['App', grant.app_npub]]), text('p', 'New namespace management requests will be denied after revocation. Existing app data and independent permissions are retained.')], 'Revoke permission', async () => {
          guard(w, session); if (!still(generation)) throw Error('The workspace view changed. Refresh and review again.');
          const result = await api(workspacePath(w, '/app-permissions/' + encodeURIComponent(grant.id) + '/revoke'), 'POST', { expected_revision: grant.revision });
          guard(w, session);
          if (!result.grant?.revoked_at) throw Error('Revocation was not confirmed by the backend. Refresh to check.');
          if (!await loadPermissions()) throw Error('Revocation was saved, but the permission list could not be refreshed. Refresh to check.'); status('Permission revoked and read back from NStack.');
        });
      }, 'danger'));
      $('permissionList').append(card);
    }
    if (!before && !result.grants?.length) empty('permissionList', 'No agent app permissions have been granted for this namespace address.');
    if (result.truncated && result.next_cursor) { const more = button('Load earlier permissions', () => loadPermissions(result.next_cursor)); more.id = 'permissionMore'; $('permissionList').append(more); }
    return true;
  } catch (error) {
    if (!still(generation)) return;
    $('permissionAccess').textContent = 'Permission management unavailable. ' + error.message;
    empty('permissionList', 'No permission list was loaded. This does not mean no permissions exist.');
    return false;
  }
}
$('permissionForm').addEventListener('submit', event => {
  event.preventDefault(); $('permissionError').textContent = '';
  const w = state.active, session = state.session, generation = state.generation;
  if (!w) return;
  const agent = $('permissionAgent').value.trim(), app = $('permissionApp').value.trim();
  let expires;
  try {
    for (const value of [agent, app]) if (nip19.decode(value).type !== 'npub') throw Error();
    expires = new Date($('permissionExpiry').value).toISOString();
    if (new Date(expires) <= new Date()) throw Error();
  } catch { $('permissionError').textContent = 'Enter valid public agent and app npubs and a future expiry.'; return; }
  const body = { idempotency_key: crypto.randomUUID(), agent_npub: agent, app_npub: app, permission: 'namespace.manage', expires_at: expires };
  review('Grant this agent permission for one app?', [details([['Backend', API_BASE], ['Namespace address', w.workspace_owner_npub], ['Agent', agent], ['App', app], ['Permission', 'Register, rename, enable or disable this app namespace'], ['Expires', new Date(expires).toLocaleString()]]), text('p', 'This owner/app namespace may span workspaces. This does not grant data access, workspace administration or onward delegation.')], 'Grant permission', async () => {
    guard(w, session); if (!still(generation)) throw Error('The workspace view changed. Refresh and review again.');
    const result = await api(workspacePath(w, '/app-permissions'), 'POST', body);
    guard(w, session);
    if (result.grant?.agent_npub !== agent || result.grant?.app_npub !== app || result.grant?.revoked_at || new Date(result.grant?.expires_at) <= new Date()) throw Error('The backend did not confirm the reviewed permission. Refresh to check.');
    if (!await loadPermissions()) throw Error('Permission was saved, but the list could not be refreshed. Refresh to check.'); status('Permission saved and read back from NStack.');
  });
});

// Entering an nsec is an explicit new login, never a persisted setup handoff.
$('loginNsec').onclick=()=>{clearTimeout(resumeTimer);loginCompleted=false;$('loginDialog').showModal();};
$('loginForm').onsubmit=async event=>{
 event.preventDefault();await run($('loginSubmit'),async()=>{
  const value=$('loginSecret').value.trim();clearConsoleSecret();
  try{const decoded=nip19.decode(value);if(decoded.type!=='nsec')throw Error('Enter a valid nsec.');consoleSecret=decoded.data;const pubkey=getPublicKey(consoleSecret);
   consoleSigner={getPublicKey:async()=>pubkey,signEvent:async event=>{if(!consoleSecret)throw Error('Sign in again.');return finalizeEvent(event,consoleSecret);},nip44:{encrypt:async(peer,payload)=>{if(!consoleSecret)throw Error('Sign in again.');return nip44.encrypt(payload,nip44.getConversationKey(consoleSecret,peer));}}};
   await connect();loginCompleted=true;$('loginDialog').close();
  }catch(e){clearConsoleSecret();throw e;}
 });
};
$('loginDialog').addEventListener('close',()=>{$('loginSecret').value='';if(!loginCompleted)disconnect();});
if(adminContinuation){
 status('Installation claimed. Sign in as '+adminContinuation.npub+' using your extension or enter its nsec again.');
 if(adminContinuation.extension===true){
  // Native NIP-07 can be injected after the document module executes.
  const until=Date.now()+5000;
  const resume=()=>{if(currentSigner()?.getPublicKey&&currentSigner()?.signEvent){run($('connect'),connect);}else if(Date.now()<until)resumeTimer=setTimeout(resume,100);};resume();
 }
}

// Public instance metadata is available before sign-in and workspace selection.
let instanceRequest = 0;
async function loadInstanceConnection(){
 const revision=++instanceRequest;
 $('copyInstance').disabled=true;$('instanceCode').value='';$('instanceQr').hidden=true;$('instanceQr').removeAttribute('src');$('instanceRoutes').replaceChildren();
 $('instanceStatus').textContent='Checking configured connection routes…';
 try{
  const response=await transportFetch(API_BASE+'/api/v4/installation/connection-envelope',{headers:{Accept:'application/json'}});
  const result=await response.json();if(revision!==instanceRequest||!$('instanceDialog').open)return;
  const status=result.status;
  if(status)$('instanceStatus').textContent=status.fips.message+' '+status.https.message+' End-to-end reachability has not been verified. Your app will not switch routes automatically.';
  if(!response.ok)throw Error(status?'No connection code is available with the current ready/configured routes.':'Connection metadata is unavailable. Try again.');
  if(typeof result.envelope!=='string'||!result.envelope.startsWith('nstack:instance:v1:')||new TextEncoder().encode(result.envelope).length>2200||result.qr?.available!==true||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(result.qr.png_data_url))throw Error('Invalid connection metadata.');
  // Readable labels come from the same signed bytes copied/scanned by clients.
  const encoded=result.envelope.slice('nstack:instance:v1:'.length).replaceAll('-','+').replaceAll('_','/');
  const event=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(encoded+'='.repeat((4-encoded.length%4)%4)),c=>c.charCodeAt(0))));
  const payload=JSON.parse(event.content),entries=[['Backend identity',payload.service_npub]];
  if(payload.transports.fips){const f=payload.transports.fips;entries.push(['FIPS · preferred',f.host+':'+f.port]);}
  if(payload.transports.https)entries.push([payload.transports.fips?'HTTPS · explicit alternative':'HTTPS · preferred',payload.transports.https.url]);
  $('instanceRoutes').append(details(entries));$('instanceCode').value=result.envelope;$('instanceQr').src=result.qr.png_data_url;$('instanceQr').hidden=false;$('copyInstance').disabled=false;
 }catch(error){if(revision===instanceRequest&&$('instanceDialog').open)$('instanceStatus').textContent+=( ' '+error.message);}
}
$('instanceConnect').onclick=()=>{$('instanceDialog').showModal();loadInstanceConnection();};
$('reloadInstance').onclick=()=>loadInstanceConnection();
$('instanceDialog').addEventListener('close',()=>{++instanceRequest;$('instanceCode').value='';$('instanceQr').removeAttribute('src');$('instanceQr').hidden=true;$('copyInstance').disabled=true;});
$('copyInstance').onclick=async()=>{try{await navigator.clipboard.writeText($('instanceCode').value);$('instanceStatus').textContent='Code copied. Paste it into your app and review the connection route.';}catch{$('instanceCode').focus();$('instanceCode').select();$('instanceStatus').textContent='Select and copy the code above.';}};
