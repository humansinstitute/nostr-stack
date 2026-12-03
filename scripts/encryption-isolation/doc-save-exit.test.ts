// Harness 42: editDocumentBody returns only after the app's save-and-exit completed for the pinned document (M1-30: the chip click returned at
// once, the caller navigated, and the body stayed a local draft with no PATCH). The fixture uses the state names of web be922b7 docs-manager
// (selectedDocId, docEditAccessState, docEditorMode, docRichEditorLoadState, docEditDraftDirty, docLocalDraft, docAutosaveState, docDraftChoice,
// docRecovery, error) and models the save chip's ASYNC saveAndExitSelectedDocEditMode with controllable PATCH / release responses. It is a
// harness-boundary model, not a reproduction of the product lifecycle (c872 audits that). Read-only Alpine store shim; real headless Chrome.
import { describe, expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';
import type { Profile } from './workflow/browser';
import { UI } from './workflow/contract';
import { awaitDocSaveExit, editDocumentBody } from './workflow/ui';

const TOWER = 'http://127.0.0.1:47918';
const WS = '11111111-1111-4111-8111-111111111111';
const DOC = '91808456-5316-49d7-af87-879f7602acb5';
const OTHER = '91808456-0000-4000-8000-000000000002';
const LEASE = '22222222-2222-4222-8222-222222222222';
const TEXT = 'enciso docbody 6f1c2a9e44b0d3c7a1e5';

type Fixture = { saveMs?: number; patchStatus?: number; releaseStatus?: number; draftChoice?: boolean; silentNoSave?: boolean; inputIgnored?: boolean; switchDuringSave?: boolean;
  /** Falsely ready/saved UI (rev2): release without PATCH, PATCH without release, or PATCH+release with the draft still dirty/local. */
  falseReady?: 'releaseNoPatch' | 'patchNoRelease' | 'dirtyAfter' };
const fixture = (o: Fixture = {}) => `<!doctype html><body>
  <div class="doc-header"><button type="button" data-testid="doc-edit-toggle">Edit</button></div>
  <div data-testid="doc-body-input"><div class="ProseMirror" contenteditable="false" style="min-height: 24px"></div></div>
  <script>
    window.log = [];
    const o = ${JSON.stringify(o)};
    const base = ${JSON.stringify(`${TOWER}/api/v4/flightdeck-pg/workspaces/${WS}`)};
    const c = { selectedDocId: '${DOC}', docEditAccessState: 'ready', docEditorMode: 'preview', docRichEditorLoadState: 'idle', docEditDraftDirty: false,
      docLocalDraft: false, docAutosaveState: 'saved', docDraftChoice: false, docDraftReadSaved: false, docRecovery: null, error: '', docEditAccessMessage: '' };
    window.Alpine = { store: () => c };
    const chip = document.querySelector('[data-testid=doc-edit-toggle]');
    const pm = document.querySelector('.ProseMirror');
    pm.addEventListener('input', () => { if (o.inputIgnored) return; c.docEditDraftDirty = true; c.docLocalDraft = true; c.docAutosaveState = 'pending'; });
    chip.onclick = async () => {
      if (chip.disabled) return;
      if (c.docEditAccessState === 'ready') {
        log.push('acquire'); c.docEditAccessState = 'acquiring'; chip.disabled = true;
        await new Promise((r) => setTimeout(r, 150));
        c.docEditAccessState = 'editing'; c.docEditorMode = 'rich'; c.docRichEditorLoadState = 'ready'; pm.contentEditable = 'true'; chip.disabled = false;
        return;
      }
      // saveAndExitSelectedDocEditMode: async; the click handler returns at once.
      log.push('save-click'); chip.disabled = true;
      await new Promise((r) => setTimeout(r, o.saveMs ?? 1000));
      if (o.switchDuringSave) c.selectedDocId = '${OTHER}';
      if (o.silentNoSave) { chip.disabled = false; return; }
      if (o.falseReady) {
        // The UI claims ready/saved (access ready, autosave saved, chip enabled) while one completion fact is missing.
        if (o.falseReady !== 'releaseNoPatch') { await fetch(base + '/docs/${DOC}', { method: 'PATCH', headers: { 'content-type': 'text/plain' }, body: '{}' }); log.push('patch'); }
        if (o.falseReady !== 'patchNoRelease') { await fetch(base + '/edit-leases/${LEASE}/release', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }); log.push('release'); }
        const keepsDraft = o.falseReady === 'dirtyAfter';
        c.docEditDraftDirty = keepsDraft; c.docLocalDraft = keepsDraft; c.docAutosaveState = 'saved'; c.docEditAccessState = 'ready'; pm.contentEditable = 'false'; chip.disabled = false;
        return;
      }
      if (o.draftChoice) {
        // M1-30 shape: the open doc was reloaded, the sealed draft is offered, no PATCH, the lease is released.
        c.docEditDraftDirty = false; c.docDraftChoice = true; c.docLocalDraft = true; pm.contentEditable = 'false';
        await fetch(base + '/edit-leases/${LEASE}/release', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
        log.push('release'); c.docEditAccessState = 'ready'; chip.disabled = false; return;
      }
      c.docAutosaveState = 'saving';
      const p = await fetch(base + '/docs/${DOC}', { method: 'PATCH', headers: { 'content-type': 'text/plain' }, body: '{}' });
      log.push('patch');
      if (!p.ok) { c.docAutosaveState = 'error'; c.error = 'Failed to save document.'; chip.disabled = false; return; }
      c.docEditDraftDirty = false; c.docLocalDraft = false; c.docAutosaveState = 'saved';
      await fetch(base + '/edit-leases/${LEASE}/release', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
      log.push('release');
      c.docEditAccessState = 'ready'; c.docEditorMode = 'rich'; pm.contentEditable = 'false'; chip.disabled = false;
    };
  </script></body>`;

async function withDoc(o: Fixture, body: (profile: Profile, page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4_000);
    const profile = { name: 'A', page, requests: [], responses: [] } as unknown as Profile;
    await page.route(`${TOWER}/**`, (route) => {
      const url = route.request().url();
      const status = url.endsWith('/release') ? (o.releaseStatus ?? 200) : url.includes('/docs/') ? (o.patchStatus ?? 200) : 200;
      return route.fulfill({ status, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'PATCH, POST' }, body: '{}' });
    });
    page.on('response', (r) => { if (r.url().startsWith(TOWER) && r.request().method() !== 'OPTIONS') profile.responses.push({ at: new Date().toISOString(), method: r.request().method(), url: r.url(), status: r.status() }); });
    await page.setContent(fixture(o));
    await body(profile, page);
  } finally { await browser.close(); }
}
const log = (page: Page) => page.evaluate(() => (window as never as { log: string[] }).log);
const fails = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

