// Harness 35 (DRAFT, not frozen): explicit writer-permission fixture for synthetic test identities.
//
// Owner A adds an EXISTING workspace member to a reserved system group (People or Agents, which hold
// channel Contribute) through the normal Groups & Members UI, then a read-only oracle proves the effective
// permission. Product defaults are unchanged: members still join the View-only Workspace group, and this
// fixture never confirms or delivers an E1 key grant, so a member granted here stays crypto-locked.
//
// Live UI evidence (driver 3d1d6706, web aac4f00, enc12-m1-recovery/agents-enroll/RESULT.md): the selectors
// below are proven. In an ENCRYPTED workspace the web E1 request gate currently refuses the Add client-side
// (POST /groups/:id/members is not a structural route), so this fixture fails fast with that exact reason
// until a reviewed web gate route lands.
import { towerQuery, type RunRef } from './ap';
import { UI } from './contract';
import { $, openManageWorkspace, waitUntil } from './ui';
import type { Profile } from './browser';

export type ReservedWriterGroup = 'People' | 'Agents';
export type WriterPermission = 'channel.write' | 'task.create' | 'task.update' | 'doc.write';

const NPUB = /^npub1[02-9ac-hj-np-z]{58}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const E1_GATE_REFUSAL = /not available in encrypted workspaces yet/i;

/** The reserved system group's id in this workspace (exactly one row, never matched by a card label). */
export async function reservedGroupId(run: RunRef, workspaceId: string, name: ReservedWriterGroup): Promise<string> {
  const rows = await towerQuery(run, `SELECT id FROM flightdeck_pg_groups WHERE workspace_id = :'ws'::uuid AND name = :'name' AND kind = 'system'`, { ws: workspaceId, name });
  if (rows.length !== 1 || !UUID.test(rows[0]![0] ?? '')) throw new Error(`reserved group ${name}: expected exactly one system group, found ${rows.length}`);
  return rows[0]![0]!;
}

/** The only regular channel of a fresh synthetic workspace (DM/system channels excluded; refuses unless exactly one). */
export async function onlyChannelId(run: RunRef, workspaceId: string): Promise<string> {
  const rows = await towerQuery(run, `SELECT id FROM flightdeck_pg_channels WHERE workspace_id = :'ws'::uuid AND kind = 'channel' AND archived_at IS NULL`, { ws: workspaceId });
  if (rows.length !== 1 || !UUID.test(rows[0]![0] ?? '')) throw new Error(`expected exactly one regular channel in the synthetic workspace, found ${rows.length}`);
  return rows[0]![0]!;
}

// Effective groups = direct memberships plus group_edges ancestors; a grant counts when unrevoked, held by the
// actor or an effective group, and workspace-wide or on the exact channel or its scope (driver state.ts shape).
const EFFECTIVE = `WITH RECURSIVE eff(gid) AS (
  SELECT group_id FROM flightdeck_pg_group_memberships WHERE workspace_id = :'ws'::uuid AND actor_id = (SELECT id FROM flightdeck_pg_actors WHERE npub = :'npub')
  UNION SELECT e.parent_group_id FROM flightdeck_pg_group_edges e JOIN eff ON e.child_group_id = eff.gid WHERE e.workspace_id = :'ws'::uuid)`;

/** Read-only: effective group names and whether each permission is effective on the channel. */
export async function effectiveWriterPermissions(run: RunRef, input: { workspaceId: string; npub: string; channelId: string; permissions: readonly WriterPermission[] }) {
  if (!NPUB.test(input.npub)) throw new Error('effectiveWriterPermissions needs a full npub');
  const binds = { ws: input.workspaceId, npub: input.npub };
  const groups = (await towerQuery(run, `${EFFECTIVE} SELECT g.name FROM eff JOIN flightdeck_pg_groups g ON g.id = eff.gid ORDER BY 1`, binds)).map((r) => r[0]!);
  const effective: Record<string, boolean> = {};
  for (const permission of input.permissions) {
    const [row] = await towerQuery(run, `${EFFECTIVE} SELECT count(*) FROM flightdeck_pg_permission_grants g
      WHERE g.workspace_id = :'ws'::uuid AND g.revoked_at IS NULL AND g.permission = :'perm'
        AND ((g.principal_type = 'actor' AND g.principal_actor_id = (SELECT id FROM flightdeck_pg_actors WHERE npub = :'npub'))
          OR (g.principal_type = 'group' AND g.principal_group_id IN (SELECT gid FROM eff)))
        AND ((g.resource_channel_id IS NULL AND g.resource_scope_id IS NULL)
          OR g.resource_channel_id = :'chan'::uuid
          OR g.resource_scope_id = (SELECT scope_id FROM flightdeck_pg_channels WHERE id = :'chan'::uuid))`, { ...binds, perm: permission, chan: input.channelId });
    effective[permission] = Number(row?.[0] ?? 0) > 0;
  }
  return { groups, effective };
}

