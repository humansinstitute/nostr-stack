import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { config } from '../src/config';
import { closeDb, setDb } from '../src/db';
import { createApp } from '../src/server';
import { ensureRuntimeSchema } from '../src/schema/ensure-runtime-schema';
import { splitSqlStatements } from '../src/schema/sql-statements';
import { grantHostingCredit, USD_UNITS } from '../src/services/hosting-billing';
import { openOwnerAccount } from '../src/services/onboarding';
import { accountFinancialLedger, accountFinancialSummary, financialLedgerPage } from '../src/services/hosting-account-financials';
import { accountStorageSummary, CURRENT_NEXT_RESERVE_POLICY, GB, optInPeriodStorageProtection, periodStorageProtection, registerMeteredStorageCategory, registerStorageProtectionReserve, storageProtectedUnits } from '../src/services/hosting-storage';
import { registerAgentHoldsReserve } from '../src/services/hosting-agent-holds';
import { availableRefundableUnits } from '../src/services/hosting-funding';
import { buildOpenApiDocument } from '../src/openapi';

const H = 3_600_000;
describe('current and next 720h period protection', () => {
  const start = new Date('2026-01-01T00:00:00Z'), intro = new Date(start.getTime() + 720 * H);
  test('US$26 protects US$5 through free month, then unpaid current plus next, never settled hours twice', () => {
    expect(periodStorageProtection(GB, start, intro, start, null)).toBe(5n * USD_UNITS);
    expect(26n * USD_UNITS - periodStorageProtection(GB, start, intro, start, null)).toBe(21n * USD_UNITS);
    expect(periodStorageProtection(GB, start, intro, intro, new Date(intro.getTime() - H))).toBe(10n * USD_UNITS);
    const halfway = new Date(intro.getTime() + 360 * H);
    expect(periodStorageProtection(GB, start, intro, halfway, new Date(halfway.getTime() - H))).toBe(1080n * GB);
    // Delayed current-period settlement remains protected until the charge commits.
    expect(periodStorageProtection(GB, start, intro, halfway, new Date(intro.getTime() - H))).toBe(1440n * GB);
  });
  test('fractional activation and growth use the existing free-base waiver and exact hourly tariff', () => {
    const at = new Date(start.getTime() + H / 2), ends = new Date(at.getTime() + 720 * H);
    expect(periodStorageProtection(GB, at, ends, at, null)).toBe(5n * USD_UNITS);
    expect(periodStorageProtection(3n * GB, at, ends, at, null)).toBe(25n * USD_UNITS);
  });
});

