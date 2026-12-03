// Harness 35 writer fixture (DRAFT): reserved-group lookup and effective-permission oracle (Bun.spawn spied: the real
// towerQuery runs against fake `docker inspect` / `psql`; no Docker), the normal Groups UI add (real headless Chrome on a
// fixture modelled on web aac4f00 and the driver's live selectors; no network) and the run.ts placement. Each Playwright
// action takes ~1 s on this host, so the UI tests get generous budgets (they ran ~10 s alone, >30 s under full-suite load).
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { UI, checkSelectors } from './workflow/contract';
import { addMemberToReservedGroup, effectiveWriterPermissions, onlyChannelId, reservedGroupId, writerProblems } from './workflow/writers';
import type { Profile } from './workflow/browser';

const WS = '4a626d19-1111-4111-8111-111111111111';
const GID = '9a9a9a9a-2222-4222-8222-222222222222';
const CHAN = 'fb168c57-3333-4333-8333-333333333333';
const NPUB = 'npub1pt263wa' + 'q'.repeat(51);
const OTHER = 'npub1other00' + 'p'.repeat(51);
const PG = 'pgcontainerid0001';
const run = { config: { runId: 'enc12i', names: { postgres: 'enc-iso-enc12i-pg', database: 'tower' } }, state: { containers: { 'enc-iso-enc12i-pg': PG } } } as never;

type Call = { cmd: string[]; stdin: string };
let calls: Call[] = [];
let spy: ReturnType<typeof spyOn> | null = null;
const mockSpawn = (psqlOutputs: string[]) => {
  calls = [];
  const outputs = [...psqlOutputs];
  spy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[]) => {
    const isInspect = cmd[1] === 'inspect';
    let stdin = '';
    const call = { cmd, stdin: '' };
    calls.push(call);
    return {
      stdin: { write: (s: string) => { stdin += s; call.stdin = stdin; }, end: async () => {} },
      stdout: new Response(isInspect ? `${PG}\t/enc-iso-enc12i-pg\tenc12i\n` : (outputs.shift() ?? '')).body,
      stderr: new Response('').body, exited: Promise.resolve(0), kill: () => {},
    };
  }) as never);
};
afterEach(() => { spy?.mockRestore(); spy = null; });
const psqlCalls = () => calls.filter((c) => c.cmd.includes('psql'));
const vArgs = (cmd: string[]) => cmd.flatMap((v, i) => (cmd[i - 1] === '-v' ? [v] : []));

describe('writer oracle (read-only SQL)', () => {
  test('reservedGroupId binds ws+name, requires kind system and exactly one row', async () => {
    mockSpawn([`${GID}\n`]);
    expect(await reservedGroupId(run, WS, 'Agents')).toBe(GID);
    const [q] = psqlCalls();
    expect(vArgs(q!.cmd)).toEqual(['ON_ERROR_STOP=1', `ws=${WS}`, 'name=Agents']);
    expect(q!.stdin.startsWith('BEGIN TRANSACTION READ ONLY;')).toBe(true);
    expect(q!.stdin).toContain("kind = 'system'");
    spy!.mockRestore();
    for (const out of ['', `${GID}\n${GID}\n`, 'not-a-uuid\n']) {
      mockSpawn([out]);
      await expect(reservedGroupId(run, WS, 'People')).rejects.toThrow('reserved group People');
      spy!.mockRestore(); spy = null;
    }
  });

  test('onlyChannelId counts regular channels only and refuses unless exactly one', async () => {
    mockSpawn([`${CHAN}\n`]);
    expect(await onlyChannelId(run, WS)).toBe(CHAN);
    expect(psqlCalls()[0]!.stdin).toContain("kind = 'channel'");
    spy!.mockRestore();
    mockSpawn([`${CHAN}\n${GID}\n`]);
    await expect(onlyChannelId(run, WS)).rejects.toThrow('exactly one regular channel');
  });

  test('effectiveWriterPermissions: effective groups via memberships + edges; one unrevoked-grant count per permission', async () => {
    mockSpawn(['Agents\nWorkspace\n', '2\n', '0\n']);
    const result = await effectiveWriterPermissions(run, { workspaceId: WS, npub: NPUB, channelId: CHAN, permissions: ['channel.write', 'doc.write'] });
    expect(result).toEqual({ groups: ['Agents', 'Workspace'], effective: { 'channel.write': true, 'doc.write': false } });
    const qs = psqlCalls();
    expect(qs).toHaveLength(3);
    for (const q of qs) {
      expect(q.stdin.startsWith('BEGIN TRANSACTION READ ONLY;')).toBe(true);
      expect(q.stdin).toContain('WITH RECURSIVE eff(gid)');
      expect(q.stdin).toContain('flightdeck_pg_group_edges');
    }
    expect(vArgs(qs[1]!.cmd)).toEqual(['ON_ERROR_STOP=1', `ws=${WS}`, `npub=${NPUB}`, 'perm=channel.write', `chan=${CHAN}`]);
    expect(qs[1]!.stdin).toContain('g.revoked_at IS NULL');
    expect(qs[1]!.stdin).toContain("g.resource_channel_id = :'chan'::uuid");
    expect(qs[1]!.stdin).toContain('SELECT scope_id FROM flightdeck_pg_channels');
  });

  test('a partial npub is refused before any process', async () => {
    mockSpawn([]);
    await expect(effectiveWriterPermissions(run, { workspaceId: WS, npub: 'npub1pt263wa', channelId: CHAN, permissions: ['channel.write'] })).rejects.toThrow('full npub');
    expect(calls).toHaveLength(0);
  });

  test('writerProblems needs the group and every permission', () => {
    expect(writerProblems('bot', { groups: ['Agents', 'Workspace'], effective: { 'channel.write': true } }, 'Agents')).toEqual([]);
    expect(writerProblems('bot', { groups: ['Workspace'], effective: { 'channel.write': false } }, 'Agents')).toEqual(['bot is not an effective member of Agents', 'bot lacks effective channel.write']);
  });
});

