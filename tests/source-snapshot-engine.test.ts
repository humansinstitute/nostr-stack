import { describe, expect, test } from 'bun:test';
import { compileCatalogue, descriptorDigest } from '../src/source-snapshots/descriptor';
import { SourceSnapshotEngine, type SourceReader, type Evidence, type Parent, type Revision } from '../src/source-snapshots/engine';

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const reader = { actor: 'fixture-actor', app: 'fixture-app', workspace: id(1) };
function fixture(kind: 'file' | 'doc') {
  const d = {
    id: `${kind}-discussion`, version: 1, schema_fingerprint: 'a'.repeat(64),
    acl: { evaluator: 'storage-read-v1', fingerprint: 'b'.repeat(64), entity: kind },
    parent: { relation: `flightdeck_pg_${kind === 'doc' ? 'docs' : 'files'}`, id: 'id', workspace: 'workspace_id', channel: 'channel_id', scope: 'scope_id', revision: 'row_version', deleted: 'deleted_at', archived: 'archived_at' },
    child: { relation: `flightdeck_pg_${kind}_comments`, id: 'id', workspace: 'workspace_id', parent: `${kind}_id`, revision: 'row_version', deleted: 'deleted_at' },
    retention: { mode: 'retained_at_install' },
  };
  const p = compileCatalogue([{ descriptor: d, checksum: descriptorDigest(d) }], { 'storage-read-v1': { fingerprint: 'b'.repeat(64), entities: ['file','doc'] } }).values().next().value!;
  let parent: Parent | null = { source_id: id(2), revision: '9007199254740993', channel_id: id(3), scope_id: id(4) };
  let rows: Revision[] = [
    { source_id: id(5), parent_id: id(2), revision: '3', deleted: true },
    { source_id: id(6), parent_id: id(2), revision: '2', deleted: true },
    { source_id: id(7), parent_id: id(2), revision: '4', deleted: false },
  ];
  let allowed = true, time = 0;
  let evidence: Evidence = { schemaFingerprint: d.schema_fingerprint, retainedParentIndex: true, retention: 'complete', retentionProvenance: 'fixture-only:no-physical-purge', retentionEpoch: '1' };
  let afterChildren: (() => void) | undefined;
  let beforeCut: (() => Promise<void>) | undefined;
  let cuts = 0;
  // Deterministic transaction model, NOT a Postgres/real-source acceptance test.
  const source: SourceReader = { async cut(fn) {
    cuts++;
    await beforeCut?.();
    const cut = structuredClone({ parent, rows, evidence, allowed });
    return fn({
      parent: async () => cut.parent,
      access: async () => cut.allowed,
      evidence: async () => cut.evidence,
      children: async (_p, _r, _id, bound) => { afterChildren?.(); return cut.rows.slice(0, bound); },
    });
  } };
  const engine = new SourceSnapshotEngine(source, () => time);
  return { engine, p, get parent() { return parent; }, set parent(v) { parent = v; },
    get rows() { return rows; }, set rows(v) { rows = v; },
    set allowed(v: boolean) { allowed = v; }, get evidence() { return evidence; }, set evidence(v) { evidence = v; },
    set beforeCut(v: (() => Promise<void>) | undefined) { beforeCut = v; },
    set time(v: number) { time = v; }, set afterChildren(v: (() => void) | undefined) { afterChildren = v; }, get cuts() { return cuts; } };
}

