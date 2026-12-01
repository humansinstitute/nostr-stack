/** Offline, finite recovery job. No listener, shell, Docker socket or service startup. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, readdir, lstat, open, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, relative } from 'node:path';
import postgres from 'postgres';
import { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, GetBucketVersioningCommand, GetBucketAclCommand, GetBucketPolicyCommand, GetObjectAclCommand, GetObjectTaggingCommand, ListMultipartUploadsCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
export const LIMITS = {
    objects: 1000, objectBytes: 16 * 1024 * 1024, archiveBytes: 128 * 1024 * 1024, files: 64, fileBytes: 1024 * 1024, milliseconds: 300000
} as const;
const activeChildren = new Set<{
    kill(signal: 'SIGKILL'): unknown;
}>();
function stopChildren() {
    for (const child of activeChildren) {
        try {
            child.kill('SIGKILL');
        }
        catch {
        }
    }
}
const MAGIC = Buffer.from('NSTACKREC1');
const hash = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
class RecoveryError extends Error {
}
function requireThat(ok: unknown, message: string): asserts ok {
    if (!ok)
        throw new RecoveryError(message);
}
export type Store = {
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    region?: string;
};
export type Source = {
    installation: string;
    database: string;
    storage: Store;
    identityDirectory: string;
    configFile: string;
    identitySha256: string;
};
export type Options = {
    action: 'backup' | 'verify' | 'restore';
    source: Source;
    transport: Store;
    objectKey: string;
    keyFile: string;
    holdFile?: string;
    target?: Source;
    confirmTarget?: string;
    platformRole?: string;
};
type Blob = {
    data: string;
    sha256: string;
};
type Item = Blob & {
    key: string;
    metadata: Record<string, string>;
    contentType?: string;
    cacheControl?: string;
    contentDisposition?: string;
    contentEncoding?: string;
    contentLanguage?: string;
    expires?: string;
    tags: {
        Key: string;
        Value: string;
    }[];
};
type Archive = {
    version: 1;
    source: ReturnType<typeof sourceIdentity>;
    createdAt: string;
    hold: unknown;
    database: Blob;
    files: Record<string, Blob>;
    config: Blob;
    objects: Item[];
};
const blob = (b: Uint8Array): Blob => ({
    data: Buffer.from(b).toString('base64'), sha256: hash(b)
});
function bytes(b: Blob, limit: number) {
    requireThat(b && typeof b.data === 'string' && b.data.length <= Math.ceil(limit / 3) * 4, 'Invalid blob size');
    const out = Buffer.from(b.data, 'base64');
    requireThat(out.length <= limit && out.toString('base64') === b.data && hash(out) === b.sha256, 'Invalid blob checksum');
    return out;
}
function dbIdentity(url: string) {
    const u = new URL(url);
    requireThat(['postgres:', 'postgresql:'].includes(u.protocol), 'PostgreSQL URL required');
    requireThat(!u.search, 'Database URL options unsupported');
    return `${u.hostname.toLowerCase()}:${u.port || '5432'}${u.pathname}`;
}
function storeIdentity(s: Store) {
    const u = new URL(s.endpoint);
    requireThat(!u.username && !u.password && !u.search && !u.hash && ['https:', 'http:'].includes(u.protocol), 'Invalid S3 endpoint');
    return `${u.origin}/${s.bucket}`;
}
export function sourceIdentity(s: Source) {
    requireThat(/^[a-f0-9]{64}$/.test(s.identitySha256), 'Expected opaque identity.json checksum required');
    requireThat(/^[a-zA-Z0-9_-]{1,100}$/.test(s.installation), 'Explicit installation name required');
    return {
        installation: s.installation, database: dbIdentity(s.database), storage: storeIdentity(s.storage), identityDirectory: resolve(s.identityDirectory), identitySha256: s.identitySha256
    };
}
export function targetConfirmation(s: Source) {
    return hash(JSON.stringify(sourceIdentity(s)));
}
export function seal(plaintext: Uint8Array, key: Uint8Array) {
    requireThat(key.length === 32 && plaintext.length <= LIMITS.archiveBytes, 'Invalid encryption key or archive size');
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(MAGIC);
    return Buffer.concat([MAGIC, nonce, c.update(plaintext), c.final(), c.getAuthTag()]);
}
export function unseal(ciphertext: Uint8Array, key: Uint8Array) {
    const b = Buffer.from(ciphertext);
    requireThat(key.length === 32 && b.length >= MAGIC.length + 28 && b.length <= LIMITS.archiveBytes + 38 && b.subarray(0, MAGIC.length).equals(MAGIC), 'Invalid encrypted archive');
    const d = createDecipheriv('aes-256-gcm', key, b.subarray(MAGIC.length, MAGIC.length + 12));
    d.setAAD(MAGIC);
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(MAGIC.length + 12, -16)), d.final()]);
}
async function bounded(stream: AsyncIterable<Uint8Array>, limit: number) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of stream) {
        size += c.length;
        requireThat(size <= limit, 'Byte limit exceeded');
        chunks.push(Buffer.from(c));
    }
    return Buffer.concat(chunks);
}
async function regularFile(path: string, limit: number) {
    const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const s = await f.stat();
        requireThat(s.isFile() && s.size <= limit, 'Regular bounded file required');
        return await bounded(f.createReadStream({
            autoClose: false
        }), limit);
    }
    finally {
        await f.close();
    }
}
async function identityFiles(directory: string) {
    requireThat((await lstat(directory)).isDirectory() && !(await lstat(directory)).isSymbolicLink(), 'Identity directory must be real');
    const result: Record<string, Blob> = Object.create(null);
    let nodes = 0;
    async function walk(dir: string) {
        requireThat(++nodes <= LIMITS.files * 2 && relative(directory, dir).split('/').length <= 8, 'Identity directory limit exceeded');
        for (const name of (await readdir(dir)).sort()) {
            const path = join(dir, name);
            const stat = await lstat(path);
            requireThat(!stat.isSymbolicLink(), 'Identity symlink unsupported');
            if (stat.isDirectory())
                await walk(path);
            else {
                requireThat(Object.keys(result).length < LIMITS.files, 'Identity file count exceeded');
                result[relative(directory, path)] = blob(await regularFile(path, LIMITS.fileBytes));
            }
        }
    }
    await walk(directory);
    requireThat(Object.keys(result).length > 0, 'Identity files required');
    return result;
}
function client(s: Store) {
    return new S3Client({
        endpoint: s.endpoint, region: s.region || 'us-east-1', forcePathStyle: true, credentials: {
            accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey
        }, maxAttempts: 1
    });
}
async function privateUnversioned(c: S3Client, s: Store, signal: AbortSignal) {
    await c.send(new HeadBucketCommand({
        Bucket: s.bucket
    }), {
        abortSignal: signal
    });
    const acl = await c.send(new GetBucketAclCommand({
        Bucket: s.bucket
    }), {
        abortSignal: signal
    });
    requireThat(acl.Owner && acl.Grants?.length && acl.Grants.every(g => g.Grantee?.Type === 'CanonicalUser' && (g.Grantee.ID || '') === (acl.Owner!.ID || '')), 'Private bucket ACL required');
    try {
        await c.send(new GetBucketPolicyCommand({
            Bucket: s.bucket
        }), {
            abortSignal: signal
        });
        throw new Error('Bucket policies unsupported; dedicated private buckets required');
    }
    catch (e) {
        if ((e as {
            name: string;
        }).name !== 'NoSuchBucketPolicy')
            throw e;
    }
    const v = await c.send(new GetBucketVersioningCommand({
        Bucket: s.bucket
    }), {
        abortSignal: signal
    });
    requireThat(!v.Status, 'Versioned or suspended bucket unsupported');
    const uploads = await c.send(new ListMultipartUploadsCommand({
        Bucket: s.bucket, MaxUploads: 1
    }), {
        abortSignal: signal
    });
    requireThat(!uploads.Uploads?.length, 'Unfinished multipart upload unsupported');
}
async function listing(c: S3Client, s: Store, signal: AbortSignal) {
    const result: {
        Key: string;
        Size: number;
        ETag: string;
    }[] = [];
    let token: string | undefined;
    const cursors = new Set<string>();
    const seen = new Set<string>();
    do {
        requireThat(!cursors.has(token || '') && cursors.size <= LIMITS.objects, 'Pagination limit exceeded');
        cursors.add(token || '');
        const page = await c.send(new ListObjectsV2Command({
            Bucket: s.bucket, ContinuationToken: token, MaxKeys: 100
        }), {
            abortSignal: signal
        });
        for (const item of page.Contents || []) {
            requireThat(typeof item.Key === 'string' && typeof item.Size === 'number' && Number.isSafeInteger(item.Size) && item.Size >= 0 && item.Size <= LIMITS.objectBytes && Boolean(item.ETag) && !seen.has(item.Key), 'Invalid or oversized S3 object');
            seen.add(item.Key);
            result.push({
                Key: item.Key, Size: item.Size, ETag: item.ETag || ''
            });
            requireThat(result.length <= LIMITS.objects, 'Object count limit exceeded');
        }
        requireThat(!page.IsTruncated || (page.NextContinuationToken && page.NextContinuationToken !== token), 'Invalid S3 pagination');
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return result.sort((a, b) => a.Key.localeCompare(b.Key));
}
async function command(args: string[], url: string, input?: Uint8Array) {
    const u = new URL(url);
    const p = Bun.spawn(args, {
        env: {
            PATH: process.env.PATH, PGHOST: u.hostname, PGPORT: u.port || '5432', PGDATABASE: decodeURIComponent(u.pathname.slice(1)), PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGCONNECT_TIMEOUT: '10'
        }, stdin: input ? new BlobConstructor([new Uint8Array(input)]) : 'ignore', stdout: 'pipe', stderr: 'ignore'
    });
    activeChildren.add(p);
    const timer = setTimeout(() => p.kill('SIGKILL'), LIMITS.milliseconds);
    try {
        const output = await bounded(p.stdout, LIMITS.archiveBytes / 2);
        requireThat(await p.exited === 0, 'Database recovery command failed (details withheld)');
        return output;
    }
    finally {
        clearTimeout(timer);
        activeChildren.delete(p);
        p.kill();
    }
}
const BlobConstructor = globalThis.Blob;
async function dbCheck(url: string, empty = false, held = false) {
    const sql = postgres(url, {
        max: 1, connect_timeout: 10, onnotice: () => {
        }
    });
    try {
        if (held) {
            const sessions = await sql `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend' LIMIT 1`;
            requireThat(!sessions.length, 'Other database client sessions violate write hold');
        }
        const [version] = await sql `SELECT current_setting('server_version_num')::int AS v`;
        requireThat(version.v >= 160000 && version.v < 170000, 'PostgreSQL 16 required');
        const ext = await sql `SELECT 1 FROM pg_extension WHERE extname='age'`;
        requireThat(!ext.length, 'Graph state unsupported');
        const [registry] = await sql `SELECT to_regclass('nstack_app.registrations') IS NOT NULL AS installed`;
        if (registry.installed) {
            const adopted = await sql `SELECT 1 FROM nstack_app.bindings b JOIN nstack_app.registrations r USING(workspace_id,app_npub) WHERE b.schema_name<>r.schema_name LIMIT 1`;
            requireThat(!adopted.length, 'Adopted App Data bindings unsupported');
        }
        if (empty) {
            const rows = await sql `SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname NOT LIKE 'pg_%' UNION ALL SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' LIMIT 1`;
            requireThat(!rows.length, 'Restore database must be empty');
        }
        return Boolean(registry.installed);
    }
    finally {
        await sql.end();
    }
}
function validateConfig(b: Buffer) {
    const config = JSON.parse(b.toString());
    requireThat(config && typeof config === 'object' && !Array.isArray(config), 'Deployment config JSON object required');
    const env = config.envVars || config;
    requireThat(env && typeof env === 'object' && !Array.isArray(env), 'Config envVars must be a map');
    requireThat(!/^(true|1|yes)$/i.test(String(env.GRAPH_ENABLED || '')), 'Graph config unsupported');
    requireThat(!env.SUPERBASED_SERVICE_NSEC, 'Identity must be opaque mounted files, not deployment env');
}
async function readHold(o: Options) {
    requireThat(o.holdFile, 'External write-hold evidence file required');
    const hold = JSON.parse((await regularFile(o.holdFile, LIMITS.fileBytes)).toString());
    requireThat(hold.version === 1 && hold.source === targetConfirmation(o.source) && hold.apiStopped === true && hold.allWritersStopped === true && typeof hold.evidence === 'string' && hold.evidence.length > 0 && Date.parse(hold.expiresAt) > Date.now() + LIMITS.milliseconds, 'Invalid, expired or mismatched external write hold');
    return hold;
}
function validateArchive(a: Archive, source: Source) {
    requireThat(a.version === 1 && JSON.stringify(a.source) === JSON.stringify(sourceIdentity(source)), 'Manifest source identity mismatch');
    bytes(a.database, LIMITS.archiveBytes / 2);
    validateConfig(bytes(a.config, LIMITS.fileBytes));
    requireThat(a.files && Object.keys(a.files).length > 0 && Object.keys(a.files).length <= LIMITS.files, 'Invalid identity files');
    for (const [path, b] of Object.entries(a.files)) {
        requireThat(path.length > 0 && !path.startsWith('/') && !path.split('/').some(p => !p || p === '.' || p === '..') && path !== 'deployment-config.json', 'Unsafe identity file path');
        bytes(b, LIMITS.fileBytes);
    }
    requireThat(a.files['identity.json']?.sha256 === source.identitySha256, 'Opaque source identity checksum mismatch');
    requireThat(Array.isArray(a.objects) && a.objects.length <= LIMITS.objects && new Set(a.objects.map(o => o.key)).size === a.objects.length, 'Invalid object manifest');
    for (const obj of a.objects) {
        requireThat(typeof obj.key === 'string' && obj.key.length > 0, 'Invalid object key');
        bytes(obj, LIMITS.objectBytes);
    }
}
type SavedCredentials = {
    version: 1;
    target: string;
    ownerPassword: string;
    runtimePassword: string;
    grantId: string;
};
function restoredCredentials(archive: Archive, source: Source, target: Source) {
    const file = archive.files['app-data-credentials.json'];
    if (!file)
        return undefined;
    const saved: SavedCredentials = JSON.parse(bytes(file, LIMITS.fileBytes).toString());
    const from = new URL(source.database), to = new URL(target.database);
    requireThat(saved.version === 1 && saved.target === `${from.host}${from.pathname}`
        && /^[a-f0-9]{64}$/.test(saved.ownerPassword) && /^[a-f0-9]{64}$/.test(saved.runtimePassword)
        && saved.ownerPassword !== saved.runtimePassword && /^[a-f0-9-]{36}$/.test(saved.grantId), 'Archived App Data credentials do not bind source');
    return {
        ...saved, target: `${to.host}${to.pathname}`
    };
}
async function recoverLogins(url: string, saved: SavedCredentials) {
    const sql = postgres(url, {
        max: 1, onnotice: () => {
        }
    });
    try {
        await sql.begin(async (tx) => {
            for (const role of ['nstack_app_owner', 'nstack_app_runtime']) {
                const [r] = await tx.unsafe('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolinherit FROM pg_roles WHERE rolname=$1', [role]);
                const memberships = await tx.unsafe('SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1)', [role]);
                requireThat(r && !r.rolsuper && !r.rolcreatedb && !r.rolcreaterole && !r.rolbypassrls && !r.rolinherit && !memberships.length, 'Unsafe restored App Data role');
                const password = role === 'nstack_app_owner' ? saved.ownerPassword : saved.runtimePassword;
                await tx.unsafe(`ALTER ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'`);
            }
        });
    }
    finally {
        await sql.end();
    }
    for (const role of ['nstack_app_owner', 'nstack_app_runtime']) {
        const connection = new URL(url);
        connection.username = role;
        connection.password = role === 'nstack_app_owner' ? saved.ownerPassword : saved.runtimePassword;
        const login = postgres(connection.toString(), {
            max: 1, connect_timeout: 10, onnotice: () => {
            }
        });
        try {
            const [r] = await login `SELECT current_user AS name`;
            requireThat(r.name === role, 'Restored login verification failed');
        }
        finally {
            await login.end();
        }
    }
}
async function restoreMetrics(url: string, restrictedLoginsVerified: boolean) {
    const sql = postgres(url, {
        max: 1, onnotice: () => {
        }
    });
    try {
        const count = async (table: 'flightdeck_pg_workspaces' | 'flightdeck_pg_family_authority' | 'flightdeck_pg_resource_view_states') => {
            const [present] = await sql `SELECT to_regclass(${table}) IS NOT NULL AS yes`;
            if (!present.yes)
                return 0;
            const [row] = await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`);
            return row.n as number;
        };
        let nativeResourceViewStateCount = 0;
        const [registry] = await sql `SELECT to_regclass('nstack_app.bindings') IS NOT NULL AS yes`;
        if (registry.yes) {
            const bindings = await sql `SELECT schema_name,physical_table FROM nstack_app.bindings WHERE logical_table='resource_view_states'`;
            for (const binding of bindings) {
                requireThat(/^app_[a-f0-9]{40}$/.test(binding.schema_name) && binding.physical_table === 'resource_view_states', 'Unexpected native read-position binding');
                const [row] = await sql.unsafe(`SELECT count(*)::int AS n FROM "${binding.schema_name}"."resource_view_states"`);
                nativeResourceViewStateCount += row.n;
            }
        }
        return {
            restrictedRolesVerified: restrictedLoginsVerified, restrictedLoginsVerified,
            workspaceCount: await count('flightdeck_pg_workspaces'), genericFamilyAuthorityCount: await count('flightdeck_pg_family_authority'),
            typedResourceViewStateCount: await count('flightdeck_pg_resource_view_states'), nativeResourceViewStateCount
        };
    }
    finally {
        await sql.end();
    }
}
export async function runRecovery(o: Options) {
    requireThat(['backup', 'verify', 'restore'].includes(o.action) && o.objectKey.length > 0, 'Fixed recovery action and object key required');
    requireThat(storeIdentity(o.transport) !== storeIdentity(o.source.storage), 'Dedicated recovery bucket required');
    for (const dir of [o.source.identityDirectory, o.target?.identityDirectory].filter(Boolean) as string[])
        requireThat(!resolve(o.keyFile).startsWith(resolve(dir) + '/') && resolve(o.keyFile) !== resolve(dir), 'Recovery key must be stored separately from identity volumes');
    const keyStat = await lstat(o.keyFile);
    requireThat((keyStat.mode & 0o077) === 0, 'Recovery key must be private');
    const key = await regularFile(o.keyFile, 32);
    requireThat(key.length === 32, 'Separately provisioned 32-byte recovery key required');
    const timer = AbortSignal.timeout(LIMITS.milliseconds);
    const transport = client(o.transport);
    const source = client(o.source.storage);
    const target = o.target ? client(o.target.storage) : undefined;
    try {
        await privateUnversioned(transport, o.transport, timer);
        let encrypted: Buffer;
        if (o.action === 'backup') {
            const hold = await readHold(o);
            const appDataInstalled = await dbCheck(o.source.database, false, true);
            await privateUnversioned(source, o.source.storage, timer);
            const config = await regularFile(o.source.configFile, LIMITS.fileBytes);
            validateConfig(config);
            const files = await identityFiles(o.source.identityDirectory);
            requireThat(!appDataInstalled || files['app-data-credentials.json'], 'App Data backup requires complete credential files');
            const before = await listing(source, o.source.storage, timer);
            let budget = 0;
            requireThat(before.reduce((n, o) => n + o.Size, 0) <= LIMITS.archiveBytes / 4, 'S3 total byte limit exceeded');
            const database = await command(['pg_dump', '--format=custom', '--no-owner', '--no-acl', '--no-password'], o.source.database);
            const objects: Item[] = [];
            for (const item of before) {
                const acl = await source.send(new GetObjectAclCommand({
                    Bucket: o.source.storage.bucket, Key: item.Key
                }), {
                    abortSignal: timer
                });
                requireThat(acl.Owner && acl.Grants?.length && acl.Grants.every(g => g.Grantee?.Type === 'CanonicalUser' && (g.Grantee.ID || '') === (acl.Owner!.ID || '')), 'Nonprivate object ACL unsupported');
                const response = await source.send(new GetObjectCommand({
                    Bucket: o.source.storage.bucket, Key: item.Key, IfMatch: item.ETag || undefined
                }), {
                    abortSignal: timer
                });
                requireThat(response.Body && !response.VersionId && !response.WebsiteRedirectLocation && !response.ObjectLockMode && !response.ObjectLockLegalHoldStatus && !response.ObjectLockRetainUntilDate && !response.SSECustomerAlgorithm && (!response.StorageClass || response.StorageClass === 'STANDARD'), 'Unsupported object state');
                const data = await bounded(response.Body as AsyncIterable<Uint8Array>, LIMITS.objectBytes);
                requireThat(data.length === item.Size, 'Object changed during snapshot');
                budget += data.length;
                requireThat(budget <= LIMITS.archiveBytes / 4, 'S3 total byte limit exceeded');
                const tags = await source.send(new GetObjectTaggingCommand({
                    Bucket: o.source.storage.bucket, Key: item.Key
                }), {
                    abortSignal: timer
                });
                objects.push({
                    key: item.Key, ...blob(data), metadata: response.Metadata || {}, contentType: response.ContentType, cacheControl: response.CacheControl, contentDisposition: response.ContentDisposition, contentEncoding: response.ContentEncoding, contentLanguage: response.ContentLanguage, expires: response.Expires?.toISOString(), tags: (tags.TagSet || []) as Item['tags']
                });
            }
            requireThat(JSON.stringify(before) === JSON.stringify(await listing(source, o.source.storage, timer)), 'Storage changed during snapshot');
            await readHold(o);
            await dbCheck(o.source.database, false, true);
            requireThat(JSON.stringify(files) === JSON.stringify(await identityFiles(o.source.identityDirectory)) && hash(config) === hash(await regularFile(o.source.configFile, LIMITS.fileBytes)), 'Source identity/config changed during snapshot');
            const archive: Archive = {
                version: 1, source: sourceIdentity(o.source), createdAt: new Date().toISOString(), hold, database: blob(database), files, config: blob(config), objects
            };
            validateArchive(archive, o.source);
            restoredCredentials(archive, o.source, o.source);
            encrypted = seal(Buffer.from(JSON.stringify(archive)), key);
            // Put is create-only: never silently replace a prior recovery point.
            await transport.send(new PutObjectCommand({
                Bucket: o.transport.bucket, Key: o.objectKey, Body: encrypted, ContentType: 'application/octet-stream', IfNoneMatch: '*'
            }), {
                abortSignal: timer
            });
        }
        else
            encrypted = Buffer.alloc(0);
        const readback = await transport.send(new GetObjectCommand({
            Bucket: o.transport.bucket, Key: o.objectKey
        }), {
            abortSignal: timer
        });
        requireThat(readback.Body && (readback.ContentLength || 0) <= LIMITS.archiveBytes + 38, 'Invalid transport object');
        const remote = await bounded(readback.Body as AsyncIterable<Uint8Array>, LIMITS.archiveBytes + 38);
        if (encrypted.length)
            requireThat(hash(remote) === hash(encrypted), 'Offhost encrypted byte readback mismatch');
        const archive: Archive = JSON.parse(unseal(remote, key).toString());
        let restored: Awaited<ReturnType<typeof restoreMetrics>> | undefined;
        validateArchive(archive, o.source);
        if (o.action === 'restore') {
            requireThat(o.target && target && o.confirmTarget === targetConfirmation(o.target), 'Exact target confirmation required');
            const si = sourceIdentity(o.source), ti = sourceIdentity(o.target);
            requireThat(si.installation !== ti.installation && si.database !== ti.database && si.storage !== ti.storage && si.identityDirectory !== ti.identityDirectory && storeIdentity(o.transport) !== ti.storage, 'Restore must use separately named isolated resources');
            requireThat(new URL(o.source.database).host !== new URL(o.target.database).host, 'Restore requires an isolated database server');
            requireThat(new URL(o.source.database).pathname !== new URL(o.target.database).pathname && o.source.storage.bucket !== o.target.storage.bucket, 'Restore DB and bucket names must differ');
            requireThat(o.target.identitySha256 === o.source.identitySha256, 'Target must confirm restored opaque identity checksum');
            requireThat(o.platformRole && /^[a-z_][a-z0-9_]{0,62}$/.test(o.platformRole), 'Explicit restricted platform role required');
            const credentials = restoredCredentials(archive, o.source, o.target);
            await dbCheck(o.target.database, true);
            await privateUnversioned(target, o.target.storage, timer);
            requireThat(!(await listing(target, o.target.storage, timer)).length, 'Restore bucket must be empty');
            requireThat((await lstat(o.target.identityDirectory)).isDirectory() && !(await lstat(o.target.identityDirectory)).isSymbolicLink() && !(await readdir(o.target.identityDirectory)).length, 'Restore identity directory must be real and empty');
            requireThat(resolve(o.target.configFile) === join(resolve(o.target.identityDirectory), 'deployment-config.json'), 'Restored config must stay in isolated identity directory');
            await command(['pg_restore', '--dbname=' + decodeURIComponent(new URL(o.target.database).pathname.slice(1)), '--no-owner', '--no-acl', '--no-password', '--exit-on-error', '--single-transaction'], o.target.database, bytes(archive.database, LIMITS.archiveBytes / 2));
            const sql = postgres(o.target.database, {
                max: 1, onnotice: () => {
                }
            });
            let appData = false;
            try {
                const [r] = await sql `SELECT to_regclass('nstack_app.registrations') IS NOT NULL AS present`;
                appData = r.present;
            }
            finally {
                await sql.end();
            }
            if (appData) {
                requireThat(credentials, 'App Data restore requires archived restricted login credentials');
                const p = Bun.spawn(['bun', 'scripts/app-data-recover.ts', '--confirm', decodeURIComponent(new URL(o.target.database).pathname.slice(1)), '--platform-role', o.platformRole], {
                    env: {
                        PATH: process.env.PATH, NSTACK_APP_DATA_RECOVERY_URL: o.target.database
                    }, stdout: 'ignore', stderr: 'ignore'
                });
                activeChildren.add(p);
                const kill = setTimeout(() => p.kill('SIGKILL'), LIMITS.milliseconds);
                try {
                    requireThat(await p.exited === 0, 'App Data role/grant recovery failed');
                }
                finally {
                    clearTimeout(kill);
                    activeChildren.delete(p);
                }
            }
            for (const obj of archive.objects) {
                await target.send(new PutObjectCommand({
                    Bucket: o.target.storage.bucket, Key: obj.key, Body: bytes(obj, LIMITS.objectBytes), Metadata: obj.metadata, ContentType: obj.contentType, CacheControl: obj.cacheControl, ContentDisposition: obj.contentDisposition, ContentEncoding: obj.contentEncoding, ContentLanguage: obj.contentLanguage, Expires: obj.expires ? new Date(obj.expires) : undefined, Tagging: obj.tags.map(t => `${encodeURIComponent(t.Key)}=${encodeURIComponent(t.Value)}`).join('&'), IfNoneMatch: '*'
                }), {
                    abortSignal: timer
                });
                const back = await target.send(new GetObjectCommand({
                    Bucket: o.target.storage.bucket, Key: obj.key
                }), {
                    abortSignal: timer
                });
                requireThat(back.Body && hash(await bounded(back.Body as AsyncIterable<Uint8Array>, LIMITS.objectBytes)) === obj.sha256, 'Restored object checksum failed');
            }
            if (appData && credentials)
                await recoverLogins(o.target.database, credentials);
            // Never start an API/bot. Identity is written last into the isolated private volume.
            for (const [path, b] of Object.entries(archive.files)) {
                const dest = join(o.target.identityDirectory, path);
                await mkdir(resolve(dest, '..'), {
                    recursive: true, mode: 0o700
                });
                const data = path === 'app-data-credentials.json' && credentials ? Buffer.from(JSON.stringify(credentials)) : bytes(b, LIMITS.fileBytes);
                await writeFile(dest, data, {
                    flag: 'wx', mode: 0o600
                });
            }
            restored = await restoreMetrics(o.target.database, Boolean(appData && credentials));
            await writeFile(o.target.configFile, bytes(archive.config, LIMITS.fileBytes), {
                flag: 'wx', mode: 0o600
            });
        }
        return {
            action: o.action, verified: true, restored, encryptedSha256: hash(remote), objects: archive.objects.length, identityFiles: Object.keys(archive.files).length, bytes: remote.length
        };
    }
    finally {
        key.fill(0);
        transport.destroy();
        source.destroy();
        target?.destroy();
    }
}
export type Job = Omit<Options, 'action'> & {
    action: Options['action'] | 'inspect';
    deploymentConfig?: Record<string, unknown>;
    hold?: unknown;
    operationId?: string;
};
/** Protected env-to-files bridge for owner-space deployments with no file upload route. */
export async function runConfiguredJob(job: Job, keyBase64?: string) {
    requireThat(['inspect', 'backup', 'verify', 'restore'].includes(job.action) && typeof job.objectKey === 'string' && job.objectKey.length > 0 && job.objectKey.length <= 1024, 'Invalid fixed action or object key');
    requireThat(!job.operationId || /^[a-zA-Z0-9_-]{1,80}$/.test(job.operationId), 'Invalid operation ID');
    const directory = await mkdtemp(join(tmpdir(), 'nstack-recovery-'));
    const transport = client(job.transport);
    const signal = AbortSignal.timeout(LIMITS.milliseconds);
    let transportVerified = false;
    let phase = 'transport';
    const operationKey = job.objectKey + '.' + job.action + (job.operationId ? '.' + job.operationId : '');
    const operationSha256 = hash(JSON.stringify({
        job, keySha256: keyBase64 ? hash(keyBase64) : undefined
    }));
    try {
        requireThat(storeIdentity(job.transport) !== storeIdentity(job.source.storage), 'Dedicated recovery bucket required');
        await privateUnversioned(transport, job.transport, signal);
        transportVerified = true;
        phase = 'prior_claim';
        let prior;
        try {
            prior = await transport.send(new GetObjectCommand({
                Bucket: job.transport.bucket, Key: operationKey + '.started.json'
            }), {
                abortSignal: signal
            });
        }
        catch (error) {
            requireThat(['NoSuchKey', 'NotFound'].includes((error as Error).name), 'Operation claim lookup unavailable');
        }
        if (prior) {
            requireThat(prior.Body && JSON.parse((await bounded(prior.Body as AsyncIterable<Uint8Array>, 4096)).toString()).operationSha256 === operationSha256, 'Prior operation binding mismatch');
            phase = 'prior_result';
            const done = await transport.send(new GetObjectCommand({
                Bucket: job.transport.bucket, Key: operationKey + '.result.json'
            }), {
                abortSignal: signal
            });
            requireThat(done.Body, 'Prior operation outcome incomplete; manual reconciliation required');
            const result = JSON.parse((await bounded(done.Body as AsyncIterable<Uint8Array>, 4096)).toString());
            requireThat(result.operationSha256 === operationSha256 && result.action === job.action && (result.verified === true || result.inspected === true), 'Prior result invalid');
            return result;
        }
        phase = 'claim';
        // Create-only claim arbitrates concurrent/uncertain starts. Losing a race never runs work.
        await transport.send(new PutObjectCommand({
            Bucket: job.transport.bucket, Key: operationKey + '.started.json', Body: JSON.stringify({
                version: 1, operationSha256
            }), ContentType: 'application/json', IfNoneMatch: '*'
        }), {
            abortSignal: signal
        });
        let result: Record<string, unknown>;
        if (job.action === 'inspect') {
            const files = await identityFiles(job.source.identityDirectory);
            requireThat(files['identity.json'], 'Opaque identity.json required');
            const source = sourceIdentity({
                ...job.source, identitySha256: files['identity.json'].sha256
            });
            result = {
                action: 'inspect', inspected: true, source, identityFiles: Object.keys(files).length
            };
        }
        else {
            const options: Options = {
                ...job, action: job.action, source: {
                    ...job.source
                }
            };
            if (keyBase64 !== undefined) {
                requireThat(/^[A-Za-z0-9+/]{43}=$/.test(keyBase64), '32-byte base64 key required');
                const key = Buffer.from(keyBase64, 'base64');
                requireThat(key.length === 32 && key.toString('base64') === keyBase64, 'Canonical recovery key required');
                options.keyFile = join(directory, 'key');
                try {
                    await writeFile(options.keyFile, key, {
                        flag: 'wx', mode: 0o600
                    });
                }
                finally {
                    key.fill(0);
                }
            }
            if (job.deploymentConfig !== undefined) {
                const data = JSON.stringify(job.deploymentConfig);
                requireThat(Buffer.byteLength(data) <= LIMITS.fileBytes, 'Configuration limit exceeded');
                options.source.configFile = join(directory, 'deployment.json');
                await writeFile(options.source.configFile, data, {
                    flag: 'wx', mode: 0o600
                });
            }
            if (job.hold !== undefined) {
                const data = JSON.stringify(job.hold);
                requireThat(Buffer.byteLength(data) <= LIMITS.fileBytes, 'Hold evidence limit exceeded');
                options.holdFile = join(directory, 'hold.json');
                await writeFile(options.holdFile, data, {
                    flag: 'wx', mode: 0o600
                });
            }
            phase = 'action';
            result = await runRecovery(options);
        }
        phase = 'result';
        await transport.send(new PutObjectCommand({
            Bucket: job.transport.bucket, Key: operationKey + '.result.json', Body: JSON.stringify({
                version: 1, operationSha256, ...result
            }), ContentType: 'application/json', IfNoneMatch: '*'
        }), {
            abortSignal: signal
        });
        return result;
    }
    catch (error) {
        // A distinct immutable failure marker cannot overwrite a completed result.
        if (transportVerified)
            await transport.send(new PutObjectCommand({
                Bucket: job.transport.bucket, Key: operationKey + '.failed.json', Body: JSON.stringify({
                    version: 1, operationSha256, failed: true, phase, reason: error instanceof RecoveryError ? error.message : error instanceof SyntaxError ? 'invalid_status_json' : error instanceof TypeError ? 'invalid_response_type' : 'operation_failed'
                }), ContentType: 'application/json', IfNoneMatch: '*'
            }), {
                abortSignal: signal
            }).catch(() => {
            });
        throw new Error('Recovery job failed; details withheld; discard isolated targets after failed restore');
    }
    finally {
        transport.destroy();
        await rm(directory, {
            recursive: true, force: true
        });
    }
}
// Only a fixed action and protected structured configuration, never argv commands.
if (import.meta.main) {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
        requireThat(process.argv.length === 2, 'Arguments unsupported');
        const text = process.env.NSTACK_RECOVERY_JOB_JSON;
        requireThat(!text || Buffer.byteLength(text) <= LIMITS.fileBytes, 'Job configuration limit exceeded');
        const config = JSON.parse(text || (await regularFile('/run/recovery/job.json', LIMITS.fileBytes)).toString());
        const key = process.env.NSTACK_RECOVERY_KEY_BASE64;
        delete process.env.NSTACK_RECOVERY_JOB_JSON;
        delete process.env.NSTACK_RECOVERY_KEY_BASE64;
        requireThat(config.action === process.env.NSTACK_RECOVERY_ACTION, 'Fixed action mismatch');
        process.once('exit', stopChildren);
        process.once('SIGTERM', () => {
            stopChildren();
            process.exit(1);
        });
        process.once('SIGINT', () => {
            stopChildren();
            process.exit(1);
        });
        deadline = setTimeout(() => {
            stopChildren();
            process.exit(1);
        }, LIMITS.milliseconds);
        deadline.unref();
        await runConfiguredJob(config, key);
        console.log(JSON.stringify({
            action: config.action, completed: true
        }));
    }
    catch {
        console.error('Recovery job failed; sensitive details withheld. Targets may be partial: discard isolated resources after failed restore.');
        process.exitCode = 1;
    }
    finally {
        clearTimeout(deadline);
    }
    if (process.env.NSTACK_RECOVERY_KEEPALIVE === 'true') {
        // Exactly one action; no listener, retries or periodic work. Manager stops this service.
        await new Promise(() => {
            setInterval(() => {
            }, 60000);
        });
    }
}