/** Problems if any permission is not effective (empty = the writer fixture holds). */
export function writerProblems(name: string, result: { groups: string[]; effective: Record<string, boolean> }, group: ReservedWriterGroup): string[] {
  const problems = result.groups.includes(group) ? [] : [`${name} is not an effective member of ${group}`];
  for (const [permission, ok] of Object.entries(result.effective)) if (!ok) problems.push(`${name} lacks effective ${permission}`);
  return problems;
}

/**
 * Normal UI: Manage Workspace -> Groups & Members -> Groups -> the reserved group's card -> select the exact
 * member npub -> Add. Guards run before the click; success needs a 2xx POST for exactly this group and the
 * member's option leaving the candidates. No retry, force, store access or API call.
 */
export async function addMemberToReservedGroup(owner: Profile, input: { workspaceId: string; groupId: string; groupName: ReservedWriterGroup; memberNpub: string }) {
  if (!NPUB.test(input.memberNpub) || !UUID.test(input.groupId) || !UUID.test(input.workspaceId)) throw new Error('addMemberToReservedGroup: bad inputs');
  const page = owner.page;
  if (!(await $(owner, 'groupsTab').isVisible())) {
    if (!(await $(owner, 'groupsMembersTab').first().isVisible())) await openManageWorkspace(owner);
    await page.locator(`${UI.groupsMembersTab.selector}:visible`).first().click();
  }
  await $(owner, 'groupsTab').click();
  const card = page.locator(UI.groupCard.selector).filter({ has: page.locator('h4', { hasText: new RegExp(`^${input.groupName}$`) }) });
  await card.first().waitFor({ state: 'visible', timeout: 30_000 });
  const select = card.locator(`select#access-group-member-${input.groupId}`);
  const option = select.locator(`option[value="${input.memberNpub}"]`);
  if ((await card.count()) !== 1 || (await select.count()) !== 1) throw new Error(`${input.groupName}: card or member select is not unique; no click`);
  // The roster refresh after an invite is asynchronous: wait for the exact member option, never pick another.
  await waitUntil(async () => (await option.count()) > 0, 30_000, `${input.groupName} offers the exact member npub`);
  if ((await option.count()) !== 1) throw new Error(`${input.groupName}: the member option is not unique; no click`);
  await select.selectOption(input.memberNpub);
  // `has` is evaluated relative to each row, so it takes the unscoped select (the card scope is already applied).
  const add = card.locator('.access-group-add .access-inline-row').filter({ has: page.locator(`select#access-group-member-${input.groupId}`) }).locator(UI.groupMemberAdd.selector);
  if ((await add.count()) !== 1) throw new Error(`${input.groupName}: Add is not unique in the member row; no click`);
  await waitUntil(() => add.isEnabled(), 10_000, `${input.groupName} Add enabled for the selected member`);
  const path = `/api/v4/flightdeck-pg/workspaces/${input.workspaceId}/groups/${input.groupId}/members`;
  const clickedAt = new Date().toISOString();
  await add.click();
  const refused = page.getByText(E1_GATE_REFUSAL).filter({ visible: true });
  const posted = () => owner.responses.find((r) => r.at >= clickedAt && r.method === 'POST' && new URL(r.url).pathname === path);
  await waitUntil(async () => Boolean(posted()) || (await refused.count()) > 0, 60_000, `${input.groupName} add answered by Tower or refused by the web E1 gate`);
  if (!posted() && (await refused.count()) > 0) throw new Error(`${input.groupName} add refused client-side by the web E1 request gate (no POST left the browser): product gap, needs a reviewed gate route`);
  const status = posted()!.status;
  if (status < 200 || status >= 300) throw new Error(`${input.groupName} add: POST members returned ${status}`);
  await waitUntil(async () => (await option.count()) === 0, 30_000, `${input.groupName} no longer offers the added member`);
  return { status };
}
