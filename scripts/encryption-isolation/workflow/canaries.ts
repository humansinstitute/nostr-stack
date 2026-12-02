// Run-private synthetic canaries and a scanner that finds them in server-visible bytes.
//
// A canary is a random phrase `enciso <label> <24 hex>` placed in encrypted content through the UI.
// If it appears in a request body, database dump, storage object or log, plaintext escaped the client.
// Plaintext can escape transformed, not only raw, so each canary yields several needles:
//   - the full phrase, its `enciso <label>` prefix (truncated previews) and the head and tail 16 hex of
//     the unguessable suffix (search indexes such as tsvector lexemes, partial copies);
//   - each needle as raw text, JSON-escaped, URL-encoded, form-encoded, hex, and base64 / base64url at
//     all three byte alignments inside a larger encoded payload.
// Text needles match case-insensitively; base64 needles match exactly. Content is also scanned after
// bounded normalisation: \uXXXX and HTML entity decoding with NBSP folded to space, UTF-16LE views, and
// gzip members (raw inflate tolerant of truncation and trailing bytes).
//
// Limits: this detects copies and common encodings of the phrase. It cannot detect semantic
// exfiltration (a paraphrase, a summary or a re-encryption under another key).
import { createHash, randomBytes } from 'node:crypto';
import { constants as zlibConstants, inflateRawSync } from 'node:zlib';

export const CANARY_IDS = [
  'message', 'taskTitle', 'taskBody', 'docTitle', 'docBody', 'editByB', 'postRollMessage', 'docEditByB', 'postRevokeWriteByB', 'afterRevokeByA', 'lostAckMessage', 'botFact',
] as const;
export type CanaryId = typeof CANARY_IDS[number];
export type Canaries = Record<CanaryId, string>;

function phrase(label: string): string {
  return `enciso ${label} ${randomBytes(12).toString('hex')}`;
}

export function generateCanaries(): Canaries {
  return Object.fromEntries(CANARY_IDS.map((id) => [id, phrase(id.toLowerCase())])) as Canaries;
}

/** Evidence-safe reference: never the canary itself. */
export function canaryRef(id: CanaryId, value: string): { id: CanaryId; sha256: string } {
  return { id, sha256: createHash('sha256').update(value).digest('hex') };
}

// Base64 of `bytes` as it appears when they sit at byte offset k (mod 3) inside a longer payload.
// Characters influenced by unknown neighbouring bytes are dropped from both ends.
function base64Alignments(bytes: Buffer): string[] {
  const out: string[] = [];
  for (let shift = 0; shift < 3; shift += 1) {
    const padded = Buffer.concat([Buffer.alloc(shift), bytes]);
    const encoded = padded.toString('base64').replace(/=+$/, '');
    const start = shift === 0 ? 0 : Math.ceil((shift * 8) / 6);
    const tailBits = (padded.length * 8) % 6;
    const end = encoded.length - (tailBits === 0 ? 0 : 1);
    const core = encoded.slice(start, end);
    if (core.length >= 12) out.push(core);
  }
  return out;
}

export type Form = { text: string; base64: boolean };

export function encodedForms(value: string): Form[] {
  const bytes = Buffer.from(value, 'utf8');
  const b64 = base64Alignments(bytes);
  const text = new Set<string>([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), value.replace(/ /g, '+'), bytes.toString('hex')]);
  const base64 = new Set<string>([...b64, ...b64.map((form) => form.replace(/\+/g, '-').replace(/\//g, '_'))]);
  return [...[...text].map((t) => ({ text: t.toLowerCase(), base64: false })), ...[...base64].map((t) => ({ text: t, base64: true }))];
}

/** The plaintext pieces of one canary that must never appear server-side. */
export function canaryParts(value: string): string[] {
  const words = value.split(' ');
  const suffix = words.at(-1)!;
  const prefix = words.slice(0, -1).join(' ');
  return [...new Set([value, prefix, suffix.slice(0, 16), suffix.slice(-16)])];
}

export type CanaryHit = { id: CanaryId; source: string; form: 'raw' | 'encoded' };

const MAX_GZIP_MEMBERS = 32;
const MAX_INFLATED_BYTES = 16 * 1024 * 1024;
const MAX_UTF16_BYTES = 64 * 1024 * 1024;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function normaliseText(text: string): string {
  return text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]{1,7});/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/ /g, ' ');
}

