// Harness 36: READ-ONLY retrospective of the event-bound notification oracle over an EARLIER run's bot reply (e.g. M2-4).
// It never writes evidence, results or Tower rows and never changes the original step result: an earlier FAILED step stays FAILED.
// Rows written before the E1 push-title fix are expected to show the legacy `Flight Deck: <workspace name>` title (legacyTitleRows),
// which still fails in 'fixed' mode by design.
// Usage: bun scripts/encryption-isolation/notification-retrospective.ts <run-dir> <workspace-uuid> <reply-m-event-id> <t0>
// Output: counts, booleans and 8-character id prefixes only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CanaryScanner, type Canaries } from './workflow/canaries';
import { judgeNotifications, notificationOracleRaw } from './workflow/notification-oracle';

const [runDir, ws, replyM, t0] = process.argv.slice(2);
if (!runDir || !ws || !replyM || !t0) throw new Error('usage: notification-retrospective.ts <run-dir> <workspace-uuid> <reply-m-event-id> <t0>');
const config = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
const botNpub: string | undefined = config.autopilot?.botNpub ?? undefined;
if (!botNpub) throw new Error('run config has no autopilot.botNpub');
const scanner = new CanaryScanner(JSON.parse(readFileSync(join(runDir, 'private/canaries.json'), 'utf8')) as Canaries);
const raw = await notificationOracleRaw({ config, state }, { ws, bot_npub: botNpub, reply_m: replyM, t0 });
const verdict = judgeNotifications(raw, { ws, scanner, intendedMentions: 0, titleMode: 'fixed' });
console.log(JSON.stringify({
  retrospective: true,
  note: 'read-only re-evaluation; the original step result is unchanged',
  workspace: ws.slice(0, 8),
  reply_m: replyM.slice(0, 8),
  pass_under_h36: verdict.problems.length === 0,
  only_legacy_title_problems: verdict.problems.length > 0 && verdict.problems.length === verdict.legacyTitleRows,
  summary: verdict.summary,
  problems: verdict.problems,
}, null, 1));
