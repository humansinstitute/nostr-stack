import { randomUUID } from 'node:crypto';
import { snapshotLimits } from '../app-data/limits';
import { reject, type CompiledProvider } from './descriptor';

export type Reader = Readonly<{ actor: string; app: string; workspace: string; readVersion?: number }>;
export type Revision = Readonly<{ source_id: string; parent_id: string; revision: string; deleted: boolean }>;
export type SnapshotRow = Revision & Readonly<{ source_role: 'parent' | 'child' }>;
export type Parent = Readonly<{ source_id: string; revision: string; channel_id: string; scope_id: string }>;
export type Evidence = Readonly<{
  schemaFingerprint: string;
  // Proven by catalogue inspection: valid, nonpartial index whose leading keys
  // are exactly workspace + parent, and whose next key is child identity.
  retainedParentIndex: boolean;
  retention: 'unknown' | 'incomplete' | 'complete';
  retentionProvenance: string | null;
  retentionEpoch: string;
}>;
export interface SourceCut {
  evidence(provider: CompiledProvider): Promise<Evidence>;
  parent(provider: CompiledProvider, reader: Reader, parentId: string): Promise<Parent | null>;
  /** Must recheck app registration, signer membership, exact existing source ACL
   * evaluator and active scope/channel/parent lifecycle in this same cut. */
  access(provider: CompiledProvider, reader: Reader, parent: Parent): Promise<boolean>;
  children(provider: CompiledProvider, reader: Reader, parentId: string, limit: number): Promise<Revision[]>;
}
/** Platform-owned read-only adapter. Not a provider callback, app plugin, or HTTP
 * contract. Production integration must enforce restricted SELECT credentials,
 * repeatable-read/read-only + timeout, and verify installation evidence. */
export interface SourceReader {
  cut<T>(fn: (cut: SourceCut) => Promise<T>): Promise<T>;
}
type Capture = {
  reader: Reader; provider: string; parentId: string; accessScope: string;
  completed: boolean; activeReads: number; invalidated: boolean;
  retentionEpoch: string; expires: number; head: string; rows: readonly SnapshotRow[]; bytes: number;
};
type Ticket = { capture: string; offset: number };
export type Page = {
  head: string; rows: readonly SnapshotRow[]; after: string | null; complete: boolean;
  completeness: 'complete_retained'; recovery: 'full_recapture';
};
const quotaKey = (r: Reader) => JSON.stringify([r.actor, r.app, r.workspace]);
const equalReader = (a: Reader, b: Reader) => a.actor === b.actor && a.app === b.app && a.workspace === b.workspace && a.readVersion === b.readVersion;
const scope = (p: Parent) => JSON.stringify([p.source_id, p.scope_id, p.channel_id]);
const providerKey = (p: CompiledProvider) => p.checksum;
const validRevision = (s: unknown): s is string => typeof s === 'string' && /^[1-9][0-9]{0,18}$/.test(s) && BigInt(s) <= 9223372036854775807n;
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s);

/** Finite process-local materialization, separate from source read authority.
 * Restart loses all captures: callers must recapture, never infer a delta token.
 * No engine instance is installed in the server in this review slice.
 */
export class SourceSnapshotEngine {
  private captures = new Map<string, Capture>();
  private tickets = new Map<string, Ticket>();
  private reservations = new Map<string, number>();
  private reservedBytes = 0;
  private retainedBytes = 0;
  static readonly maxResidentBytes = 128_000_000;
  constructor(private readonly source: SourceReader, private readonly now: () => number = Date.now) {}

