/** Explicit task-owned Docker fixtures only; never touches a shared NStack runtime. */
import { test, expect } from 'bun:test';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import postgres from 'postgres';
import { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand, PutBucketVersioningCommand } from '@aws-sdk/client-s3';
import { runRecovery, runConfiguredJob, targetConfirmation, unseal, type Options, type Source } from '../src/installation/caprover-recovery';
const enabled = process.env.NSTACK_RECOVERY_INTEGRATION === '1';
const digest = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
async function exec(args: string[], env = process.env) {
    const p = Bun.spawn(args, {
        env, stdout: 'pipe', stderr: 'pipe'
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code)
        throw new Error(`${args.slice(0, 3).join(' ')} failed: ${err.slice(-1500)}`);
    return out.trim();
}
test.skipIf(!enabled)('unprivileged encrypted offhost backup and isolated PG16/S3/opaque identity restore', async () => {
    const id = 'nstack-recovery-test-' + randomUUID().slice(0, 8);
    const directory = await mkdtemp(join(tmpdir(), id));
    const containers: string[] = [];
    const volumes: string[] = [];
    const password = randomBytes(18).toString('hex');
    const access = randomBytes(12).toString('hex');
    const adminKey = randomBytes(24).toString('hex');
    let s3: S3Client | undefined;
    let sourceDb: ReturnType<typeof postgres> | undefined;
    let targetDb: ReturnType<typeof postgres> | undefined;
    try {
        const pg = async (name: string) => {
            containers.push(name);
            await exec(['docker', 'run', '-d', '--name', name, '-e', 'POSTGRES_PASSWORD=' + password, '-p', '127.0.0.1::5432', 'postgres:16-alpine']);
            const port = (await exec(['docker', 'port', name, '5432/tcp'])).split(':').pop();
            const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
            for (let attempt = 0; attempt < 80; attempt++) {
                const db = postgres(url, {
                    connect_timeout: 1, onnotice: () => {
                    }
                });
                try {
                    await db `SELECT 1`;
                    return url;
                }
                catch {
                    await Bun.sleep(250);
                }
                finally {
                    await db.end({
                        timeout: 1
                    });
                }
            }
            throw new Error('PG fixture readiness deadline');
        };
        const sourceUrl = await pg(id + '-source'), targetUrl = await pg(id + '-target');
        sourceDb = postgres(sourceUrl, {
            onnotice: () => {
            }
        });
        targetDb = postgres(targetUrl, {
            onnotice: () => {
            }
        });
        await sourceDb.unsafe('CREATE DATABASE recovery_source');
        await targetDb.unsafe('CREATE DATABASE recovery_target');
        await sourceDb.end();
        await targetDb.end();
        const sourceConnection = sourceUrl.replace(/\/postgres$/, '/recovery_source'), targetConnection = targetUrl.replace(/\/postgres$/, '/recovery_target');
        sourceDb = postgres(sourceConnection, {
            onnotice: () => {
            }
        });
        targetDb = postgres(targetConnection, {
            onnotice: () => {
            }
        });
        const minio = id + '-s3';
        containers.push(minio);
        await exec(['docker', 'run', '-d', '--name', minio, '-e', 'MINIO_ROOT_USER=' + access, '-e', 'MINIO_ROOT_PASSWORD=' + adminKey, '-p', '127.0.0.1::9000', 'minio/minio:latest', 'server', '/data']);
        const endpoint = 'http://127.0.0.1:' + (await exec(['docker', 'port', minio, '9000/tcp'])).split(':').pop();
        for (let attempt = 0; attempt < 80; attempt++) {
            try {
                if ((await fetch(endpoint + '/minio/health/ready')).ok)
                    break;
            }
            catch {
            }
            await Bun.sleep(250);
        }
        s3 = new S3Client({
            endpoint, region: 'us-east-1', forcePathStyle: true, credentials: {
                accessKeyId: access, secretAccessKey: adminKey
            }
        });
        for (const Bucket of ['recovery-source', 'recovery-target', 'recovery-private'])
            await s3.send(new CreateBucketCommand({
                Bucket
            }));
        const sourceIdentity = join(directory, 'source'), restoredIdentity = join(directory, 'target');
        await mkdir(sourceIdentity);
        await mkdir(restoredIdentity);
        const opaque = randomBytes(70);
        await writeFile(join(sourceIdentity, 'identity.json'), opaque);
        await writeFile(join(sourceIdentity, 'seed.bin'), randomBytes(40));
        const configFile = join(directory, 'deployment.json');
        await writeFile(configFile, JSON.stringify({
            GRAPH_ENABLED: 'false', OTHER_SECRET: randomBytes(20).toString('hex')
        }));
        const keyFile = join(directory, 'key');
        const key = randomBytes(32);
        await writeFile(keyFile, key, {
            mode: 0o600
        });
        const ownerPassword = randomBytes(32).toString('hex'), runtimePassword = randomBytes(32).toString('hex');
        const sourceBinding = new URL(sourceConnection);
        await writeFile(join(sourceIdentity, 'app-data-credentials.json'), JSON.stringify({
            version: 1, target: sourceBinding.host + sourceBinding.pathname, ownerPassword, runtimePassword, grantId: randomUUID()
        }));
        await writeFile(join(sourceIdentity, 'app-data-initialized.json'), JSON.stringify({
            version: 1, fixture: true
        }));
        const source: Source = {
            installation: 'source-fixture', database: sourceConnection, storage: {
                endpoint, bucket: 'recovery-source', accessKeyId: access, secretAccessKey: adminKey
            }, identityDirectory: sourceIdentity, configFile, identitySha256: digest(opaque)
        };
        const target: Source = {
            ...source, installation: 'isolated-target', database: targetConnection, storage: {
                ...source.storage, bucket: 'recovery-target'
            }, identityDirectory: restoredIdentity, configFile: join(restoredIdentity, 'deployment-config.json')
        };
        const holdFile = join(directory, 'hold.json');
        const o: Options = {
            action: 'backup', source, transport: {
                ...source.storage, bucket: 'recovery-private'
            }, objectKey: 'snapshot.encrypted', keyFile, holdFile, target, confirmTarget: targetConfirmation(target), platformRole: 'fixture_platform'
        };
        const u = new URL(sourceConnection);
        const env = {
            PATH: process.env.PATH, DB_HOST: u.hostname, DB_PORT: u.port, DB_NAME: 'recovery_source', DB_USER: 'postgres', DB_PASSWORD: password, SUPERBASED_DIRECT_HTTPS_URL: 'https://fixture.invalid', ADMIN_NPUB: 'npub1fixture', FLIGHT_DECK_PG_APP_NPUB: 'npub1fixture', STORAGE_PROVIDER: 'minio', STORAGE_S3_ENDPOINT: endpoint, STORAGE_S3_ENDPOINT_PUBLIC: endpoint, STORAGE_S3_ACCESS_KEY: access, STORAGE_S3_SECRET_KEY: adminKey, STORAGE_S3_BUCKET: 'recovery-source', NSTACK_APP_DATA_INSTALL_URL: sourceConnection
        };
        await exec(['bun', 'src/schema/run-migrations.ts'], env);
        await exec(['bun', 'scripts/app-data-install.ts'], env);
        // Populate an actual registered compiled namespace so recovery must restore ownership/grants.
        const schema = 'app_' + 'a'.repeat(40);
        await sourceDb.unsafe(`CREATE SCHEMA ${schema} AUTHORIZATION nstack_app_owner; CREATE TABLE ${schema}.sample(id text PRIMARY KEY,body text); ALTER TABLE ${schema}.sample OWNER TO nstack_app_owner; INSERT INTO ${schema}.sample VALUES('before','coherent private row')`);
        const [registration] = await sourceDb `SELECT column_name FROM information_schema.columns WHERE table_schema='nstack_app' AND table_name='registrations' LIMIT 1`;
        expect(registration).toBeDefined();
        // Minimal referenced authority rows for registry; normal engine recover validates schema namespace.
        const workspace = randomUUID();
        await sourceDb `INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${workspace},'npub1fixture',${schema})`;
        await targetDb.unsafe(`CREATE ROLE fixture_platform LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
        await sourceDb.unsafe(`CREATE ROLE fixture_writer LOGIN PASSWORD '${password}'; GRANT USAGE ON SCHEMA ${schema} TO fixture_writer; GRANT INSERT ON ${schema}.sample TO fixture_writer; ALTER ROLE fixture_writer NOLOGIN`);
        const writerUrl = new URL(sourceConnection);
        writerUrl.username = 'fixture_writer';
        const writer = postgres(writerUrl.toString(), {
            connect_timeout: 1
        });
        try {
            await expect(writer `SELECT 1`).rejects.toBeDefined();
        }
        finally {
            await writer.end();
        }
        const [active] = await sourceDb `SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename='fixture_writer'`;
        expect(active.n).toBe(0);
        await writeFile(holdFile, JSON.stringify({
            version: 1, source: targetConfirmation(source), apiStopped: true, allWritersStopped: true, evidence: 'No API exists in fixture; fixture_writer NOLOGIN and zero pg_stat_activity sessions. Only orchestrator reads until backup finishes.', expiresAt: new Date(Date.now() + 600000).toISOString()
        }));
        // 105 objects forces paginated listing; preserve metadata and a non-UTF8 object.
        for (let i = 0; i < 105; i++)
            await s3.send(new PutObjectCommand({
                Bucket: 'recovery-source', Key: 'private/' + i, Body: i === 0 ? new Uint8Array([0, 255, 42]) : Buffer.from('private-' + i), Metadata: {
                    purpose: 'recovery'
                }, ContentType: 'application/octet-stream', Tagging: 'classification=private'
            }));
        const before = await sourceDb.unsafe(`SELECT * FROM ${schema}.sample`);
        await expect(runRecovery({
            ...o, objectKey: 'unheld'
        })).rejects.toThrow('client sessions');
        await sourceDb.end();
        const inspected = await runConfiguredJob({
            ...o, action: 'inspect', source: {
                ...source, identitySha256: ''
            }, objectKey: 'inspect'
        });
        expect((inspected.source as {
            identitySha256: string;
        }).identitySha256).toBe(digest(opaque));
        const result = await runConfiguredJob({
            ...o, deploymentConfig: JSON.parse(await readFile(configFile, 'utf8')), hold: JSON.parse(await readFile(holdFile, 'utf8'))
        }, key.toString('base64'));
        expect(result.verified).toBe(true);
        expect(result.objects).toBe(105);
        const remote = await s3.send(new GetObjectCommand({
            Bucket: 'recovery-private', Key: o.objectKey
        }));
        const encrypted = Buffer.from(await remote.Body!.transformToByteArray());
        expect(digest(encrypted)).toBe(String(result.encryptedSha256));
        expect(encrypted.includes(opaque)).toBe(false);
        expect(JSON.parse(unseal(encrypted, key).toString()).files['identity.json'].sha256).toBe(digest(opaque));
        await expect(runRecovery(o)).rejects.toBeDefined(); // cannot replace snapshot
        await writeFile(keyFile, randomBytes(32));
        await expect(runRecovery({
            ...o, action: 'verify'
        })).rejects.toBeDefined();
        await writeFile(keyFile, key);
        const corrupted = Buffer.from(encrypted);
        corrupted[100] ^= 1;
        await s3.send(new PutObjectCommand({
            Bucket: 'recovery-private', Key: 'tampered', Body: corrupted
        }));
        await expect(runRecovery({
            ...o, action: 'restore', objectKey: 'tampered'
        })).rejects.toBeDefined();
        await expect(runRecovery({
            ...o, action: 'restore', confirmTarget: 'wrong'
        })).rejects.toThrow('confirmation');
        await expect(runRecovery({ ...o, action: 'verify', source: { ...source, identitySha256: 'a'.repeat(64) } })).rejects.toThrow('source identity');
        await expect(runRecovery({ ...o, action: 'restore', target: source, confirmTarget: targetConfirmation(source) })).rejects.toThrow('isolated');
        await targetDb.unsafe('CREATE TABLE occupied(id int)');
        await expect(runRecovery({
            ...o, action: 'restore'
        })).rejects.toThrow('empty');
        await targetDb.unsafe('DROP TABLE occupied');
        await writeFile(join(restoredIdentity, 'occupied'), 'x');
        await expect(runRecovery({
            ...o, action: 'restore'
        })).rejects.toThrow('empty');
        await rm(join(restoredIdentity, 'occupied'));
        await s3.send(new PutObjectCommand({
            Bucket: 'recovery-target', Key: 'occupied', Body: 'x'
        }));
        await expect(runRecovery({
            ...o, action: 'restore'
        })).rejects.toThrow('empty');
        const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
        await s3.send(new DeleteObjectCommand({
            Bucket: 'recovery-target', Key: 'occupied'
        }));
        const restoredResult = await runRecovery({ ...o, action: 'restore' });
        expect(restoredResult.verified).toBe(true);
        expect(restoredResult.restored).toMatchObject({ restrictedRolesVerified:true,restrictedLoginsVerified:true,workspaceCount:0,genericFamilyAuthorityCount:0,typedResourceViewStateCount:0,nativeResourceViewStateCount:0 });
        expect(await targetDb.unsafe(`SELECT * FROM ${schema}.sample`)).toEqual(before);
        expect(await readFile(join(restoredIdentity, 'identity.json'))).toEqual(opaque);
        expect(await readFile(target.configFile)).toEqual(await readFile(configFile));
        const restored = await s3.send(new GetObjectCommand({
            Bucket: 'recovery-target', Key: 'private/0'
        }));
        expect(await restored.Body!.transformToByteArray()).toEqual(new Uint8Array([0, 255, 42]));
        expect(restored.Metadata).toEqual({
            purpose: 'recovery'
        });
        expect((await fetch(endpoint + '/recovery-target/private/0')).status).toBe(403);
        expect((await fetch(endpoint + '/recovery-private/' + o.objectKey)).status).toBe(403);
        const [grant] = await targetDb `SELECT has_table_privilege('fixture_platform',${schema + '.sample'},'SELECT') AS read,has_table_privilege('fixture_platform',${schema + '.sample'},'INSERT') AS write,pg_has_role('nstack_app_runtime','nstack_app_owner','MEMBER') AS owns`;
        expect(grant).toEqual({
            read: true, write: false, owns: false
        });
        const ownerUrl = new URL(targetConnection);
        ownerUrl.username = 'nstack_app_owner';
        ownerUrl.password = ownerPassword;
        const owner = postgres(ownerUrl.toString());
        try {
            await owner.unsafe(`INSERT INTO ${schema}.sample VALUES('future','writable after recovery')`);
        }
        finally {
            await owner.end();
        }
        expect((await targetDb.unsafe(`SELECT count(*)::int AS n FROM ${schema}.sample`))[0].n).toBe(2);
        const runtimeUrl = new URL(targetConnection);
        runtimeUrl.username = 'nstack_app_runtime';
        runtimeUrl.password = runtimePassword;
        const runtime = postgres(runtimeUrl.toString());
        try {
            expect((await runtime.unsafe(`SELECT count(*)::int AS n FROM ${schema}.sample`))[0].n).toBe(2);
            await expect(runtime.unsafe(`INSERT INTO ${schema}.sample VALUES('forbidden','denied')`)).rejects.toBeDefined();
        }
        finally {
            await runtime.end();
        }
        const rebound = JSON.parse(await readFile(join(restoredIdentity, 'app-data-credentials.json'), 'utf8'));
        expect(rebound.target).toBe(new URL(targetConnection).host + new URL(targetConnection).pathname);
        expect(rebound.ownerPassword).toBe(ownerPassword);
        expect(await readFile(join(restoredIdentity, 'app-data-initialized.json'))).toEqual(await readFile(join(sourceIdentity, 'app-data-initialized.json')));
        const status = await s3.send(new GetObjectCommand({
            Bucket: 'recovery-private', Key: o.objectKey + '.backup.result.json'
        }));
        const statusText = await status.Body!.transformToString();
        expect(statusText).not.toContain(ownerPassword);
        expect(statusText).not.toContain(password);
        expect(JSON.parse(statusText).verified).toBe(true);
        await expect(runRecovery({
            ...o, action: 'restore'
        })).rejects.toThrow('empty');
        if (process.env.NSTACK_RECOVERY_IMAGE) {
            const image = process.env.NSTACK_RECOVERY_IMAGE;
            const sourceVolume = id + '-identity', targetVolume = id + '-restore';
            volumes.push(sourceVolume, targetVolume);
            for (const name of volumes)
                await exec(['docker', 'volume', 'create', name]);
            const imageSourceUrl = new URL(sourceConnection);
            imageSourceUrl.hostname = 'host.docker.internal';
            const imageTargetUrl = new URL(targetConnection);
            imageTargetUrl.hostname = 'host.docker.internal';
            imageTargetUrl.pathname = '/recovery_image_target';
            const imageSource: Source = {
                ...source, database: imageSourceUrl.toString(), storage: {
                    ...source.storage, endpoint: endpoint.replace('127.0.0.1', 'host.docker.internal')
                }, identityDirectory: '/run/nstack'
            };
            const imageTarget: Source = {
                ...target, installation: 'image-isolated-target', database: imageTargetUrl.toString(), storage: {
                    ...imageSource.storage, bucket: 'recovery-image-target'
                }, identityDirectory: '/run/target-identity', configFile: '/run/target-identity/deployment-config.json'
            };
            await targetDb.unsafe('CREATE DATABASE recovery_image_target');
            await s3.send(new CreateBucketCommand({
                Bucket: 'recovery-image-target'
            }));
            const old = await readFile(join(sourceIdentity, 'app-data-credentials.json'));
            const rebound = JSON.parse(old.toString());
            rebound.target = imageSourceUrl.host + imageSourceUrl.pathname;
            await writeFile(join(sourceIdentity, 'app-data-credentials.json'), JSON.stringify(rebound));
            // Fixture-only root initializer copies private input and assigns the agreed UID.
            // The actual recovery container always runs USER1000 and has no socket/host exec.
            try {
                await exec(['docker', 'run', '--rm', '--user', '0:0', '--entrypoint', 'sh', '-v', sourceIdentity + ':/fixture:ro', '-v', sourceVolume + ':/run/nstack', image, '-c', 'cp -a /fixture/. /run/nstack/ && chown -R 1000:1000 /run/nstack && chmod 700 /run/nstack']);
            }
            finally {
                await writeFile(join(sourceIdentity, 'app-data-credentials.json'), old);
            }
            const imageJob = {
                ...o, source: imageSource, target: imageTarget, confirmTarget: targetConfirmation(imageTarget), transport: {
                    ...o.transport, endpoint: endpoint.replace('127.0.0.1', 'host.docker.internal')
                }, objectKey: 'image.encrypted', deploymentConfig: JSON.parse(await readFile(configFile, 'utf8')), hold: {
                    version: 1, source: targetConfirmation(imageSource), apiStopped: true, allWritersStopped: true, evidence: 'Same independently proven fixture hold; no source client connections', expiresAt: new Date(Date.now() + 600000).toISOString()
                }
            };
            const imageRun = async (action: string) => {
                let output: string;
                try {
                    output = await exec(['docker', 'run', '--rm', '--cap-drop=ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m', '-v', sourceVolume + ':/run/nstack:ro', '-v', targetVolume + ':/run/target-identity', '-e', 'NSTACK_RECOVERY_ACTION', '-e', 'NSTACK_RECOVERY_JOB_JSON', '-e', 'NSTACK_RECOVERY_KEY_BASE64', image], {
                        ...process.env, NSTACK_RECOVERY_ACTION: action, NSTACK_RECOVERY_JOB_JSON: JSON.stringify({
                            ...imageJob, action
                        }), NSTACK_RECOVERY_KEY_BASE64: key.toString('base64')
                    });
                }
                catch {
                    const failed = await s3!.send(new GetObjectCommand({
                        Bucket: 'recovery-private', Key: 'image.encrypted.' + action + '.failed.json'
                    }));
                    throw new Error(action + ': ' + await failed.Body!.transformToString());
                }
                expect(JSON.parse(output)).toEqual({
                    action, completed: true
                });
            };
            expect(await exec(['docker', 'image', 'inspect', image, '--format', '{{.Config.User}}'])).toBe('1000:1000');
            expect(await exec(['docker', 'run', '--rm', '--entrypoint', 'pg_dump', image, '--version'])).toContain('16.');
            await imageRun('backup');
            await imageRun('verify');
            await imageRun('restore');
            await imageRun('restore'); // restart returns bound durable success, never writes again
            const idle = id + '-idle';
            containers.push(idle);
            await exec(['docker', 'run', '-d', '--name', idle, '--cap-drop=ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m', '-e', 'NSTACK_RECOVERY_ACTION', '-e', 'NSTACK_RECOVERY_JOB_JSON', '-e', 'NSTACK_RECOVERY_KEY_BASE64', '-e', 'NSTACK_RECOVERY_KEEPALIVE', image], {
                ...process.env, NSTACK_RECOVERY_ACTION: 'verify', NSTACK_RECOVERY_JOB_JSON: JSON.stringify({
                    ...imageJob, action: 'verify', operationId: 'idle'
                }), NSTACK_RECOVERY_KEY_BASE64: key.toString('base64'), NSTACK_RECOVERY_KEEPALIVE: 'true'
            });
            let completed = false;
            for (let i = 0; i < 80; i++) {
                try {
                    const r = await s3.send(new GetObjectCommand({
                        Bucket: 'recovery-private', Key: 'image.encrypted.verify.idle.result.json'
                    }));
                    await r.Body!.transformToByteArray();
                    completed = true;
                    break;
                }
                catch {
                    await Bun.sleep(100);
                }
            }
            expect(completed).toBe(true);
            await Bun.sleep(200);
            expect(await exec(['docker', 'inspect', idle, '--format', '{{.State.Running}}'])).toBe('true');
            expect(await exec(['docker', 'logs', idle])).toBe(JSON.stringify({
                action: 'verify', completed: true
            }));
            const imageAdminUrl = new URL(targetConnection);
            imageAdminUrl.pathname = '/recovery_image_target';
            const imageAdmin = postgres(imageAdminUrl.toString());
            try {
                expect((await imageAdmin.unsafe(`SELECT * FROM ${schema}.sample`))).toEqual(before);
            }
            finally {
                await imageAdmin.end();
            }
            const imageOwnerUrl = new URL(imageAdminUrl); imageOwnerUrl.username = 'nstack_app_owner'; imageOwnerUrl.password = ownerPassword;
            const imageOwner = postgres(imageOwnerUrl.toString());
            try { await imageOwner.unsafe(`INSERT INTO ${schema}.sample VALUES('future-image','actual restored owner login write')`); } finally { await imageOwner.end(); }
            const actualLoginUrl = new URL(imageAdminUrl);
            actualLoginUrl.username = 'nstack_app_runtime';
            actualLoginUrl.password = runtimePassword;
            const actualLogin = postgres(actualLoginUrl.toString());
            try {
                expect((await actualLogin.unsafe(`SELECT count(*)::int AS n FROM ${schema}.sample`))[0].n).toBe(2);
            }
            finally {
                await actualLogin.end();
            }
            const privateObject = await s3.send(new GetObjectCommand({
                Bucket: 'recovery-image-target', Key: 'private/0'
            }));
            expect(await privateObject.Body!.transformToByteArray()).toEqual(new Uint8Array([0, 255, 42]));
            expect((await fetch(endpoint + '/recovery-image-target/private/0')).status).toBe(403);
        }
        await writeFile(configFile, JSON.stringify({
            GRAPH_ENABLED: 'true'
        }));
        await expect(runRecovery({
            ...o, objectKey: 'graph'
        })).rejects.toThrow('Graph');
        await writeFile(configFile, '{}');
        await s3.send(new PutBucketVersioningCommand({
            Bucket: 'recovery-source', VersioningConfiguration: {
                Status: 'Enabled'
            }
        }));
        await expect(runRecovery({
            ...o, objectKey: 'versioned'
        })).rejects.toThrow('Versioned');
        // Only expected fixtures and ciphertext key; no plaintext dump/archive was written.
        expect((await readdir(directory)).sort()).toEqual(['deployment.json', 'hold.json', 'key', 'source', 'target']);
    }
    finally {
        s3?.destroy();
        await sourceDb?.end({
            timeout: 1
        });
        await targetDb?.end({
            timeout: 1
        });
        for (const name of containers.reverse())
            await exec(['docker', 'rm', '-f', '-v', name]).catch(() => {
            });
        for (const name of volumes)
            await exec(['docker', 'volume', 'rm', name]).catch(() => {
            });
        await rm(directory, {
            recursive: true, force: true
        });
    }
}, 300000);
