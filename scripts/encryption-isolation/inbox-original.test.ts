// Original message through the Deck Inbox CHAT card of its thread (one card per thread), opened only once the card SHOWS
// the expected text. Fixtures mirror the web markup the selector contract names; real headless Chrome; no network.
import { describe, expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';
import { STEPS, UI, checkSelectors } from './workflow/contract';
import { expectOriginalMessage, expectRecordRendered, openRecentConversation, routeEvidence } from './workflow/ui';

const A = 'npub1authoraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'npub1otherbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ORIGINAL = 'enciso message 0123456789abcdef01234567';
const LATEST = 'enciso postroll 89abcdef0123456789abcdef';
const MID = '2f548957-d999-4f11-afcd-b85f84621c10';
const MID_NEW = '3a111111-1111-4111-8111-111111111111';

type Thread = { id: string; text: string; rootId: string; author?: string; state?: string; readyAfterMs?: number };
// Deck: nav, Inbox chat cards (one per thread, "Decrypting..." until ready; a click before readiness no-ops),
// Recent channels (latest thread of the channel only), thread modal with the opened thread's root row.
const fixture = (o: { threads: Thread[]; recentLatest?: number | null }) => `<!doctype html><body>
  <style>.hidden { display: none }</style>
  <button type="button" class="sol-nav-button" aria-label="Deck">Deck</button>
  <section data-deck-column="inbox"><div class="attention-card-list" id="cards"></div></section>
  <section data-deck-column="recent"><div class="deck-recent-channel-list" id="recent"></div></section>
  <div class="chat-thread-modal-backdrop hidden" id="bd"><div class="chat-thread-panel" role="dialog">
    <button class="thread-close-btn" type="button">&times;</button><div id="thread"></div></div></div>
  <script>
    window.log = [];
    const threads = ${JSON.stringify(o.threads)};
    const ready = threads.map((t) => !t.readyAfterMs);
    const $ = (s) => document.querySelector(s);
    const open = (t) => {
      $('#thread').innerHTML = '';
      const row = document.createElement('div'); row.className = 'thread-message';
      row.setAttribute('data-record-id', t.rootId); row.setAttribute('data-e1-state', t.state || 'verified');
      row.setAttribute('data-author-npub', t.author || '${A}'); row.textContent = t.text;
      $('#thread').appendChild(row); $('#bd').classList.remove('hidden');
    };
    const render = () => {
      $('#cards').innerHTML = '';
      threads.forEach((t, i) => {
        const card = document.createElement('div');
        card.className = 'attention-card flightdeck-summary-card flightdeck-summary-card-chat'; card.setAttribute('role', 'link'); card.tabIndex = 0;
        card.innerHTML = '<span class="attention-card-kicker">Chat · general</span><strong>' + (ready[i] ? t.text : 'Decrypting...') + '</strong>';
        card.onclick = () => { log.push('card:' + i + (ready[i] ? '' : ':noop')); if (ready[i]) open(t); };
        $('#cards').appendChild(card);
      });
      $('#recent').innerHTML = '';
      const li = ${o.recentLatest === undefined ? 'threads.length - 1' : JSON.stringify(o.recentLatest)};
      if (li !== null) {
        const t = threads[li];
        const row = document.createElement('button'); row.type = 'button'; row.className = 'deck-recent-channel-row';
        row.innerHTML = '<span># general</span> <span>' + (ready[li] ? t.text : 'Decrypting...') + '</span>';
        row.onclick = () => { log.push('recent' + (ready[li] ? '' : ':noop')); if (ready[li]) open(t); };
        $('#recent').appendChild(row);
      }
    };
    $('.thread-close-btn').onclick = () => { log.push('close'); $('#bd').classList.add('hidden'); };
    threads.forEach((t, i) => { if (t.readyAfterMs) setTimeout(() => { ready[i] = true; render(); }, t.readyAfterMs); });
    render();
  </script></body>`;

async function withPage(html: string, body: (profile: never, page: Page) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    await body({ page, origin: 'http://127.0.0.1:47921' } as never, page);
  } finally { await browser.close(); }
}
const log = (page: Page) => page.evaluate(() => (window as never as { log: string[] }).log);
const fails = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
// The pre-fix phase 1 (base 8204478), verbatim in effect: click the single '# general' Recent row as soon as it is visible.
const preFixRecent = async (profile: never, page: Page, timeout: number) => {
  await openRecentConversation(profile, 'general', timeout);
  await expectRecordRendered(profile, MID, ORIGINAL, A, timeout);
  void page;
};

