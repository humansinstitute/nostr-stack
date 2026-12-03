// Harness 49 rev2: M1-36 M1.10 failed closed on "removed member used streams (/)": the only frames were each profile's own Vite dev-client socket
// (ws://<web origin>/?token=…, {"type":"connected"} received / {"type":"ping"} sent). Sockets are judged from the route layer's open log, cross-checked
// with frames by exact URL; zero-frame allowed sockets and orphan frames fail closed; denied opens are counted separately. Pure: no server or browser.
import { describe, expect, test } from 'bun:test';
import { classifySockets, redactSocketUrl, streamsUsed } from './workflow/contract';

const WEB = 'http://127.0.0.1:47921';
const TOKEN = 'AbC123_x-yZ9';
const DEV = `ws://127.0.0.1:47921/?token=${TOKEN}`;
const RELAY = `ws://127.0.0.1:47917/`;
const CONNECTED = '{"type":"connected"}';
const PING = '{"type":"ping"}';
const at = '2026-12-03T17:17:00.000Z';
const open = (url: string, allowed = true) => ({ at, url, allowed });
const frame = (url: string, direction: string, payload: string) => ({ at, url, direction, payload });
const devFrames = (connected = 1, pings = 2) => [...Array(connected)].map(() => frame(DEV, 'received', CONNECTED)).concat([...Array(pings)].map(() => frame(DEV, 'sent', PING)));