const port = Number(process.env.ACCOUNT_FINANCIALS_TEST_PORT);
describe.skipIf(!port || port === 5432)('shared account projections and opt-in protection on disposable PostgreSQL', () => {
  const conn = { host: '127.0.0.1', port, username: 'postgres', password: 'postgres', onnotice: () => {} };
  const name = `tower_financials_${process.pid}_${Date.now()}`;
  const keys = Array.from({ length: 3 }, (_, i) => new Uint8Array(32).fill(170 + i));
  const [admin, owner, other] = keys.map(k => nip19.npubEncode(getPublicKey(k))) as [string,string,string];
  const app = createApp();
  let db: ReturnType<typeof postgres>, account: string, otherAccount: string;
  const saved = config.adminNpub;
  let unGit: (() => void) | undefined;
  const usd = (n: number) => (BigInt(n) * USD_UNITS).toString();
  async function call(path: string, signer?: Uint8Array, body?: unknown) {
    const url = `http://localhost${path}`, method = body === undefined ? 'GET' : 'POST', raw = body === undefined ? undefined : JSON.stringify(body);
    const event = signer ? finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now()/1000), content: randomUUID(),
      tags: [['u',url],['method',method], ...(raw ? [['payload',createHash('sha256').update(raw).digest('hex')]] : [])] }, signer) : null;
    const r = await app.request(url, { method, headers: event ? { Authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}` } : {}, body: raw });
    return { status: r.status, headers: r.headers, body: await r.json() as any };
  }
  beforeAll(async () => {
    const root = postgres({ ...conn, database: 'postgres' }); await root.unsafe(`CREATE DATABASE ${name}`); await root.end();
    db = postgres({ ...conn, database: name }); setDb(db);
    for (const statement of splitSqlStatements(readFileSync(new URL('../src/schema/001_init.sql', import.meta.url),'utf8'))) await db.unsafe(statement);
    await ensureRuntimeSchema(db); config.adminNpub = admin;
    registerAgentHoldsReserve(); registerStorageProtectionReserve();
    account = (await openOwnerAccount(owner, db as any)).account_id;
    otherAccount = (await openOwnerAccount(other, db as any)).account_id;
  });
  afterAll(async () => {
    unGit?.(); config.adminNpub = saved; await closeDb();
    const root = postgres({ ...conn, database: 'postgres' }); await root.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await root.end();
  });
  test('zero account without workspace, no GET mutations, self and administrator access only', async () => {
    const before = await db`SELECT paid_units,promo_units,promo_expires_at FROM hosting_accounts WHERE id=${account}`;
    const summary = await call('/api/v4/onboarding/account/summary', keys[1]);
    expect(summary.status).toBe(200); expect(summary.headers.get('cache-control')).toBe('private, no-store');
    expect(summary.body).toMatchObject({ account_id: account, owner_npub: owner, currency: 'USD', balance_units: '0', storage: { workspaces: [], balances: { protected_storage_units: '0', agent_available_units: '0' } } });
    expect((await call('/api/v4/onboarding/account/summary')).status).toBe(401);
    expect((await call(`/api/v4/admin/hosting-accounts/${account}`, keys[2])).status).toBe(403);
    expect((await call(`/api/v4/admin/hosting-accounts/${account}`, keys[0])).body.account_id).toBe(account);
    expect((await call('/api/v4/onboarding/account/summary?account_id='+account, keys[2])).body.account_id).toBe(otherAccount);
    expect([...(await db`SELECT paid_units,promo_units,promo_expires_at FROM hosting_accounts WHERE id=${account}`)]).toEqual([...before]);
    expect(await db`SELECT workspace_id FROM hosting_workspace_accounts WHERE account_id=${account}`).toHaveLength(0);
    expect(await db`SELECT id FROM hosting_ledger WHERE account_id=${account}`).toHaveLength(0);
  });
  test('exact account ledger keyset pagination, concurrent inserts, foreign cursor rejection and safe projection', async () => {
    for (let i=0; i<3; i++) await grantHostingCredit(account, 100, `financial-page-${i}`, `Entry ${i}`, admin, db as any);
    const first = await accountFinancialLedger(account, { limit: 1, after: null }, db as any);
    expect(first.has_more).toBe(true); expect(first.entries[0]!.amount_units).toBe(usd(1));
    await grantHostingCredit(account, 100, 'financial-later', 'Later insert', admin, db as any);
    const second = await accountFinancialLedger(account, { limit: 1, after: first.next_cursor }, db as any);
    const third = await accountFinancialLedger(account, { limit: 1, after: second.next_cursor }, db as any);
    expect(new Set([...first.entries,...second.entries,...third.entries].map(e=>e.id)).size).toBe(3);
    expect(third.has_more).toBe(false);
    await expect(accountFinancialLedger(otherAccount, { limit: 1, after: first.next_cursor }, db as any)).rejects.toMatchObject({ code: 'invalid_cursor' });
    const response = await call(`/api/v4/admin/hosting-accounts/${account}/ledger?limit=1`, keys[0]);
    expect(response.status).toBe(200);
    for (const field of ['idempotency_key','metadata','invoice','payment_intent']) expect(response.body.entries[0]).not.toHaveProperty(field);
    for (const limit of ['0','101','1.5','oops']) expect(()=>financialLedgerPage({ limit })).toThrow('invalid_limit');
    expect((await call('/api/v4/onboarding/account/ledger?after=bad', keys[1])).status).toBe(400);
  });
  test('opt-in is payer-owned, immutable, replay-safe and shared with refunds; default policy stays unchanged', async () => {
    const now = new Date(Math.floor(Date.now()/H)*H), ws = randomUUID();
    await db`INSERT INTO flightdeck_pg_workspaces(id,tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name) VALUES(${ws},'tower',${ws},${owner},'financials-fixture','Financials')`;
    await db`INSERT INTO hosting_workspace_accounts(workspace_id,account_id) VALUES(${ws},${account})`;
    await db`INSERT INTO hosting_storage_enrollments(workspace_id,account_id,activated_at,intro_ends_at) VALUES(${ws},${account},${now},${new Date(now.getTime()+720*H)})`;
    // A synthetic stored measurement at 0 bytes: production's SQL estimate reads its anchor + committed journal.
    await db`INSERT INTO hosting_storage_anchors(workspace_id,taken_at,snapshot,watermark_xid,postgres_bytes,object_bytes,total_bytes,evidence)
      VALUES(${ws},${now},pg_current_snapshot(),pg_current_xact_id(),0,0,0,'{}')`;
    await grantHostingCredit(account, 2200, 'financials-bundle-fixture', 'Synthetic US$26 total', admin, db as any);
    const policy = { policy: CURRENT_NEXT_RESERVE_POLICY, idempotency_key: 'financials-policy' };
    const before = await accountStorageSummary(db as any, account, now);
    expect(before.workspaces[0]!.reserve_policy).toBe('rolling_720h_v1');
    expect(before.balances.agent_available_units).toBe('0'); // Real Git coverage is still absent.
    expect((await call(`/api/v4/hosting-billing/workspaces/${ws}/reserve-policy`, keys[2], policy)).status).toBe(403);
    expect((await call(`/api/v4/hosting-billing/workspaces/${ws}/reserve-policy`, keys[1], policy)).status).toBe(200);
    const replay = await Promise.all(Array.from({length:4},()=>optInPeriodStorageProtection(ws,owner,policy,db as any)));
    expect(replay.every(r=>r.replayed)).toBe(true);
    await expect(optInPeriodStorageProtection(ws,owner,{...policy,idempotency_key:'different-policy'},db as any)).rejects.toMatchObject({code:'idempotency_conflict'});
    await expect(db`UPDATE hosting_storage_reserve_policies SET policy='current_next_720h_v1' WHERE workspace_id=${ws}`).rejects.toThrow('append-only');
    await expect(storageProtectedUnits(db as any, account, now)).rejects.toThrow('storage_coverage_incomplete');
    unGit = registerMeteredStorageCategory({ id:'git',journal:'write_path',bytes:async()=>0n }); // Fixture provider only.
    const after = await accountFinancialSummary(account, db as any, now);
    expect(after.balance_units).toBe(usd(26));
    expect(after.storage.balances).toMatchObject({ protected_storage_units: usd(5), agent_available_units: usd(21) });
    expect(after.storage.workspaces[0]).toMatchObject({ reserve_policy: CURRENT_NEXT_RESERVE_POLICY, reserved_units: usd(5) });
    expect(await storageProtectedUnits(db as any,account,now)).toBe(5n*USD_UNITS);
    // Refund source and admission use the exact same persisted policy and amount under the account lock.
    const free = await db.begin(async tx => { const sql=tx as unknown as typeof db; await sql`SELECT id FROM hosting_accounts WHERE id=${account} FOR UPDATE`; return availableRefundableUnits(sql,account); });
    expect(free).toBe(21n*USD_UNITS);
    expect((await db`SELECT count(*)::int AS n FROM hosting_storage_reserve_policies WHERE workspace_id=${ws}`)[0]!.n).toBe(1);
    expect(await db`SELECT id FROM hosting_ledger WHERE account_id=${account} AND amount_units=0`).toHaveLength(0);
  });
  test('new public contracts are discoverable', () => {
    const spec = buildOpenApiDocument('http://localhost');
    for (const path of ['/api/v4/onboarding/account/summary','/api/v4/onboarding/account/ledger','/api/v4/admin/hosting-accounts/{accountId}','/api/v4/admin/hosting-accounts/{accountId}/ledger','/api/v4/hosting-billing/workspaces/{workspaceId}/reserve-policy']) expect(spec.paths).toHaveProperty(path);
  });
  test('actual administrator initializes existing users with zero accounts, preserves funded owners and audits exact replay',async()=>{
    const newcomer=nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(177)));
    const body={owner_npubs:[newcomer,owner,other],idempotency_key:'admin-initialize-all-1'};
    const path='/api/v4/admin/hosting-accounts/ensure';
    expect((await call(path,undefined,body)).status).toBe(401);
    expect((await call(path,keys[1],body)).status).toBe(403);
    const before=await db`SELECT paid_units,promo_units,promo_expires_at FROM hosting_accounts WHERE id=${account}`;
    const ledgerBefore=(await db`SELECT count(*)::int AS n FROM hosting_ledger`)[0]!.n;
    const linksBefore=(await db`SELECT count(*)::int AS n FROM hosting_workspace_accounts`)[0]!.n;
    const runs=await Promise.all(Array.from({length:4},()=>call(path,keys[0],body)));
    expect(runs.every(r=>r.status===200)).toBe(true);expect(runs.filter(r=>!r.body.replayed)).toHaveLength(1);
    expect(runs[0]!.body.accounts.find((a:any)=>a.owner_npub===newcomer)).toMatchObject({currency:'USD',balance_units:'0'});
    expect(runs[0]!.body.accounts.find((a:any)=>a.owner_npub===owner)).toMatchObject({account_id:account,balance_units:usd(26)});
    expect([...(await db`SELECT paid_units,promo_units,promo_expires_at FROM hosting_accounts WHERE id=${account}`)]).toEqual([...before]);
    expect((await db`SELECT count(*)::int AS n FROM hosting_ledger`)[0]!.n).toBe(ledgerBefore);
    expect((await db`SELECT count(*)::int AS n FROM hosting_workspace_accounts`)[0]!.n).toBe(linksBefore);
    expect((await call(path,keys[0],{...body,owner_npubs:[owner]})).status).toBe(409);
    expect((await call(path,keys[0],{...body,idempotency_key:'too-many-owners',owner_npubs:Array(51).fill(newcomer)})).status).toBe(400);
    expect((await call(path,keys[0],{...body,idempotency_key:'invalid-owner-key',owner_npubs:['npub1invalid']})).status).toBe(400);
    expect((await db`SELECT count(*)::int AS n FROM hosting_account_initializations`)[0]!.n).toBe(1);
    await expect(db`DELETE FROM hosting_account_initializations`).rejects.toThrow('append-only');
    expect(buildOpenApiDocument('http://localhost').paths).toHaveProperty(path);
  });
});