// ---------- normal Groups UI add on a fixture ----------
type Mode = 'ok' | 'refuse' | 'status403' | 'dupCard' | 'wrongRow';
const ORIGIN = 'http://fixture.test';
const PATH = `/api/v4/flightdeck-pg/workspaces/${WS}/groups/${GID}/members`;
const fixture = (mode: Mode) => `<!doctype html><body>
  <button type="button" role="tab" id="access-tab-groups">Groups</button>
  <ul class="access-group-list">
    ${[...(mode === 'dupCard' ? [GID, GID] : [GID])].map((gid) => `<li class="access-card access-group-card">
      <div class="access-group-title"><h4>Agents</h4><span class="access-muted">0 members</span></div>
      <div class="access-group-add">
        <div class="access-inline-row">
          <select class="new-group-input" id="access-group-member-${gid}"><option value="">Add member…</option><option value="${OTHER}">Someone</option><option value="${NPUB}">Unknown person</option></select>
          <button type="button" class="btn-secondary" data-add disabled>Add</button>${mode === 'wrongRow' ? '<button type="button" class="btn-secondary">Add</button>' : ''}
        </div>
        <div class="access-inline-row"><select class="new-group-input" id="access-group-child-${gid}"><option value="">Nest a group…</option></select><button type="button" class="btn-secondary">Nest</button></div>
      </div></li>`).join('')}
  </ul>
  <p id="error" role="alert"></p>
  <script>
    window.log = [];
    const mode = ${JSON.stringify(mode)};
    for (const sel of document.querySelectorAll('select[id^="access-group-member-"]')) {
      const add = sel.parentElement.querySelector('[data-add]');
      sel.onchange = () => { add.disabled = !sel.value; };
      add.onclick = async () => {
        log.push('add:' + sel.value);
        if (mode === 'refuse') { document.getElementById('error').textContent = 'This action is not available in encrypted workspaces yet. Your draft has been kept.'; return; }
        const res = await fetch(${JSON.stringify(PATH)}, { method: 'POST', body: JSON.stringify({ member_npub: sel.value }) });
        if (res.ok) sel.querySelector('option[value="' + sel.value + '"]').remove();
      };
    }
  </script></body>`;