describe.each(['file', 'doc'] as const)('%s composite execution contract (transaction model)', kind => {
  test('one immutable cut retains deleted cascades and exact decimals; app alone reduces old token', async () => {
    const f = fixture(kind);
    f.afterChildren = () => { f.rows = f.rows.map(r => ({ ...r, revision: '99' })); f.parent = { ...f.parent!, revision: '9007199254740994' }; };
    const first = await f.engine.capture(reader, f.p, id(2), 2);
    const second = await f.engine.read(reader, f.p, id(2), first.after!, 2);
    expect(second.head).toBe(first.head);
    expect(second.complete).toBe(true);
    const all = [...first.rows, ...second.rows];
    expect(all.filter(r => r.deleted).length).toBe(2);
    // Compatibility reduction exists in this fixture only, never the engine.
    expect(all.reduce((sum, row) => sum + BigInt(row.revision), 0n)).toBe(9007199254741002n);
    f.afterChildren = undefined;
    const fresh = await f.engine.capture(reader, f.p, id(2));
    expect(fresh.head).not.toBe(first.head);
    expect(fresh.rows[0]!.revision).toBe('9007199254740994');
    expect(fresh.rows[1]!.revision).toBe('99');
  });
  test('revocation between pages reveals no retained payload and invalidates capture', async () => {
    const f = fixture(kind), first = await f.engine.capture(reader, f.p, id(2), 1);
    f.allowed = false;
    await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow('unavailable');
    f.allowed = true;
    await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow('reset_required');
  });
  test('move, parent deletion and post-capture revoke fail before first release', async () => {
    const f = fixture(kind), first = await f.engine.capture(reader, f.p, id(2), 1);
    f.parent = { ...f.parent!, channel_id: id(90) };
    await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow('access_changed');
    f.parent = null;
    await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('unavailable');
    const g = fixture(kind); g.afterChildren = () => { g.allowed = false; };
    await expect(g.engine.capture(reader, g.p, id(2))).rejects.toThrow('unavailable');
  });
  test('schema drift, partial-only index and missing/purged retention fail closed', async () => {
    for (const change of [
      { schemaFingerprint: 'c'.repeat(64) }, { retainedParentIndex: false },
      { retention: 'unknown' as const }, { retention: 'incomplete' as const }, { retentionProvenance: null },
    ]) {
      const f = fixture(kind); f.evidence = { ...f.evidence, ...change };
      await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow();
    }
    const f = fixture(kind), first = await f.engine.capture(reader, f.p, id(2), 1);
    f.evidence = { ...f.evidence, retentionEpoch: '2' };
    await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow('access_changed');
  });
  test('binds cursor to actor/app/workspace/provider/parent and never mutates snapshot via output', async () => {
    const f = fixture(kind), first = await f.engine.capture(reader, f.p, id(2), 1);
    for (const r of [{ ...reader, actor: 'other' }, { ...reader, app: 'other' }, { ...reader, workspace: id(99) }])
      await expect(f.engine.read(r, f.p, id(2), first.after!)).rejects.toThrow('unavailable');
    await expect(f.engine.read(reader, { ...f.p, checksum: 'c'.repeat(64) }, id(2), first.after!)).rejects.toThrow('unavailable');
    await expect(f.engine.read(reader, f.p, id(99), first.after!)).rejects.toThrow('unavailable');
    const page = await f.engine.read(reader, f.p, id(2), first.after!, 1);
    (page.rows[0] as any).revision = '123';
    expect((await f.engine.read(reader, f.p, id(2), first.after!, 1)).rows[0]!.revision).toBe('3');
  });
  test('expiry, malformed revisions and duplicate child IDs never return partial exact claim', async () => {
    const f = fixture(kind), first = await f.engine.capture(reader, f.p, id(2), 1);
    f.time = 3_600_000;
    await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow('reset_required');
    const g = fixture(kind); g.rows = [...g.rows, g.rows[0]!];
    await expect(g.engine.capture(reader, g.p, id(2))).rejects.toThrow('source_invalid');
    g.rows = [{ ...g.rows[0]!, revision: 9007199254740992 as any }];
    await expect(g.engine.capture(reader, g.p, id(2))).rejects.toThrow('source_invalid');
  });
  test('bounded row capture and concurrent quota reservations', async () => {
    const f = fixture(kind); f.rows = Array.from({ length: 2000 }, (_, i) => ({ source_id: id(i + 10), parent_id: id(2), revision: '1', deleted: false }));
    await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('snapshot_limit');
    f.rows = [];
    const results = await Promise.allSettled(Array.from({ length: 17 }, () => f.engine.capture(reader, f.p, id(2))));
    expect(results.filter(r => r.status === 'fulfilled').length).toBe(16);
    expect(results.filter(r => r.status === 'rejected').length).toBe(1);
  });
  test('aggregate byte reservations span readers and role-qualified identities survive UUID collision',async()=>{
    const f=fixture(kind);
    const outcomes=await Promise.allSettled(Array.from({length:17},(_,i)=>f.engine.capture({...reader,actor:`actor-${i}`},f.p,id(2))));
    expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(16);
    expect(outcomes.filter(r=>r.status==='rejected')).toHaveLength(1);
    const g=fixture(kind);g.rows=[{source_id:id(2),parent_id:id(2),revision:'1',deleted:false}];
    const page=await g.engine.capture(reader,g.p,id(2));
    expect(page.rows.map(r=>r.source_role)).toEqual(['parent','child']);
  });
  test('200 sequential completed captures reclaim oldest while resident tickets replay exactly', async () => {
    const f = fixture(kind);
    const first = await f.engine.capture(reader, f.p, id(2), 2);
    const final = await f.engine.read(reader, f.p, id(2), first.after!, 2);
    expect(await f.engine.read(reader, f.p, id(2), first.after!, 2)).toEqual(final);
    for (let i = 0; i < 15; i++) await f.engine.capture(reader, f.p, id(2));
    expect(await f.engine.read(reader, f.p, id(2), first.after!, 2)).toEqual(final);
    await f.engine.capture(reader, f.p, id(2));
    await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow('reset_required');
    for (let i = 0; i < 200; i++) expect((await f.engine.capture(reader, f.p, id(2))).complete).toBe(true);
  });
  test('profiles share incomplete quota but retain exact profile ticket binding', async () => {
    const f = fixture(kind);
    const first = await f.engine.capture({ ...reader, readVersion: 1 }, f.p, id(2), 1);
    for (let i = 0; i < 15; i++) await f.engine.capture({ ...reader, readVersion: i + 2 }, f.p, id(2), 1);
    await expect(f.engine.capture({ ...reader, readVersion: 99 }, f.p, id(2))).rejects.toThrow('snapshot_quota');
    await expect(f.engine.read({ ...reader, readVersion: 2 }, f.p, id(2), first.after!)).rejects.toThrow('unavailable');
    await f.engine.read({ ...reader, readVersion: 1 }, f.p, id(2), first.after!);
    await f.engine.capture({ ...reader, readVersion: 99 }, f.p, id(2));
    await expect(f.engine.read({ ...reader, readVersion: 1 }, f.p, id(2), first.after!)).rejects.toThrow('reset_required');
  });
  test('60 and 200 distinct visible parents can each be captured and refreshed', async () => {
    for (const count of [60, 200]) {
      const f = fixture(kind); f.rows = [];
      for (let refresh = 0; refresh < 2; refresh++) {
        for (let i = 0; i < count; i++) {
          const parentId = id(i + 100);
          f.parent = { ...f.parent!, source_id: parentId };
          const page = await f.engine.capture(reader, f.p, parentId);
          expect(page.complete).toBe(true);
          expect(page.rows[0]!.source_id).toBe(parentId);
        }
      }
      expect((f.engine as any).captures.size).toBe(16);
    }
  });
  test('concurrent reservations across profiles share the same 16 slots', async () => {
    const f = fixture(kind);
    const results = await Promise.allSettled(Array.from({ length: 17 }, (_, i) =>
      f.engine.capture({ ...reader, readVersion: i + 1 }, f.p, id(2), 1)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(16);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect((f.engine as any).reservedBytes).toBe(0);
    expect((f.engine as any).reservations.size).toBe(0);
  });
  test('expiry and failed authorization keep bytes charged until all read pins exit', async () => {
    for (const expire of [true, false]) {
      const f = fixture(kind);
      const first = await f.engine.capture(reader, f.p, id(2), 2);
      await f.engine.read(reader, f.p, id(2), first.after!);
      const state = f.engine as any, bytes = state.retainedBytes;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      f.beforeCut = () => gate;
      const pinned = f.engine.read(reader, f.p, id(2), first.after!);
      f.beforeCut = undefined;
      if (expire) f.time = 3_600_000;
      else f.allowed = false;
      await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow(expire ? 'reset_required' : 'unavailable');
      expect(state.retainedBytes).toBe(bytes);
      expect(state.captures.size).toBe(1);
      expect(state.tickets.size).toBe(0);
      release();
      await expect(pinned).rejects.toThrow(expire ? 'reset_required' : 'unavailable');
      expect(state.retainedBytes).toBe(0);
      expect(state.captures.size).toBe(0);
    }
  });
  test('expiry during initial authorization releases the full reservation', async () => {
    const f = fixture(kind);
    let calls = 0;
    f.beforeCut = async () => { if (++calls === 2) f.time = 3_600_000; };
    await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('reset_required');
    const state = f.engine as any;
    expect(state.retainedBytes).toBe(0);
    expect(state.reservedBytes).toBe(0);
    expect(state.reservations.size).toBe(0);
    f.beforeCut = undefined;
    expect((await f.engine.capture(reader, f.p, id(2))).complete).toBe(true);
  });
  test('incomplete residents and pending captures share one quota across profiles', async () => {
    const f = fixture(kind);
    for (let i = 0; i < 15; i++) await f.engine.capture({ ...reader, readVersion: i + 1 }, f.p, id(2), 1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.beforeCut = () => gate;
    const pending = f.engine.capture({ ...reader, readVersion: 20 }, f.p, id(2), 1);
    await expect(f.engine.capture({ ...reader, readVersion: 21 }, f.p, id(2))).rejects.toThrow('snapshot_quota');
    release(); f.beforeCut = undefined;
    expect((await pending).complete).toBe(false);
    await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('snapshot_quota');
  });
  test('global pressure never reclaims other actor/app/workspace or incomplete captures', async () => {
    const f = fixture(kind);
    const scopes = Array.from({ length: 128 }, (_, i) => ({ ...reader, actor: `actor-${i}` }));
    const first = await f.engine.capture(scopes[0]!, f.p, id(2), 2);
    const final = await f.engine.read(scopes[0]!, f.p, id(2), first.after!);
    for (const r of scopes.slice(1)) await f.engine.capture(r, f.p, id(2), 1);
    for (const r of [{ ...reader, actor: 'new' }, { ...scopes[0]!, app: 'other' }, { ...scopes[0]!, workspace: id(99) }])
      await expect(f.engine.capture(r, f.p, id(2))).rejects.toThrow('snapshot_quota');
    expect(await f.engine.read(scopes[0]!, f.p, id(2), first.after!)).toEqual(final);
    await expect(f.engine.capture(scopes[1]!, f.p, id(2))).rejects.toThrow('snapshot_quota');
    await f.engine.capture(scopes[0]!, f.p, id(2));
    await expect(f.engine.read(scopes[0]!, f.p, id(2), first.after!)).rejects.toThrow('reset_required');
  });
  test('completed capture stays pinned during concurrent page authorization', async () => {
    const f = fixture(kind);
    const first = await f.engine.capture(reader, f.p, id(2), 2);
    const final = await f.engine.read(reader, f.p, id(2), first.after!);
    for (let i = 0; i < 15; i++) await f.engine.capture(reader, f.p, id(2), 1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.beforeCut = () => gate;
    const replay = f.engine.read(reader, f.p, id(2), first.after!);
    await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('snapshot_quota');
    release(); f.beforeCut = undefined;
    expect(await replay).toEqual(final);
    await f.engine.capture(reader, f.p, id(2));
    await expect(f.engine.read(reader, f.p, id(2), first.after!)).rejects.toThrow('reset_required');
  });
  test('expiry invalidates tickets but charges pinned bytes until the read exits', async () => {
    const f = fixture(kind);
    const first = await f.engine.capture(reader, f.p, id(2), 2);
    await f.engine.read(reader, f.p, id(2), first.after!);
    const state = f.engine as any, bytes = state.retainedBytes;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.beforeCut = () => gate;
    const replay = f.engine.read(reader, f.p, id(2), first.after!);
    const ceiling = SourceSnapshotEngine.maxResidentBytes;
    (SourceSnapshotEngine as any).maxResidentBytes = 8_000_000;
    try {
      f.time = 3_600_000;
      await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('snapshot_quota');
      expect(state.retainedBytes).toBe(bytes);
      expect(state.captures.size).toBe(1);
      expect(state.tickets.size).toBe(0);
      release(); f.beforeCut = undefined;
      await expect(replay).rejects.toThrow('reset_required');
      expect(state.retainedBytes).toBe(0);
      expect(state.captures.size).toBe(0);
      expect((await f.engine.capture(reader, f.p, id(2))).complete).toBe(true);
    } finally { release(); (SourceSnapshotEngine as any).maxResidentBytes = ceiling; }
  });
  test('byte pressure reclaims only own completed bytes and releases failed reservations exactly', async () => {
    const f = fixture(kind);
    const first = await f.engine.capture(reader, f.p, id(2), 2);
    await f.engine.read(reader, f.p, id(2), first.after!);
    const state = f.engine as any;
    const bytes = state.retainedBytes;
    const ceiling = SourceSnapshotEngine.maxResidentBytes;
    // Scale the aggregate budget to one full default reservation plus one capture.
    (SourceSnapshotEngine as any).maxResidentBytes = 8_000_000 + bytes - 1;
    try {
      await expect(f.engine.capture({ ...reader, actor: 'other' }, f.p, id(2))).rejects.toThrow('snapshot_quota');
      expect(state.retainedBytes).toBe(bytes);
      f.allowed = false;
      await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('unavailable');
      expect(state.retainedBytes).toBe(0);
      expect(state.reservedBytes).toBe(0);
      expect(state.reservations.size).toBe(0);
      expect(state.tickets.size).toBe(0);
      f.allowed = true;
      const incomplete = await f.engine.capture(reader, f.p, id(2), 1);
      await expect(f.engine.capture(reader, f.p, id(2))).rejects.toThrow('snapshot_quota');
      expect(state.retainedBytes).toBe(bytes);
      await f.engine.read(reader, f.p, id(2), incomplete.after!);
      await f.engine.capture(reader, f.p, id(2));
      expect(state.retainedBytes).toBe(bytes);
      expect(state.reservedBytes).toBe(0);
    } finally { (SourceSnapshotEngine as any).maxResidentBytes = ceiling; }
  });
  test('byte overflow rejects without a partial exact response',async()=>{
    const previous=process.env.NSTACK_APP_DATA_SNAPSHOT_MAX_BYTES;
    process.env.NSTACK_APP_DATA_SNAPSHOT_MAX_BYTES='65536';
    try {
      const f=fixture(kind);f.rows=Array.from({length:600},(_,i)=>({source_id:id(i+10),parent_id:id(2),revision:'1',deleted:false}));
      await expect(f.engine.capture(reader,f.p,id(2))).rejects.toThrow('snapshot_limit');
    } finally {if(previous===undefined)delete process.env.NSTACK_APP_DATA_SNAPSHOT_MAX_BYTES;else process.env.NSTACK_APP_DATA_SNAPSHOT_MAX_BYTES=previous;}
  });
});
