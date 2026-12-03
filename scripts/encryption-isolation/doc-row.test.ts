// Encrypted documents: the Docs list title is decrypted only when the document is opened (lazy), so the exact document is
// selected by its public row identity (type document + record id) and proven ONLY by the opened, verified header, exact title
// and body. Fixture mirrors the Docs browser rows (web index.html ~5455, li.doc-item in sortedDocBrowserItems, plus the
// c872 :data-doc-row-id / :data-doc-row-type) and the open-document header/title/body. Real headless Chrome; no network.
import { describe, expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';
import { STEPS, UI, checkSelectors } from './workflow/contract';
import { expectDocBody } from './workflow/ui';

const A = 'npub1authoraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'npub1otherbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DOC = '96292d88-ed9f-452c-96bf-3f65bc4b44c1';
const DOC2 = '3a111111-1111-4111-8111-111111111111';
const TITLE = 'enciso doctitle b886673a858d325fbf4518d7';
const BODY = 'enciso docbody 87a0191e56cfb30119d5d971';

type Row = { id: string; type?: 'document' | 'directory'; title?: string; body?: string; author?: string; state?: string; headerId?: string; openTitle?: string };
// Rows show "Decrypting…" until opened (title decrypted lazily on open). Opening renders the header (E1 markers), H1 and body.
const fixture = (rows: Row[], o: { titleShownInList?: boolean } = {}) => `<!doctype html><body>
  <style>.hidden { display: none }</style>
  <button type="button" data-testid="new-doc-button">New document</button>
  <ul class="doc-items" role="rowgroup" id="list"></ul>
  <section id="doc" class="hidden"><div class="doc-editor-header" id="hdr">header</div>
    <div class="doc-title-block"><h1 class="doc-title-display" id="h1"></h1></div><div class="doc-preview-surface" id="body"></div></section>
  <script>
    window.log = [];
    const rows = ${JSON.stringify(rows)};
    const $ = (s) => document.querySelector(s);
    for (const r of rows) {
      const li = document.createElement('li'); li.className = 'doc-item'; li.setAttribute('role', 'row');
      li.setAttribute('data-doc-row-id', r.id); li.setAttribute('data-doc-row-type', r.type || 'document');
      li.innerHTML = '<div class="doc-table-name-cell" role="cell"><span class="doc-item-name">' + (${o.titleShownInList ? 'true' : 'false'} ? (r.title || '${TITLE}') : 'Decrypting…') + '</span></div>';
      li.onclick = () => {
        log.push('open:' + r.id);
        if ((r.type || 'document') !== 'document') return;
        const h = $('#hdr'); h.setAttribute('data-record-id', r.headerId || r.id); h.setAttribute('data-e1-state', r.state || 'verified'); h.setAttribute('data-author-npub', r.author || '${A}');
        $('#h1').textContent = r.openTitle || r.title || '${TITLE}'; $('#body').textContent = r.body || '${BODY}';
        $('#doc').classList.remove('hidden');
      };
      $('#list').appendChild(li);
    }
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

describe('expectDocBody with a known document id: row identity first, verified header/title/body proof after', () => {
  test('RED: the list title is "Decrypting…" until opened, so the title selector never finds the row; the id row opens and verifies', async () => {
    await withPage(fixture([{ id: DOC }]), async (profile, page) => {
      expect(await fails(expectDocBody(profile, TITLE, BODY, 1_500))).toBeTruthy(); // no-id (title) path: chicken-and-egg
      expect(await log(page)).toEqual([]);
    });
    await withPage(fixture([{ id: DOC }]), async (profile, page) => {
      await expectDocBody(profile, TITLE, BODY, 5_000, DOC, A);
      expect(await log(page)).toEqual([`open:${DOC}`]);
    });
  }, 30_000);
  test('several documents and a folder: opens only the exact document id (a directory row with that id is never used)', async () => {
    await withPage(fixture([{ id: DOC2 }, { id: DOC, type: 'directory' }, { id: DOC }]), async (profile, page) => {
      await expectDocBody(profile, TITLE, BODY, 5_000, DOC, A);
      expect(await log(page)).toEqual([`open:${DOC}`]);
    });
  }, 30_000);
  test('wrong ids only (or the doc only as a folder row): bounded failure with counts, nothing opened', async () => {
    await withPage(fixture([{ id: DOC2 }, { id: DOC, type: 'directory' }]), async (profile, page) => {
      const err = await fails(expectDocBody(profile, TITLE, BODY, 1_500, DOC, A));
      expect(err).toContain(`document list: no visible document row ${DOC} (1 document rows visible)`);
      expect(err).not.toContain(TITLE);
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
  test('duplicate rows for the id: refused, nothing opened', async () => {
    await withPage(fixture([{ id: DOC }, { id: DOC }]), async (profile, page) => {
      expect(await fails(expectDocBody(profile, TITLE, BODY, 2_000, DOC, A))).toContain(`expected exactly one visible row for the document ${DOC}, found 2`);
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
  test('opened header with another id, another author or unverified, a different title or a missing body: fails', async () => {
    const bad: Row[] = [
      { id: DOC, headerId: DOC2 },
      { id: DOC, author: OTHER },
      { id: DOC, state: 'unverifiable' },
      { id: DOC, openTitle: `${TITLE} (copy)` },
      { id: DOC, body: 'something else' },
    ];
    for (const row of bad) {
      await withPage(fixture([row]), async (profile, page) => {
        expect(await fails(expectDocBody(profile, TITLE, BODY, 1_500, DOC, A))).toBeTruthy();
        expect(await log(page)).toEqual([`open:${DOC}`]);
      });
    }
  }, 60_000);
  test('a list row SHOWING the private title is still not trusted: the opened header must verify', async () => {
    await withPage(fixture([{ id: DOC, state: 'unverifiable' }], { titleShownInList: true }), async (profile) => {
      expect(await fails(expectDocBody(profile, TITLE, BODY, 1_500, DOC, A))).toBeTruthy();
    });
  }, 30_000);
  test('no id (standard path) still opens the single row with the exact visible title', async () => {
    await withPage(fixture([{ id: DOC }], { titleShownInList: true }), async (profile, page) => {
      await expectDocBody(profile, TITLE, BODY, 5_000, undefined, A);
      expect(await log(page)).toEqual([`open:${DOC}`]);
    });
  }, 30_000);
});

describe('contract', () => {
  test('docListRow: document-type row identity, unique marker, needed by every step that opens a document by id', () => {
    expect(UI.docListRow.selector).toBe('.doc-item[data-doc-row-type="document"]');
    expect(checkSelectors(UI.docListRow.marker).present).toContain('docListRow');
    expect(checkSelectors(UI.docListRow.marker + UI.docListRow.marker).missing).toContain('docListRow');
    for (const id of ['M1.2', 'M1.4', 'M1.5', 'M1.9']) expect(STEPS.find((s) => s.id === id)!.needs).toContain('docListRow');
  });
});