describe('expectOriginalMessage: the Inbox chat card of the original thread, once it shows the text', () => {
  test('RED: before decryption the pre-fix Recent click no-ops and the original never opens; the Inbox path waits for the text', async () => {
    await withPage(fixture({ threads: [{ id: 't1', text: ORIGINAL, rootId: MID, readyAfterMs: 800 }] }), async (profile, page) => {
      expect(await fails(preFixRecent(profile, page, 1_500))).toBeTruthy();
      expect((await log(page))[0]).toBe('recent:noop');
    });
    await withPage(fixture({ threads: [{ id: 't1', text: ORIGINAL, rootId: MID, readyAfterMs: 800 }] }), async (profile, page) => {
      expect(await expectOriginalMessage(profile, MID, ORIGINAL, A, 10_000)).toBe('inbox-card');
      expect(await log(page)).toEqual(['card:0']);
    });
  }, 60_000);
  test('older original and a newer latest thread in the same channel: picks the original card by its text', async () => {
    const threads = [{ id: 't1', text: ORIGINAL, rootId: MID }, { id: 't2', text: LATEST, rootId: MID_NEW }];
    await withPage(fixture({ threads }), async (profile, page) => {
      expect(await expectOriginalMessage(profile, MID, ORIGINAL, A, 10_000)).toBe('inbox-card');
      expect(await log(page)).toEqual(['card:0']);
    });
    await withPage(fixture({ threads }), async (profile, page) => {
      // Recent holds only the latest thread: the pre-fix path opens the post-roll thread, never the original.
      expect(await fails(preFixRecent(profile, page, 1_500))).toBeTruthy();
      expect(await log(page)).toEqual(['recent']);
    });
  }, 60_000);
  test('no Recent row at all: the Inbox path does not need it', async () => {
    await withPage(fixture({ threads: [{ id: 't1', text: ORIGINAL, rootId: MID }], recentLatest: null }), async (profile) => {
      expect(await expectOriginalMessage(profile, MID, ORIGINAL, A, 10_000)).toBe('inbox-card');
    });
  }, 30_000);
  test('opened view with another author, another record id or an unverified row: fails with ids/states only (no text)', async () => {
    const cases: [Thread, string][] = [
      [{ id: 't1', text: ORIGINAL, rootId: MID, author: OTHER }, 'visible:verified:author-other'],
      [{ id: 't1', text: ORIGINAL, rootId: MID_NEW }, 'not rendered'],
      [{ id: 't1', text: ORIGINAL, rootId: MID, state: 'locked' }, 'visible:locked:author-match'],
    ];
    for (const [thread, evidence] of cases) {
      await withPage(fixture({ threads: [thread] }), async (profile) => {
        const err = await fails(expectOriginalMessage(profile, MID, ORIGINAL, A, 2_000));
        expect(err).toContain(`original message ${MID}: the opened view has no visible verified row by the author (rendered: ${evidence})`);
        expect(err).not.toContain(ORIGINAL);
        expect(err).toContain('[route ');
      });
    }
  }, 60_000);
  test('two cards show the text: refused, nothing clicked', async () => {
    await withPage(fixture({ threads: [{ id: 't1', text: ORIGINAL, rootId: MID }, { id: 't2', text: ORIGINAL, rootId: MID_NEW }] }), async (profile, page) => {
      const err = await fails(expectOriginalMessage(profile, MID, ORIGINAL, A, 5_000));
      expect(err).toContain('expected exactly one visible chat card showing the expected text, found 2');
      expect(err).not.toContain(ORIGINAL);
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
  test('the card never becomes ready: bounded failure with the card count, no click, no text', async () => {
    await withPage(fixture({ threads: [{ id: 't1', text: ORIGINAL, rootId: MID, readyAfterMs: 60_000 }] }), async (profile, page) => {
      const t0 = Date.now();
      const err = await fails(expectOriginalMessage(profile, MID, ORIGINAL, A, 1_500));
      expect(err).toContain('no visible chat card shows the expected text within the budget (1 chat cards visible)');
      expect(err).not.toContain(ORIGINAL);
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
});

describe('openRecentConversation with expected text (M1.8: the post-roll message is the latest thread)', () => {
  test('waits until the Recent row shows the text, then clicks once', async () => {
    await withPage(fixture({ threads: [{ id: 't1', text: ORIGINAL, rootId: MID }, { id: 't2', text: LATEST, rootId: MID_NEW, readyAfterMs: 700 }] }), async (profile, page) => {
      await openRecentConversation(profile, 'general', 10_000, LATEST);
      expect(await log(page)).toEqual(['recent']);
    });
  }, 30_000);
});

describe('route evidence and contract', () => {
  test('routeEvidence keeps the path and only UUID values; other values become names only', () => {
    expect(routeEvidence(`http://127.0.0.1:1/ws-x/flight-deck?workspacekey=secretish&scopeid=${MID}&channelid=${MID_NEW}&threadid=${MID}#e1-invite=tok`))
      .toBe(`/ws-x/flight-deck?workspacekey&scopeid=${MID}&channelid=${MID_NEW}&threadid=${MID}`);
    expect(routeEvidence('not a url')).toBe('unparseable');
  });
  test('M1.4/M1.7/M1.9 need the Inbox chat card and no longer the Recent row; M1.8 keeps Recent', () => {
    for (const id of ['M1.4', 'M1.7', 'M1.9']) {
      const needs = STEPS.find((s) => s.id === id)!.needs;
      expect(needs).toContain('inboxChatCard');
      expect(needs).not.toContain('recentChannelRow');
    }
    expect(STEPS.find((s) => s.id === 'M1.8')!.needs).toContain('recentChannelRow');
    expect(checkSelectors('<div class="attention-card flightdeck-summary-card flightdeck-summary-card-chat" role="link"></div>').present).toContain('inboxChatCard');
    expect(UI.inboxChatCard.selector).toBe('.flightdeck-summary-card-chat[role="link"]');
  });
});
