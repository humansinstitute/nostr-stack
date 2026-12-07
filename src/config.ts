import { loadInstallationSettings } from './installation/settings';
loadInstallationSettings();
import { installedAdmin } from './installation/state';
import { resolveStorageProviderConfig } from './services/storage-provider';

const setupMode = Boolean(process.env.NSTACK_SETUP_DIRECTORY);
const resolvedStorage = resolveStorageProviderConfig(process.env);

function csvValues(value: string | undefined): string[] {
  return String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function requiredNpubEnv(name: string): string {
  const value = String(process.env[name] || '').trim();
  if (!value.startsWith('npub1')) {
    throw new Error(`${name} must be set to the administrator's public npub (npub1...); see .env.example`);
  }
  return value;
}

function requiredEnv(name: string): string {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(String(process.env[name] || fallback), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function booleanEnv(name: string, fallback = false): boolean {
  const value = String(process.env[name] ?? '').trim();
  if (!value) return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

export const config = {
  port: parseInt(process.env.PORT || '3100', 10),
  directHttpsUrl: setupMode ? String(process.env.SUPERBASED_DIRECT_HTTPS_URL || '') : requiredEnv('SUPERBASED_DIRECT_HTTPS_URL'),
  adminNpub: setupMode ? installedAdmin() || String(process.env.ADMIN_NPUB || '') : requiredNpubEnv('ADMIN_NPUB'),
  storage: {
    provider: resolvedStorage.provider,
    providerExplicit: resolvedStorage.explicit,
    blossomPublicOrigin: String(process.env.BLOSSOM_PUBLIC_ORIGIN || '').trim(),
    s3Endpoint: resolvedStorage.endpoint,
    s3PublicEndpoint: setupMode ? String(process.env.STORAGE_S3_ENDPOINT_PUBLIC || '') : requiredEnv('STORAGE_S3_ENDPOINT_PUBLIC'),
    s3Region: (process.env.STORAGE_S3_REGION || 'us-east-1').trim(),
    s3AccessKey: requiredEnv('STORAGE_S3_ACCESS_KEY'),
    s3SecretKey: requiredEnv('STORAGE_S3_SECRET_KEY'),
    s3Bucket: (process.env.STORAGE_S3_BUCKET || 'superbased-storage').trim(),
    s3ForcePathStyle: !/^(false|0|no)$/i.test((process.env.STORAGE_S3_FORCE_PATH_STYLE || 'true').trim()),
    presignUploadTtlSeconds: parseInt(process.env.STORAGE_PRESIGN_UPLOAD_TTL_SECONDS || '900', 10),
    presignDownloadTtlSeconds: parseInt(process.env.STORAGE_PRESIGN_DOWNLOAD_TTL_SECONDS || '900', 10),
    requireSentinel: booleanEnv('STORAGE_REQUIRE_SENTINEL', resolvedStorage.provider === 'seaweedfs'),
    readyMaxAttempts: positiveIntEnv('STORAGE_READY_MAX_ATTEMPTS', 20),
    readyRetryDelayMs: positiveIntEnv('STORAGE_READY_RETRY_DELAY_MS', 1500),
  },
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'coworker_v4',
    user: requiredEnv('DB_USER'),
    password: requiredEnv('DB_PASSWORD'),
    max: parseInt(process.env.DB_MAX_CONNECTIONS || '10', 10),
  },
  graph: {
    enabled: /^(1|true|yes)$/i.test((process.env.GRAPH_ENABLED || '').trim()),
    ageGraphName: (process.env.GRAPH_AGE_GRAPH_NAME || 'tower_memory').trim(),
    db: {
      host: process.env.GRAPH_DB_HOST || '127.0.0.1',
      port: parseInt(process.env.GRAPH_DB_PORT || '5432', 10),
      database: process.env.GRAPH_DB_NAME || 'tower_graph',
      adminUser: (/^(1|true|yes)$/i.test(process.env.GRAPH_ENABLED || '') ? requiredEnv('GRAPH_DB_ADMIN_USER') : String(process.env.GRAPH_DB_ADMIN_USER || '')),
      adminPassword: (/^(1|true|yes)$/i.test(process.env.GRAPH_ENABLED || '') ? requiredEnv('GRAPH_DB_ADMIN_PASSWORD') : String(process.env.GRAPH_DB_ADMIN_PASSWORD || '')),
      appUser: (/^(1|true|yes)$/i.test(process.env.GRAPH_ENABLED || '') ? requiredEnv('GRAPH_DB_APP_USER') : String(process.env.GRAPH_DB_APP_USER || '')),
      appPassword: (/^(1|true|yes)$/i.test(process.env.GRAPH_ENABLED || '') ? requiredEnv('GRAPH_DB_APP_PASSWORD') : String(process.env.GRAPH_DB_APP_PASSWORD || '')),
      max: parseInt(process.env.GRAPH_DB_MAX_CONNECTIONS || '10', 10),
    },
    allowedNpubs: csvValues(process.env.GRAPH_ALLOWED_NPUBS),
  },
  service: {
    nsec: process.env.SUPERBASED_SERVICE_NSEC || '',
    pubkeyHex: process.env.SUPERBASED_SERVICE_PUBKEY_HEX || '',
    npub: process.env.SUPERBASED_SERVICE_NPUB || '',
  },
  flightDeck: {
    // Compatibility configuration for an installed app; generic core has no default app.
    appNpub: String(process.env.FLIGHT_DECK_PG_APP_NPUB || '').trim(),
    hostedSignupSiteNpubs: csvValues(process.env.FLIGHT_DECK_HOSTED_SIGNUP_SITE_NPUBS),
    hostedSignupMaxWorkspaces: positiveIntEnv('FLIGHT_DECK_HOSTED_SIGNUP_MAX_WORKSPACES', 3),
    hostedSignupHourlyLimit: positiveIntEnv('FLIGHT_DECK_HOSTED_SIGNUP_HOURLY_LIMIT', 2),
  },
  wappActivity: {
    installationRequestsPerMinute: positiveIntEnv('WAPP_ACTIVITY_INSTALLATION_REQUESTS_PER_MINUTE', 60),
    installationBurstRequests: positiveIntEnv('WAPP_ACTIVITY_INSTALLATION_BURST_REQUESTS', 10),
    installationBurstWindowSeconds: positiveIntEnv('WAPP_ACTIVITY_INSTALLATION_BURST_WINDOW_SECONDS', 10),
    destinationRequestsPerMinute: positiveIntEnv('WAPP_ACTIVITY_DESTINATION_REQUESTS_PER_MINUTE', 30),
    resolvedHistoryDays: positiveIntEnv('WAPP_ACTIVITY_RESOLVED_HISTORY_DAYS', 30),
    projectionRetentionDays: positiveIntEnv('WAPP_ACTIVITY_PROJECTION_RETENTION_DAYS', 90),
    auditRetentionDays: positiveIntEnv('WAPP_ACTIVITY_AUDIT_RETENTION_DAYS', 365),
    activeMaxAgeDays: positiveIntEnv('WAPP_ACTIVITY_ACTIVE_MAX_AGE_DAYS', 365),
  },
  tower: {
    name: String(process.env.SUPERBASED_TOWER_NAME || '').trim() || null,
    description: String(process.env.SUPERBASED_TOWER_DESCRIPTION || '').trim() || null,
  },
  nstack: {
    descriptorCacheTtlSeconds: positiveIntEnv('NSTACK_DESCRIPTOR_CACHE_TTL_SECONDS', 30),
    autopilotPublicOrigin: String(process.env.NSTACK_AUTOPILOT_PUBLIC_ORIGIN || '').trim(),
    grasp: {
      enabled: booleanEnv('NSTACK_GRASP_ENABLED'),
      publicOrigin: String(process.env.NSTACK_GRASP_PUBLIC_ORIGIN || '').trim(),
      healthUrl: String(process.env.NSTACK_GRASP_HEALTH_URL || '').trim(),
      version: String(process.env.NSTACK_GRASP_VERSION || '3.0.1-b990d218').trim(),
    },
    relay: {
      enabled: booleanEnv('NSTACK_RELAY_ENABLED'),
      publicOrigin: String(process.env.NSTACK_RELAY_PUBLIC_ORIGIN || '').trim(),
      healthUrl: String(process.env.NSTACK_RELAY_HEALTH_URL || '').trim(),
      version: String(process.env.NSTACK_RELAY_VERSION || '0.10.0').trim() || '0.10.0',
    },
    blossom: {
      enabled: booleanEnv('NSTACK_BLOSSOM_ENABLED'),
      publicOrigin: String(process.env.NSTACK_BLOSSOM_PUBLIC_ORIGIN || '').trim(),
      healthUrl: String(process.env.NSTACK_BLOSSOM_HEALTH_URL || '').trim(),
      version: String(process.env.NSTACK_BLOSSOM_VERSION || '6.4.1').trim() || '6.4.1',
      mediaEnabled: booleanEnv('NSTACK_BLOSSOM_MEDIA_ENABLED', true),
      listEnabled: booleanEnv('NSTACK_BLOSSOM_LIST_ENABLED', true),
      mirrorEnabled: booleanEnv('NSTACK_BLOSSOM_MIRROR_ENABLED', true),
      reportEnabled: booleanEnv('NSTACK_BLOSSOM_REPORT_ENABLED', true),
    },
  },
  billing: {
    mode: /^(metered)$/i.test((process.env.SUPERBASED_BILLING_MODE || '').trim()) ? 'metered' : 'disabled',
    graceDays: parseInt(process.env.SUPERBASED_BILLING_GRACE_DAYS || '21', 10),
    initialGrantCredits: Number(process.env.SUPERBASED_INITIAL_WORKSPACE_CREDITS || '0'),
    lowBalanceThresholdCredits: Number(process.env.SUPERBASED_LOW_BALANCE_THRESHOLD_CREDITS || '24'),
    mginxUrl: String(process.env.MGINX_URL || '').trim().replace(/\/+$/, ''),
    mginxApiKey: String(process.env.MGINX_API_KEY || '').trim(),
    creditsProductId: String(process.env.SUPERBASED_CREDITS_PRODUCT_ID || '').trim(),
  },
  checkoutPolicies: {
    checkoutRequiredRecordFamilyHashes: csvValues(process.env.SUPERBASED_CHECKOUT_REQUIRED_RECORD_FAMILY_HASHES),
    checkoutRequiredFamilySuffixes: csvValues(process.env.SUPERBASED_CHECKOUT_REQUIRED_FAMILY_SUFFIXES),
  },
};
