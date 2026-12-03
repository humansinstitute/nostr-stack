// Harness 65: F.2's lost write is a Deck NEW THREAD; the normal retry is Send again in the retained composer (web f79bede sendDeckThread reuses
// deckThreadCreateRequestId and the retained failed row's frozen pg_create_command). Headless fixtures mirror index.html's thread composer
// ([data-chat-composer="thread"][contenteditable], Enter -> sendDeckThread) and the read-only Alpine 'chat' store fields the check reads.
// Playwright-driving refusals use plain await + catch (bun .rejects stalls Playwright).
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { expectRetainedThreadComposer, readOpenedThread, readRetainedThreadComposer, sendAgainRetainedComposer } from './workflow/ui';

const WS = randomUUID(), REC = randomUUID(), CH = randomUUID(), TH = randomUUID();
const BODY = 'retained draft body';
type Store = { deckThreadComposerOpen: unknown; deckThreadCreateRequestId: unknown; deckThreadComposerChannelId: unknown; currentWorkspace: unknown; threadInput: unknown; activeThreadId?: unknown; deckThreadTowerId?: unknown; deckThreadChannelId?: unknown };
const good = (): Store => ({ deckThreadComposerOpen: true, deckThreadCreateRequestId: REC, deckThreadComposerChannelId: CH, currentWorkspace: { workspaceId: WS }, threadInput: BODY });
const page = (store: Store, composers: string[] = [BODY], error = true) => `<!doctype html>${error ? '<p class="error-text thread-create-error" role="alert">Failed to fetch</p>' : ''}<script>
  window.sends = 0; const state = ${JSON.stringify(store)};
  window.Alpine = { store: (name) => (name === 'chat' ? state : undefined) };
</script>${composers.map((text) => `<div data-chat-composer="thread" contenteditable="true" onkeydown="if (event.key === 'Enter') { event.preventDefault(); window.sends++; }">${text}</div>`).join('')}`;
const input = { workspaceId: WS, recordId: REC, channelId: CH, body: BODY };
const withPage = async (html: string, fn: (p: any) => Promise<void>) => {
  const browser = await chromium.launch({ channel: process.env.ENC_ISO_BROWSER_CHANNEL || 'chrome', headless: true });
  try { const p = await (await browser.newContext()).newPage(); await p.route('http://h65.localhost/', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: html })); await p.goto('http://h65.localhost/'); await fn(p); }
  finally { await browser.close(); }
};
const profile = (p: any) => ({ page: p }) as any;
const refusal = (pr: Promise<unknown>) => pr.then(() => '', (e: Error) => e.message);

describe('H65 retained new-thread composer (exact lost-write context; ONE Send again)', () => {
  test('positive: one composer, open, request id = M record, channel = M channel, workspace, store + DOM body same; ONE Enter', async () => {
    await withPage(page(good()), async (p) => {
      expect(await readRetainedThreadComposer(profile(p), input)).toEqual({ composers: 1, domBodySame: true, errorShown: true, composerOpen: true, requestIdIsRecord: true, channelIsLost: true, workspace: true, storeBodySame: true });
      await expectRetainedThreadComposer(profile(p), input, 2_000);
      await sendAgainRetainedComposer(profile(p));
      expect(await p.evaluate(() => (window as any).sends)).toBe(1);
    });
  }, 30_000);

  test('refuses each wrong context fact (named flag), and never sends', async () => {
    await withPage(page(good(), [BODY], false), async (p) => {
      expect(await refusal(expectRetainedThreadComposer(profile(p), input, 800))).toMatch(/"errorShown":false/);
      expect(await p.evaluate(() => (window as any).sends)).toBe(0);
    });
    const cases: [Partial<Store>, string[] | undefined, RegExp][] = [
      [{ deckThreadCreateRequestId: randomUUID() }, undefined, /"requestIdIsRecord":false/],
      [{ deckThreadCreateRequestId: '' }, undefined, /"requestIdIsRecord":false/],
      [{ deckThreadComposerChannelId: randomUUID() }, undefined, /"channelIsLost":false/],
      [{ currentWorkspace: { workspaceId: randomUUID() } }, undefined, /"workspace":false/],
      [{ deckThreadComposerOpen: false }, undefined, /"composerOpen":false/],
      [{ threadInput: 'edited draft' }, undefined, /"storeBodySame":false/],
      [{}, ['edited draft'], /"domBodySame":false/],
      [{}, [], /"composers":0/],
      [{}, [BODY, BODY], /"composers":2/],
    ];
    for (const [patch, composers, re] of cases) {
      await withPage(page({ ...good(), ...patch }, composers), async (p) => {
        expect(await refusal(expectRetainedThreadComposer(profile(p), input, 800))).toMatch(re);
        expect(await p.evaluate(() => (window as any).sends)).toBe(0);
      });
    }
  }, 120_000);

  test('Send again refuses zero or several visible thread composers (no global send)', async () => {
    await withPage(page(good(), []), async (p) => { expect(await refusal(sendAgainRetainedComposer(profile(p)))).toMatch(/found 0/); });
    await withPage(page(good(), [BODY, BODY]), async (p) => {
      expect(await refusal(sendAgainRetainedComposer(profile(p)))).toMatch(/found 2/);
      expect(await p.evaluate(() => (window as any).sends)).toBe(0);
    });
  }, 30_000);

  test('after Send again: composer closed (request id cleared) and the opened thread is the lost M thread; each miss named', async () => {
    const opened = { ...good(), deckThreadComposerOpen: false, deckThreadCreateRequestId: '', activeThreadId: REC, deckThreadTowerId: TH, deckThreadChannelId: CH };
    const want = { workspaceId: WS, recordId: REC, threadUuid: TH, channelId: CH };
    await withPage(page(opened, []), async (p) => { expect(await readOpenedThread(profile(p), want)).toEqual({ composerClosed: true, activeThreadIsRecord: true, towerThreadIsM: true, channelIsM: true, workspace: true }); });
    const misses: [Partial<Store>, string][] = [[{ deckThreadComposerOpen: true }, 'composerClosed'], [{ deckThreadComposerOpen: undefined }, 'composerClosed'], [{ deckThreadCreateRequestId: REC }, 'composerClosed'],
      [{ activeThreadId: randomUUID() }, 'activeThreadIsRecord'], [{ deckThreadTowerId: randomUUID() }, 'towerThreadIsM'], [{ deckThreadChannelId: randomUUID() }, 'channelIsM'], [{ currentWorkspace: { workspaceId: randomUUID() } }, 'workspace']];
    for (const [patch, key] of misses) await withPage(page({ ...opened, ...patch }, []), async (p) => { expect((await readOpenedThread(profile(p), want) as any)[key]).toBe(false); });
  }, 60_000);

  test('the check never returns the body', async () => {
    await withPage(page(good()), async (p) => { expect(JSON.stringify(await readRetainedThreadComposer(profile(p), input))).not.toContain(BODY); });
  }, 30_000);
});
