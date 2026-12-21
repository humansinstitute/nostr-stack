// Run with Bun and PostgreSQL 16 binaries on PATH. Never accepts a DB URL.
// Proves the App Data installer upgrades an existing database in place:
// installs the schema of <base-ref> (for example the deployed commit) on a
// disposable cluster, seeds every execution table (events, admissions,
// results, deliveries, step attempts and data when present, live and revoked devices, changes, nonces), then runs
// this checkout's installer three times. After each run every existing row of
// every nstack_app table is unchanged, and the nstack_app catalog is stable and
// equal to a fresh install of this checkout (also run three times).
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
  const baseColumns = await columns(upgraded);
  const before = await rows(upgraded, baseColumns);
  assert.ok(Object.values(before).filter(r => r.length).length >= 8, 'every seeded table has rows');
  const RUNS = 3;
  let stable;
  for (let run = 1; run <= RUNS; run++) {
    install(root, 'upgraded');
    assert.deepEqual(await rows(upgraded, baseColumns), before, `existing rows changed by install ${run}`);
    const shape = await catalog(upgraded);
    if (stable) assert.deepEqual(shape, stable, `catalog changed by repeated install ${run}`);
    stable = shape;
  }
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
  await assert.rejects(upgraded`INSERT INTO nstack_app.device_changes(device_id,action,request_id,model_ids)
    VALUES(${seeded.live},'models',${id()},${upgraded.json(Array.from({ length: 257 }, (_, i) => `pi/m${i}`))})`, { code: '23514' });
  // A revoked device keeps its revocation and shows no models even if a report row existed.
  await upgraded`INSERT INTO nstack_app.device_changes(device_id,action,request_id,model_ids)
    VALUES(${seeded.revoked},'models',${id()},${upgraded.json(['pi'])})`;
  const revoked = (await upgraded`SELECT revoked FROM nstack_app.device_directory WHERE id=${seeded.revoked}`)[0];
  assert.equal(revoked.revoked, true);
  // Installing again after new-format rows exist is still a no-op for data.
  const withReports = await rows(upgraded, await columns(upgraded));
  install(root, 'upgraded');
  assert.deepEqual(await rows(upgraded, await columns(upgraded)), withReports, 'install after model reports changed rows');

  const fresh = await platform('fresh');
  for (let run = 1; run <= RUNS; run++) {
    install(root, 'fresh');
    assert.deepEqual(await catalog(fresh), stable, `fresh install ${run} differs from the upgraded catalog`);
  }
  const shape = stable;
  assert.deepEqual(shape.constraints.filter(c => c.relname === 'device_changes').map(c => c.conname).sort(),
    ['device_changes_action_check', 'device_changes_check', 'device_changes_device_id_fkey', 'device_changes_models_check',
      'device_changes_pkey', 'device_changes_request_id_key']);
  assert.ok(shape.view.includes('model_ids') && shape.view.includes('models_reported_at'));
  assert.ok(shape.columns.some(c => c.table_name === 'device_changes' && c.column_name === 'manager_id' && c.is_nullable === 'YES'));
  await upgraded.end();
  await fresh.end();
  console.log(`Execution schema: ${commit.slice(0, 7)} with every execution table populated upgraded in place ${3} times (+1 after model reports), all nstack_app rows preserved, catalog stable and equal to a fresh install run ${3} times`);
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