  private sweep() {
    for (const [id, c] of this.captures) if (c.expires <= this.now()) this.drop(id);
  }
  private drop(id: string) {
    const c = this.captures.get(id);
    if (c) {
      c.invalidated = true;
      // Authorization failure or expiry can race another read. Remove tickets
      // immediately, but keep its resident bytes/slot charged until all pins exit.
      if (c.activeReads === 0) {
        this.retainedBytes -= c.bytes;
        this.captures.delete(id);
      }
    }
    for (const [ticket, value] of this.tickets) if (value.capture === id) this.tickets.delete(ticket);
  }
  private async authorize(cut: SourceCut, p: CompiledProvider, reader: Reader, parentId: string) {
    const parent = await cut.parent(p, reader, parentId);
    if (!parent || !await cut.access(p, reader, parent)) reject('unavailable');
    if (parent.source_id !== parentId || !validRevision(parent.revision) || !uuid(parent.scope_id) || !uuid(parent.channel_id)) reject('source_invalid');
    const evidence = await cut.evidence(p);
    if (evidence.schemaFingerprint !== p.descriptor.schema_fingerprint) reject('schema_changed');
    if (!evidence.retainedParentIndex) reject('source_unindexed');
    if (p.descriptor.retention.mode !== 'retained_at_install' || evidence.retention !== 'complete' || !evidence.retentionProvenance || !evidence.retentionEpoch) reject('retention_incomplete');
    return { parent, evidence };
  }
  private validate(reader: Reader, parentId: string, limit: number) {
    if (!uuid(reader.workspace) || !uuid(parentId) || !reader.actor || !reader.app || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) reject('invalid_request');
  }
  async capture(reader: Reader, p: CompiledProvider, parentId: string, limit = 200): Promise<Page> {
    this.validate(reader, parentId, limit); this.sweep();
    const bounds = snapshotLimits();
    // Reserve before the first await: concurrent captures cannot evade quota.
    const key = quotaKey(reader);
    const pending = [...this.reservations.values()].reduce((a, b) => a + b, 0);
    const pressured = () =>
      [...this.captures.values()].filter(c => quotaKey(c.reader) === key).length + (this.reservations.get(key) ?? 0) >= bounds.per_actor_quota ||
      this.captures.size + pending >= 128 ||
      this.reservedBytes + this.retainedBytes + bounds.max_bytes > SourceSnapshotEngine.maxResidentBytes;
    // Map insertion order is capture age. Only this quota reader's completed,
    // idle captures may fund admission; profiles share quota, not page access.
    for (const [id, c] of this.captures) {
      if (!pressured()) break;
      if (quotaKey(c.reader) === key && c.completed && c.activeReads === 0) this.drop(id);
    }
    if (pressured()) reject('snapshot_quota');
    this.reservedBytes += bounds.max_bytes;
    this.reservations.set(key, (this.reservations.get(key) ?? 0) + 1);
    try {
      const capture = await this.source.cut(async cut => {
        const { parent, evidence } = await this.authorize(cut, p, reader, parentId);
        // Parent consumes one row of the reviewed finite row bound.
        const children = await cut.children(p, reader, parentId, bounds.max_rows);
        if (children.length >= bounds.max_rows) reject('snapshot_limit');
        const rows: SnapshotRow[] = [{ source_role: 'parent', source_id: parent.source_id, parent_id: parentId, revision: parent.revision, deleted: false }];
        const seen = new Set<string>();
        for (const row of children) {
          if (!uuid(row.source_id) || row.parent_id !== parentId || !validRevision(row.revision) || typeof row.deleted !== 'boolean' || seen.has(row.source_id)) reject('source_invalid');
          seen.add(row.source_id);
          // Whitelist projection even if an adapter accidentally returns bodies.
          rows.push({ source_role: 'child', source_id: row.source_id, parent_id: parentId, revision: row.revision, deleted: row.deleted });
        }
        const bytes = Buffer.byteLength(JSON.stringify(rows));
        if (bytes > bounds.max_bytes) reject('snapshot_limit');
        return { completed: false, activeReads: 0, invalidated: false, reader: { ...reader }, provider: providerKey(p), parentId, accessScope: scope(parent), retentionEpoch: evidence.retentionEpoch,
          expires: this.now() + bounds.expiry_seconds * 1000, head: randomUUID(), rows: structuredClone(rows), bytes };
      });
      // Recheck current access after materialization, before releasing first page.
      await this.check(reader, p, capture);
      const id = randomUUID(); this.captures.set(id, capture); this.retainedBytes += capture.bytes;
      return this.page(id, capture, 0, limit);
    } finally {
      this.reservedBytes -= bounds.max_bytes;
      const remaining = (this.reservations.get(key) ?? 1) - 1;
      if (remaining) this.reservations.set(key, remaining); else this.reservations.delete(key);
    }
  }
  private async check(reader: Reader, p: CompiledProvider, c: Capture) {
    await this.source.cut(async cut => {
      const current = await this.authorize(cut, p, reader, c.parentId);
      if (scope(current.parent) !== c.accessScope || current.evidence.retentionEpoch !== c.retentionEpoch) reject('access_changed');
    });
    if (c.expires <= this.now()) reject('reset_required');
  }
  async read(reader: Reader, p: CompiledProvider, parentId: string, after: string, limit = 200): Promise<Page> {
    this.validate(reader, parentId, limit); this.sweep();
    const ticket = this.tickets.get(after), c = ticket && this.captures.get(ticket.capture);
    if (!ticket || !c) reject('reset_required');
    if (!equalReader(reader, c.reader) || c.provider !== providerKey(p) || c.parentId !== parentId) reject('unavailable');
    c.activeReads++;
    try {
      await this.check(reader, p, c);
      // Another read may have invalidated this capture while checking access.
      if (c.invalidated) reject('reset_required');
      return this.page(ticket.capture, c, ticket.offset, limit);
    } catch (error) { this.drop(ticket.capture); throw error; }
    finally {
      c.activeReads--;
      if (c.invalidated) this.drop(ticket.capture);
    }
  }
  private page(id: string, c: Capture, offset: number, limit: number): Page {
    const rows = structuredClone(c.rows.slice(offset, offset + limit));
    const next = offset + rows.length;
    let after: string | null = null;
    if (next < c.rows.length) {
      // Stable ticket per offset bounds ticket storage under repeated reads.
      after = [...this.tickets].find(([, t]) => t.capture === id && t.offset === next)?.[0] ?? randomUUID();
      this.tickets.set(after, { capture: id, offset: next });
    }
    if (after === null) c.completed = true;
    return { head: c.head, rows, after, complete: after === null, completeness: 'complete_retained', recovery: 'full_recapture' };
  }
}
