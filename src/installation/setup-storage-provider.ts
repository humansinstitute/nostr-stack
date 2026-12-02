import type { StorageProvider } from '../services/storage-provider';

export const SETUP_STORAGE_PROVIDER_FILE = 'storage-provider.json';
// SeaweedFS runs only the NStack build of 4.55 (deploy/seaweedfs), never the stock upstream image.
export const SEAWEEDFS_IMAGE_TAG = 'nstack-seaweedfs:4.55-nstack.1';

export interface SetupStorageProviderRecord {
  version: 1;
  provider: StorageProvider;
}

const VALID_PROVIDERS = new Set<StorageProvider>(['seaweedfs', 'minio', 'external-s3']);

export function parseSetupStorageProviderFile(raw: string): SetupStorageProviderRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid ${SETUP_STORAGE_PROVIDER_FILE}: malformed JSON. Refusing startup without modifying installation state.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${SETUP_STORAGE_PROVIDER_FILE}: expected JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;
  const provider = String(obj.provider || '').trim().toLowerCase() as StorageProvider;
  if (obj.version !== 1 || !VALID_PROVIDERS.has(provider)) {
    throw new Error(
      `Invalid ${SETUP_STORAGE_PROVIDER_FILE}: expected {"version":1,"provider":"seaweedfs"|"minio"|"external-s3"}.`,
    );
  }
  return { version: 1, provider };
}

export const LEGACY_SETUP_BLOCK = 'Existing MinIO installation detected. SeaweedFS-only setup cannot migrate its data automatically. No services, volumes, credentials, identity or claims were changed. Keep the existing installation and private recovery file. Run recovery with the exact same project and Docker context (bun run nstack:recovery <project>), then follow docs/nstack-setup.md#existing-minio-installations for a reviewed migration. Do not delete volumes, change the provider marker, or use another name to adopt this data.';

export function normalizeRequestedSetupProvider(value: string | null | undefined): 'seaweedfs' | 'external-s3' | null {
  const trimmed = String(value || '').trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed !== 'seaweedfs' && trimmed !== 'external-s3') {
    throw new Error('Storage provider conflict: bundled setup supports SeaweedFS exclusively (explicit external-s3 remains supported). Remove NSTACK_SETUP_STORAGE_PROVIDER overrides; existing providers require reviewed migration, not a setup flag.');
  }
  return trimmed;
}

/** Only setup changes here: provider-neutral S3 and legacy production configuration remain supported. */
export function resolveBootstrapStorageProvider(options: {
  bootstrapExisted: boolean;
  existingProviderDoc: SetupStorageProviderRecord | null;
  requestedProvider?: string | null;
}): 'seaweedfs' | 'external-s3' {
  if (options.existingProviderDoc?.provider === 'minio' || (options.bootstrapExisted && !options.existingProviderDoc)) {
    throw new Error(LEGACY_SETUP_BLOCK);
  }
  const requested=normalizeRequestedSetupProvider(options.requestedProvider);
  const existing=options.existingProviderDoc?.provider;
  if(existing && requested && existing!==requested)throw new Error('Storage provider conflict: existing installation is pinned to '+existing+'; arrange reviewed migration.');
  if (existing === 'seaweedfs' || existing === 'external-s3') return existing;
  return requested ?? 'seaweedfs';
}

export interface SetupProjectVolumeState {
  hasBootstrapVolume: boolean;
  hasMinioStorageVolume: boolean;
  hasSeaweedfsStorageVolume: boolean;
  providerFile: SetupStorageProviderRecord | null;
  requestedProvider?: string | null;
}

/** Read-only host preflight, before pulling, building or starting any service. */
export function detectSetupProjectStorageProvider(state: SetupProjectVolumeState): 'seaweedfs' | 'external-s3' {
  if (!state.hasBootstrapVolume && (state.hasMinioStorageVolume || state.hasSeaweedfsStorageVolume || state.providerFile)) {
    throw new Error('Ambiguous installation state: storage exists without a matching bootstrap volume. Refusing to regenerate identity/claim secrets; inspect project volumes explicitly.');
  }
  if (state.hasMinioStorageVolume && state.hasSeaweedfsStorageVolume && !state.providerFile) {
    throw new Error('Ambiguous installation state: both legacy storage and storage-seaweedfs volumes exist without storage-provider.json. Existing data and identity are preserved; arrange reviewed migration.');
  }
  if (state.providerFile?.provider === 'minio' || (state.hasMinioStorageVolume && !state.providerFile)) {
    throw new Error(LEGACY_SETUP_BLOCK);
  }
  const requested=normalizeRequestedSetupProvider(state.requestedProvider);
  if(state.providerFile && requested && state.providerFile.provider!==requested)throw new Error('Storage provider conflict: project marker and requested provider disagree; no state changed.');
  // A durable SeaweedFS marker may precede creation of its storage volume after interrupted startup.
  if (state.hasBootstrapVolume && !state.providerFile) {
    throw new Error('Ambiguous installation state: bootstrap volume exists without storage-provider.json. Refusing to guess provider; existing data and identity are preserved.');
  }
  if (state.providerFile?.provider === 'seaweedfs' || state.providerFile?.provider === 'external-s3') return state.providerFile.provider;
  return requested ?? 'seaweedfs';
}
