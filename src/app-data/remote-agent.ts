import { nip19 } from 'nostr-tools';
import contract from '../../docs/contract/agent_remote_events.json';
import { resolveDesignation } from './agent-designation';
import type { Db } from './connections';
import { digest, fail, type Table } from './manifest';
import type { Context } from './service';

const transitions: Record<string, string[]> = {
  start: ['propose'],
  propose: ['approve', 'reject', 'request_changes'],
  request_changes: ['propose'],
  approve: ['claim', 'revoke'],
  claim: ['provisioned', 'failed'],
};

function npub(value: string) {
  try { return nip19.decode(value).type === 'npub'; } catch { return false; }
}

function validateSpec(spec: any) {
  if (!spec || !spec.name.trim() || !spec.instructions.trim() || !spec.model_id.trim() ||
      !spec.folders.some((f:any) => f.path === spec.working_folder) ||
      spec.folders.some((f:any) => f.path.includes('\0') || !f.path.startsWith('/') || f.path.split('/').slice(1).some((s:string) => !s || s === '.' || s === '..')) ||
      new Set(spec.folders.map((f:any) => f.path)).size !== spec.folders.length ||
      !spec.instructors.every(npub)) fail('invalid_agent_spec', 422);
}

// The namespace transaction lock covers head, offer and insert. The unique
// predecessor constraint also excludes two children of the same event.
export async function checkRemoteEvent(sql: Db, ctx: Context, table: Table, actor: string,
  data: any, events: string, machines: string) {
  if (digest(table) !== digest(contract) || ctx.device) fail('unavailable', 404);
  const { owner_id, agent_id, action, previous_id, revision_no, reason, spec } = data;
  const [owner] = await sql`SELECT a.id FROM flightdeck_pg_workspaces w
    JOIN flightdeck_pg_actors a ON a.npub=w.workspace_owner_npub
    WHERE w.id=${ctx.workspace} AND w.app_npub=${ctx.app}`;
  const proposing = action === 'propose';
  if (!owner || owner.id !== owner_id || proposing === (actor === owner_id)) fail('unavailable', 404);
  if (!agent_id || typeof reason !== 'string' || !action || (!proposing && spec !== null) ||
      (['failed','request_changes'].includes(action) && !reason.trim()) ||
      (action === 'provisioned' && !npub(reason))) fail('invalid_agent_event',422);
  if (proposing) validateSpec(spec);

  const keys = [ctx.workspace, owner_id, agent_id];
  const heads = await sql.unsafe(`SELECT e.* FROM ${events} e
    WHERE e.workspace_id=$1 AND e.owner_id=$2 AND e.agent_id=$3
    AND NOT EXISTS (SELECT 1 FROM ${events} n WHERE n.workspace_id=e.workspace_id
      AND n.agent_id=e.agent_id AND n.owner_id=e.owner_id AND n.previous_id=e.id::text) LIMIT 2`, keys);
  const head = heads[0];
  if (heads.length > 1 || previous_id !== (head?.id ?? '') ||
      revision_no !== (head?.revision_no ?? 0) + Number(proposing) ||
      !transitions[head?.action ?? 'start']?.includes(action)) fail('stale_agent_event',409);
  if (!['propose','approve','claim'].includes(action)) return;

  let proposal = head;
  if (action === 'claim') {
    [proposal] = await sql.unsafe(`SELECT * FROM ${events} WHERE workspace_id=$1 AND owner_id=$2
      AND agent_id=$3 AND id::text=$4 AND action='propose'`, [...keys, head.previous_id]);
  }
  if (!proposing) {
    const [author] = await sql`SELECT npub FROM flightdeck_pg_actors WHERE id=${proposal.created_by_actor_id}`;
    if (!author || (await resolveDesignation(sql,{...ctx,actor:author.npub}))?.owner !== owner_id)
      fail('unavailable',404);
  }
  const binding = (proposing ? spec : proposal.spec).machine_binding_id;
  const offers = await sql.unsafe(`SELECT payload FROM ${machines} WHERE workspace_id=$1
    AND owner_id=$2 AND created_by_actor_id=$2 AND binding_id::text=$3 AND deleted_at IS NULL LIMIT 2`,
    [ctx.workspace,owner_id,binding]);
  const offer = offers[0]?.payload;
  if (offers.length !== 1 || offer?.schema !== 'ambulando.agent-machine.v1' ||
      offer.binding_id !== binding || offer.offered !== true) fail('unavailable',404);
}
