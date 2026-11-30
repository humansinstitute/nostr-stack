import { getDb } from '../db';
import { createHash } from 'node:crypto';
import { nip19 } from 'nostr-tools';
import { ensureOwnerAccount } from './onboarding';
import { config } from '../config';
import { HostingError, unitsUsd } from './hosting-billing';
import { accountStorageSummary } from './hosting-storage';

type Db = ReturnType<typeof getDb>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Platform-admin route only. Exact owner identities; zero accounts, no promotion/workspace/membership/grant.
 * Receipt is the immutable audit, not a financial credit. Existing balances are retained unchanged. */
export async function initializeOwnerAccounts(actorNpub: string, body: any, db: Db=getDb()) {
  if(!config.adminNpub || actorNpub!==config.adminNpub)throw new HostingError(403,'platform_admin_required');
  if(!body || Object.keys(body).sort().join(',')!=='idempotency_key,owner_npubs' || !Array.isArray(body.owner_npubs) || body.owner_npubs.length<1 || body.owner_npubs.length>50
    || typeof body.idempotency_key!=='string' || !/^[A-Za-z0-9_-]{8,100}$/.test(body.idempotency_key))throw new HostingError(400,'invalid_account_initialization');
  for(const n of body.owner_npubs){
    try{
      if(typeof n!=='string' || n.length!==63)throw new Error();
      const decoded=nip19.decode(n);
      if(decoded.type!=='npub' || nip19.npubEncode(decoded.data)!==n)throw new Error();
    }
    catch{throw new HostingError(400,'invalid_account_owner');}
  }
  const owners=[...new Set<string>(body.owner_npubs)].sort(), digest=createHash('sha256').update(JSON.stringify(owners)).digest('hex');
  return db.begin(async tx=>{
    const sql=tx as unknown as Db;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`account-initialization:${actorNpub}:${body.idempotency_key}`},0))`;
    const [prior]=await sql`SELECT request_sha256,result FROM hosting_account_initializations WHERE actor_npub=${actorNpub} AND idempotency_key=${body.idempotency_key}`;
    if(prior){if(prior.request_sha256!==digest)throw new HostingError(409,'idempotency_conflict');return {...prior.result,replayed:true};}
    const accounts=[];
    for(const ownerNpub of owners){
      const {owner,account}=await ensureOwnerAccount(ownerNpub,sql);
      if(owner.kind!=='human')throw new HostingError(400,'invalid_account_owner');
      const now=new Date(),promo=new Date(account.promo_expires_at)>now?BigInt(account.promo_units):0n,balance=BigInt(account.paid_units)+promo;
      accounts.push({owner_npub:ownerNpub,account_id:account.id as string,currency:'USD' as const,balance_units:balance.toString(),balance_usd:unitsUsd(balance)});
    }
    const result={version:1 as const,accounts};
    await sql`INSERT INTO hosting_account_initializations(actor_npub,idempotency_key,request_sha256,result) VALUES(${actorNpub},${body.idempotency_key},${digest},${sql.json(result)})`;
    return {...result,replayed:false};
  });
}

/** Self lookup never opens an account, creates membership or confers workspace authority. */
export async function ownerFinancialAccount(ownerNpub: string, db: Db = getDb()) {
  const [a] = await db`SELECT a.id FROM hosting_accounts a JOIN flightdeck_pg_actors o ON o.id=a.owner_actor_id WHERE o.npub=${ownerNpub}`;
  if (!a) throw new HostingError(404, 'account_not_found');
  return a.id as string;
}

/** Named-column financial projection. One read-only snapshot, with no promo-expiry or lifecycle writes. */
export async function accountFinancialSummary(accountId: string, db: Db = getDb(), now = new Date()) {
  if (!UUID.test(accountId)) throw new HostingError(404, 'account_not_found');
  return db.begin(async tx => {
    const sql = tx as unknown as Db;
    await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const [a] = await sql`SELECT a.paid_units,a.promo_units,a.promo_expires_at,o.npub FROM hosting_accounts a JOIN flightdeck_pg_actors o ON o.id=a.owner_actor_id WHERE a.id=${accountId}`;
    if (!a) throw new HostingError(404, 'account_not_found');
    const promo = new Date(a.promo_expires_at) > now ? BigInt(a.promo_units) : 0n;
    const balance = BigInt(a.paid_units) + promo;
    return { version: 1 as const, account_id: accountId, owner_npub: a.npub as string, currency: 'USD' as const,
      as_of: now.toISOString(), balance_units: balance.toString(), balance_usd: unitsUsd(balance),
      storage: await accountStorageSummary(sql, accountId, now) };
  });
}

export function financialLedgerPage(query: { limit?: string; after?: string }) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (query.limit !== undefined && !/^\d{1,3}$/.test(query.limit) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new HostingError(400, 'invalid_limit');
  // A cursor is the last immutable entry's UUID. Its timestamp is resolved only inside this account.
  if (query.after !== undefined && !UUID.test(query.after)) throw new HostingError(400, 'invalid_cursor');
  return { limit, after: query.after ?? null };
}

/** Shared-account events only. Never returns provider metadata, invoices, replay keys or workspace-wallet balances. */
export async function accountFinancialLedger(accountId: string, page: { limit: number; after: string | null }, db: Db = getDb()) {
  if (!UUID.test(accountId)) throw new HostingError(404, 'account_not_found');
  const [account] = await db`SELECT id FROM hosting_accounts WHERE id=${accountId}`;
  if (!account) throw new HostingError(404, 'account_not_found');
  const [cursor] = page.after ? await db`SELECT created_at,id FROM hosting_ledger WHERE account_id=${accountId} AND balance_scope='account' AND id=${page.after}` : [];
  if (page.after && !cursor) throw new HostingError(400, 'invalid_cursor');
  const rows = cursor
    ? await db`SELECT id,workspace_id,kind,amount_units,paid_after_units,promo_after_units,reason,actor_npub,created_at FROM hosting_ledger
        WHERE account_id=${accountId} AND balance_scope='account' AND (created_at,id)<(SELECT created_at,id FROM hosting_ledger WHERE account_id=${accountId} AND id=${page.after}::uuid) ORDER BY created_at DESC,id DESC LIMIT ${page.limit + 1}`
    : await db`SELECT id,workspace_id,kind,amount_units,paid_after_units,promo_after_units,reason,actor_npub,created_at FROM hosting_ledger
        WHERE account_id=${accountId} AND balance_scope='account' ORDER BY created_at DESC,id DESC LIMIT ${page.limit + 1}`;
  const hasMore = rows.length > page.limit;
  const entries = rows.slice(0, page.limit).map(r => ({ id: r.id as string, workspace_id: r.workspace_id as string | null,
    kind: r.kind as string, amount_units: r.amount_units as string, amount_usd: unitsUsd(r.amount_units),
    paid_after_units: r.paid_after_units as string, promo_after_units: r.promo_after_units as string,
    reason: r.reason as string, actor_npub: r.actor_npub as string | null, created_at: new Date(r.created_at).toISOString() }));
  return { version: 1 as const, account_id: accountId, currency: 'USD' as const, entries,
    next_cursor: hasMore ? entries[entries.length - 1]!.id : null, has_more: hasMore };
}
