// Harness 41: task description edit waits for the app's editor to be ready FOR THE CHOSEN RECORD before its one fill, then for the app to have
// registered the input before its one Save (M1-29 symptom: empty editable editor, no Save, no PATCH). The fixture uses the state names of web
// ae753af app.js editTaskDescription/mountTaskRichDescriptionEditor (entry pending, taskDescriptionEditing, rich record id, load state, onUpdate ->
// editingTask.description + taskDraftDirty, PG Save only when dirty). Its PRE-MOUNT editable surface that the mount replaces is a SYNTHETIC
// readiness stress model, not proven real web mount behaviour and not the M1-29 cause: the c872 real-mixins audit shows the actual ProseMirror
// appears after the controller mount, and the M1-29 loss is a product late create-ack reset (WEB42, separate). Read-only Alpine store shim. Real Chrome.
import { describe, expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';
import { UI } from './workflow/contract';
import { editTaskDescription } from './workflow/ui';

const A = 'npub1authoraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TASK = '5b958108-0000-4000-8000-000000000001';
const OTHER = '5b958108-0000-4000-8000-000000000002';
const TITLE = 'enciso tasktitle 5b958108a00cc789583fcec4';
const TEXT = 'enciso taskbody 426883d0f72ae4c63587a8d3';

type Fixture = { entryMs?: number; mountMs?: number; opens?: 'chosen' | 'other'; loadFails?: boolean; inputIgnored?: boolean; switchDuringEntry?: boolean };
const fixture = (o: Fixture = {}) => `<!doctype html><body><main id="main"></main>
  <script>
    window.log = [];
    const o = ${JSON.stringify(o)};
    const $ = (s) => document.querySelector(s);
    const c = { editingTask: null, taskRichDescriptionRecordId: '', taskRichDescriptionLoadState: 'idle', taskDescriptionEntryPending: false,
      taskDescriptionEditing: false, detailEditing: false, taskDraftDirty: false, isTaskDetailEditing() { return this.detailEditing; } };
    window.Alpine = { store: () => c };
    window.saved = '';
    const board = () => {
      $('#main').innerHTML = '<form class="task-create-bar"><input data-new-task-input /></form><div class="kanban-board"><div class="kanban-column"><span class="kanban-column-title">Backlog</span>'
        + '<div class="task-card" data-record-id="${TASK}" data-e1-state="verified" data-author-npub="${A}">${TITLE}</div></div></div>';
      $('.task-card').onclick = () => { log.push('open'); c.editingTask = { record_id: o.opens === 'other' ? '${OTHER}' : '${TASK}', description: '' }; detail(); };
    };
    const showSave = () => { const s = $('[data-testid=task-save]'); s.hidden = !(c.detailEditing && c.taskDraftDirty); };
    const detail = () => {
      $('#main').innerHTML = '<div class="task-detail-panel"><button type="button" class="task-back-btn">Back</button>'
        + '<button type="button" data-testid="task-save" hidden>Save</button>'
        + '<div class="task-description-section"><button type="button" data-testid="task-description-edit">Edit description</button><div id="slot"></div></div></div>';
      $('.task-back-btn').onclick = () => { log.push('back'); c.editingTask = null; c.detailEditing = false; c.taskDescriptionEditing = false; board(); };
      $('[data-testid=task-save]').onclick = () => { log.push('save'); window.saved = c.editingTask.description; c.taskDraftDirty = false; c.detailEditing = false; c.taskDescriptionEditing = false; detail(); };
      const edit = $('[data-testid=task-description-edit]');
      edit.onclick = async () => {
        if (c.taskDescriptionEntryPending) return;
        log.push('edit'); c.taskDescriptionEntryPending = true; edit.disabled = true;
        await new Promise((r) => setTimeout(r, o.entryMs ?? 200));
        c.detailEditing = true; c.taskDescriptionEditing = true; edit.hidden = true;
        // SYNTHETIC stress (not the real web): an early empty editable surface that the later mount replaces, to prove the readiness wait.
        $('#slot').innerHTML = '<div data-testid="task-description-input"><div class="ProseMirror" contenteditable="true"></div></div>';
        c.taskRichDescriptionRecordId = c.editingTask.record_id; c.taskRichDescriptionLoadState = 'loading';
        if (o.switchDuringEntry) c.editingTask = { record_id: '${OTHER}', description: '' };
        await new Promise((r) => setTimeout(r, o.mountMs ?? 800));
        if (o.loadFails) { c.taskRichDescriptionLoadState = 'error'; c.taskDescriptionEntryPending = false; return; }
        const host = $('[data-testid=task-description-input]');
        host.replaceChildren();
        const pm = document.createElement('div'); pm.className = 'ProseMirror'; pm.contentEditable = 'true'; host.append(pm);
        if (!o.inputIgnored) pm.addEventListener('input', () => { c.editingTask.description = pm.textContent; c.taskDraftDirty = true; showSave(); });
        c.taskRichDescriptionLoadState = 'ready'; c.taskDescriptionEntryPending = false;
      };
    };
    board();
  </script></body>`;

async function withPage(o: Fixture, body: (profile: never, page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4_000);
    await page.setContent(fixture(o));
    await body({ page } as never, page);
  } finally { await browser.close(); }
}
const log = (page: Page) => page.evaluate(() => (window as never as { log: string[] }).log);
const saved = (page: Page) => page.evaluate(() => (window as never as { saved: string }).saved);
const fails = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