/** Raw-inflates each gzip member found in `bytes`; tolerant of truncation and trailing data. */
export function gzipMembers(bytes: Uint8Array): Buffer[] {
  const out: Buffer[] = [];
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let from = 0;
  while (out.length < MAX_GZIP_MEMBERS) {
    const at = buf.indexOf(Buffer.from([0x1f, 0x8b, 0x08]), from);
    if (at < 0) break;
    from = at + 3;
    const flags = buf[at + 3] ?? 0;
    let offset = at + 10;
    if (flags & 4) offset += 2 + (buf.readUInt16LE(offset) || 0);
    if (flags & 8) offset = buf.indexOf(0, offset) + 1;
    if (flags & 16) offset = buf.indexOf(0, offset) + 1;
    if (flags & 2) offset += 2;
    if (offset <= at || offset >= buf.length) continue;
    try {
      const inflated = inflateRawSync(buf.subarray(offset), { finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: MAX_INFLATED_BYTES });
      if (inflated.length) out.push(inflated);
    } catch {
      // not a real gzip member
    }
  }
  return out;
}

type Needle = { id: CanaryId; form: Form; raw: boolean };

export class CanaryScanner {
  private readonly needles: Needle[];
  private readonly plainNeedles: Needle[];

  constructor(canaries: Canaries) {
    this.needles = CANARY_IDS.flatMap((id) => canaryParts(canaries[id]).flatMap((part) => encodedForms(part).map((form) => ({
      id, form, raw: !form.base64 && form.text === part.toLowerCase(),
    }))));
    this.plainNeedles = this.needles.filter((needle) => needle.raw);
  }

  /** Scans text or bytes, plus bounded normalised, UTF-16LE and decompressed views of them. */
  scan(source: string, content: string | Uint8Array, depth = 0): CanaryHit[] {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const primary = typeof content === 'string' ? content : Buffer.from(bytes).toString('latin1');
    const hits = new Map<string, CanaryHit>();
    const record = (needle: Needle) => {
      const key = `${needle.id}:${needle.raw}`;
      if (!hits.has(key)) hits.set(key, { id: needle.id, source, form: needle.raw ? 'raw' : 'encoded' });
    };
    // Full needle set on the primary view.
    const lower = primary.toLowerCase();
    for (const needle of this.needles) if ((needle.form.base64 ? primary : lower).includes(needle.form.text)) record(needle);
    // Plain needles on normalised and UTF-16LE views.
    const utf8 = typeof content === 'string' ? content : Buffer.from(bytes).toString('utf8');
    const views = [normaliseText(utf8).toLowerCase()];
    if (bytes.byteLength <= MAX_UTF16_BYTES) {
      const buf = Buffer.from(bytes);
      views.push(buf.toString('utf16le').toLowerCase(), buf.subarray(1).toString('utf16le').toLowerCase());
    }
    for (const view of views) for (const needle of this.plainNeedles) if (view.includes(needle.form.text)) record(needle);
    // Decompressed gzip members get the full scan (one nesting level).
    if (depth === 0) for (const member of gzipMembers(bytes)) for (const hit of this.scan(source, member, 1)) record({ id: hit.id, form: { text: '', base64: false }, raw: hit.form === 'raw' });
    return [...hits.values()];
  }
}

/** Questions for the bot must never contain the private fact or any part of it. */
export function assertQuestionExcludesFact(question: string, fact: string): void {
  const scanner = new CanaryScanner({ ...Object.fromEntries(CANARY_IDS.map((id) => [id, `unused ${id.toLowerCase()} ${randomBytes(12).toString('hex')}`])), botFact: fact } as Canaries);
  if (scanner.scan('question', question).some((hit) => hit.id === 'botFact')) throw new Error('bot question contains the private fact');
}

/** The bot answer must carry the fact's unguessable suffix; wording around it is free. */
export function answerCarriesFact(answer: string, fact: string): boolean {
  const secretPart = fact.split(' ').at(-1)!;
  return answer.toLowerCase().replace(/\s+/g, '').includes(secretPart.toLowerCase());
}