const withProfile = async (mode: Mode, body: (owner: Profile, log: () => Promise<string[]>, posts: string[]) => Promise<void>) => {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const posts: string[] = [];
    await context.route(`${ORIGIN}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === PATH && route.request().method() === 'POST') {
        posts.push(route.request().postData() ?? '');
        return route.fulfill({ status: mode === 'status403' ? 403 : 201, contentType: 'application/json', body: '{}' });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: fixture(mode) });
    });
    const responses: Profile['responses'] = [];
    page.on('response', (r) => responses.push({ at: new Date().toISOString(), method: r.request().method(), url: r.url(), status: r.status() }));
    await page.goto(`${ORIGIN}/`);
    await body({ page, responses } as unknown as Profile, () => page.evaluate(() => (window as unknown as { log: string[] }).log), posts);
  } finally {
    await browser.close();
  }
};
const input = { workspaceId: WS, groupId: GID, groupName: 'Agents' as const, memberNpub: NPUB };

describe('addMemberToReservedGroup (normal Groups UI)', () => {
  test('adds exactly the given npub in the exact group row and requires the 2xx POST plus the option leaving', async () => {
    await withProfile('ok', async (owner, log, posts) => {
      expect(await addMemberToReservedGroup(owner, input)).toEqual({ status: 201 });
      expect(await log()).toEqual([`add:${NPUB}`]);
      expect(posts).toEqual([JSON.stringify({ member_npub: NPUB })]);
    });
  }, 90_000);

  test('the web E1 gate refusal (no POST) fails fast with the product-gap reason', async () => {
    await withProfile('refuse', async (owner, log, posts) => {
      await expect(addMemberToReservedGroup(owner, input)).rejects.toThrow('refused client-side by the web E1 request gate');
      expect(await log()).toEqual([`add:${NPUB}`]);
      expect(posts).toEqual([]);
    });
  }, 90_000);

  test('a non-2xx Tower answer fails with its status', async () => {
    await withProfile('status403', async (owner) => {
      await expect(addMemberToReservedGroup(owner, input)).rejects.toThrow('POST members returned 403');
    });
  }, 90_000);

  test('an ambiguous card or a second Add in the member row aborts before any click', async () => {
    for (const mode of ['dupCard', 'wrongRow'] as const) {
      await withProfile(mode, async (owner, log, posts) => {
        await expect(addMemberToReservedGroup(owner, input)).rejects.toThrow(mode === 'dupCard' ? 'not unique; no click' : 'Add is not unique');
        expect(await log()).toEqual([]);
        expect(posts).toEqual([]);
      });
    }
  }, 180_000);

  test('bad inputs are refused before touching the page', async () => {
    await expect(addMemberToReservedGroup({} as Profile, { ...input, memberNpub: 'npub1pt263wa' })).rejects.toThrow('bad inputs');
  });
});

// ---------- selectors against the isolated web markup and run.ts placement ----------
// Optional local check against the isolated web checkout (ENC_ISO_WEB_SOURCE = its root); skipped when unset (e.g. CI).
const WEB_INDEX = process.env.ENC_ISO_WEB_SOURCE ? join(process.env.ENC_ISO_WEB_SOURCE, 'index.html') : '';
const RUN_SOURCE = readFileSync(join(import.meta.dir, 'workflow', 'run.ts'), 'utf8');

describe('writer fixture contract', () => {
  test.skipIf(!WEB_INDEX || !existsSync(WEB_INDEX))('the four Groups selectors are present (and unique) in the isolated web index.html', () => {
    const { present } = checkSelectors(readFileSync(WEB_INDEX, 'utf8'));
    for (const key of ['groupsTab', 'groupCard', 'groupMemberSelect', 'groupMemberAdd'] as const) expect(present).toContain(key);
    expect(UI.groupMemberSelect.selector).toBe('select[id^="access-group-member-"]');
  });

  test('placement: B and C become People writers before any key step, C never gets a key grant, the bot joins Agents after its grant is installed', () => {
    const at = (s: string) => { const i = RUN_SOURCE.indexOf(s); expect(i).toBeGreaterThan(-1); return i; };
    const m13 = at("session.step('M1.3'"), m14 = at("session.step('M1.4'"), m16 = at("session.step('M1.6'"), m17 = at("session.step('M1.7'");
    const bGrant = at("grantM1Writer(A, 'B', B.npub, 'People', ['channel.write', 'task.update', 'doc.write'])");
    expect(bGrant > m13 && bGrant < at('await expectNewThreadComposerLocked(B);') && bGrant < m14).toBe(true);
    const cGrant = at("grantM1Writer(A, 'C', C.npub, 'People', ['channel.write'])");
    const cLocked = RUN_SOURCE.indexOf('await expectNewThreadComposerLocked(C);');
    expect(cGrant > m16 && cGrant < cLocked && cLocked < m17).toBe(true);
    expect(RUN_SOURCE.slice(m16, m17)).not.toContain('confirmAccess');
    expect(RUN_SOURCE).not.toContain('C.npub}"]');
    const installed = at("'the bot to self-install its grant'");
    const botGrant = at("grantWriter(ref(), A, { workspaceId, label: 'bot', npub: bot, group: 'Agents', permissions: ['channel.write'], evidence })");
    expect(botGrant > installed && botGrant < at("session.step('M2.2'")).toBe(true);
    // Exactly three writer grants (B, C in M1; the bot in M2): no B or C writer in milestone 2.
    expect((RUN_SOURCE.match(/grantM1Writer\(A, /g) ?? []).length).toBe(2);
    expect((RUN_SOURCE.match(/grantWriter\(ref\(\), /g) ?? []).length).toBe(1);
  });

  test('grantWriter refuses permissions held BEFORE the UI add (no hidden widening) and requires every one afterwards, in that order', () => {
    const start = RUN_SOURCE.indexOf('async function grantWriter(');
    expect(start).toBeGreaterThan(-1);
    const body = RUN_SOURCE.slice(start, RUN_SOURCE.indexOf('\n}\n', start));
    const order = [
      'const before = await effectiveWriterPermissions(run, query);',
      'const preexisting = Object.entries(before.effective).filter(([, ok]) => ok).map(([p]) => p);',
      'if (preexisting.length) throw new Error(',
      'await addMemberToReservedGroup(owner,',
      'const after = await effectiveWriterPermissions(run, query);',
      'const problems = writerProblems(input.label, after, input.group);',
      "if (problems.length) throw new Error(problems.join('; '));",
    ].map((needle) => { const i = body.indexOf(needle); expect(i).toBeGreaterThan(-1); return i; });
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });
});
