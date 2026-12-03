// Task detail lifecycle (web 2803): leaving Tasks hides the detail but KEEPS the task selection (clearInactiveSectionData);
// on the next Tasks visit the board renders, then the selected-task live query re-opens that detail (applySelectedTask) and
// the board (x-if !showTaskDetail) is removed. Only the detail's Back (returnFromTaskDetail -> closeTaskDetail) clears the
// selection. The fixture models exactly that; real headless Chrome; no network.
import { describe, expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';
import { editTaskDescription, expandCollapsedTaskLanes, expectTaskBody, goDocs, goTasks, leaveTaskDetail } from './workflow/ui';

const A = 'npub1authoraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TASK = '5b958108-0000-4000-8000-000000000001';
const TITLE = 'enciso tasktitle 5b958108a00cc789583fcec4';
const BODY = 'enciso taskbody 426883d0f72ae4c63587a8d3';

type Fixture = { section?: 'tasks' | 'docs' | 'deck'; selected?: string | null; detailOpen?: boolean; backWorks?: boolean; backTo?: 'tasks' | 'deck'; restoreMs?: number; unstableMs?: number };
const fixture = (o: Fixture = {}) => `<!doctype html><body>
  <style>.hidden { display: none } .veil { position: fixed; inset: 0; z-index: 5 }</style>
  <nav><button type="button" class="sol-nav-button" aria-label="Deck">Deck</button><button type="button" class="sol-nav-button" aria-label="Tasks">Tasks</button><button type="button" class="sol-nav-button" aria-label="Artefacts">Artefacts</button></nav>
  <main id="main"></main>
  <script>
    window.log = [];
    const o = ${JSON.stringify(o)};
    const state = { section: o.section || 'deck', selected: o.selected ?? null, detail: Boolean(o.detailOpen), body: '${BODY}', laneOpen: false, editing: false };
    const $ = (s) => document.querySelector(s);
    let restoreTimer = null;
    // Read-only task editor model (Alpine store 'chat') for the harness 41 readiness/registration guards.
    window.Alpine = { store: () => ({
      get editingTask() { return state.detail ? { record_id: '${TASK}', description: state.draft ?? state.body } : null; },
      get taskRichDescriptionRecordId() { return state.editing ? '${TASK}' : ''; }, get taskRichDescriptionLoadState() { return state.editing ? 'ready' : 'idle'; },
      taskDescriptionEntryPending: false, get taskDescriptionEditing() { return state.editing; }, isTaskDetailEditing() { return state.editing; },
      get taskDraftDirty() { return state.draft != null; },
    }) };
    const render = () => {
      const m = $('#main'); m.innerHTML = '';
      if (state.section === 'docs') { m.innerHTML = '<button type="button" data-testid="new-doc-button">New document</button>'; return; }
      if (state.section === 'deck') { m.innerHTML = '<p>Deck</p>'; return; }
      if (state.detail) {
        m.innerHTML = '<div class="task-detail-panel"><button type="button" class="task-back-btn" aria-label="Back">Back</button>'
          + '<div class="task-description-section">' + state.body + '</div>'
          + (state.editing ? '<div data-testid="task-description-input"><div class="ProseMirror" contenteditable="true"></div></div>' + (state.draft != null ? '<button type="button" data-testid="task-save">Save</button>' : '')
                           : '<button type="button" data-testid="task-description-edit">Edit description</button>') + '</div>';
        // Back = returnFromTaskDetail: closes the detail (selection cleared) and returns to the detail's ORIGIN route, which
        // may be the Deck rather than the Tasks board (driver probe TASK-RESTORE-PROBE.md).
        $('.task-back-btn').onclick = () => { log.push('back'); if (o.backWorks === false) return; state.selected = null; state.detail = false; state.editing = false; state.draft = null; if (o.backTo === 'deck') state.section = 'deck'; render(); };
        const edit = $('[data-testid=task-description-edit]'); if (edit) edit.onclick = () => { state.editing = true; render(); };
        const pm = $('.ProseMirror'); if (pm) pm.oninput = () => { const had = state.draft != null; state.draft = pm.textContent; if (!had) { const b = document.createElement('button'); b.type = 'button'; b.dataset.testid = 'task-save'; b.textContent = 'Save'; b.onclick = save; pm.parentElement.after(b); } };
        const save = () => { log.push('save'); state.body = state.draft; state.draft = null; state.editing = false; render(); };
        return;
      }
      // Board (only while no detail is shown); Backlog collapsed on every board render.
      m.innerHTML = '<form class="task-create-bar"><input data-new-task-input /></form><div class="kanban-board"><div class="kanban-column ' + (state.laneOpen ? '' : 'kanban-column-collapsed') + '">'
        + '<span class="kanban-column-title">Backlog</span>'
        + (state.laneOpen ? '<div class="task-card" data-record-id="${TASK}" data-e1-state="verified" data-author-npub="${A}">${TITLE}</div>' : '') + '</div></div>';
      $('.kanban-column-title').onclick = () => { log.push('lane'); state.laneOpen = true; render(); };
      const card = $('.task-card'); if (card) card.onclick = () => { log.push('open'); state.selected = '${TASK}'; state.detail = true; render(); };
      // Board still settling: a transparent veil intercepts pointer events (Playwright keeps retrying the click).
      if (o.unstableMs) { const v = document.createElement('div'); v.className = 'veil'; m.appendChild(v); setTimeout(() => v.remove(), o.unstableMs); }
    };
    const nav = (section) => {
      log.push('nav:' + section); clearTimeout(restoreTimer);
      state.section = section; state.laneOpen = false;
      if (section !== 'tasks') state.detail = false; // clearInactiveSectionData: detail hidden, selection KEPT
      render();
      if (section === 'tasks' && state.selected && !state.detail) restoreTimer = setTimeout(() => { log.push('restore'); state.detail = true; render(); }, o.restoreMs ?? 150);
    };
    $('[aria-label=Deck]').onclick = () => nav('deck');
    $('[aria-label=Tasks]').onclick = () => nav('tasks');
    $('[aria-label=Artefacts]').onclick = () => nav('docs');
    render();
  </script></body>`;

async function withPage(html: string, body: (profile: never, page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    await body({ page } as never, page);
  } finally { await browser.close(); }
}
const log = (page: Page) => page.evaluate(() => (window as never as { log: string[] }).log);
const fails = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
const boardRowVisible = (page: Page) => page.locator('.task-card[data-e1-state="verified"]').filter({ visible: true }).count();

describe('task detail exit: read/edit helpers leave through Back, so no detail is restored over the board', () => {
  test('RED shape: a leftover selection re-opens the detail over the board during lane expansion -> named failure, not a silent timeout', async () => {
    await withPage(fixture({ section: 'deck', selected: TASK, unstableMs: 60_000, restoreMs: 600 }), async (profile, page) => {
      const err = await fails(goTasks(profile));
      expect(err).toContain('a task detail re-opened over the board during lane expansion (leftover task selection)');
      expect(await log(page)).toEqual(['nav:tasks', 'restore']);
    });
  }, 60_000);
  test('expectTaskBody proves the body, then leaves via Back; Docs -> Tasks later shows a stable board and the task row', async () => {
    await withPage(fixture({ section: 'deck' }), async (profile, page) => {
      await expectTaskBody(profile, TITLE, BODY, 5_000);
      await goDocs(profile);
      await goTasks(profile);
      expect(await boardRowVisible(page)).toBe(1);
      await page.waitForTimeout(400); // observe: no restore (selection was cleared by Back)
      expect(await log(page)).toEqual(['nav:tasks', 'lane', 'open', 'back', 'nav:docs', 'nav:tasks', 'lane']);
      expect(await boardRowVisible(page)).toBe(1);
    });
  }, 30_000);
  test('editTaskDescription saves, then leaves via Back; a following read helper opens the saved body', async () => {
    await withPage(fixture({ section: 'deck' }), async (profile, page) => {
      await editTaskDescription(profile, TITLE, `${BODY} edited`);
      expect((await log(page)).slice(-2)).toEqual(['save', 'back']);
      await expectTaskBody(profile, TITLE, `${BODY} edited`, 5_000);
      expect((await log(page)).at(-1)).toBe('back');
    });
  }, 30_000);
  test('Back returning to its origin (Deck): the next helper re-navigates to Tasks and finds a stable board (no restore)', async () => {
    await withPage(fixture({ section: 'deck', backTo: 'deck' }), async (profile, page) => {
      await expectTaskBody(profile, TITLE, BODY, 5_000);
      expect(await page.locator('.task-detail-panel').count()).toBe(0);
      await goTasks(profile);
      await page.waitForTimeout(400); // observe: no restore after the re-navigation
      expect(await log(page)).toEqual(['nav:tasks', 'lane', 'open', 'back', 'nav:tasks', 'lane']);
      expect(await boardRowVisible(page)).toBe(1);
    });
  }, 30_000);
  test('a detail already open when goTasks starts is left through Back first (existing behaviour kept)', async () => {
    await withPage(fixture({ section: 'tasks', selected: TASK, detailOpen: true }), async (profile, page) => {
      await goTasks(profile);
      expect(await log(page)).toEqual(['back', 'lane']);
      expect(await boardRowVisible(page)).toBe(1);
    });
  }, 30_000);
  test('a Back that does not close the detail fails (bounded), single click', async () => {
    await withPage(fixture({ section: 'tasks', selected: TASK, detailOpen: true, backWorks: false }), async (profile, page) => {
      expect(await fails(leaveTaskDetail(profile, 1_500))).toContain('task detail stayed open after its Back control');
      expect(await log(page)).toEqual(['back']);
    });
  }, 30_000);
  test('no visible Back control: fails (bounded)', async () => {
    await withPage(fixture({ section: 'deck' }), async (profile) => {
      expect(await fails(leaveTaskDetail(profile, 800))).toContain('no visible Back control');
    });
  }, 30_000);
  test('verification is preserved: a wrong body fails BEFORE any Back (the detail is not left on a failed proof)', async () => {
    await withPage(fixture({ section: 'deck' }), async (profile, page) => {
      expect(await fails(expectTaskBody(profile, TITLE, 'not the body', 1_500))).toBeTruthy();
      expect(await log(page)).toEqual(['nav:tasks', 'lane', 'open']);
    });
  }, 30_000);
  test('collapsed lanes without any restore still expand normally', async () => {
    await withPage(fixture({ section: 'tasks' }), async (profile, page) => {
      await expandCollapsedTaskLanes(profile);
      expect(await log(page)).toEqual(['lane']);
    });
  }, 30_000);
});