describe('classifySockets rev2 (H49)', () => {
  test('genuine dev-client housekeeping: opens match connected frames, counted; nothing echoes the token', () => {
    const one = classifySockets([open(DEV)], devFrames(), WEB);
    expect(one).toEqual({ unverified: [], housekeeping: [{ socket: 'ws://127.0.0.1:47921/?token=<redacted>', opens: 1, received: 1, sent: 2 }], egressDenied: {} });
    expect(classifySockets([open(DEV), open(DEV)], devFrames(2, 10), WEB).housekeeping).toEqual([{ socket: 'ws://127.0.0.1:47921/?token=<redacted>', opens: 2, received: 2, sent: 10 }]);
    expect(classifySockets([open(`wss://web.example:8443/?token=${TOKEN}`)], [frame(`wss://web.example:8443/?token=${TOKEN}`, 'received', CONNECTED)], 'https://web.example:8443').unverified).toEqual([]);
    expect(JSON.stringify(one)).not.toContain(TOKEN);
  });

  test('zero-frame allowed sockets fail closed: local relay, Tower, and the dev socket itself', () => {
    for (const url of [RELAY, 'ws://127.0.0.1:47918/api/v4/stream', DEV]) {
      expect(classifySockets([open(url)], [], WEB).unverified).toEqual([expect.stringMatching(/\((not the profile web origin|path is not \/|query is not exactly the dev ws token|opened, no frames)\)$/)]);
    }
    expect(classifySockets([open(DEV)], [], WEB).unverified).toEqual(['ws://127.0.0.1:47921/?token=<redacted> (opened, no frames)']);
    expect(classifySockets([open(DEV), open(RELAY)], devFrames(), WEB).unverified).toEqual([expect.stringContaining('ws://127.0.0.1:47917/')]);
  });

  test('orphan frames (no observed allowed open) fail closed, including frames on a URL that was only denied', () => {
    expect(classifySockets([], devFrames(), WEB).unverified).toEqual(['ws://127.0.0.1:47921/?token=<redacted> (frames without an observed allowed open)']);
    expect(classifySockets([open(DEV, false)], devFrames(), WEB).unverified).toEqual([expect.stringContaining('frames without an observed allowed open')]);
    expect(classifySockets([open(`ws://127.0.0.1:47921/?token=OtherTok3n_1`)], devFrames(), WEB).unverified).toHaveLength(2);
  });

  test('open/connected count mismatch fails closed', () => {
    expect(classifySockets([open(DEV), open(DEV)], devFrames(1, 3), WEB).unverified).toEqual(['ws://127.0.0.1:47921/?token=<redacted> (connected frames 1 != allowed opens 2)']);
    expect(classifySockets([open(DEV)], devFrames(2, 3), WEB).unverified).toEqual([expect.stringContaining('connected frames 2 != allowed opens 1')]);
  });

  test('denied opens are counted separately (redacted), not streams', () => {
    const r = classifySockets([open('wss://relay.primal.net/', false), open('wss://relay.primal.net/', false), open(`wss://x.example/?k=${TOKEN}`, false), open(DEV)], devFrames(), WEB);
    expect(r.unverified).toEqual([]);
    expect(r.egressDenied).toEqual({ 'wss://relay.primal.net/': 2, 'wss://x.example/?k=<redacted>': 1 });
  });

  test('allowed sockets with housekeeping frames but wrong origin, path, query, hash or credentials fail closed', () => {
    const cases: [string, string][] = [
      [`ws://127.0.0.1:47918/?token=${TOKEN}`, 'not the profile web origin'],
      [`ws://127.0.0.1:47917/?token=${TOKEN}`, 'not the profile web origin'],
      [`ws://127.0.0.1:47920/?token=${TOKEN}`, 'not the profile web origin'],
      [`wss://127.0.0.1:47921/?token=${TOKEN}`, 'not the profile web origin'],
      [`ws://127.0.0.1:47921/api/v4/stream?token=${TOKEN}`, 'path is not /'],
      ['ws://127.0.0.1:47921/', 'query is not exactly the dev ws token'],
      [`ws://127.0.0.1:47921/?token=${TOKEN}&ws=1`, 'query is not exactly the dev ws token'],
      ['ws://127.0.0.1:47921/?token=bad%20token', 'query is not exactly the dev ws token'],
      [`ws://127.0.0.1:47921/?token=${TOKEN}#x`, 'credentials or hash'],
      [`ws://u:p@127.0.0.1:47921/?token=${TOKEN}`, 'credentials or hash'],
    ];
    for (const [url, reason] of cases) {
      const r = classifySockets([open(url)], [frame(url, 'received', CONNECTED), frame(url, 'sent', PING)], WEB);
      expect(r.unverified).toEqual([expect.stringContaining(reason)]);
      expect(JSON.stringify(r)).not.toContain(TOKEN);
    }
  });

  test('unknown payload, extra key, spacing, swapped or unknown direction and binary payloads fail closed', () => {
    const bad: [string, string][][] = [
      [['received', CONNECTED], ['received', '{"type":"update","updates":[]}']],
      [['received', '{"type":"connected","x":1}']],
      [['received', '{"type": "connected"}']],
      [['sent', CONNECTED], ['received', CONNECTED]],
      [['received', CONNECTED], ['received', PING]],
      [['received', CONNECTED], ['other', PING]],
      [['received', CONNECTED], ['sent', 'eyJ0eXBlIjoicGluZyJ9']],
    ];
    for (const frames of bad) expect(classifySockets([open(DEV)], frames.map(([d, p]) => frame(DEV, d, p)), WEB).unverified).toHaveLength(1);
    expect(classifySockets([open(DEV)], devFrames(), 'file:///x').unverified).toHaveLength(1);
  });

  test('redactSocketUrl keeps only scheme/host/path/query keys; HTTP streams stay fail-closed', () => {
    expect(redactSocketUrl(`ws://127.0.0.1:47921/?token=${TOKEN}&b=2#frag`)).toBe('ws://127.0.0.1:47921/?token=<redacted>&b=<redacted>#<redacted>');
    expect(redactSocketUrl('not a url')).toBe('unparseable');
    expect(streamsUsed([{ at, url: 'http://127.0.0.1:47918/api/v4/flightdeck-pg/workspaces/w/events' }], [])).toHaveLength(1);
  });
});
