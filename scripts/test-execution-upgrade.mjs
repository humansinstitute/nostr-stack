// Run with Bun and PostgreSQL 16 binaries on PATH. Never accepts a DB URL.
// Proves the App Data installer upgrades an existing database in place:
// installs the schema of <base-ref> (for example the deployed commit) on a
// disposable cluster, seeds existing device directory rows, then runs this
// checkout's installer twice. Existing rows must be unchanged and the upgraded
// catalog must equal a fresh install of this checkout (also run twice).
// Usage: bun --no-env-file scripts/test-execution-upgrade.mjs <base-ref>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID as id } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';

// Unreachable fixture configuration, as in test-channel-approval.mjs: nothing here talks to a server.
Object.assign(process.env, {
  ADMIN_NPUB: 'npub1' + 'q'.repeat(58), SUPERBASED_DIRECT_HTTPS_URL: 'https://127.0.0.1:1', STORAGE_S3_ENDPOINT_PUBLIC: 'http://127.0.0.1:1',
  STORAGE_S3_ACCESS_KEY: 'fixture', STORAGE_S3_SECRET_KEY: 'fixture', DB_USER: 'fixture', DB_PASSWORD: 'fixture', GRAPH_ENABLED: 'false',
});
const base = process.argv[2];
if (!base) throw new Error('Usage: test-execution-upgrade.mjs <base-ref>');
const root = resolve('.');
const commit = execFileSync('git', ['rev-parse', '--verify', base + '^{commit}'], { encoding: 'utf8' }).trim();
const tower = path => import(resolve(root, path));
const directory = mkdtempSync(resolve('/tmp', 'nstack-execution-upgrade-'));
const port = 50000 + Math.floor(Math.random() * 10000);
const password = randomBytes(24).toString('hex');
const url = name => `postgres://postgres:${password}@127.0.0.1:${port}/${name}`;
const control = (...args) => execFileSync('pg_ctl', ['-D', directory + '/data', '-w', ...args], { stdio: 'inherit' });
const env = { ...process.env, PGPASSWORD: password };
let running = false;

try {
  writeFileSync(directory + '/pw', password + '\n', { mode: 0o600 });
  execFileSync('initdb', ['-D', directory + '/data', '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', directory + '/pw', '--locale=C', '-E', 'UTF8']);
  control('-o', `-p ${port} -h 127.0.0.1 -k ''`, '-l', directory + '/postgres.log', 'start');
  running = true;
  // The base installer, exactly as committed at <base-ref>.
  const old = directory + '/base';
  mkdirSync(old);
  execFileSync('sh', ['-c', `git archive ${commit} scripts/app-data-install.ts src/app-data src/schema/resource-uploads.sql | tar -x -C "${old}"`]);
  symlinkSync(resolve(root, 'node_modules'), old + '/node_modules');
  const install = (tree, name) => execFileSync('bun', ['--no-env-file', tree + '/scripts/app-data-install.ts'],
    { cwd: tree, env: { ...env, NSTACK_APP_DATA_INSTALL_URL: url(name) }, stdio: 'pipe' });

  const upgraded = await platform('upgraded');
  install(old, 'upgraded');
  const seeded = await seed(upgraded);
  const before = await rows(upgraded);
  install(root, 'upgraded');
  install(root, 'upgraded');
  assert.deepEqual(await rows(upgraded), before, 'existing device rows changed');
  const directoryRows = await upgraded`SELECT id::text,revoked,groups::text[],model_ids,models_reported_at
    FROM nstack_app.device_directory ORDER BY id`;
  assert.equal(directoryRows.length, 2);
  for (const r of directoryRows) assert.deepEqual([r.model_ids, r.models_reported_at], [null, null]);
  assert.deepEqual(directoryRows.map(r => r.revoked).sort(), [false, true]);
  // The upgraded table takes model reports and still enforces every manager change.
  await upgraded`INSERT INTO nstack_app.device_changes(device_id,action,request_id,model_ids)
    VALUES(${seeded.live},'models',${id()},${upgraded.json(['claude_code/claude-opus-5-5'])})`;
  assert.deepEqual((await upgraded`SELECT model_ids FROM nstack_app.device_directory WHERE id=${seeded.live}`)[0].model_ids,
    ['claude_code/claude-opus-5-5']);
  await assert.rejects(upgraded`INSERT INTO nstack_app.device_changes(device_id,action,request_id,group_id)
    VALUES(${seeded.live},'add_group',${id()},${id()})`, { code: '23514' });

  const fresh = await platform('fresh');
  install(root, 'fresh');
  install(root, 'fresh');
  const shape = await catalog(upgraded);
  assert.deepEqual(shape, await catalog(fresh), 'upgraded catalog differs from a fresh install');
  assert.deepEqual(shape.constraints.filter(c => c.relname === 'device_changes').map(c => c.conname).sort(),
    ['device_changes_action_check', 'device_changes_check', 'device_changes_device_id_fkey', 'device_changes_models_check',
      'device_changes_pkey', 'device_changes_request_id_key']);
  assert.ok(shape.view.includes('model_ids') && shape.view.includes('models_reported_at'));
  assert.ok(shape.columns.some(c => c.table_name === 'device_changes' && c.column_name === 'manager_id' && c.is_nullable === 'YES'));
  await upgraded.end();
  await fresh.end();
  console.log(`Execution schema: ${commit.slice(0, 7)} upgraded in place twice, rows preserved, catalog equals fresh install twice`);
} finally {
  if (running) control('stop', '-m', 'fast');
  rmSync(directory, { recursive: true });
}

