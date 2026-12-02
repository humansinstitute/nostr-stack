import { describe, expect, test } from 'bun:test';
import { compileCatalogue, descriptorDigest, selectProvider } from '../src/source-snapshots/descriptor';

// Installation/package input, never an HTTP/app-supplied physical selector.
const descriptor = () => ({
  id: 'discussion-revisions', version: 1,
  schema_fingerprint: 'a'.repeat(64),
  acl: { evaluator: 'storage-read-v1', fingerprint: 'b'.repeat(64), entity: 'file' },
  parent: { relation: 'flightdeck_pg_files', id: 'id', workspace: 'workspace_id',
    channel: 'channel_id', scope: 'scope_id', revision: 'row_version', deleted: 'deleted_at', archived: 'archived_at' },
  child: { relation: 'flightdeck_pg_file_comments', id: 'id', workspace: 'workspace_id',
    parent: 'file_id', revision: 'row_version', deleted: 'deleted_at' },
  retention: { mode: 'unknown' },
});
const approved = (d = descriptor()) => ({ descriptor: d, checksum: descriptorDigest(d) });
const evaluator = { 'storage-read-v1': { fingerprint: 'b'.repeat(64), entities: ['file','doc'] } };

describe('trusted source descriptor compiler', () => {
  test('compiles bounded parameterized revision-only parent and retained-child reads', () => {
    const d = descriptor();
    const c = compileCatalogue([approved(d)], evaluator);
    const p = selectProvider(c, { provider_id: d.id, provider_version: 1, checksum: descriptorDigest(d) });
    expect(p.childSql).toContain('"workspace_id" = $1');
    expect(p.childSql).toContain('"file_id" = $2');
    expect(p.childSql).toContain('LIMIT $3');
    expect(p.childSql).toContain('"row_version"::text');
    expect(p.childSql).not.toContain('deleted_at" IS NULL');
    expect(p.childSql).not.toContain('body');
    expect(p.parentSql).toContain('"deleted_at" IS NULL');
    // Catalogue owns an immutable copy, including nested descriptor fields.
    d.child.relation = 'changed';
    expect(p.descriptor.child.relation).toBe('flightdeck_pg_file_comments');
    expect(Object.isFrozen(p.descriptor.child)).toBe(true);
    expect((c as any).set).toBeUndefined();
    c.forEach((_value,_key,lookup)=>expect((lookup as any).set).toBeUndefined());
  });
  test.each(['sql', 'plugin', 'url', 'projection', 'join', 'aggregate'])('rejects expanded grammar: %s', key => {
    const d = { ...descriptor(), [key]: 'untrusted' };
    expect(() => compileCatalogue([approved(d)], evaluator)).toThrow('descriptor_invalid');
  });
  test('rejects executable identifiers, checksum/ACL drift and mutable version reuse', () => {
    const bad = descriptor(); bad.child.relation = 'x; DELETE FROM users';
    expect(() => compileCatalogue([approved(bad)], evaluator)).toThrow('descriptor_invalid');
    expect(() => compileCatalogue([{ ...approved(), checksum: 'c'.repeat(64) }], evaluator)).toThrow('descriptor_checksum');
    expect(() => compileCatalogue([approved()], { 'storage-read-v1': { fingerprint: 'c'.repeat(64), entities: ['file','doc'] } })).toThrow('acl_unsupported');
    expect(() => compileCatalogue([approved(), approved()], evaluator)).toThrow('descriptor_duplicate');
    const unsupported=descriptor();unsupported.acl.entity='unreviewed';
    expect(() => compileCatalogue([approved(unsupported)],evaluator)).toThrow('acl_unsupported');
  });
  test('app declaration cannot choose physical tables, broaden projection or choose unknown revision', () => {
    const c = compileCatalogue([approved()], evaluator);
    const selection = { provider_id: descriptor().id, provider_version: 1, checksum: descriptorDigest(descriptor()) };
    expect(() => selectProvider(c, { ...selection, relation: 'secret' })).toThrow('descriptor_invalid');
    expect(() => selectProvider(c, { ...selection, projection: ['body'] })).toThrow('descriptor_invalid');
    expect(() => selectProvider(c, { ...selection, provider_version: 2 })).toThrow('provider_unavailable');
  });
  test('document discussion is a data instance of the same grammar/compiler', () => {
    const d = descriptor(); d.acl.entity = 'doc'; d.parent.relation = 'flightdeck_pg_docs';
    d.child.relation = 'flightdeck_pg_doc_comments'; d.child.parent = 'doc_id';
    expect(compileCatalogue([approved(d)], evaluator).size).toBe(1);
  });
});
