import { createHash } from 'node:crypto';

export class SourceSnapshotError extends Error {
  constructor(public readonly code: string) { super(code); }
}
export const reject = (code: string): never => { throw new SourceSnapshotError(code); };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function closed(v: unknown, keys: string[]): asserts v is Record<string, unknown> {
  if (!object(v) || Object.keys(v).some(k => !keys.includes(k)) || keys.some(k => !Object.hasOwn(v, k))) reject('descriptor_invalid');
}
function identifier(v: unknown): string {
  if (typeof v !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(v)) reject('descriptor_invalid');
  return `"${v}"`;
}
const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (object(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
export const descriptorDigest = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
function freeze<T>(v: T): T {
  if (v && typeof v === 'object') { for (const child of Object.values(v)) freeze(child); Object.freeze(v); }
  return v;
}
type Parent = { relation: string; id: string; workspace: string; channel: string; scope: string; revision: string; deleted: string; archived: string };
type Child = { relation: string; id: string; workspace: string; parent: string; revision: string; deleted: string };
export type Descriptor = {
  id: string; version: number; schema_fingerprint: string;
  acl: { evaluator: string; fingerprint: string; entity: string };
  parent: Parent; child: Child;
  // The baseline is retained rows at installation, never lifetime history.
  retention: { mode: 'unknown' | 'retained_at_install' };
};
export type CompiledProvider = Readonly<{
  descriptor: Descriptor; checksum: string; parentSql: string; childSql: string;
}>;
export type Selection = { provider_id: string; provider_version: number; checksum: string };

/** Called only by trusted installation bootstrap, never from an app declaration.
 * evaluatorFingerprints comes from platform code, not the descriptor package.
 * This compiler provides no registration or activation route.
 */
export function compileCatalogue(entries: readonly unknown[], evaluatorFingerprints: Readonly<Record<string, { fingerprint: string; entities: readonly string[] }>>): ReadonlyMap<string, CompiledProvider> {
  if (!Array.isArray(entries) || entries.length > 64) reject('descriptor_invalid');
  const result = new Map<string, CompiledProvider>();
  for (const entry of entries) {
    closed(entry, ['descriptor', 'checksum']);
    const d = entry.descriptor;
    closed(d, ['id', 'version', 'schema_fingerprint', 'acl', 'parent', 'child', 'retention']);
    if (typeof d.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(d.id) || !Number.isSafeInteger(d.version) || (d.version as number) < 1 || !hash(d.schema_fingerprint)) reject('descriptor_invalid');
    closed(d.acl, ['evaluator', 'fingerprint', 'entity']);
    if (typeof d.acl.evaluator !== 'string' || !hash(d.acl.fingerprint) || typeof d.acl.entity !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(d.acl.entity)) reject('descriptor_invalid');
    if (!Object.hasOwn(evaluatorFingerprints, d.acl.evaluator as string) || (evaluatorFingerprints[d.acl.evaluator as string].fingerprint !== d.acl.fingerprint || !evaluatorFingerprints[d.acl.evaluator as string].entities.includes(d.acl.entity as string))) reject('acl_unsupported');
    closed(d.parent, ['relation', 'id', 'workspace', 'channel', 'scope', 'revision', 'deleted', 'archived']);
    closed(d.child, ['relation', 'id', 'workspace', 'parent', 'revision', 'deleted']);
    for (const relation of [d.parent, d.child]) {
      Object.values(relation).forEach(identifier);
      const columns = Object.entries(relation).filter(([k]) => k !== 'relation').map(([, v]) => v);
      if (new Set(columns).size !== columns.length) reject('descriptor_invalid');
    }
    closed(d.retention, ['mode']);
    if (!['unknown', 'retained_at_install'].includes(d.retention.mode as string)) reject('retention_unsupported');
    if (!hash(entry.checksum) || descriptorDigest(d) !== entry.checksum) reject('descriptor_checksum');
    const key = `${d.id}:${d.version}`;
    if (result.has(key)) reject('descriptor_duplicate');
    const p = d.parent, c = d.child, q = identifier;
    const parentSql = `SELECT ${q(p.id)}::text AS source_id, ${q(p.revision)}::text AS revision, ${q(p.channel)}::text AS channel_id, ${q(p.scope)}::text AS scope_id FROM public.${q(p.relation)} WHERE ${q(p.workspace)} = $1 AND ${q(p.id)} = $2 AND ${q(p.deleted)} IS NULL AND ${q(p.archived)} IS NULL LIMIT 1`;
    // No tombstone filter: roots and all retained cascade replies participate.
    const childSql = `SELECT ${q(c.id)}::text AS source_id, ${q(c.parent)}::text AS parent_id, ${q(c.revision)}::text AS revision, (${q(c.deleted)} IS NOT NULL) AS deleted FROM public.${q(c.relation)} WHERE ${q(c.workspace)} = $1 AND ${q(c.parent)} = $2 ORDER BY ${q(c.id)} LIMIT $3`;
    result.set(key, freeze({ descriptor: structuredClone(d) as Descriptor, checksum: entry.checksum as string, parentSql, childSql }));
  }
  // A frozen Map still has working set/delete methods. Expose only closures.
  const catalogue: ReadonlyMap<string, CompiledProvider> = Object.freeze({
    get size() { return result.size; },
    get: (key: string) => result.get(key), has: (key: string) => result.has(key),
    entries: () => result.entries(), keys: () => result.keys(), values: () => result.values(),
    [Symbol.iterator]: () => result[Symbol.iterator](),
    forEach: (fn: (value: CompiledProvider, key: string, map: ReadonlyMap<string, CompiledProvider>) => void, thisArg?: unknown) => result.forEach((v, k) => fn.call(thisArg, v, k, catalogue)),
  });
  return catalogue;
}

/** App declarations can select only one exact immutable installation entry. */
export function selectProvider(catalogue: ReadonlyMap<string, CompiledProvider>, input: unknown): CompiledProvider {
  closed(input, ['provider_id', 'provider_version', 'checksum']);
  if (typeof input.provider_id !== 'string' || !Number.isSafeInteger(input.provider_version) || !hash(input.checksum)) reject('descriptor_invalid');
  const p = catalogue.get(`${input.provider_id}:${input.provider_version}`);
  if (!p || p.checksum !== input.checksum) reject('provider_unavailable');
  return p;
}
