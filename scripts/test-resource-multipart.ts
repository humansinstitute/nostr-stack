// Disposable local fixture only. No production endpoint, database or credentials.
import postgres from 'postgres';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import '../tests/helpers/test-identities';
const socket = process.env.MP_SOCKET!,
  port = Number(process.env.MP_PORT);
assert(/^\/tmp\/nstack-multipart\.[\w]+$/.test(socket) && Number.isInteger(port) && port > 1024);
const endpoint = '127.0.0.1:' + port;
Object.assign(process.env, {
  STORAGE_PROVIDER: 'seaweedfs',
  STORAGE_S3_ENDPOINT: 'http://' + endpoint,
  STORAGE_S3_ENDPOINT_PUBLIC: 'https://' + endpoint,
  STORAGE_S3_BUCKET: 'transfer-test',
  STORAGE_S3_ACCESS_KEY: 'fixture',
  STORAGE_S3_SECRET_KEY: 'fixture',
  STORAGE_S3_FORCE_PATH_STYLE: 'true',
  NSTACK_MULTIPART_PROVIDER: 'seaweedfs-4.55-sha256-v1',
  NSTACK_MULTIPART_WORKSPACE_BYTES: '5368709120',
});
const sql = postgres({ host: socket, port: 58112, database: 'postgres', onnotice: () => {} });
const { setDb } = await import('../src/db');
setDb(sql);
const { multipart, sweepMultipart, multipartCapability } = await import('../src/app-data/multipart');
const { streamMultipart } = await import('../src/app-data/multipart-read');
const { head, initiate } = await import('../src/app-data/multipart-provider');
const phase = process.argv[2] ?? 'small';
await sql`CREATE TABLE IF NOT EXISTS flightdeck_pg_workspaces(id uuid primary key)`;
await sql`CREATE TABLE IF NOT EXISTS flightdeck_pg_e1_workspace_state(workspace_id uuid primary key)`;
await sql`CREATE TABLE IF NOT EXISTS receipts(id uuid primary key, metadata jsonb)`;
await sql.unsafe(await Bun.file(new URL('../src/schema/resource-uploads.sql', import.meta.url)).text());
const workspace = phase === 'small' ? randomUUID() : process.env.MP_WORKSPACE!;
assert(workspace);
const ctx = { workspace, actor: 'fixture', app: '@pg' };
await sql`INSERT INTO flightdeck_pg_workspaces VALUES(${workspace}) ON CONFLICT DO NOTHING`;
let allowed = true,
  blockPublish = false;
const { requireDrainedResourceUploads, withMigrationAdvisoryLock } = await import(
  '../src/services/storage-migration'
);
const adapter: import('../src/app-data/multipart').MultipartAdapter = {
  async authorize() {
    assert(allowed, 'revoked');
    return { actorId: workspace, ownerNpub: 'fixture', binding: 'fixed' };
  },
  async publish(tx, o) {
    assert(!blockPublish, 'simulated commit failure');
    await tx`INSERT INTO receipts VALUES(${o.id},${tx.json({ ...o })})`;
  },
};
const call = async (action: Parameters<typeof multipart>[3], id?: string, input?: any): Promise<any> =>
  multipart(ctx, 'channel', 'fixed', action, id, input, adapter);