// Platform tables the App Data installer builds on, as in the other disposable scripts.
async function platform(name) {
  execFileSync('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', name], { env });
  const sql = postgres(url(name), { max: 2, onnotice() {} });
  const { splitSqlStatements } = await tower('src/schema/sql-statements.ts');
  const { ensureRuntimeSchema } = await tower('src/schema/ensure-runtime-schema.ts');
  const schema = file => Bun.file(resolve(root, 'src/schema', file)).text();
  for (const stmt of splitSqlStatements(await schema('001_init.sql'))) await sql.unsafe(stmt);
  await sql.unsafe(await schema('app-db-native-v1.sql'));
  await ensureRuntimeSchema(sql);
  return sql;
}

// Existing installations: one live with a group change, one revoked.
async function seed(sql) {
  const app = 'npub1' + 'q'.repeat(58), workspace = id(), manager = id();
  await sql`INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${workspace},${app},'app_upgrade_fixture')`;
  const device = async () => (await sql`INSERT INTO nstack_app.execution_devices(workspace_id,app_npub,signer_npub,enrollment,manager_id,proof_id)
    VALUES(${workspace},${app},${'npub1' + randomBytes(29).toString('hex').slice(0, 58)},${sql.json({ name: 'Mac', device_suite: 'nostr-v1' })},
    ${manager},${id()}) RETURNING id::text`)[0].id;
  const live = await device(), revoked = await device();
  const group = id();
  await sql`INSERT INTO nstack_app.device_changes(device_id,manager_id,group_id,action,request_id) VALUES
    (${live},${manager},${group},'add_group',${id()}),(${live},${manager},${group},'remove_group',${id()}),
    (${revoked},${manager},NULL,'revoke',${id()})`;
  return { live, revoked };
}

async function rows(sql) {
  return {
    devices: await sql`SELECT to_jsonb(d) AS row FROM nstack_app.execution_devices d ORDER BY id`,
    changes: await sql`SELECT to_jsonb(c) - 'model_ids' AS row FROM nstack_app.device_changes c ORDER BY seq`,
  };
}

// Columns, constraints, indexes, view text and grants of the execution schema objects.
async function catalog(sql) {
  const tables = ['execution_devices', 'device_changes', 'device_nonces', 'device_directory'];
  return {
    columns: await sql`SELECT table_name,column_name,data_type,is_nullable,column_default,ordinal_position
      FROM information_schema.columns WHERE table_schema='nstack_app' AND table_name=ANY(${tables}) ORDER BY 1,6`,
    constraints: await sql`SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) AS def FROM pg_constraint k
      JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='nstack_app' AND c.relname=ANY(${tables}) ORDER BY 1,2`,
    indexes: await sql`SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='nstack_app'
      AND tablename=ANY(${tables}) ORDER BY 1,2`,
    view: (await sql`SELECT pg_get_viewdef('nstack_app.device_directory'::regclass) AS def`)[0].def,
    grants: await sql`SELECT table_name,grantee,privilege_type FROM information_schema.role_table_grants
      WHERE table_schema='nstack_app' AND table_name=ANY(${tables}) ORDER BY 1,2,3`,
    owners: await sql`SELECT c.relname,pg_get_userbyid(c.relowner) AS owner FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='nstack_app' AND c.relname=ANY(${tables}) ORDER BY 1`,
  };
}
