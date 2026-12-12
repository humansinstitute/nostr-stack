import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from 'nostr-tools';
import { getDb } from '../src/db';

const base = 'http://127.0.0.1:3100/api/v4/user/private/';
const owner = generateSecretKey();
const other = generateSecretKey();
const secret = nip44.v2.utils.getConversationKey(owner, getPublicKey(owner));
const seal = (data: string) => nip44.v2.encrypt(data, secret);
const write = (expected_revision: string, value: string) => ({ expected_revision, ciphertext: seal(value) });

function request(path: string, body?: object, signer = owner, tamper = false) {
  const method = body ? 'PUT' : 'GET';
  const tags = [['u', base + path], ['method', method]];
  const raw = JSON.stringify(body);
  if (body) tags.push(['payload', createHash('sha256').update(raw).digest('hex')]);
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: '' }, signer);
  const authorization = 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64');
  return fetch(base + path, { method, body: tamper ? raw + ' ' : raw, headers: { authorization, 'content-type': 'application/json' } });
}

test('account records survive disconnected edits and reject lost updates across devices', async () => {
  const sql = getDb();
  const npub = nip19.npubEncode(getPublicKey(owner));
  const device = generateSecretKey();
  const ws = nip19.npubEncode(getPublicKey(device));
  try {
    expect((await fetch(base + 'app')).status).toBe(401);
    const initial = write('0', 'profile v1');
    expect((await request('app/profile', initial, owner, true)).status).toBe(401);
    expect((await request('app/profile', { ...initial, grants: [] })).status).toBe(400);
    expect((await request('app/profile', { ...initial, ciphertext: 'plaintext' })).status).toBe(400);
    expect((await request('app/profile', { ...initial, ciphertext: 'a'.repeat(90001) })).status).toBe(413);
    expect((await request('app/profile', write('1', 'missing'))).status).toBe(409);
    const saved = await request('app/profile', initial);
    expect(saved.status).toBe(200);
    expect((await saved.json()).revision).toBe('1');
    expect((await request('app/profile', initial)).status).toBe(409);
    expect((await request('app/edit', write('0', 'pending at base 1'))).status).toBe(200);
    const results = await Promise.all(['local', 'second device'].map(v => request('app/profile', write('1', v))));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await request('app/profile', write('1', 'offline retry'))).status).toBe(409);
    expect((await (await request('app', undefined, other)).json()).items).toEqual([]);
    expect((await request('app/profile', write('2', 'other'), other)).status).toBe(409);
    expect((await (await request('elsewhere')).json()).items).toEqual([]);
    const reconnect = await request('app');
    expect(reconnect.headers.get('cache-control')).toContain('no-store');
    const { items } = await reconnect.json();
    expect(items.map((i: any) => [i.key, i.revision])).toEqual([['edit','1'], ['profile','2']]);
    expect(nip44.v2.decrypt(items[0].ciphertext, secret)).toBe('pending at base 1');
    expect((await request('app/ack', write('0', 'conflict'))).status).toBe(200);
    expect((await request('app/ack', write('1', 'applied after reconciliation'))).status).toBe(200);
    for (let i = 0; i < 14; i++) expect((await request('app/k' + i, initial)).status).toBe(200);
    const first = await (await request('app')).json();
    expect(first.items.length).toBe(16);
    const last = await (await request('app?after=' + first.next_after)).json();
    expect(last.next_after).toBeNull();
    expect(last.items.map((i: any) => i.key)).toEqual(['profile']);
    await sql`INSERT INTO account_private_records(owner_npub,namespace,key,ciphertext)
      SELECT ${npub}, 'quota', i::text, ${initial.ciphertext} FROM generate_series(1,1006) i`;
    const creates = await Promise.all(['one','two'].map(ns => request(ns + '/key', initial)));
    expect(creates.map(r => r.status).sort()).toEqual([200, 429]);
    expect((await request('app/profile', initial)).status).toBe(409);
    expect((await request('app/profile', write('2','updated at limit'))).status).toBe(200);
    await sql`INSERT INTO user_profiles(user_npub) VALUES (${npub})`;
    await sql`INSERT INTO user_workspace_keys(user_npub,workspace_owner_npub,ws_key_npub) VALUES (${npub},${npub},${ws})`;
    expect((await request('app', undefined, device)).status).toBe(403);
    expect((await request('app/edit', initial, device)).status).toBe(403);
  } finally {
    await sql`DELETE FROM account_private_records WHERE owner_npub IN (${npub},${nip19.npubEncode(getPublicKey(other))})`;
    await sql`DELETE FROM user_workspace_keys WHERE ws_key_npub = ${ws}`;
    await sql`DELETE FROM user_profiles WHERE user_npub = ${npub}`;
  }
});