describe('document save-and-exit boundary (harness 42)', () => {
  test('RED shape: the chip click resolves before the async save; at that moment there is no PATCH and the draft is still local', async () => {
    await withDoc({ saveMs: 1_000 }, async (profile, page) => {
      await page.locator(UI.docModeChip.selector).click();
      await page.waitForFunction(() => (window as any).Alpine.store('chat').docEditAccessState === 'editing');
      await page.locator(UI.docEditor.selector).fill(TEXT);
      await page.locator(UI.docModeChip.selector).click(); // the d1e26db/b05d416 helper returns here
      expect(await log(page)).toEqual(['acquire', 'save-click']);
      expect(profile.responses.filter((r) => r.method === 'PATCH')).toHaveLength(0);
      expect(await page.evaluate(() => (window as any).Alpine.store('chat').docLocalDraft)).toBe(true);
    });
  }, 30_000);

  test('delayed save: returns only after the exact doc PATCH 2xx, then release 2xx, access ready, saved, no draft', async () => {
    await withDoc({ saveMs: 1_200 }, async (profile, page) => {
      await editDocumentBody(profile, TEXT);
      expect(await log(page)).toEqual(['acquire', 'save-click', 'patch', 'release']);
      const m = await page.evaluate(() => { const c = (window as any).Alpine.store('chat'); return [c.docEditAccessState, c.docAutosaveState, c.docLocalDraft, c.docEditDraftDirty]; });
      expect(m).toEqual(['ready', 'saved', false, false]);
    });
  }, 30_000);

  test('PATCH refused (409): fails at once with the status, no navigation, text never echoed', async () => {
    await withDoc({ saveMs: 200, patchStatus: 409 }, async (profile) => {
      const err = await fails(editDocumentBody(profile, TEXT));
      expect(err).toBe('document save failed: 409 PATCH /docs/:id');
      expect(err).not.toContain(TEXT);
    });
  }, 30_000);

  test('release failed after an accepted PATCH: fails at once', async () => {
    await withDoc({ saveMs: 200, releaseStatus: 500 }, async (profile) => {
      expect(await fails(editDocumentBody(profile, TEXT))).toBe('document save failed: 500 POST /edit-leases/:id/release');
    });
  }, 30_000);

  test('M1-30 shape (draft choice, release, NO PATCH): fails at once, the preserved draft is not ignored', async () => {
    await withDoc({ saveMs: 300, draftChoice: true }, async (profile, page) => {
      expect(await fails(editDocumentBody(profile, TEXT))).toBe('document save: a local draft choice is shown (the body was not saved)');
      expect(await log(page)).not.toContain('patch');
    });
  }, 30_000);

  test('save that never happens (no PATCH, still editing): bounded failure with booleans only', async () => {
    await withDoc({ saveMs: 100, silentNoSave: true }, async (profile) => {
      const err = await fails(editDocumentBody(profile, TEXT));
      expect(err).toBe('document save-and-exit did not complete within 15s {"patch":false,"release":false,"access":"editing","autosave":"pending","localDraft":true,"dirty":true,"chipReady":true}');
    });
  }, 40_000);

  test('input not registered by the app: stops before the save chip (no save click)', async () => {
    await withDoc({ inputIgnored: true }, async (profile, page) => {
      expect(await fails(editDocumentBody(profile, TEXT))).toBe('document edit: input not registered before save {"sameDoc":true,"editing":true,"dirty":false,"textShown":true}');
      expect(await log(page)).toEqual(['acquire']);
    });
  }, 40_000);

  // rev2: falsely ready/saved UI. One fixture save through the normal chip, then the exported boundary with a short explicit bound.
  const cases = [
    ['releaseNoPatch', 'release but no PATCH', ['acquire', 'save-click', 'release'], '{"patch":false,"release":false,"access":"ready","autosave":"saved","localDraft":false,"dirty":false,"chipReady":true}'],
    ['patchNoRelease', 'PATCH but no release', ['acquire', 'save-click', 'patch'], '{"patch":true,"release":false,"access":"ready","autosave":"saved","localDraft":false,"dirty":false,"chipReady":true}'],
    ['dirtyAfter', 'PATCH + release but still dirty / local draft', ['acquire', 'save-click', 'patch', 'release'], '{"patch":true,"release":true,"access":"ready","autosave":"saved","localDraft":true,"dirty":true,"chipReady":true}'],
  ] as const;
  for (const [falseReady, label, expectedLog, state] of cases) {
    test(`falsely ready/saved UI (${label}): bounded failure, never accepted, no navigation, no text`, async () => {
      await withDoc({ saveMs: 200, falseReady }, async (profile, page) => {
        await page.locator(UI.docModeChip.selector).click();
        await page.waitForFunction(() => (window as any).Alpine.store('chat').docEditAccessState === 'editing');
        await page.locator(UI.docEditor.selector).fill(TEXT);
        const url = page.url();
        const clickedAt = new Date().toISOString();
        await page.locator(UI.docModeChip.selector).click();
        const started = Date.now();
        const err = await fails(awaitDocSaveExit(profile, DOC, clickedAt, 2_500));
        expect(err).toBe(`document save-and-exit did not complete within 3s ${state}`);
        expect(Date.now() - started).toBeLessThan(6_000);
        expect(err).not.toContain(TEXT);
        expect(await log(page)).toEqual([...expectedLog]);
        expect(page.url()).toBe(url);
        expect(await page.evaluate(() => (window as any).Alpine.store('chat').selectedDocId)).toBe(DOC);
      });
    }, 30_000);
  }

  test('another document selected while the save is pending: refused', async () => {
    await withDoc({ saveMs: 300, switchDuringSave: true }, async (profile) => {
      expect(await fails(editDocumentBody(profile, TEXT))).toBe('document save: another document was selected before the save completed');
    });
  }, 30_000);
});