// Existing installations: one live device with a group change, one revoked,
// a pending nonce, and a routine assignment with an admission, a completed run,
// its result and its chat delivery.
async function seed(sql) {
  const app = 'npub1' + 'q'.repeat(58), workspace = id(), manager = id(), channel = id(), subject = id();
  await sql`INSERT INTO nstack_app.registrations(workspace_id,app_npub,schema_name) VALUES(${workspace},${app},'app_upgrade_fixture')`;
  const device = async () => (await sql`INSERT INTO nstack_app.execution_devices(workspace_id,app_npub,signer_npub,enrollment,manager_id,proof_id)
    VALUES(${workspace},${app},${'npub1' + randomBytes(29).toString('hex').slice(0, 58)},${sql.json({ name: 'Mac', device_suite: 'nostr-v1' })},
    ${manager},${id()}) RETURNING id::text`)[0].id;
  const live = await device(), revoked = await device();
  const group = id();
  await sql`INSERT INTO nstack_app.device_changes(device_id,manager_id,group_id,action,request_id) VALUES
    (${live},${manager},${group},'add_group',${id()}),(${live},${manager},${group},'remove_group',${id()}),
    (${revoked},${manager},${group},'add_group',${id()}),(${revoked},${manager},NULL,'revoke',${id()})`;
  await sql`INSERT INTO nstack_app.device_nonces VALUES(${randomBytes(32).toString('hex')},${manager},${workspace},${app},now()+interval '1 day')`;
  const event = (action, extra = {}) => sql`INSERT INTO nstack_app.execution_events(workspace_id,app_npub,channel_id,actor_id,action,
    subject_id,binding_id,previous_id,proof_id,intent,recorded_at,expires_at)
    VALUES(${workspace},${app},${channel},${manager},${action},${subject},${live},${extra.previous ?? null},${id()},
    ${sql.json({ action, family: 'routine', decision_id: id(), occurrence_id: extra.occurrence ?? null })},now(),NULL) RETURNING id::text`;
  const [assign] = await event('assign');
  const [admission] = await sql`INSERT INTO nstack_app.execution_admissions(workspace_id,app_npub,channel_id,subject_id,version_id,decision_id,
    trigger_key,kind,source_id,actor_id,inputs) VALUES(${workspace},${app},${channel},${subject},${id()},${id()},'schedule:daily','schedule',
    ${id()},${manager},${sql.json({ at: '2026-12-20T00:00:00Z' })}) RETURNING occurrence_id::text`;
  const [claim] = await event('claim', { previous: assign.id, occurrence: admission.occurrence_id });
  if ((await columns(sql)).execution_step_attempts) {
    const [attempt] = await sql`INSERT INTO nstack_app.execution_step_attempts
      (workspace_id,app_npub,channel_id,subject_id,occurrence_id,step_key,attempt_no,start_event_id,
       executor_id,agent_actor_id,agent_npub,state,closed_at)
      VALUES (${workspace},${app},${channel},${subject},${admission.occurrence_id},'draft',1,${claim.id},
        ${live},${manager},${app},'succeeded',now()) RETURNING attempt_id`;
    await sql`INSERT INTO nstack_app.execution_step_data
      (workspace_id,app_npub,channel_id,subject_id,occurrence_id,step_key,attempt_id,attempt_no,revision,
       writer_actor_id,writer_npub,data,data_sha256,size_bytes)
      VALUES (${workspace},${app},${channel},${subject},${admission.occurrence_id},'draft',${attempt.attempt_id},1,1,
        ${manager},${app},'{}',encode(sha256('{}'::bytea),'hex'),2)`;
  }
  const [complete] = await event('complete', { previous: claim.id, occurrence: admission.occurrence_id });
  await sql`INSERT INTO nstack_app.execution_results VALUES(${complete.id},${sql.json({ status: 'ok', text: 'done' })})`;
  await sql`INSERT INTO nstack_app.execution_deliveries(occurrence_id,message_id) VALUES(${admission.occurrence_id},${id()})`;
  return { live, revoked };
}

// Columns of every nstack_app base table, to compare rows on the columns that existed before the upgrade.
async function columns(sql) {
  const list = await sql`SELECT table_name,array_agg(column_name::text ORDER BY ordinal_position) AS names FROM information_schema.columns
    WHERE table_schema='nstack_app' AND table_name IN (SELECT table_name FROM information_schema.tables
      WHERE table_schema='nstack_app' AND table_type='BASE TABLE') GROUP BY table_name ORDER BY table_name`;
  return Object.fromEntries(list.map(t => [t.table_name, t.names]));
}

// Every row of every nstack_app table, restricted to the given columns, in a stable order.
async function rows(sql, tables) {
  const out = {};
  for (const [table, names] of Object.entries(tables))
    out[table] = (await sql`SELECT to_jsonb(t) AS row FROM ${sql('nstack_app')}.${sql(table)} t`)
      .map(r => JSON.stringify(names.map(n => [n, r.row[n]]))).sort();
  return out;
}

// Columns, constraints, indexes, views, functions, grants and owners of every nstack_app object.
async function catalog(sql) {
  return {
    columns: await sql`SELECT table_name,column_name,data_type,is_nullable,column_default,ordinal_position,is_generated
      FROM information_schema.columns WHERE table_schema='nstack_app' ORDER BY 1,6`,
    constraints: await sql`SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) AS def FROM pg_constraint k
      JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='nstack_app' ORDER BY 1,2`,
    indexes: await sql`SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='nstack_app' ORDER BY 1,2`,
    view: (await sql`SELECT pg_get_viewdef('nstack_app.device_directory'::regclass) AS def`)[0].def,
    views: await sql`SELECT viewname,definition FROM pg_views WHERE schemaname='nstack_app' ORDER BY 1`,
    functions: await sql`SELECT p.proname,pg_get_function_identity_arguments(p.oid) AS args,md5(pg_get_functiondef(p.oid)) AS def,
      p.prosecdef,pg_get_userbyid(p.proowner) AS owner,p.proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='nstack_app' ORDER BY 1,2`,
    grants: await sql`SELECT table_name,grantee,privilege_type FROM information_schema.role_table_grants
      WHERE table_schema='nstack_app' ORDER BY 1,2,3`,
    owners: await sql`SELECT c.relname,c.relkind::text,pg_get_userbyid(c.relowner) AS owner FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='nstack_app' ORDER BY 1`,
  };
}
