/** Consumer-side preflight. Pins come from the caller's reviewed release, never from discovery. */
export type ManifestPin = { version: number; sha256: string };

export function requireReadPair(response: unknown, slug: string, read: ManifestPin, storage: ManifestPin) {
  const valid = (pin: ManifestPin) => Number.isSafeInteger(pin.version) && pin.version > 0
    && typeof pin.sha256 === 'string' && /^[0-9a-f]{64}$/.test(pin.sha256);
  const caps = response as Record<string, unknown> | null;
  const profile = caps?.read_profile as Record<string, unknown> | undefined;
  if (!valid(read) || !valid(storage) || read.version > storage.version
    || (read.version === storage.version && read.sha256 !== storage.sha256)
    || caps?.contract !== 'app-data-v5' || caps.app_slug !== slug || caps.ready !== true
    || caps.manifest_version !== String(read.version) || caps.manifest_sha256 !== read.sha256
    || caps.storage_manifest_version !== String(storage.version) || caps.storage_manifest_sha256 !== storage.sha256
    || profile?.version !== caps.manifest_version || profile?.verified !== true
    || profile.selection !== 'x-nstack-app-data-manifest-version'
    || !Array.isArray(caps.features) || !caps.features.includes('manifest_read_profiles_v1')) {
    throw new Error('incompatible_read_profile');
  }
}
