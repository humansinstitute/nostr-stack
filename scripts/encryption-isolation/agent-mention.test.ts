// Agent mention identity (M2-1 M2.2): the picker row shows the label ("Unknown person" when the bot has no profile) and
// "Agent", never the npub, so the row is chosen by its public identity attributes (WEB37: data-mention-type /
// data-mention-id on .mention-result-item) and the inserted composer pill (web src/mention-composer.js createMentionPill:
// data-mention-type / -npub / -label / -token) is verified BEFORE Enter. Real headless Chrome; no network.
import { describe, expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';
import { STEPS, UI, checkSelectors } from './workflow/contract';
import { MENTION_PILL_SELECTOR, sendThreadMention } from './workflow/ui';

const BOT = 'npub1pt263walxmscykfannuwf6xw8ctk86zjcztz9qw0egt5fkxy0zsqavdj9q';
const OTHER = 'npub15jqtvp080504ujchw5tu6cktlmucukxtyewztn7x4mlfalnk2fzsy0hjgw';
const QUESTION = 'What is the code word?';

type Row = { type: 'agent' | 'person'; id: string; label?: string };
type Fixture = { rows: Row[]; pill?: { type?: string; npub?: string; token?: string } | 'none'; dropPillOnType?: boolean; renderedLink?: boolean };
// Thread composer (contenteditable), mention popover rows (label + sublabel only; identity in data attributes), pill insertion,
// Enter = send (logs the serialized composer: pill token + text).
const fixture = (o: Fixture) => `<!doctype html><body>
  <style>.hidden { display: none }</style>
  ${o.renderedLink ? `<p class="thread-message">Earlier: <a class="mention-link" data-mention-type="agent" data-mention-id="${o.rows[0]?.id ?? ''}" onclick="window.log.push('rendered-link')">@Unknown person</a></p>` : ''}
  <div class="chat-input" data-chat-composer="thread" contenteditable="true" role="textbox"></div>
  <div class="mention-popover hidden" id="pop"><ul></ul></div>
  <script>
    window.log = [];
    const o = ${JSON.stringify(o)};
    const $ = (s) => document.querySelector(s);
    const composer = $('[data-chat-composer=thread]');
    const pop = $('#pop');
    for (const r of o.rows) {
      const li = document.createElement('li'); li.className = 'mention-result-item';
      li.setAttribute('data-mention-type', r.type); li.setAttribute('data-mention-id', r.id);
      li.innerHTML = '<span class="mention-result-type">@</span><span class="mention-result-label">' + (r.label || 'Unknown person') + '</span><span class="mention-result-sublabel">' + (r.type === 'agent' ? 'Agent' : 'User') + '</span>';
      li.onclick = () => {
        log.push('select:' + r.type);
        composer.innerHTML = '';
        if (o.pill !== 'none') {
          const label = r.label || 'Unknown person'; const p = o.pill || {};
          const type = p.type || r.type; const npub = p.npub || r.id;
          const pill = document.createElement('span'); pill.className = 'mention-composer-pill mention-composer-pill-' + type; pill.contentEditable = 'false';
          pill.dataset.mentionToken = p.token || ('@[' + label + '](mention:' + type + ':' + npub + ')');
          pill.dataset.mentionType = type; pill.dataset.mentionNpub = npub; pill.dataset.mentionLabel = label; pill.textContent = '@' + label;
          composer.appendChild(pill);
        }
        composer.appendChild(document.createTextNode(' '));
        pop.classList.add('hidden');
        const range = document.createRange(); range.selectNodeContents(composer); range.collapse(false); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      };
      pop.querySelector('ul').appendChild(li);
    }
    composer.addEventListener('input', () => {
      if (/@npub1/.test(composer.textContent) && !composer.querySelector('.mention-composer-pill')) pop.classList.remove('hidden');
      if (o.dropPillOnType && composer.textContent.includes('code word')) { const p = composer.querySelector('.mention-composer-pill'); if (p) p.remove(); }
    });
    composer.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return; e.preventDefault();
      const p = composer.querySelector('.mention-composer-pill');
      log.push(('send:' + (p ? p.dataset.mentionToken : '') + composer.textContent.replace(p ? p.textContent : '', '')).replace(/\\s+/g, ' '));
    });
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
const sent = async (page: Page) => (await log(page)).filter((entry) => entry.startsWith('send:'));

describe('sendThreadMention: exact agent row identity, strict pill identity before Enter', () => {
  test('one agent row labelled "Unknown person" (the M2-1 picker): selected by identity, pill verified, then sent once', async () => {
    await withPage(fixture({ rows: [{ type: 'agent', id: BOT }] }), async (profile, page) => {
      await sendThreadMention(profile, BOT, QUESTION);
      expect(await sent(page)).toEqual([`send:@[Unknown person](mention:agent:${BOT}) ${QUESTION}`]);
      expect(await page.locator(MENTION_PILL_SELECTOR).count()).toBe(1);
    });
  }, 30_000);
  test('a visible rendered mention link with the same data-mention-type/id outside the picker is never counted or clicked', async () => {
    await withPage(fixture({ rows: [{ type: 'agent', id: BOT }], renderedLink: true }), async (profile, page) => {
      expect(await page.locator('[data-mention-type="agent"][data-mention-id="' + BOT + '"]').filter({ visible: true }).count()).toBe(1); // the link, before typing
      await sendThreadMention(profile, BOT, QUESTION);
      expect(await log(page)).not.toContain('rendered-link');
      expect(await sent(page)).toEqual([`send:@[Unknown person](mention:agent:${BOT}) ${QUESTION}`]);
    });
  }, 30_000);
  test('a person row for the same npub and an agent row for another npub are never chosen', async () => {
    await withPage(fixture({ rows: [{ type: 'person', id: BOT }, { type: 'agent', id: OTHER }] }), async (profile, page) => {
      const err = await fails(sendThreadMention(profile, BOT, QUESTION));
      expect(err).toContain('no visible agent row for the exact npub (2 results visible)');
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
  test('duplicate agent rows for the npub: refused, nothing selected or sent', async () => {
    await withPage(fixture({ rows: [{ type: 'agent', id: BOT }, { type: 'agent', id: BOT, label: 'Bot' }] }), async (profile, page) => {
      expect(await fails(sendThreadMention(profile, BOT, QUESTION))).toContain('expected exactly one visible agent row for the exact npub, found 2');
      expect(await log(page)).toEqual([]);
    });
  }, 30_000);
  for (const [name, pill, expected] of [
    ['a pill for another npub', { npub: OTHER }, 'npub other'],
    ['a pill of type person', { type: 'person' }, 'type person'],
    ['a pill with a non-canonical token', { token: '@[x](mention:agent:npub1zzz)' }, 'canonical token no'],
  ] as const) {
    test(`selection inserts ${name}: fails BEFORE Enter`, async () => {
      await withPage(fixture({ rows: [{ type: 'agent', id: BOT }], pill }), async (profile, page) => {
        const err = await fails(sendThreadMention(profile, BOT, QUESTION));
        expect(err).toContain('mention after selection: the inserted mention is not the agent');
        expect(err).toContain(expected);
        expect(await sent(page)).toEqual([]);
      });
    }, 30_000);
  }
  test('no pill inserted (typed text only): fails BEFORE Enter (no typed-text fallback)', async () => {
    await withPage(fixture({ rows: [{ type: 'agent', id: BOT }], pill: 'none' }), async (profile, page) => {
      expect(await fails(sendThreadMention(profile, BOT, QUESTION))).toContain('mention after selection: expected exactly one structured mention in the composer, found 0');
      expect(await sent(page)).toEqual([]);
    });
  }, 30_000);
  test('the pill disappears while typing the question: fails BEFORE Enter', async () => {
    await withPage(fixture({ rows: [{ type: 'agent', id: BOT }], dropPillOnType: true }), async (profile, page) => {
      expect(await fails(sendThreadMention(profile, BOT, QUESTION))).toContain('mention before send: expected exactly one structured mention in the composer, found 0');
      expect(await sent(page)).toEqual([]);
    });
  }, 30_000);
  test('a prefix or malformed npub is refused before typing anything', async () => {
    await withPage(fixture({ rows: [{ type: 'agent', id: BOT }] }), async (profile, page) => {
      expect(await fails(sendThreadMention(profile, BOT.slice(0, 12), QUESTION))).toContain('needs the full agent npub');
      expect(await page.locator('[data-chat-composer=thread]').textContent()).toBe('');
    });
  }, 30_000);
});

describe('contract', () => {
  test('agentMentionRow: unique row-identity marker, needed by every step that mentions the bot', () => {
    expect(UI.agentMentionRow.selector).toBe('.mention-result-item[data-mention-type="agent"]');
    expect(checkSelectors(UI.agentMentionRow.marker).present).toContain('agentMentionRow');
    expect(checkSelectors(UI.agentMentionRow.marker + UI.agentMentionRow.marker).missing).toContain('agentMentionRow');
    for (const id of ['M2.2', 'F.6a', 'F.6b', 'F.4', 'F.5']) expect(STEPS.find((s) => s.id === id)!.needs).toContain('agentMentionRow');
  });
});