describe('task description edit: one fill only when the chosen record editor is ready, one Save only when registered', () => {
  test('RED (synthetic pre-mount surface): the d1e26db order (click Edit, fill at once, click Save) loses the fill; Save never appears', async () => {
    await withPage({ entryMs: 200, mountMs: 800 }, async (_profile, page) => {
      await page.locator('.task-card').click();
      await page.locator(UI.taskDescriptionEdit.selector).click();
      await page.locator(UI.taskDescriptionEditor.selector).first().fill(TEXT);
      expect(await fails(page.locator(UI.taskSave.selector).click({ timeout: 3_000 }))).toContain('Timeout');
      expect(await log(page)).toEqual(['open', 'edit']);
      expect(await saved(page)).toBe('');
      expect(await page.locator(UI.taskDescriptionEditor.selector).first().textContent()).toBe('');
    });
  }, 30_000);

  test('delayed entry and controller mount: waits for ready, ONE fill registers, ONE Save, then Back; body saved exactly', async () => {
    await withPage({ entryMs: 300, mountMs: 1_200 }, async (profile, page) => {
      await editTaskDescription(profile, TITLE, TEXT, 10_000);
      expect(await log(page)).toEqual(['open', 'edit', 'save', 'back']);
      expect(await saved(page)).toBe(TEXT);
    });
  }, 30_000);

  test('input not registered by the app: stops BEFORE Save (bounded), no refill, error has guard booleans only', async () => {
    await withPage({ mountMs: 300, inputIgnored: true }, async (profile, page) => {
      const err = await fails(editTaskDescription(profile, TITLE, TEXT, 2_000));
      expect(err).toBe('task edit: description input not registered {"sameRecord":true,"descriptionMatches":false,"dirty":false,"saveVisible":false,"saveEnabled":false}');
      expect(err).not.toContain(TEXT);
      expect(await log(page)).toEqual(['open', 'edit']);
      expect(await saved(page)).toBe('');
    });
  }, 30_000);

  test('the opened detail is not the chosen row record: refused before any Edit click', async () => {
    await withPage({ opens: 'other' }, async (profile, page) => {
      expect(await fails(editTaskDescription(profile, TITLE, TEXT, 1_500))).toBe('task edit: the open detail is not the chosen record (detail open: true)');
      expect(await log(page)).toEqual(['open']);
    });
  }, 30_000);

  test('the detail switches to another record during entry: refused before the fill', async () => {
    await withPage({ switchDuringEntry: true }, async (profile, page) => {
      expect(await fails(editTaskDescription(profile, TITLE, TEXT, 3_000))).toBe('task edit: the detail switched away from the chosen record before the editor was ready');
      expect(await log(page)).toEqual(['open', 'edit']);
      expect(await page.locator(UI.taskDescriptionEditor.selector).first().textContent()).toBe('');
    });
  }, 30_000);

  test('editor load failure: refused at once, no fill, no Save', async () => {
    await withPage({ mountMs: 200, loadFails: true }, async (profile, page) => {
      expect(await fails(editTaskDescription(profile, TITLE, TEXT, 3_000))).toBe('task edit: the description editor failed to load');
      expect(await log(page)).toEqual(['open', 'edit']);
      expect(await page.locator(UI.taskDescriptionEditor.selector).first().textContent()).toBe('');
    });
  }, 30_000);
});
