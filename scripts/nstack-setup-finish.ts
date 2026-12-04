/** Render only after the API, actual backend, recovery save and OS helper all succeed. */
export function formatSetupFinish(state: {
  project: string; path: string; url: string; ready: boolean; claimed: boolean;
  claimCode?: string; storageProvider: string; helperRegistered: boolean; packaged: boolean;
}, color = false, interactive = false): string {
  if (!state.ready || !['seaweedfs','external-s3'].includes(state.storageProvider) || !state.helperRegistered) {
    throw Error('Setup incomplete; refusing to print success. Retry the same installation name.');
  }
  const setup = state.packaged ? `./nstack setup ${state.project}` : `bun run nstack:setup ${state.project}`;
  const recovery = state.packaged ? `./nstack recovery ${state.project}` : `bun run nstack:recovery ${state.project}`;
  const heading = (s: string) => color ? `\x1b[1;32m${s}\x1b[0m` : s;
  return [
    '', '================================================================',
    heading('SUCCESS — NStack is ready'),
    `Installation: ${state.project}`, `Storage backend: ${state.storageProvider==='seaweedfs'?'SeaweedFS':'external S3 (explicit configuration)'} (verified running configuration)`,
    `Open: ${state.url}`, `Private recovery file: ${state.path}`,
    ...(!state.claimed && interactive && /^[a-f0-9]{48}$/.test(state.claimCode || '') ? [`Unused one-time administrator claim code: ${state.claimCode}`, 'Keep this code private. It can assign administration once only.'] : []),
    '----------------------------------------------------------------', heading('NEXT STEPS'),
    `1. Open ${state.url}`,
    state.claimed
      ? '2. Administration is already claimed or managed. Connect the existing administrator Nostr signer; no new claim code is issued.'
      : '2. Open the private recovery file locally. Enter its one-time claim code on the setup page, choose a browser signer, enter an nsec locally, or assign an npub, then confirm the administrator identity.',
    state.claimed ? '3. Check your workspaces and files in the console.' : '3. Create a workspace in the console, then add your apps or files.',
    `4. Keep the installation folder and recovery file private. Refresh recovery after claiming: ${recovery}`,
    '', 'PERSISTENCE',
    'You can close this terminal. Docker services and the registered OS user helper keep running.',
    'The helper starts at user login; running before login on Linux requires an explicit linger policy.',
    'Same-name reruns in the same Docker context preserve data, credentials, identity and administrator.',
    `Rerun: ${setup}`,
    state.packaged
      ? 'Update: follow docs/nstack-launcher.md for a verified newer bundle or the Git-clone workflow; keep the same installation name and Docker context.'
      : `Update from this clone (stop if any command fails):\n  git pull --ff-only\n  bun install --frozen-lockfile\n  ${setup}`,
    'Never delete volumes or change names to adopt existing data.',
    '================================================================', '',
  ].join('\n');
}