const create = (size_bytes: number | null = null, client_mutation_id = randomUUID()) =>
  call('create', undefined, {
    file_name: 'test.bin',
    content_type: 'application/octet-stream',
    size_bytes,
    sha256_hex: null,
    client_mutation_id,
  });
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
async function put(id: string, n: number, bytes: Uint8Array) {
  const { url, headers } = await call('sign', id, {
    part_number: n,
    size_bytes: bytes.length,
    sha256_hex: sha(bytes),
  });
  assert.equal(new URL(url).host, endpoint);
  const result = await fetch(url.replace('https://', 'http://'), {
    method: 'PUT',
    headers,
    body: new Uint8Array(bytes),
  });
  assert.equal(result.status, 200);
}
async function read(id: string, range: string) {
  const [{ metadata: o }] = await sql`SELECT * FROM receipts WHERE id=${id}`;
  const res = await streamMultipart(
    {
      id,
      completed_at: new Date(),
      sha256_hex: o.sha256,
      sha256_verified_etag: o.etag,
      size_bytes: o.size,
      storage_path: o.path,
      content_type: o.contentType,
    } as any,
    range,
  );
  assert.equal(res.status, 206);
  return [...new Uint8Array(await res.arrayBuffer())];
}
assert((await multipartCapability(workspace)).ready);
if (phase === 'small') {
  const bytes = new Uint8Array([1, 2, 3]),
    body = { size_bytes: 3, sha256_hex: sha(bytes) };
  await withMigrationAdvisoryLock(sql, async () => {
    await assert.rejects(create(1), /storage_migrating/);
  });
  const full = await create(5368709120);
  await assert.rejects(requireDrainedResourceUploads(sql), /cancel outstanding/);
  await assert.rejects(create(1), /workspace_quota/);
  await call('abort', full.object_id);
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      const id = (await create()).object_id;
      await put(id, 1, bytes);
      assert.equal((await call('status', id)).parts.length, 1);
      for (let i = 0; i < 20; i++) {
        const result = await call('complete', id, body);
        if (result.state === 'completed') break;
        assert.equal(result.state, 'verifying');
        await Bun.sleep(50);
      }
      assert.equal((await call('complete', id, body)).state, 'completed');
      assert.deepEqual(await read(id, 'bytes=1-'), [2, 3]);
    }),
  );
  // Simulate process death after provider Create, before saving the upload ID.
  const orphan = (await create()).object_id;
  const [reserved] = await sql`SELECT storage_path FROM nstack_resource_uploads WHERE object_id=${orphan}`;
  const orphanId = await initiate(reserved.storage_path);
  await put(orphan, 1, bytes);
  const [recovered] = await sql`SELECT upload_id FROM nstack_resource_uploads WHERE object_id=${orphan}`;
  assert.equal(recovered.upload_id, orphanId);
  await call('abort', orphan);
  // Simulate cancellation during a leased assembly. A sweep must leave provider
  // state intact until the worker finishes or its heartbeat stops.
  const leased = (await create()).object_id;
  await put(leased, 1, bytes);
  await sql`UPDATE nstack_resource_uploads SET state='verifying',lease_id=gen_random_uuid(),lease_until=now()+interval '5 minutes' WHERE object_id=${leased}`;
  assert.equal((await call('complete', leased, body)).state, 'verifying');
  await call('abort', leased);
  await sweepMultipart();
  const [held] = await sql`SELECT * FROM nstack_resource_uploads WHERE object_id=${leased}`;
  assert(held.cleanup_at && held.upload_id);
  await sql`UPDATE nstack_resource_uploads SET lease_until=now()-interval '1 minute' WHERE object_id=${leased}`;
  const lost = (await create()).object_id;
  await put(lost, 1, bytes);
  blockPublish = true;
  await assert.rejects(call('complete', lost, body), /simulated commit failure/);
  blockPublish = false;
  assert.equal((await call('status', lost)).state, 'verifying');
  assert.equal((await call('complete', lost, body)).state, 'completed');
  const cancelled = (await create()).object_id;
  await put(cancelled, 1, bytes);
  assert.equal((await call('abort', cancelled)).state, 'aborted');
  await assert.rejects(call('complete', cancelled, body), /aborted/);
  const id = (await create()).object_id;
  await put(id, 1, bytes);
  allowed = false;
  await assert.rejects(call('complete', id, body), /revoked/);
  allowed = true;
  await assert.rejects(call('complete', id, { ...body, sha256_hex: '0'.repeat(64) }), /storage_identity_mismatch/);
  const exp = (await create()).object_id;
  await put(exp, 1, bytes);
  await sql`UPDATE nstack_resource_uploads SET expires_at=now() WHERE object_id=${exp}`;
  await assert.rejects(call('complete', exp, body), /expired/);
  await sweepMultipart();
  await requireDrainedResourceUploads(sql);
  assert.equal((await call('status', exp)).state, 'expired');
  const [failed] = await sql`SELECT * FROM nstack_resource_uploads WHERE object_id=${id}`;
  assert.equal(failed.state, 'failed');
  assert.equal(await head(failed.storage_path), null);
  await sql`INSERT INTO flightdeck_pg_e1_workspace_state VALUES(${workspace})`;
  assert(!(await multipartCapability(workspace)).ready);
  await assert.rejects(create(), /encrypted_workspace_unsupported/);
} else {
  const size = 700000000,
    part = 8388608;
  const { object_id: id } = await create(size, workspace as ReturnType<typeof randomUUID>);
  const { parts } = await call('status', id);
  assert.equal(parts.length, phase === 'start' ? 0 : 40);
  for (let n = parts.length + 1; n <= (phase === 'start' ? 40 : 84); n++)
    await put(id, n, new Uint8Array(Math.min(part, size - (n - 1) * part)).fill(n));
  if (phase === 'resume') {
    const body = {
      size_bytes: size,
      sha256_hex: 'd319c444fe5b622d9c6c9233e188075d16ff7b8b20f684c509a3ae8631e307c0',
    };
    assert.equal((await call('complete', id, body)).state, 'completed');
    assert.deepEqual(await read(id, 'bytes=8388606-8388609'), [1, 1, 2, 2]);
  }
}
console.log(phase, 'OK', process.resourceUsage().maxRSS);
await sql.end();
