// Harness 55: open a conversation by its exact server identity (Inbox card Alpine scope id/rootRecordId/channelId; read-only), never by text.
// One headless page per case; the page mimics the app's card selector/@click forms (index.html 2628 item / 2822 thread) and its read-only store.
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import type { Profile } from './workflow/browser';
import { inboxCardIdentities, openConversationByIdentity, type ThreadIdentity } from './workflow/ui';

const WS = randomUUID(), CH = randomUUID(), TH = randomUUID(), ROOT = randomUUID();
const expected: ThreadIdentity = { workspaceId: WS, channelId: CH, threadId: TH, rootRecordId: ROOT };
type Card = { scope: 'item' | 'thread'; id: string; rootRecordId: string; channelId: string; opens?: boolean };

function page(cards: Card[]) {
  const data = JSON.stringify(cards.map((c) => ({ ...c, body: 'SECRET-BODY-NEVER-READ', title: 'x' })));
  return `<!doctype html><body>
  ${cards.map((c, i) => `<div class="attention-card flightdeck-summary-card flightdeck-summary-card-chat" role="link" tabindex="0" data-i="${i}" @click="if ($store.chat.shouldOpenDeckCard($event)) $store.chat.openAutopilotOverviewThread(${c.scope})">card ${i}</div>`).join('')}
  <script>
    const cards = ${data};
    const store = { activeThreadId: null, deckThreadTowerId: '', deckThreadChannelId: '', currentWorkspace: { workspaceId: ${JSON.stringify(WS)} } };
    window.clicks = 0;
    window.Alpine = { store: (n) => (n === 'chat' ? store : null), $data: (el) => { const c = cards[Number(el.dataset.i)]; return { [c.scope]: c, unrelated: 1 }; } };
    document.querySelectorAll('[role=link]').forEach((el) => el.addEventListener('click', () => {
      window.clicks += 1; const c = cards[Number(el.dataset.i)];
      if (c.opens !== false) { store.activeThreadId = c.rootRecordId; store.deckThreadTowerId = c.id; store.deckThreadChannelId = c.channelId; }
    }));
  </script></body>`;
}
async function withPage(cards: Card[], fn: (profile: Profile) => Promise<void>) {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const p = await (await browser.newContext()).newPage();
    p.setDefaultTimeout(5_000);
    await p.route('http://h55.localhost/', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: page(cards) }));
    await p.goto('http://h55.localhost/');
    await fn({ name: 'B', page: p } as unknown as Profile);
  } finally { await browser.close(); }
}
const rejection = (p: Promise<unknown>) => p.then(() => { throw new Error('resolved; expected a rejection'); }, (e: unknown) => (e instanceof Error ? e.message : String(e)));
const clicks = (profile: Profile) => profile.page.evaluate(() => (window as any).clicks as number);
const exact = (scope: 'item' | 'thread', extra: Partial<Card> = {}): Card => ({ scope, id: TH, rootRecordId: ROOT, channelId: CH, ...extra });

describe('H55 openConversationByIdentity (read-only Alpine identity; never text)', () => {
  test('reads only id/rootRecordId/channelId (item and thread scopes), never the body', async () => {
    await withPage([exact('item'), { scope: 'thread', id: randomUUID(), rootRecordId: randomUUID(), channelId: CH }], async (profile) => {
      const ids = await inboxCardIdentities(profile);
      expect(ids).toHaveLength(2);
      for (const row of ids) expect(Object.keys(row).sort()).toEqual(['channelId', 'id', 'rootRecordId']);
      expect(JSON.stringify(ids)).not.toContain('SECRET-BODY');
      expect(ids[0]).toEqual({ id: TH, rootRecordId: ROOT, channelId: CH });
    });
  }, 30_000);

  test('exactly one exact card among others: one click on it; the app state shows that conversation', async () => {
    await withPage([{ scope: 'item', id: randomUUID(), rootRecordId: randomUUID(), channelId: CH }, exact('thread')], async (profile) => {
      await openConversationByIdentity(profile, expected, 5_000);
      expect(await clicks(profile)).toBe(1);
      expect(await profile.page.evaluate(() => (window as any).Alpine.store('chat').activeThreadId)).toBe(ROOT);
    });
  }, 30_000);

  test('no card with the exact identity (same thread, other channel or root): fails, zero clicks (no fallback)', async () => {
    await withPage([exact('item', { channelId: randomUUID() }), exact('item', { rootRecordId: randomUUID() })], async (profile) => {
      expect(await rejection(openConversationByIdentity(profile, expected, 1_500))).toContain('no visible chat card carries the exact conversation identity (2 chat cards visible)');
      expect(await clicks(profile)).toBe(0);
    });
  }, 30_000);

  test('two cards with the exact identity: fails without clicking (never guesses)', async () => {
    await withPage([exact('item'), exact('thread')], async (profile) => {
      expect(await rejection(openConversationByIdentity(profile, expected, 1_500))).toContain('expected exactly one chat card with the exact conversation identity, found 2');
      expect(await clicks(profile)).toBe(0);
    });
  }, 30_000);

  test('the click does not open the exact conversation (app state unchanged): fails at the bound', async () => {
    await withPage([exact('item', { opens: false })], async (profile) => {
      expect(await rejection(openConversationByIdentity(profile, expected, 1_500))).toContain('did not open the exact conversation');
      expect(await clicks(profile)).toBe(1);
    });
  }, 30_000);
});
