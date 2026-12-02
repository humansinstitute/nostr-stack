import { finalizeEvent, getEventHash, getPublicKey, nip19, nip44, verifyEvent, type Event } from 'nostr-tools';

// ============================================================================
// Constants & Registries (workspace-encryption-e1)
// ============================================================================

export const E1_CONTENT_LABEL = 'nstack-content';
export const E1_CONTENT_VERSION = '1';
export const E1_SUITE = 'HKDF-SHA256/AES-256-GCM';

export const E1_BINARY_MAGIC = new Uint8Array([0x4e, 0x53, 0x54, 0x4b, 0x45, 0x31, 0x42, 0x21]); // "NSTKE1B!"
export const E1_CHUNK_MAGIC = new Uint8Array([0x4e, 0x53, 0x54, 0x4b, 0x45, 0x31, 0x43, 0x21]);  // "NSTKE1C!"

export const E1_MAX_INLINE_PLAINTEXT_BYTES = 262_144;     // 256 KiB
export const E1_MAX_BINARY_HEADER_BYTES = 4_096;          // 4 KiB
export const E1_MAX_BINARY_PLAINTEXT_BYTES = 16_777_216;  // 16 MiB
export const E1_MAX_EPOCHS_PER_GRANT = 64;
export const E1_MAX_INSTRUCTION_TTL_SECONDS = 86_400;     // 24h
export const E1_MAX_INSTRUCTION_AGE_SECONDS = 300;        // 5m
export const E1_MAX_INSTRUCTION_FUTURE_SKEW_SECONDS = 60; // 60s

export const E1_MIN_CHUNK_SIZE = 65_536;
export const E1_DEFAULT_CHUNK_SIZE = 262_144;
export const E1_MAX_CHUNK_SIZE = 4_194_304;
export const E1_MAX_CHUNK_COUNT = 65_536;

export const E1_KIND_WRITE_DELETE = 9338;
export const E1_KIND_INSTRUCTION = 9339;
export const E1_KIND_GOVERNANCE = 9340;
export const E1_RESERVED_KINDS = new Set<number>([
  E1_KIND_WRITE_DELETE,
  E1_KIND_INSTRUCTION,
  E1_KIND_GOVERNANCE,
]);

export type E1ProtocolSpec = {
  kind: number;
  tag: string;
  label: string;
  version: string;
};

export const E1_PROTOCOLS: Record<string, E1ProtocolSpec> = {
  'nstack-write-v1': { kind: 9338, tag: 'nstack-write-v1', label: 'nstack-write', version: '1' },
  'nstack-delete-v1': { kind: 9338, tag: 'nstack-delete-v1', label: 'nstack-delete', version: '1' },
  'nstack-instruction-v2': { kind: 9339, tag: 'nstack-instruction-v2', label: 'nstack-instruction', version: '2' },
  'nstack-key-grant-v1': { kind: 9340, tag: 'nstack-key-grant-v1', label: 'nstack-key-grant', version: '1' },
  'nstack-epoch-v1': { kind: 9340, tag: 'nstack-epoch-v1', label: 'nstack-epoch', version: '1' },
  'nstack-policy-v1': { kind: 9340, tag: 'nstack-policy-v1', label: 'nstack-policy', version: '1' },
  'nstack-invite-anchor-v1': { kind: 9340, tag: 'nstack-invite-anchor-v1', label: 'nstack-invite-anchor', version: '1' },
  'nstack-recipient-proof-v1': { kind: 9340, tag: 'nstack-recipient-proof-v1', label: 'nstack-recipient-proof', version: '1' },
  'nstack-participation-v1': { kind: 9340, tag: 'nstack-participation-v1', label: 'nstack-participation', version: '1' },
};

export const E1_ERROR_CODES = {
  RECORD_ID_CONFLICT: 'record_id_conflict',
  IDEMPOTENCY_CONFLICT: 'idempotency_conflict',
  STALE_EPOCH: 'stale_epoch',
  INSTRUCTION_STALE: 'instruction_stale',
  AUTHORITY_CHANGED: 'authority_changed',
  UNSUPPORTED_CRYPTO_CAPABILITY: 'unsupported_crypto_capability',
  MISSING_EPOCH_KEY: 'missing_epoch_key',
  RECIPIENT_UNVERIFIED: 'recipient_unverified',
  PLAINTEXT_WRITE_REJECTED: 'plaintext_write_rejected',
  INVALID_E1_ENVELOPE: 'invalid_e1_envelope',
} as const;

export type E1ErrorCode = (typeof E1_ERROR_CODES)[keyof typeof E1_ERROR_CODES];

export class E1Error extends Error {
  readonly code: E1ErrorCode;
  readonly httpStatus: number;

  constructor(code: E1ErrorCode, message: string, httpStatus?: number) {
    super(message);
    this.name = 'E1Error';
    this.code = code;
    this.httpStatus = httpStatus ?? (
      code === E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED || code === E1_ERROR_CODES.INVALID_E1_ENVELOPE
        ? 422
        : 409
    );
  }
}

export type E1Purpose = 'record' | 'doc-body' | 'file' | 'recovery' | 'runtime-state' | 'ontology';
export const E1_INLINE_PURPOSES = new Set<E1Purpose>(['record', 'recovery', 'runtime-state', 'ontology']);
export const E1_BINARY_PURPOSES = new Set<E1Purpose>(['doc-body', 'file']);

export type E1ThreadMode = 'none' | 'root' | 'reply';
export type E1WriteOperation = 'create' | 'update';
export type E1AddressKind =
  | 'explicit_mention'
  | 'inherited_thread'
  | 'direct_message'
  | 'task_assigned'
  | 'invocation'
  | 'document_review'
  | 'self_mention'
  | 'channel_override'
  | 'scope_override';

export const E1_ADDRESS_KINDS = new Set<E1AddressKind>([
  'explicit_mention',
  'inherited_thread',
  'direct_message',
  'task_assigned',
  'invocation',
  'document_review',
  'self_mention',
  'channel_override',
  'scope_override',
]);

export type E1PolicyMode = 'standard' | 'encrypted_active' | 'encrypted_paused' | 'converting';
export type E1HistoryGrantMode = 'all_retained' | 'current_only' | 'selected';
export type E1CompromiseFence = 'none' | 'fenced' | 'rolled';
export type E1CapabilityState = 'enabled' | 'reader_only' | 'disabled' | 'blocked';
export type E1AnchorMode = 'known_recipient' | 'open_onboarding';
export type E1BindingMode = 'oob_secret_hmac' | 'interactive_fingerprint';
export type E1GrantReason = 'invite' | 'epoch_roll' | 'recovery_rewrap';
export type E1ParticipationKind = 'direct_message' | 'channel_override' | 'scope_override';

export type JValue = string | JValue[];

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder('utf-8', { fatal: true });
const ZERO_SALT_32 = new Uint8Array(32);

// ============================================================================
// Validators & Byte Utilities
// ============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const POS_DECIMAL_RE = /^[1-9][0-9]*$/;
const NAMESPACE_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const NIP44_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i++) {
  B64URL_DECODE[B64URL_ALPHABET.charCodeAt(i)] = i;
}

export function assertValidJString(value: string, fieldName = 'string'): void {
  if (typeof value !== 'string') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be a string`);
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e || c === 0x22 || c === 0x5c) {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        `${fieldName} contains forbidden character 0x${c.toString(16)} at index ${i}`,
      );
    }
  }
}

export function isValidUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function assertUuid(value: string, fieldName: string, allowEmpty = false): void {
  if (allowEmpty && value === '') return;
  if (!UUID_RE.test(value)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be a lowercase canonical UUID`);
  }
}

export function assertHex64(value: string, fieldName: string, allowEmpty = false): void {
  if (allowEmpty && value === '') return;
  if (!HEX64_RE.test(value)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be 64-char lowercase hex`);
  }
}

export function assertNamespace(value: string, fieldName: string, allowEmpty = false): void {
  if (allowEmpty && value === '') return;
  if (!NAMESPACE_RE.test(value)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must match [a-z0-9][a-z0-9._:-]{0,127}`);
  }
}

export function assertDecimal(
  value: string,
  fieldName: string,
  opts: { allowEmpty?: boolean; min?: number; max?: number } = {},
): number {
  if (opts.allowEmpty && value === '') return 0;
  if (!DECIMAL_RE.test(value)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be a canonical unsigned decimal string`);
  }
  const num = Number(value);
  if (!Number.isSafeInteger(num) || String(num) !== value) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} exceeds safe integer bounds`);
  }
  if (opts.min !== undefined && num < opts.min) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be >= ${opts.min}`);
  }
  if (opts.max !== undefined && num > opts.max) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be <= ${opts.max}`);
  }
  return num;
}

export function assertUnixSeconds(value: string, fieldName: string, allowEmpty = false): number {
  if (allowEmpty && value === '') return 0;
  if (!POS_DECIMAL_RE.test(value)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be positive unix seconds decimal`);
  }
  return assertDecimal(value, fieldName, { min: 1 });
}

export function assertNip44Base64(value: string, fieldName: string): void {
  if (!value || value.length % 4 !== 0 || !NIP44_B64_RE.test(value)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be canonical padded base64`);
  }
}

export function npubToCanonicalHex(npub: string): string {
  const decoded = nip19.decode(npub);
  if (decoded.type !== 'npub' || typeof decoded.data !== 'string') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid bech32 npub');
  }
  const reencoded = nip19.npubEncode(decoded.data);
  if (reencoded !== npub) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Non-canonical bech32 npub encoding');
  }
  const hex = decoded.data.toLowerCase();
  assertHex64(hex, 'npub_hex');
  return hex;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid lowercase hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64URL_ALPHABET[(n >>> 18) & 63];
    out += B64URL_ALPHABET[(n >>> 12) & 63];
    out += B64URL_ALPHABET[(n >>> 6) & 63];
    out += B64URL_ALPHABET[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += B64URL_ALPHABET[(n >>> 18) & 63];
    out += B64URL_ALPHABET[(n >>> 12) & 63];
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64URL_ALPHABET[(n >>> 18) & 63];
    out += B64URL_ALPHABET[(n >>> 12) & 63];
    out += B64URL_ALPHABET[(n >>> 6) & 63];
  }
  return out;
}

export function decodeBase64Url(input: string, opts: { exactLength?: number; minLength?: number; fieldName?: string } = {}): Uint8Array {
  const field = opts.fieldName ?? 'b64url';
  if (typeof input !== 'string' || input.length === 0) {
    if (opts.exactLength === 0) return new Uint8Array(0);
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${field} must be non-empty base64url`);
  }
  const rem = input.length % 4;
  if (rem === 1 || !B64URL_RE.test(input)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${field} is not valid unpadded base64url`);
  }
  const byteLen = Math.floor((input.length * 3) / 4);
  const out = new Uint8Array(byteLen);
  let outPos = 0;
  let i = 0;
  const fullChunks = Math.floor(input.length / 4) * 4;
  for (; i < fullChunks; i += 4) {
    const a = B64URL_DECODE[input.charCodeAt(i)]!;
    const b = B64URL_DECODE[input.charCodeAt(i + 1)]!;
    const c = B64URL_DECODE[input.charCodeAt(i + 2)]!;
    const d = B64URL_DECODE[input.charCodeAt(i + 3)]!;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[outPos++] = (n >>> 16) & 0xff;
    out[outPos++] = (n >>> 8) & 0xff;
    out[outPos++] = n & 0xff;
  }
  if (rem === 2) {
    const a = B64URL_DECODE[input.charCodeAt(i)]!;
    const b = B64URL_DECODE[input.charCodeAt(i + 1)]!;
    // Lower 4 bits of b MUST be zero for canonical RFC 4648 encoding
    if ((b & 0x0f) !== 0) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${field} has non-zero canonical padding bits`);
    }
    out[outPos++] = ((a << 2) | (b >>> 4)) & 0xff;
  } else if (rem === 3) {
    const a = B64URL_DECODE[input.charCodeAt(i)]!;
    const b = B64URL_DECODE[input.charCodeAt(i + 1)]!;
    const c = B64URL_DECODE[input.charCodeAt(i + 2)]!;
    // Lower 2 bits of c MUST be zero for canonical RFC 4648 encoding
    if ((c & 0x03) !== 0) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${field} has non-zero canonical padding bits`);
    }
    out[outPos++] = ((a << 2) | (b >>> 4)) & 0xff;
    out[outPos++] = (((b & 0x0f) << 4) | (c >>> 2)) & 0xff;
  }
  if (opts.exactLength !== undefined && out.length !== opts.exactLength) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${field} decoded length ${out.length} != ${opts.exactLength}`);
  }
  if (opts.minLength !== undefined && out.length < opts.minLength) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${field} decoded length ${out.length} < ${opts.minLength}`);
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  return constantTimeEqual(UTF8_ENC.encode(a), UTF8_ENC.encode(b));
}

export function randomBytes(length: number): Uint8Array {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'CSPRNG unavailable');
  }
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function randomUuidV4(): string {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ============================================================================
// Deterministic Serializer & Strict Parser for J
// ============================================================================

export function encodeJ(value: JValue): string {
  if (typeof value === 'string') {
    assertValidJString(value, 'J string');
    return `"${value}"`;
  }
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ',';
      out += encodeJ(value[i]!);
    }
    return `${out}]`;
  }
  throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'J only permits strings and nested arrays');
}

export function encodeJBytes(value: JValue): Uint8Array {
  return UTF8_ENC.encode(encodeJ(value));
}

export function parseJ(input: string): JValue[] {
  if (typeof input !== 'string' || input.length === 0) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'J input must be a non-empty string');
  }
  let pos = 0;
  const len = input.length;

  function parseArray(): JValue[] {
    if (input.charCodeAt(pos) !== 0x5b) { // '['
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Expected '[' at offset ${pos}`);
    }
    pos++;
    const arr: JValue[] = [];
    if (pos < len && input.charCodeAt(pos) === 0x5d) { // ']'
      pos++;
      return arr;
    }
    while (true) {
      if (pos >= len) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Unexpected end of J array');
      }
      const ch = input.charCodeAt(pos);
      if (ch === 0x22) { // '"'
        arr.push(parseString());
      } else if (ch === 0x5b) { // '['
        arr.push(parseArray());
      } else {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Forbidden J token 0x${ch.toString(16)} at offset ${pos}`);
      }
      if (pos >= len) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Unterminated J array');
      }
      const sep = input.charCodeAt(pos);
      if (sep === 0x2c) { // ','
        pos++;
        continue;
      }
      if (sep === 0x5d) { // ']'
        pos++;
        return arr;
      }
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Expected ',' or ']' at offset ${pos}`);
    }
  }

  function parseString(): string {
    pos++; // skip opening '"'
    const start = pos;
    while (pos < len) {
      const c = input.charCodeAt(pos);
      if (c === 0x22) { // closing '"'
        const str = input.slice(start, pos);
        pos++;
        return str;
      }
      if (c < 0x20 || c > 0x7e || c === 0x5c) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Forbidden J string char 0x${c.toString(16)} at offset ${pos}`);
      }
      pos++;
    }
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Unterminated J string');
  }

  const result = parseArray();
  if (pos !== len) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Trailing bytes at offset ${pos}`);
  }
  return result;
}

// ============================================================================
// WebCrypto Primitives (SHA-256, HKDF-SHA256, HMAC-SHA256, AES-256-GCM)
// ============================================================================

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
  return bytesToHex(new Uint8Array(digest));
}

export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  lengthBytes: number,
): Promise<Uint8Array> {
  const baseKey = await crypto.subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(salt), info: toArrayBuffer(info) },
    baseKey,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

export async function hmacSha256(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', hmacKey, toArrayBuffer(message));
  return new Uint8Array(sig);
}

export async function aes256GcmSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (key.length !== 32) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'AES-256-GCM key must be 32 bytes');
  if (nonce.length !== 12) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'AES-256-GCM nonce must be 12 bytes');
  const cryptoKey = await crypto.subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['encrypt']);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(aad), tagLength: 128 },
    cryptoKey,
    toArrayBuffer(plaintext),
  );
  return new Uint8Array(sealed);
}

export async function aes256GcmOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (key.length !== 32) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'AES-256-GCM key must be 32 bytes');
  if (nonce.length !== 12) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'AES-256-GCM nonce must be 12 bytes');
  if (ciphertextWithTag.length < 16) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'AES-256-GCM ciphertext shorter than 16-byte tag');
  }
  const cryptoKey = await crypto.subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['decrypt']);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(aad), tagLength: 128 },
      cryptoKey,
      toArrayBuffer(ciphertextWithTag),
    );
    return new Uint8Array(plain);
  } catch {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'AES-256-GCM authentication failed');
  }
}

// ============================================================================
// Lexicographical Tuple Sort Helpers
// ============================================================================

export function compareAsciiStrings(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

export function compareStringTuples(a: readonly string[], b: readonly string[]): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const diff = compareAsciiStrings(a[i]!, b[i]!);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

export function assertSortedUniqueTuples(tuples: readonly (readonly string[])[], fieldName: string): void {
  for (let i = 1; i < tuples.length; i++) {
    if (compareStringTuples(tuples[i - 1]!, tuples[i]!) >= 0) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be strictly sorted and unique`);
    }
  }
}

export function assertSortedUniqueStrings(values: readonly string[], fieldName: string): void {
  for (let i = 1; i < values.length; i++) {
    if (compareAsciiStrings(values[i - 1]!, values[i]!) >= 0) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${fieldName} must be strictly sorted and unique`);
    }
  }
}

// ============================================================================
// 4.1 Content Header H & Container B (Inline / Binary)
// ============================================================================

export type E1ContentHeader = {
  workspace_uuid: string;
  app_namespace: string;
  family: string;
  record_uuid: string;
  revision_write_uuid: string;
  purpose: E1Purpose;
  epoch: string;
  key_id: string;
  policy_generation: string;
  channel_uuid: string;
  thread_uuid: string;
  salt: string;
  nonce: string;
  scope_uuid: string;
  parent_family: string;
  parent_record_uuid: string;
  thread_mode: E1ThreadMode;
};

export type E1ExpectedContentContext = {
  workspace_uuid: string;
  app_namespace: string;
  family: string;
  record_uuid: string;
  revision_write_uuid: string;
  purpose: E1Purpose;
  channel_uuid: string;
  thread_uuid: string;
  scope_uuid: string;
  parent_family: string;
  parent_record_uuid: string;
  thread_mode: E1ThreadMode;
};

export function headerToJ(h: E1ContentHeader): string[] {
  validateHeaderObject(h);
  return [
    E1_CONTENT_LABEL,
    E1_CONTENT_VERSION,
    E1_SUITE,
    h.workspace_uuid,
    h.app_namespace,
    h.family,
    h.record_uuid,
    h.revision_write_uuid,
    h.purpose,
    h.epoch,
    h.key_id,
    h.policy_generation,
    h.channel_uuid,
    h.thread_uuid,
    h.salt,
    h.nonce,
    h.scope_uuid,
    h.parent_family,
    h.parent_record_uuid,
    h.thread_mode,
  ];
}

export function validateHeaderObject(h: E1ContentHeader): void {
  assertUuid(h.workspace_uuid, 'H[3] workspace_uuid');
  assertNamespace(h.app_namespace, 'H[4] app_namespace');
  assertNamespace(h.family, 'H[5] family');
  assertUuid(h.record_uuid, 'H[6] record_uuid');
  assertUuid(h.revision_write_uuid, 'H[7] revision_write_uuid');
  if (!E1_INLINE_PURPOSES.has(h.purpose) && !E1_BINARY_PURPOSES.has(h.purpose)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `H[8] unknown purpose ${h.purpose}`);
  }
  assertDecimal(h.epoch, 'H[9] epoch', { min: 1 });
  assertUuid(h.key_id, 'H[10] key_id');
  assertDecimal(h.policy_generation, 'H[11] policy_generation', { min: 1 });
  assertUuid(h.channel_uuid, 'H[12] channel_uuid', true);
  assertUuid(h.thread_uuid, 'H[13] thread_uuid', true);
  decodeBase64Url(h.salt, { exactLength: 32, fieldName: 'H[14] salt' });
  decodeBase64Url(h.nonce, { exactLength: 12, fieldName: 'H[15] nonce' });
  assertUuid(h.scope_uuid, 'H[16] scope_uuid', true);
  assertNamespace(h.parent_family, 'H[17] parent_family', true);
  assertUuid(h.parent_record_uuid, 'H[18] parent_record_uuid', true);
  if ((h.parent_family === '') !== (h.parent_record_uuid === '')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'H[17] parent_family and H[18] parent_record_uuid must be both empty or both non-empty');
  }
  if (h.thread_mode !== 'none' && h.thread_mode !== 'root' && h.thread_mode !== 'reply') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `H[19] invalid thread_mode ${h.thread_mode}`);
  }
  if (h.thread_mode === 'none' && h.thread_uuid !== '') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'H[13] thread_uuid must be empty when thread_mode=none');
  }
  if ((h.thread_mode === 'root' || h.thread_mode === 'reply') && h.thread_uuid === '') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'H[13] thread_uuid is required when thread_mode is root or reply');
  }
}

export function parseHeaderArray(arr: JValue): E1ContentHeader {
  if (!Array.isArray(arr) || arr.length !== 20 || !arr.every((v): v is string => typeof v === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Content header H must be an array of 20 strings');
  }
  if (arr[0] !== E1_CONTENT_LABEL || arr[1] !== E1_CONTENT_VERSION || arr[2] !== E1_SUITE) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Content header H has invalid label, version, or suite');
  }
  const h: E1ContentHeader = {
    workspace_uuid: arr[3]!,
    app_namespace: arr[4]!,
    family: arr[5]!,
    record_uuid: arr[6]!,
    revision_write_uuid: arr[7]!,
    purpose: arr[8]! as E1Purpose,
    epoch: arr[9]!,
    key_id: arr[10]!,
    policy_generation: arr[11]!,
    channel_uuid: arr[12]!,
    thread_uuid: arr[13]!,
    salt: arr[14]!,
    nonce: arr[15]!,
    scope_uuid: arr[16]!,
    parent_family: arr[17]!,
    parent_record_uuid: arr[18]!,
    thread_mode: arr[19]! as E1ThreadMode,
  };
  validateHeaderObject(h);
  return h;
}

export function assertHeaderMatchesContext(h: E1ContentHeader, expected: E1ExpectedContentContext): void {
  const fields: (keyof E1ExpectedContentContext)[] = [
    'workspace_uuid',
    'app_namespace',
    'family',
    'record_uuid',
    'revision_write_uuid',
    'purpose',
    'channel_uuid',
    'thread_uuid',
    'scope_uuid',
    'parent_family',
    'parent_record_uuid',
    'thread_mode',
  ];
  for (const field of fields) {
    if (h[field] !== expected[field]) {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        `Content header ${field} mismatch: expected "${expected[field]}", got "${h[field]}"`,
      );
    }
  }
}

export async function deriveContentKeyAndAad(
  epochKey: Uint8Array,
  h: E1ContentHeader,
): Promise<{ key: Uint8Array; nonce: Uint8Array; aad: Uint8Array; headerArray: string[] }> {
  if (epochKey.length !== 32) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'workspace_epoch_key must be 32 bytes');
  }
  const headerArray = headerToJ(h);
  const salt = decodeBase64Url(h.salt, { exactLength: 32, fieldName: 'H[14] salt' });
  const nonce = decodeBase64Url(h.nonce, { exactLength: 12, fieldName: 'H[15] nonce' });
  const keyInfo = encodeJBytes(['nstack-content-key', '1', headerArray]);
  const aad = encodeJBytes(['nstack-content-aad', '1', headerArray]);
  const key = await hkdfSha256(epochKey, salt, keyInfo, 32);
  return { key, nonce, aad, headerArray };
}

export type E1EncryptedContent = {
  header: E1ContentHeader;
  containerBytes: Uint8Array;
  contentDigest: string;
  ciphertextWithTag: Uint8Array;
};

/**
 * Production encryption. Salt and nonce are always fresh CSPRNG output (M4): callers
 * cannot supply them, because reusing a salt/nonce pair with different plaintext is
 * AES-GCM nonce reuse under the same derived key. Deterministic fixture generation
 * uses `e1DeterministicVectorsOnly.encryptE1Content` instead.
 */
export async function encryptE1Content(input: {
  epochKey: Uint8Array;
  header: Omit<E1ContentHeader, 'salt' | 'nonce'>;
  plaintext: Uint8Array;
}): Promise<E1EncryptedContent> {
  const supplied = input.header as Partial<E1ContentHeader>;
  if (supplied.salt !== undefined || supplied.nonce !== undefined) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'encryptE1Content does not accept caller salt/nonce; use e1DeterministicVectorsOnly for fixtures',
    );
  }
  return encryptE1ContentWithRandomness(input, encodeBase64Url(randomBytes(32)), encodeBase64Url(randomBytes(12)));
}

async function encryptE1ContentWithRandomness(
  input: {
    epochKey: Uint8Array;
    header: Omit<E1ContentHeader, 'salt' | 'nonce'>;
    plaintext: Uint8Array;
  },
  saltB64: string,
  nonceB64: string,
): Promise<E1EncryptedContent> {
  const isInline = E1_INLINE_PURPOSES.has(input.header.purpose);
  const isBinary = E1_BINARY_PURPOSES.has(input.header.purpose);
  if (!isInline && !isBinary) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unsupported purpose ${input.header.purpose}`);
  }
  const maxBytes = isInline ? E1_MAX_INLINE_PLAINTEXT_BYTES : E1_MAX_BINARY_PLAINTEXT_BYTES;
  if (input.plaintext.byteLength > maxBytes) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      `Plaintext length ${input.plaintext.byteLength} exceeds max ${maxBytes} for purpose ${input.header.purpose}`,
    );
  }
  const header: E1ContentHeader = { ...input.header, salt: saltB64, nonce: nonceB64 };
  const { key, nonce, aad, headerArray } = await deriveContentKeyAndAad(input.epochKey, header);
  const ciphertextWithTag = await aes256GcmSeal(key, nonce, input.plaintext, aad);

  let containerBytes: Uint8Array;
  if (isInline) {
    containerBytes = encodeJBytes([headerArray, encodeBase64Url(ciphertextWithTag)]);
  } else {
    const headerBytes = encodeJBytes(headerArray);
    if (headerBytes.byteLength > E1_MAX_BINARY_HEADER_BYTES) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Binary header exceeds 4096 bytes');
    }
    containerBytes = new Uint8Array(8 + 4 + headerBytes.byteLength + ciphertextWithTag.byteLength);
    containerBytes.set(E1_BINARY_MAGIC, 0);
    new DataView(containerBytes.buffer).setUint32(8, headerBytes.byteLength, false);
    containerBytes.set(headerBytes, 12);
    containerBytes.set(ciphertextWithTag, 12 + headerBytes.byteLength);
  }

  const contentDigest = await sha256Hex(containerBytes);
  return { header, containerBytes, contentDigest, ciphertextWithTag };
}

export function parseE1Container(
  containerBytes: Uint8Array,
  expectedPurpose: E1Purpose,
): { header: E1ContentHeader; ciphertextWithTag: Uint8Array } {
  if (E1_INLINE_PURPOSES.has(expectedPurpose)) {
    let text: string;
    try {
      text = UTF8_DEC.decode(containerBytes);
    } catch {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Inline container is not valid UTF-8');
    }
    const parsed = parseJ(text);
    if (parsed.length !== 2 || typeof parsed[1] !== 'string') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Inline container must be [H, ciphertext_b64url]');
    }
    const header = parseHeaderArray(parsed[0]!);
    if (header.purpose !== expectedPurpose) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Inline header purpose ${header.purpose} != ${expectedPurpose}`);
    }
    const ciphertextWithTag = decodeBase64Url(parsed[1], { minLength: 16, fieldName: 'ciphertext_b64url' });
    if (ciphertextWithTag.byteLength - 16 > E1_MAX_INLINE_PLAINTEXT_BYTES) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Inline ciphertext exceeds max plaintext bound');
    }
    return { header, ciphertextWithTag };
  }

  if (E1_BINARY_PURPOSES.has(expectedPurpose)) {
    if (containerBytes.byteLength < 12 + 16) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Binary container truncated');
    }
    for (let i = 0; i < 8; i++) {
      if (containerBytes[i] !== E1_BINARY_MAGIC[i]) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Binary container missing NSTKE1B! magic');
      }
    }
    const headerLen = new DataView(
      containerBytes.buffer,
      containerBytes.byteOffset,
      containerBytes.byteLength,
    ).getUint32(8, false);
    if (headerLen === 0 || headerLen > E1_MAX_BINARY_HEADER_BYTES || 12 + headerLen + 16 > containerBytes.byteLength) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Binary container invalid header length');
    }
    let headerText: string;
    try {
      headerText = UTF8_DEC.decode(containerBytes.subarray(12, 12 + headerLen));
    } catch {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Binary header is not valid UTF-8');
    }
    const header = parseHeaderArray(parseJ(headerText));
    if (header.purpose !== expectedPurpose) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Binary header purpose ${header.purpose} != ${expectedPurpose}`);
    }
    const ciphertextWithTag = containerBytes.subarray(12 + headerLen);
    if (ciphertextWithTag.byteLength - 16 > E1_MAX_BINARY_PLAINTEXT_BYTES) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Binary ciphertext exceeds 16 MiB plaintext bound');
    }
    return { header, ciphertextWithTag };
  }

  throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unknown expected purpose ${expectedPurpose}`);
}

/**
 * Fail-closed decrypt (B5). `expectedContentDigest` is mandatory: it is the signed
 * `M[3]` of the verified write manifest for this exact revision, so the ciphertext
 * cannot be swapped for another valid container under the same key.
 *
 * Accepted limit (M3): `expectedContext` comes from the server-provided record
 * context. E1 authenticates what a revision says, not that it is the latest or that
 * nothing was withheld; freshness and completeness are not cryptographically
 * guaranteed against a malicious server.
 */
export async function decryptE1Content(input: {
  epochKey: Uint8Array;
  containerBytes: Uint8Array;
  expectedContext: E1ExpectedContentContext;
  expectedContentDigest: string;
}): Promise<{ header: E1ContentHeader; plaintext: Uint8Array; contentDigest: string }> {
  if (typeof input.expectedContentDigest !== 'string' || input.expectedContentDigest === '') {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'decryptE1Content requires expectedContentDigest from the verified write manifest',
    );
  }
  assertHex64(input.expectedContentDigest, 'expectedContentDigest');
  const contentDigest = await sha256Hex(input.containerBytes);
  if (!constantTimeStringEqual(contentDigest, input.expectedContentDigest)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Container SHA-256 digest mismatch');
  }
  const { header, ciphertextWithTag } = parseE1Container(input.containerBytes, input.expectedContext.purpose);
  assertHeaderMatchesContext(header, input.expectedContext);
  const { key, nonce, aad } = await deriveContentKeyAndAad(input.epochKey, header);
  const plaintext = await aes256GcmOpen(key, nonce, ciphertextWithTag, aad);
  return { header, plaintext, contentDigest };
}

// ============================================================================
// NIP-01 Event Envelope Verification & Signing
// ============================================================================

export type E1UnsignedEventTemplate = { kind: number; created_at: number; tags: string[][]; content: string };

/** Pure E1 event template: protocol kind, single ['protocol', tag] tag, canonical J content. */
export function buildE1EventTemplate(protocolTag: string, payload: JValue[], createdAt: number): E1UnsignedEventTemplate {
  const spec = E1_PROTOCOLS[protocolTag];
  if (!spec) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unknown E1 protocol tag ${protocolTag}`);
  }
  if (!Number.isInteger(createdAt) || createdAt <= 0) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'createdAt must be positive integer unix seconds');
  }
  if (payload[0] !== spec.label || payload[1] !== spec.version) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Payload label/version mismatch for ${protocolTag}`);
  }
  return { kind: spec.kind, created_at: createdAt, tags: [['protocol', spec.tag]], content: encodeJ(payload) };
}

export function signE1Event(protocolTag: string, payload: JValue[], secretKeyBytes: Uint8Array, createdAt: number): Event {
  return finalizeEvent(buildE1EventTemplate(protocolTag, payload, createdAt), secretKeyBytes);
}

/**
 * NIP-07-shaped identity used inside trusted custody code (never a model-visible tool). It never
 * exposes a secret; every result is validated against what was requested.
 */
export interface E1IdentityProvider {
  readonly pubkeyHex: string;
  signEvent(template: E1UnsignedEventTemplate): Promise<Event>;
  nip44Encrypt(peerPubkeyHex: string, plaintext: string): Promise<string>;
  nip44Decrypt(peerPubkeyHex: string, ciphertext: string): Promise<string>;
}

export type E1Signer = Uint8Array | E1IdentityProvider;

function providerFailure(what: string): E1Error {
  return new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Identity provider ${what}`);
}

function captureProviderPubkey(provider: E1IdentityProvider): string {
  let pubkey: unknown;
  try {
    pubkey = provider?.pubkeyHex;
  } catch {
    throw providerFailure('pubkeyHex is unreadable');
  }
  if (typeof pubkey !== 'string' || !HEX64_RE.test(pubkey)) {
    throw providerFailure('pubkeyHex must be lowercase 64-hex');
  }
  return pubkey;
}

function assertProviderIdentityStable(provider: E1IdentityProvider, captured: string): void {
  if (captureProviderPubkey(provider) !== captured) {
    throw providerFailure('identity changed during the operation');
  }
}

/** Public key of either signer kind; a provider key is validated. */
export function e1SignerPubkey(signer: E1Signer): string {
  return signer instanceof Uint8Array ? getPublicKey(signer) : captureProviderPubkey(signer);
}

function sameTags(a: unknown, b: readonly (readonly string[])[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  return a.every((tag, i) => (
    Array.isArray(tag)
    && tag.length === b[i]!.length
    && tag.every((v, j) => typeof v === 'string' && v === b[i]![j])
  ));
}

/**
 * Exact check of a provider-returned event against the template it was asked to sign and the
 * expected identity: pubkey, kind, created_at, tags, content, freshly recomputed id and uncached
 * signature. Returns a newly constructed canonical event (extra provider fields are dropped).
 */
export function assertProviderEventMatches(event: unknown, template: E1UnsignedEventTemplate, expectedPubkey: string): Event {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw providerFailure('returned a non-event');
  }
  // Read every field exactly once; throwing getters/proxies become E1 errors.
  let f: { pubkey: unknown; kind: unknown; created_at: unknown; content: unknown; tags: unknown; id: unknown; sig: unknown };
  try {
    const e = event as Record<string, unknown>;
    f = { pubkey: e.pubkey, kind: e.kind, created_at: e.created_at, content: e.content, tags: e.tags, id: e.id, sig: e.sig };
    f.tags = Array.isArray(f.tags) ? f.tags.map((t: unknown) => (Array.isArray(t) ? [...t] : t)) : f.tags;
  } catch {
    throw providerFailure('returned an unreadable event');
  }
  if (f.pubkey !== expectedPubkey) {
    throw providerFailure('signed with an unexpected identity');
  }
  if (f.kind !== template.kind || f.created_at !== template.created_at || f.content !== template.content || !sameTags(f.tags, template.tags)) {
    throw providerFailure('returned an event that differs from the requested template');
  }
  if (typeof f.id !== 'string' || !HEX64_RE.test(f.id) || typeof f.sig !== 'string' || !HEX128_RE.test(f.sig)) {
    throw providerFailure('returned a malformed id or signature');
  }
  const canonical: Event = {
    kind: template.kind,
    created_at: template.created_at,
    tags: template.tags.map((t) => [...t]),
    content: template.content,
    pubkey: expectedPubkey,
    id: f.id,
    sig: f.sig,
  };
  if (!verifyNostrEventUncached(canonical)) {
    throw providerFailure('returned an invalid id or signature');
  }
  return canonical;
}

/**
 * Sign an E1 event with a direct secret (same bytes as signE1Event) or an identity provider. The
 * provider receives a copy of the template; its result must match the template exactly.
 */
export async function signE1EventWith(
  signer: E1Signer,
  protocolTag: string,
  payload: JValue[],
  createdAt: number,
  opts: { expectedPubkey?: string } = {},
): Promise<Event> {
  const template = buildE1EventTemplate(protocolTag, payload, createdAt);
  if (signer instanceof Uint8Array) {
    const event = finalizeEvent(template, signer);
    if (opts.expectedPubkey !== undefined && event.pubkey !== opts.expectedPubkey) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Signer identity does not match the expected pubkey');
    }
    return event;
  }
  const pubkey = captureProviderPubkey(signer);
  if (opts.expectedPubkey !== undefined && pubkey !== opts.expectedPubkey) {
    throw providerFailure('identity does not match the expected pubkey');
  }
  let returned: unknown;
  try {
    returned = await signer.signEvent({ ...template, tags: template.tags.map((t) => [...t]) });
  } catch {
    throw providerFailure('failed to sign');
  }
  assertProviderIdentityStable(signer, pubkey);
  return assertProviderEventMatches(returned, template, pubkey);
}

const HEX128_RE = /^[0-9a-f]{128}$/;

/**
 * B6: verifies NIP-01 id and BIP-340 signature on a fresh object built only from the
 * NIP-01 fields. nostr-tools `verifyEvent` caches a `verifiedSymbol` on the object it
 * is given, and object spread copies that symbol, so a mutated copy of a previously
 * verified event would otherwise pass. Never trust a cached verification result.
 */
export function verifyNostrEventUncached(event: Event): boolean {
  if (!event || typeof event !== 'object') return false;
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  if (
    typeof id !== 'string' || !HEX64_RE.test(id)
    || typeof pubkey !== 'string' || !HEX64_RE.test(pubkey)
    || typeof sig !== 'string' || !HEX128_RE.test(sig)
    || !Number.isSafeInteger(created_at) || created_at <= 0
    || !Number.isSafeInteger(kind) || kind < 0
    || typeof content !== 'string'
    || !Array.isArray(tags)
    || !tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))
  ) {
    return false;
  }
  const fresh: Event = {
    id,
    pubkey,
    created_at,
    kind,
    tags: tags.map((t) => [...t]),
    content,
    sig,
  };
  if (getEventHash(fresh) !== id) return false;
  return verifyEvent(fresh);
}

export function verifyE1EventEnvelope(event: Event, expectedProtocolTag: string): JValue[] {
  const spec = E1_PROTOCOLS[expectedProtocolTag];
  if (!spec) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unknown expected E1 protocol ${expectedProtocolTag}`);
  }
  if (!event || typeof event !== 'object') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Missing Nostr event');
  }
  if (event.kind !== spec.kind) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Expected kind ${spec.kind}, got ${event.kind}`);
  }
  if (
    !Array.isArray(event.tags)
    || event.tags.length !== 1
    || !Array.isArray(event.tags[0])
    || event.tags[0].length !== 2
    || event.tags[0][0] !== 'protocol'
    || event.tags[0][1] !== spec.tag
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Event tags must be exactly [["protocol","${spec.tag}"]]`);
  }
  if (!verifyNostrEventUncached(event)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'NIP-01 event signature/id verification failed');
  }
  const parsed = parseJ(event.content);
  if (parsed.length < 2 || parsed[0] !== spec.label || parsed[1] !== spec.version) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      `Event content label/version mismatch for ${expectedProtocolTag}`,
    );
  }
  return parsed;
}

// ============================================================================
// 4.2 Write Manifest M (kind 9338, nstack-write-v1)
// ============================================================================

export type E1AttachmentRef = [fileUuid: string, immutableVersionUuid: string, ciphertextDigest: string];

export type E1WriteManifest = {
  header: E1ContentHeader;
  content_digest: string;
  author_pubkey: string;
  previous_revision_id: string;
  base_row_version: string;
  operation: E1WriteOperation;
  operation_uuid: string;
  attachment_refs: E1AttachmentRef[];
  notify_pubkeys: string[];
};

export function canonicalizeAttachmentRefs(refs: readonly E1AttachmentRef[]): E1AttachmentRef[] {
  const seen = new Set<string>();
  const copy: E1AttachmentRef[] = [];
  for (const r of refs) {
    assertUuid(r[0], 'attachment_refs.file_uuid');
    assertUuid(r[1], 'attachment_refs.immutable_version_uuid');
    assertHex64(r[2], 'attachment_refs.ciphertext_digest');
    const key = `${r[0]}\u0000${r[1]}\u0000${r[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      copy.push([r[0], r[1], r[2]]);
    }
  }
  copy.sort(compareStringTuples);
  return copy;
}

export function canonicalizeNotifyPubkeys(pubkeys: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const pk of pubkeys) {
    assertHex64(pk, 'notify_pubkeys[]');
    seen.add(pk);
  }
  return [...seen].sort(compareAsciiStrings);
}

export function buildWriteManifestJ(m: E1WriteManifest): JValue[] {
  const headerJ = headerToJ(m.header);
  assertHex64(m.content_digest, 'M[3] content_digest');
  assertHex64(m.author_pubkey, 'M[4] author_pubkey');
  if (m.operation !== 'create' && m.operation !== 'update') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'M[7] operation must be create or update');
  }
  if (m.operation === 'create') {
    if (m.previous_revision_id !== '' || m.base_row_version !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'M create requires empty previous_revision_id and base_row_version');
    }
  } else {
    assertUuid(m.previous_revision_id, 'M[5] previous_revision_id');
    assertDecimal(m.base_row_version, 'M[6] base_row_version', { min: 1 });
  }
  assertUuid(m.operation_uuid, 'M[8] operation_uuid');
  for (const r of m.attachment_refs) {
    if (!Array.isArray(r) || r.length !== 3) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'M[9] attachment_ref must have 3 elements');
    }
    assertUuid(r[0], 'attachment_ref[0]');
    assertUuid(r[1], 'attachment_ref[1]');
    assertHex64(r[2], 'attachment_ref[2]');
  }
  assertSortedUniqueTuples(m.attachment_refs, 'M[9] attachment_refs');
  for (const pk of m.notify_pubkeys) {
    assertHex64(pk, 'M[10] notify_pubkey');
  }
  assertSortedUniqueStrings(m.notify_pubkeys, 'M[10] notify_pubkeys');

  return [
    'nstack-write',
    '1',
    headerJ,
    m.content_digest,
    m.author_pubkey,
    m.previous_revision_id,
    m.base_row_version,
    m.operation,
    m.operation_uuid,
    m.attachment_refs.map((r) => [...r]),
    [...m.notify_pubkeys],
  ];
}

export function verifyWriteManifestEvent(event: Event): E1WriteManifest {
  const arr = verifyE1EventEnvelope(event, 'nstack-write-v1');
  if (arr.length !== 11) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `M must have 11 elements, got ${arr.length}`);
  }
  const header = parseHeaderArray(arr[2]!);
  const attachmentRefsRaw = arr[9];
  const notifyPubkeysRaw = arr[10];
  if (!Array.isArray(attachmentRefsRaw) || !Array.isArray(notifyPubkeysRaw)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'M[9] and M[10] must be arrays');
  }
  const attachment_refs: E1AttachmentRef[] = attachmentRefsRaw.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 3 || !entry.every((s): s is string => typeof s === 'string')) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid M[9] attachment_ref tuple');
    }
    return [entry[0]!, entry[1]!, entry[2]!];
  });
  if (!notifyPubkeysRaw.every((s): s is string => typeof s === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid M[10] notify_pubkeys entry');
  }
  if (
    typeof arr[3] !== 'string'
    || typeof arr[4] !== 'string'
    || typeof arr[5] !== 'string'
    || typeof arr[6] !== 'string'
    || typeof arr[7] !== 'string'
    || typeof arr[8] !== 'string'
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid M string slots');
  }
  const manifest: E1WriteManifest = {
    header,
    content_digest: arr[3],
    author_pubkey: arr[4],
    previous_revision_id: arr[5],
    base_row_version: arr[6],
    operation: arr[7] as E1WriteOperation,
    operation_uuid: arr[8],
    attachment_refs,
    notify_pubkeys: notifyPubkeysRaw,
  };
  if (manifest.author_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'M[4] author_pubkey must match event.pubkey');
  }
  // Re-validate full canonical constraints
  buildWriteManifestJ(manifest);
  return manifest;
}

// ============================================================================
// 4.3 Delete Manifest D (kind 9338, nstack-delete-v1)
// ============================================================================

export type E1DeleteManifest = {
  workspace_uuid: string;
  app_namespace: string;
  family: string;
  record_uuid: string;
  target_revision_id: string;
  target_content_digest: string;
  scope_uuid: string;
  parent_family: string;
  parent_record_uuid: string;
  channel_uuid: string;
  thread_uuid: string;
  thread_mode: E1ThreadMode;
  actor_pubkey: string;
  policy_generation: string;
  active_epoch: string;
  operation_uuid: string;
};

export function buildDeleteManifestJ(d: E1DeleteManifest): string[] {
  assertUuid(d.workspace_uuid, 'D[2] workspace_uuid');
  assertNamespace(d.app_namespace, 'D[3] app_namespace');
  assertNamespace(d.family, 'D[4] family');
  assertUuid(d.record_uuid, 'D[5] record_uuid');
  assertUuid(d.target_revision_id, 'D[6] target_revision_id');
  assertHex64(d.target_content_digest, 'D[7] target_content_digest');
  assertUuid(d.scope_uuid, 'D[8] scope_uuid', true);
  assertNamespace(d.parent_family, 'D[9] parent_family', true);
  assertUuid(d.parent_record_uuid, 'D[10] parent_record_uuid', true);
  if ((d.parent_family === '') !== (d.parent_record_uuid === '')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'D parent_family and parent_record_uuid mismatch');
  }
  assertUuid(d.channel_uuid, 'D[11] channel_uuid', true);
  assertUuid(d.thread_uuid, 'D[12] thread_uuid', true);
  if (d.thread_mode !== 'none' && d.thread_mode !== 'root' && d.thread_mode !== 'reply') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'D[13] invalid thread_mode');
  }
  if (d.thread_mode === 'none' && d.thread_uuid !== '') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'D[12] thread_uuid must be empty for thread_mode=none');
  }
  if ((d.thread_mode === 'root' || d.thread_mode === 'reply') && d.thread_uuid === '') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'D[12] thread_uuid required for root/reply');
  }
  assertHex64(d.actor_pubkey, 'D[14] actor_pubkey');
  assertDecimal(d.policy_generation, 'D[15] policy_generation', { min: 1 });
  assertDecimal(d.active_epoch, 'D[16] active_epoch', { min: 1 });
  assertUuid(d.operation_uuid, 'D[17] operation_uuid');

  return [
    'nstack-delete',
    '1',
    d.workspace_uuid,
    d.app_namespace,
    d.family,
    d.record_uuid,
    d.target_revision_id,
    d.target_content_digest,
    d.scope_uuid,
    d.parent_family,
    d.parent_record_uuid,
    d.channel_uuid,
    d.thread_uuid,
    d.thread_mode,
    d.actor_pubkey,
    d.policy_generation,
    d.active_epoch,
    d.operation_uuid,
  ];
}

export function verifyDeleteManifestEvent(event: Event): E1DeleteManifest {
  const arr = verifyE1EventEnvelope(event, 'nstack-delete-v1');
  if (arr.length !== 18 || !arr.every((s): s is string => typeof s === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'D must be 18 strings');
  }
  const manifest: E1DeleteManifest = {
    workspace_uuid: arr[2]!,
    app_namespace: arr[3]!,
    family: arr[4]!,
    record_uuid: arr[5]!,
    target_revision_id: arr[6]!,
    target_content_digest: arr[7]!,
    scope_uuid: arr[8]!,
    parent_family: arr[9]!,
    parent_record_uuid: arr[10]!,
    channel_uuid: arr[11]!,
    thread_uuid: arr[12]!,
    thread_mode: arr[13]! as E1ThreadMode,
    actor_pubkey: arr[14]!,
    policy_generation: arr[15]!,
    active_epoch: arr[16]!,
    operation_uuid: arr[17]!,
  };
  if (manifest.actor_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'D[14] actor_pubkey must match event.pubkey');
  }
  buildDeleteManifestJ(manifest);
  return manifest;
}

// ============================================================================
// 4.4 Executable Agent Instruction I (kind 9339, nstack-instruction-v2)
// ============================================================================

export type E1InstructionRecipient = [
  recipientType: 'agent',
  recipientPubkeyHex: string,
  addressKind: E1AddressKind,
  authorityRef: string,
];

export type E1InstructionManifest = {
  workspace_uuid: string;
  app_namespace: string;
  family: string;
  record_uuid: string;
  revision_write_uuid: string;
  channel_uuid: string;
  thread_uuid: string;
  scope_uuid: string;
  parent_family: string;
  parent_record_uuid: string;
  thread_mode: E1ThreadMode;
  author_pubkey: string;
  recipients: E1InstructionRecipient[];
  instruction_uuid: string;
  operation_uuid: string;
  policy_generation: string;
  epoch: string;
  key_id: string;
  content_digest: string;
  m_event_id: string;
  created_seconds: string;
  expires_seconds: string;
  parent_instruction_uuid: string;
  trigger_revision: string;
};

export function canonicalizeInstructionRecipients(
  recipients: readonly E1InstructionRecipient[],
): E1InstructionRecipient[] {
  const seen = new Set<string>();
  const copy: E1InstructionRecipient[] = [];
  for (const r of recipients) {
    validateInstructionRecipient(r);
    const key = r.join('\u0000');
    if (!seen.has(key)) {
      seen.add(key);
      copy.push([r[0], r[1], r[2], r[3]]);
    }
  }
  copy.sort(compareStringTuples);
  return copy;
}

function validateInstructionRecipient(r: readonly string[]): void {
  if (!Array.isArray(r) || r.length !== 4) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Instruction recipient tuple must have 4 strings');
  }
  if (r[0] !== 'agent') {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      `Executable I.R strictly requires recipient_type="agent", got "${r[0]}"`,
    );
  }
  assertHex64(r[1]!, 'I.R recipient_pubkey_hex');
  const kind = r[2]! as E1AddressKind;
  if (!E1_ADDRESS_KINDS.has(kind)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unknown address_kind "${r[2]}"`);
  }
  const ref = r[3]!;
  if (kind === 'explicit_mention') {
    if (ref !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'explicit_mention requires empty authority_ref');
    }
  } else if (kind === 'direct_message' || kind === 'channel_override' || kind === 'scope_override') {
    assertHex64(ref, `${kind} authority_ref (PA_event_id)`);
  } else {
    assertUuid(ref, `${kind} authority_ref`);
  }
}

/**
 * Computes newly addressed recipients on revision edit keyed strictly on
 * (recipient_type, recipient_pubkey_hex) per Neon R-1 / Opus minor.
 */
export function computeInstructionRecipientDelta(
  previousRecipients: readonly E1InstructionRecipient[],
  newRecipients: readonly E1InstructionRecipient[],
): E1InstructionRecipient[] {
  const prevKeys = new Set<string>(previousRecipients.map((r) => `${r[0]}:${r[1]}`));
  return newRecipients.filter((r) => !prevKeys.has(`${r[0]}:${r[1]}`));
}

export function buildInstructionManifestJ(inst: E1InstructionManifest): JValue[] {
  assertUuid(inst.workspace_uuid, 'I[2] workspace_uuid');
  assertNamespace(inst.app_namespace, 'I[3] app_namespace');
  assertNamespace(inst.family, 'I[4] family');
  assertUuid(inst.record_uuid, 'I[5] record_uuid');
  assertUuid(inst.revision_write_uuid, 'I[6] revision_write_uuid');
  assertUuid(inst.channel_uuid, 'I[7] channel_uuid', true);
  assertUuid(inst.thread_uuid, 'I[8] thread_uuid', true);
  assertUuid(inst.scope_uuid, 'I[9] scope_uuid', true);
  assertNamespace(inst.parent_family, 'I[10] parent_family', true);
  assertUuid(inst.parent_record_uuid, 'I[11] parent_record_uuid', true);
  if ((inst.parent_family === '') !== (inst.parent_record_uuid === '')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I parent_family and parent_record_uuid mismatch');
  }
  if (inst.thread_mode !== 'none' && inst.thread_mode !== 'root' && inst.thread_mode !== 'reply') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[12] invalid thread_mode');
  }
  if (inst.thread_mode === 'none' && inst.thread_uuid !== '') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[8] thread_uuid must be empty for thread_mode=none');
  }
  if ((inst.thread_mode === 'root' || inst.thread_mode === 'reply') && inst.thread_uuid === '') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[8] thread_uuid required for root/reply');
  }
  assertHex64(inst.author_pubkey, 'I[13] author_pubkey');
  if (!Array.isArray(inst.recipients) || inst.recipients.length === 0) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[14] recipients R must be non-empty');
  }
  for (const r of inst.recipients) validateInstructionRecipient(r);
  assertSortedUniqueTuples(inst.recipients, 'I[14] recipients R');
  assertUuid(inst.instruction_uuid, 'I[15] instruction_uuid');
  assertUuid(inst.operation_uuid, 'I[16] operation_uuid');
  assertDecimal(inst.policy_generation, 'I[17] policy_generation', { min: 1 });
  assertDecimal(inst.epoch, 'I[18] epoch', { min: 1 });
  assertUuid(inst.key_id, 'I[19] key_id');
  assertHex64(inst.content_digest, 'I[20] content_digest');
  assertHex64(inst.m_event_id, 'I[21] m_event_id');
  const created = assertUnixSeconds(inst.created_seconds, 'I[22] created_seconds');
  const expires = assertUnixSeconds(inst.expires_seconds, 'I[23] expires_seconds');
  if (expires <= created || expires > created + E1_MAX_INSTRUCTION_TTL_SECONDS) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[23] expires_seconds out of allowed (created, created+86400] range');
  }
  assertUuid(inst.parent_instruction_uuid, 'I[24] parent_instruction_uuid', true);
  assertUuid(inst.trigger_revision, 'I[25] trigger_revision', true);

  return [
    'nstack-instruction',
    '2',
    inst.workspace_uuid,
    inst.app_namespace,
    inst.family,
    inst.record_uuid,
    inst.revision_write_uuid,
    inst.channel_uuid,
    inst.thread_uuid,
    inst.scope_uuid,
    inst.parent_family,
    inst.parent_record_uuid,
    inst.thread_mode,
    inst.author_pubkey,
    inst.recipients.map((r) => [...r]),
    inst.instruction_uuid,
    inst.operation_uuid,
    inst.policy_generation,
    inst.epoch,
    inst.key_id,
    inst.content_digest,
    inst.m_event_id,
    inst.created_seconds,
    inst.expires_seconds,
    inst.parent_instruction_uuid,
    inst.trigger_revision,
  ];
}

/**
 * Structure-only parse: uncached NIP-01 signature, exact arity, field grammar and
 * `I[13] == event.pubkey`. Does NOT bind I to its write manifest; use
 * `verifyInstructionEvent` (admission) or `verifyInstructionForExecution` (receiver).
 */
export function parseInstructionEvent(event: Event): E1InstructionManifest {
  const arr = verifyE1EventEnvelope(event, 'nstack-instruction-v2');
  if (arr.length !== 26) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `I must have 26 elements, got ${arr.length}`);
  }
  const recipientsRaw = arr[14];
  if (!Array.isArray(recipientsRaw)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[14] recipients must be an array');
  }
  const recipients: E1InstructionRecipient[] = recipientsRaw.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 4 || !entry.every((s): s is string => typeof s === 'string')) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid I[14] recipient tuple');
    }
    return [entry[0]! as 'agent', entry[1]!, entry[2]! as E1AddressKind, entry[3]!];
  });
  for (let i = 0; i < 26; i++) {
    if (i === 14) continue;
    if (typeof arr[i] !== 'string') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `I[${i}] must be a string`);
    }
  }
  const inst: E1InstructionManifest = {
    workspace_uuid: arr[2] as string,
    app_namespace: arr[3] as string,
    family: arr[4] as string,
    record_uuid: arr[5] as string,
    revision_write_uuid: arr[6] as string,
    channel_uuid: arr[7] as string,
    thread_uuid: arr[8] as string,
    scope_uuid: arr[9] as string,
    parent_family: arr[10] as string,
    parent_record_uuid: arr[11] as string,
    thread_mode: arr[12] as E1ThreadMode,
    author_pubkey: arr[13] as string,
    recipients,
    instruction_uuid: arr[15] as string,
    operation_uuid: arr[16] as string,
    policy_generation: arr[17] as string,
    epoch: arr[18] as string,
    key_id: arr[19] as string,
    content_digest: arr[20] as string,
    m_event_id: arr[21] as string,
    created_seconds: arr[22] as string,
    expires_seconds: arr[23] as string,
    parent_instruction_uuid: arr[24] as string,
    trigger_revision: arr[25] as string,
  };
  if (inst.author_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[13] author_pubkey must match event.pubkey');
  }
  if (inst.created_seconds !== String(event.created_at)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[22] created_seconds must equal event.created_at');
  }
  buildInstructionManifestJ(inst);
  return inst;
}

export type E1InstructionVerifyOptions = {
  /** Mandatory: the signed M event the instruction executes over (B5/B7). */
  writeEvent: Event;
  writeManifest?: E1WriteManifest;
  /** Admission freshness check (<= 300 s old, <= 60 s future, not expired). Server admission only. */
  nowSeconds?: number;
  /**
   * Current active policy generation. Mandatory for an explicit same-author resend
   * (`I[24] != ""`), where `M.H[11] <= I[17] <= currentPolicyGeneration`.
   */
  currentPolicyGeneration?: string;
  /** BLOCKED until ENC-09 (Opus R1/Q2): supplying any value throws 409 unsupported_crypto_capability. */
  allowScheduledBotMismatch?: never;
  /** BLOCKED until ENC-09 (Opus R1/Q2): supplying any value throws 409 unsupported_crypto_capability. */
  scheduledDefinition?: never;
};

/**
 * Opus R1/Q2 first-pilot staging: scheduled runs are refused outright. There is no opt-in;
 * the preserved §4.4.2 schema is structure-only until ENC-09.
 */
function assertScheduledRunBlocked(opts: object | undefined): void {
  const o = (opts ?? {}) as { allowScheduledBotMismatch?: unknown; scheduledDefinition?: unknown };
  if (o.allowScheduledBotMismatch !== undefined || o.scheduledDefinition !== undefined) {
    throw new E1Error(
      E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
      'scheduled_run is blocked (ENC-09): allowScheduledBotMismatch/scheduledDefinition are not supported',
      409,
    );
  }
}

/**
 * Fail-closed instruction verification: structure plus mandatory binding to the exact
 * signed write manifest (I[2..12], I[18..21]), same-author rule, I[17] generation rule,
 * and the first-pilot scheduled-run refusal (Opus R1/Q2).
 */
export function verifyInstructionEvent(event: Event, opts: E1InstructionVerifyOptions): E1InstructionManifest {
  assertScheduledRunBlocked(opts);
  const inst = parseInstructionEvent(event);
  if (!opts || !opts.writeEvent) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'verifyInstructionEvent requires the signed write manifest event (writeEvent)',
    );
  }
  const m = verifyWriteManifestEvent(opts.writeEvent);
  if (opts.writeManifest && encodeJ(buildWriteManifestJ(opts.writeManifest)) !== encodeJ(buildWriteManifestJ(m))) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Supplied writeManifest does not match writeEvent');
  }
  if (inst.trigger_revision !== '') {
    throw new E1Error(
      E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
      'I[25] trigger_revision must be empty: scheduled_run is blocked (ENC-09)',
      409,
    );
  }
  if (inst.author_pubkey !== m.author_pubkey) {
    throw new E1Error(
      E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
      'I author must equal M author: cross-author (scheduled) instructions are blocked (ENC-09)',
      409,
    );
  }
  if (inst.m_event_id !== opts.writeEvent.id) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[21] m_event_id does not match M event id');
  }
  if (inst.content_digest !== m.content_digest) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[20] content_digest does not match M');
  }
  const h = m.header;
  const checks: [string, string, string][] = [
    ['workspace_uuid', inst.workspace_uuid, h.workspace_uuid],
    ['app_namespace', inst.app_namespace, h.app_namespace],
    ['family', inst.family, h.family],
    ['record_uuid', inst.record_uuid, h.record_uuid],
    ['revision_write_uuid', inst.revision_write_uuid, h.revision_write_uuid],
    ['channel_uuid', inst.channel_uuid, h.channel_uuid],
    ['thread_uuid', inst.thread_uuid, h.thread_uuid],
    ['scope_uuid', inst.scope_uuid, h.scope_uuid],
    ['parent_family', inst.parent_family, h.parent_family],
    ['parent_record_uuid', inst.parent_record_uuid, h.parent_record_uuid],
    ['thread_mode', inst.thread_mode, h.thread_mode],
    ['epoch', inst.epoch, h.epoch],
    ['key_id', inst.key_id, h.key_id],
  ];
  for (const [name, a, b] of checks) {
    if (a !== b) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `I.${name} does not match M.H.${name}`);
    }
  }
  if (inst.parent_instruction_uuid === '') {
    // Initial send: I[17] == M.H[11].
    if (inst.policy_generation !== h.policy_generation) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[17] policy_generation does not match M.H[11]');
    }
  } else {
    // Explicit same-author resend after instruction_stale (never a definition link):
    // M.H[11] <= I[17] <= current_policy_generation.
    if (inst.parent_instruction_uuid === inst.instruction_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'I[24] resend must reference a prior instruction_uuid');
    }
    if (opts.currentPolicyGeneration === undefined) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Resend (I[24] != "") requires currentPolicyGeneration');
    }
    const current = assertDecimal(opts.currentPolicyGeneration, 'currentPolicyGeneration', { min: 1 });
    const gen = Number(inst.policy_generation);
    if (gen < Number(h.policy_generation) || gen > current) {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        'Resend I[17] must satisfy M.H[11] <= I[17] <= current policy generation',
      );
    }
  }

  if (opts.nowSeconds !== undefined) {
    assertInstructionAdmissionFresh(inst, opts.nowSeconds);
  }
  return inst;
}

function assertInstructionAdmissionFresh(inst: E1InstructionManifest, nowSeconds: number): void {
  const created = Number(inst.created_seconds);
  const expires = Number(inst.expires_seconds);
  if (
    nowSeconds > expires
    || nowSeconds - created > E1_MAX_INSTRUCTION_AGE_SECONDS
    || created - nowSeconds > E1_MAX_INSTRUCTION_FUTURE_SKEW_SECONDS
  ) {
    throw new E1Error(E1_ERROR_CODES.INSTRUCTION_STALE, 'Instruction outside admission freshness/expiry window', 409);
  }
}

// ---------------------------------------------------------------------------
// Receiver execution: decrypted addressing (Opus R4/Q10) and resumable claims (Opus R2/Q3)
// ---------------------------------------------------------------------------

export type E1ExecutionContext = {
  instruction: E1InstructionManifest;
  instructionEventId: string;
  writeManifest: E1WriteManifest;
  recipient: E1InstructionRecipient;
};

/**
 * Context for the trusted runtime's post-decrypt addressing and authority callbacks.
 * Carries the verified plaintext but never key material.
 */
export type E1AddressingContext = E1ExecutionContext & {
  selfPubkey: string;
  plaintext: Uint8Array;
  /** Lowercase hex of every canonical visible `@[...](mention:agent:<npub>)` tag in the UTF-8 plaintext. */
  visibleMentionPubkeys: readonly string[];
};

/** Durable claim key and fencing inputs passed to the runtime's persistence callback. */
export type E1ExecutionClaimRequest = {
  workspace_uuid: string;
  instruction_uuid: string;
  operation_uuid: string;
  instruction_event_id: string;
  runtime_id: string;
  now_seconds: number;
  expires_seconds: number;
};

/** The runtime's persisted claim record, echoed back so the SDK can check it. */
export type E1ExecutionClaimRecord = {
  /** Stable execution identity; a resumed run attaches to this id instead of starting a new run. */
  execution_id: string;
  workspace_uuid: string;
  instruction_uuid: string;
  instruction_event_id: string;
  runtime_id: string;
  /** Fencing token: 1 on first claim, incremented atomically on every resume. */
  lease_generation: number;
  started_at: number;
  state: 'claimed' | 'completed';
  result_ref?: string;
};

/**
 * Runtime persistence outcomes (§4.4.1 step 5):
 * - `claimed`: no prior record; persisted `claimed` with lease_generation 1.
 * - `resume`: same runtime_id and instruction_event_id, not completed, within TTL; lease incremented.
 * - `completed`: stored result; never executed again.
 * - `conflict`: different instruction_event_id, or another runtime's live lease.
 * - `expired`: in-progress claim past expiry; no new effects (runtime marks failed_expired).
 */
export type E1ExecutionClaimResult =
  | { disposition: 'claimed'; record: E1ExecutionClaimRecord }
  | { disposition: 'resume'; record: E1ExecutionClaimRecord }
  | { disposition: 'completed'; record: E1ExecutionClaimRecord }
  | { disposition: 'conflict' }
  | { disposition: 'expired' };

export type E1ExecutionDecision =
  | (E1ExecutionContext & {
    disposition: 'claimed' | 'resume';
    claim: E1ExecutionClaimRecord;
    plaintext: Uint8Array;
  })
  | (E1ExecutionContext & {
    disposition: 'completed';
    claim: E1ExecutionClaimRecord;
    resultRef: string;
  });

export type E1ExecutionInput = {
  instructionEvent: Event;
  writeEvent: Event;
  containerBytes: Uint8Array;
  epochKey: Uint8Array;
  selfPubkey: string;
  nowSeconds: number;
  currentPolicyGeneration?: string;
  /** Stable identity of this trusted runtime from its own configuration (not from the server). */
  runtimeId: string;
  /**
   * Trusted, format-specific post-decrypt addressing check (§4.4 table) run before any claim.
   * Must validate the structured recipient representation (e.g. `mentions`) and every non-
   * mention address kind. The SDK additionally enforces the visible tag for `explicit_mention`.
   */
  verifyAddressing: (ctx: E1AddressingContext) => boolean | Promise<boolean>;
  /** Live authority recheck (§4.4.1 step 6), run before claim on both claimed and resume. */
  checkCurrentAuthority: (ctx: E1AddressingContext) => boolean | Promise<boolean>;
  /** Trusted durable claim persistence; see E1ExecutionClaimResult. */
  claimExecution: (req: E1ExecutionClaimRequest) => E1ExecutionClaimResult | Promise<E1ExecutionClaimResult>;
  /** BLOCKED until ENC-09: supplying any value throws 409 unsupported_crypto_capability. */
  allowScheduledBotMismatch?: never;
  /** BLOCKED until ENC-09: supplying any value throws 409 unsupported_crypto_capability. */
  scheduledDefinition?: never;
};

const VISIBLE_AGENT_MENTION_RE = /@\[[^\]\r\n]*\]\(mention:agent:(npub1[023456789acdefghjklmnpqrstuvwxyz]+)\)/g;

/**
 * Canonical visible agent mentions `@[label](mention:agent:<npub>)` in decoded text, as
 * lowercase hex. Non-canonical or undecodable npubs are ignored (they never address anyone).
 */
export function extractVisibleAgentMentionPubkeys(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(VISIBLE_AGENT_MENTION_RE)) {
    try {
      out.add(npubToCanonicalHex(match[1]!));
    } catch {
      // ignored: not a canonical npub
    }
  }
  return [...out];
}

/** §4.4.1 step 5 effect key: SHA256_hex(J(["nstack-effect-key","1",workspace_uuid,instruction_uuid,step_id])). */
export async function computeEffectKey(workspaceUuid: string, instructionUuid: string, stepId: string): Promise<string> {
  assertUuid(workspaceUuid, 'workspace_uuid');
  assertUuid(instructionUuid, 'instruction_uuid');
  if (typeof stepId !== 'string' || stepId === '') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'step_id must be a non-empty string');
  }
  assertValidJString(stepId, 'step_id');
  return sha256Hex(encodeJBytes(['nstack-effect-key', '1', workspaceUuid, instructionUuid, stepId]));
}

/**
 * Fencing check before each effect (§4.4.1 step 5.4): a worker whose lease generation is not
 * the persisted one (superseded by a resume) must not perform effects.
 */
export function assertExecutionLeaseCurrent(input: { heldLeaseGeneration: number; persistedLeaseGeneration: number }): void {
  const { heldLeaseGeneration: held, persistedLeaseGeneration: persisted } = input;
  if (!Number.isSafeInteger(held) || !Number.isSafeInteger(persisted) || held < 1 || held !== persisted) {
    throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Stale execution lease: effect refused', 409);
  }
}

function assertClaimRecord(
  result: E1ExecutionClaimResult,
  req: E1ExecutionClaimRequest,
): E1ExecutionClaimRecord {
  const record = (result as { record?: E1ExecutionClaimRecord }).record;
  if (!record || typeof record !== 'object') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `claimExecution ${result.disposition} requires the persisted record`);
  }
  const conflict = (why: string) => new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, `Execution claim conflict: ${why}`, 409);
  if (typeof record.execution_id !== 'string' || !isValidUuid(record.execution_id)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Claim record execution_id must be a UUID');
  }
  if (
    !Number.isSafeInteger(record.lease_generation) || record.lease_generation < 1
    || !Number.isSafeInteger(record.started_at) || record.started_at <= 0
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Claim record lease_generation/started_at invalid');
  }
  if (record.workspace_uuid !== req.workspace_uuid || record.instruction_uuid !== req.instruction_uuid) {
    throw conflict('record is for a different instruction');
  }
  if (record.instruction_event_id !== req.instruction_event_id) {
    throw conflict('instruction_uuid already bound to a different instruction event');
  }
  switch (result.disposition) {
    case 'claimed':
      if (record.state !== 'claimed' || record.lease_generation !== 1 || record.runtime_id !== req.runtime_id) {
        throw conflict('new claim must be state=claimed, lease_generation=1, this runtime');
      }
      break;
    case 'resume':
      if (record.state !== 'claimed') throw conflict('only an in-progress claim can resume');
      if (record.runtime_id !== req.runtime_id) throw conflict('claim is leased by another runtime');
      if (record.lease_generation < 2) throw conflict('resume must advance lease_generation');
      if (record.started_at > req.now_seconds) throw conflict('claim started in the future');
      break;
    case 'completed':
      if (record.state !== 'completed' || typeof record.result_ref !== 'string' || record.result_ref === '') {
        throw conflict('completed claim requires state=completed and result_ref');
      }
      break;
  }
  return record;
}

/**
 * Receiver-side fail-closed checklist before an agent executes an instruction (§4.4.1):
 * 1. I and M signatures, I bound to M (verifyInstructionEvent), SHA256(B) == M[3] == I[20].
 *    Scheduled runs / cross-author I / non-empty I[25] are refused (409 unsupported_crypto_capability).
 * 2. Container header equals M.H exactly; decrypts with the mandatory digest.
 * 3. `selfPubkey` is addressed in R as `agent`; post-decrypt addressing is validated BEFORE
 *    claim: SDK visible-tag check for `explicit_mention`, then the trusted `verifyAddressing`.
 * 4. Execution window `created - 60 <= now <= expires`; an expired instruction never claims.
 * 5. Current authority rechecked by `checkCurrentAuthority` with the plaintext context.
 * 6. Resumable durable claim: `claimed`/`resume` return the plaintext and the claim record
 *    (attach to `execution_id`, fence effects with `lease_generation`); `completed` returns the
 *    stored `result_ref` without plaintext; `conflict` -> 409 idempotency_conflict;
 *    `expired` -> 409 instruction_stale.
 * The SDK does not provide exactly-once external effects; effect intents, receipts and
 * `uncertain` handling remain the runtime's obligation (ENC-04/09).
 */
export async function verifyInstructionForExecution(input: E1ExecutionInput): Promise<E1ExecutionDecision> {
  assertScheduledRunBlocked(input);
  if (
    typeof input.checkCurrentAuthority !== 'function'
    || typeof input.claimExecution !== 'function'
    || typeof input.verifyAddressing !== 'function'
  ) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'verifyInstructionForExecution requires verifyAddressing, checkCurrentAuthority and claimExecution',
    );
  }
  if (typeof input.runtimeId !== 'string' || input.runtimeId === '' || input.runtimeId.length > 256) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'runtimeId must be a non-empty trusted runtime identity');
  }
  assertValidJString(input.runtimeId, 'runtimeId');
  if (!Number.isSafeInteger(input.nowSeconds) || input.nowSeconds <= 0) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'nowSeconds must be positive unix seconds');
  }
  assertHex64(input.selfPubkey, 'selfPubkey');
  const instruction = verifyInstructionEvent(input.instructionEvent, {
    writeEvent: input.writeEvent,
    currentPolicyGeneration: input.currentPolicyGeneration,
  });
  const writeManifest = verifyWriteManifestEvent(input.writeEvent);

  const recipient = instruction.recipients.find((r) => r[0] === 'agent' && r[1] === input.selfPubkey);
  if (!recipient) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Receiver is not an addressed agent in I[14]');
  }

  const created = Number(instruction.created_seconds);
  const expires = Number(instruction.expires_seconds);
  if (input.nowSeconds > expires || created - input.nowSeconds > E1_MAX_INSTRUCTION_FUTURE_SKEW_SECONDS) {
    throw new E1Error(E1_ERROR_CODES.INSTRUCTION_STALE, 'Instruction outside execution window', 409);
  }

  const { header, plaintext } = await decryptE1Content({
    epochKey: input.epochKey,
    containerBytes: input.containerBytes,
    expectedContentDigest: writeManifest.content_digest,
    expectedContext: {
      workspace_uuid: writeManifest.header.workspace_uuid,
      app_namespace: writeManifest.header.app_namespace,
      family: writeManifest.header.family,
      record_uuid: writeManifest.header.record_uuid,
      revision_write_uuid: writeManifest.header.revision_write_uuid,
      purpose: writeManifest.header.purpose,
      channel_uuid: writeManifest.header.channel_uuid,
      thread_uuid: writeManifest.header.thread_uuid,
      scope_uuid: writeManifest.header.scope_uuid,
      parent_family: writeManifest.header.parent_family,
      parent_record_uuid: writeManifest.header.parent_record_uuid,
      thread_mode: writeManifest.header.thread_mode,
    },
  });
  if (encodeJ(headerToJ(header)) !== encodeJ(headerToJ(writeManifest.header))) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Container header does not equal signed M.H');
  }

  const ctx: E1ExecutionContext = {
    instruction,
    instructionEventId: input.instructionEvent.id,
    writeManifest,
    recipient,
  };
  let visibleMentionPubkeys: string[] = [];
  try {
    visibleMentionPubkeys = extractVisibleAgentMentionPubkeys(UTF8_DEC.decode(plaintext));
  } catch {
    visibleMentionPubkeys = [];
  }
  if (recipient[2] === 'explicit_mention' && !visibleMentionPubkeys.includes(input.selfPubkey)) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'explicit_mention recipient has no visible canonical mention in the decrypted content',
    );
  }
  const addressingCtx = (): E1AddressingContext => ({
    ...ctx,
    selfPubkey: input.selfPubkey,
    plaintext: plaintext.slice(),
    visibleMentionPubkeys: [...visibleMentionPubkeys],
  });
  if ((await input.verifyAddressing(addressingCtx())) !== true) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Decrypted addressing does not match I[14] recipient');
  }
  if ((await input.checkCurrentAuthority(addressingCtx())) !== true) {
    throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, 'Current authority no longer permits this instruction', 409);
  }

  const req: E1ExecutionClaimRequest = {
    workspace_uuid: instruction.workspace_uuid,
    instruction_uuid: instruction.instruction_uuid,
    operation_uuid: instruction.operation_uuid,
    instruction_event_id: input.instructionEvent.id,
    runtime_id: input.runtimeId,
    now_seconds: input.nowSeconds,
    expires_seconds: expires,
  };
  const result = await input.claimExecution({ ...req });
  const disposition = (result as { disposition?: unknown } | null | undefined)?.disposition;
  if (disposition === 'conflict') {
    throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Instruction execution claim conflict', 409);
  }
  if (disposition === 'expired') {
    throw new E1Error(E1_ERROR_CODES.INSTRUCTION_STALE, 'Execution claim expired; no new effects', 409);
  }
  if (disposition !== 'claimed' && disposition !== 'resume' && disposition !== 'completed') {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'claimExecution must return a typed E1ExecutionClaimResult disposition',
    );
  }
  const claim = assertClaimRecord(result, req);
  if (disposition === 'completed') {
    return { ...ctx, disposition, claim, resultRef: claim.result_ref! };
  }
  return { ...ctx, disposition, claim, plaintext };
}

// ============================================================================
// 4.5 Participation Binding PA (kind 9340, nstack-participation-v1)
// ============================================================================

export type E1ParticipationBinding = {
  workspace_uuid: string;
  participation_uuid: string;
  binding_kind: E1ParticipationKind;
  target_resource_uuid: string;
  participant_pubkeys: string[];
  issuer_pubkey: string;
  policy_generation: string;
  config_generation: string;
  created_seconds: string;
  expires_seconds: string;
  operation_uuid: string;
};

export function buildParticipationJ(pa: E1ParticipationBinding): JValue[] {
  assertUuid(pa.workspace_uuid, 'PA[2] workspace_uuid');
  assertUuid(pa.participation_uuid, 'PA[3] participation_uuid');
  if (
    pa.binding_kind !== 'direct_message'
    && pa.binding_kind !== 'channel_override'
    && pa.binding_kind !== 'scope_override'
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'PA[4] invalid binding_kind');
  }
  assertUuid(pa.target_resource_uuid, 'PA[5] target_resource_uuid');
  if (!Array.isArray(pa.participant_pubkeys) || pa.participant_pubkeys.length === 0) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'PA[6] participant_pubkeys must be non-empty');
  }
  for (const pk of pa.participant_pubkeys) assertHex64(pk, 'PA[6] participant_pubkey');
  assertSortedUniqueStrings(pa.participant_pubkeys, 'PA[6] participant_pubkeys');
  assertHex64(pa.issuer_pubkey, 'PA[7] issuer_pubkey');
  assertDecimal(pa.policy_generation, 'PA[8] policy_generation', { min: 1 });
  assertDecimal(pa.config_generation, 'PA[9] config_generation', { min: 1 });
  const created = assertUnixSeconds(pa.created_seconds, 'PA[10] created_seconds');
  if (pa.expires_seconds !== '') {
    const exp = assertUnixSeconds(pa.expires_seconds, 'PA[11] expires_seconds');
    if (exp <= created) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'PA[11] expires_seconds must be > created_seconds');
    }
  }
  assertUuid(pa.operation_uuid, 'PA[12] operation_uuid');

  return [
    'nstack-participation',
    '1',
    pa.workspace_uuid,
    pa.participation_uuid,
    pa.binding_kind,
    pa.target_resource_uuid,
    [...pa.participant_pubkeys],
    pa.issuer_pubkey,
    pa.policy_generation,
    pa.config_generation,
    pa.created_seconds,
    pa.expires_seconds,
    pa.operation_uuid,
  ];
}

export function verifyParticipationEvent(event: Event): E1ParticipationBinding {
  const arr = verifyE1EventEnvelope(event, 'nstack-participation-v1');
  if (arr.length !== 13 || !Array.isArray(arr[6]) || !arr[6].every((s): s is string => typeof s === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'PA must have 13 elements with string[] at index 6');
  }
  for (let i = 0; i < 13; i++) {
    if (i !== 6 && typeof arr[i] !== 'string') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `PA[${i}] must be a string`);
    }
  }
  const pa: E1ParticipationBinding = {
    workspace_uuid: arr[2] as string,
    participation_uuid: arr[3] as string,
    binding_kind: arr[4] as E1ParticipationKind,
    target_resource_uuid: arr[5] as string,
    participant_pubkeys: arr[6],
    issuer_pubkey: arr[7] as string,
    policy_generation: arr[8] as string,
    config_generation: arr[9] as string,
    created_seconds: arr[10] as string,
    expires_seconds: arr[11] as string,
    operation_uuid: arr[12] as string,
  };
  if (pa.issuer_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'PA[7] issuer_pubkey must match event.pubkey');
  }
  if (pa.created_seconds !== String(event.created_at)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'PA[10] created_seconds must equal event.created_at');
  }
  buildParticipationJ(pa);
  return pa;
}

// ============================================================================
// 4.6 Epoch Manifest E (kind 9340, nstack-epoch-v1)
// ============================================================================

export type E1EpochManifest = {
  workspace_uuid: string;
  epoch: string;
  key_id: string;
  key_commitment: string;
  previous_epoch_digest: string;
  issuer_pubkey: string;
  operation_uuid: string;
  prev_key_proof: string;
};

export async function computeKeyCommitment(
  epochKey: Uint8Array,
  workspaceUuid: string,
  epoch: string,
  keyId: string,
): Promise<string> {
  if (epochKey.length !== 32) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epochKey must be 32 bytes');
  }
  assertUuid(workspaceUuid, 'workspace_uuid');
  assertDecimal(epoch, 'epoch', { min: 1 });
  assertUuid(keyId, 'key_id');
  const info = encodeJBytes(['nstack-key-commit', '1', workspaceUuid, epoch, keyId]);
  const derived = await hkdfSha256(epochKey, ZERO_SALT_32, info, 32);
  return encodeBase64Url(derived);
}

export async function computeEpochPrevKeyProof(input: {
  previousEpochKey: Uint8Array;
  previousKeyId: string;
  manifest: Omit<E1EpochManifest, 'prev_key_proof'>;
}): Promise<string> {
  if (input.previousEpochKey.length !== 32) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'previousEpochKey must be 32 bytes');
  }
  assertUuid(input.previousKeyId, 'previousKeyId');
  const epochNum = assertDecimal(input.manifest.epoch, 'E[3] epoch', { min: 2 });
  if (epochNum < 2) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'prev_key_proof only applies to epoch > 1');
  }
  const e0: string[] = [
    'nstack-epoch',
    '1',
    input.manifest.workspace_uuid,
    input.manifest.epoch,
    input.manifest.key_id,
    input.manifest.key_commitment,
    input.manifest.previous_epoch_digest,
    input.manifest.issuer_pubkey,
    input.manifest.operation_uuid,
    '',
  ];
  const info = encodeJBytes([
    'nstack-epoch-proof',
    '1',
    input.manifest.workspace_uuid,
    input.manifest.epoch,
    input.previousKeyId,
  ]);
  const kProof = await hkdfSha256(input.previousEpochKey, ZERO_SALT_32, info, 32);
  const mac = await hmacSha256(kProof, encodeJBytes(e0));
  return encodeBase64Url(mac);
}

export function buildEpochManifestJ(e: E1EpochManifest): string[] {
  assertUuid(e.workspace_uuid, 'E[2] workspace_uuid');
  const epochNum = assertDecimal(e.epoch, 'E[3] epoch', { min: 1 });
  assertUuid(e.key_id, 'E[4] key_id');
  decodeBase64Url(e.key_commitment, { exactLength: 32, fieldName: 'E[5] key_commitment' });
  assertHex64(e.issuer_pubkey, 'E[7] issuer_pubkey');
  assertUuid(e.operation_uuid, 'E[8] operation_uuid');
  if (epochNum === 1) {
    if (e.previous_epoch_digest !== '' || e.prev_key_proof !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Genesis epoch 1 requires empty previous_epoch_digest and prev_key_proof');
    }
  } else {
    assertHex64(e.previous_epoch_digest, 'E[6] previous_epoch_digest');
    decodeBase64Url(e.prev_key_proof, { exactLength: 32, fieldName: 'E[9] prev_key_proof' });
  }
  return [
    'nstack-epoch',
    '1',
    e.workspace_uuid,
    e.epoch,
    e.key_id,
    e.key_commitment,
    e.previous_epoch_digest,
    e.issuer_pubkey,
    e.operation_uuid,
    e.prev_key_proof,
  ];
}

/** Structure-only parse of E: uncached signature, grammar, genesis shape. No continuity. */
export function parseEpochManifestEvent(event: Event): E1EpochManifest {
  const arr = verifyE1EventEnvelope(event, 'nstack-epoch-v1');
  if (arr.length !== 10 || !arr.every((s): s is string => typeof s === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'E must be 10 strings');
  }
  const e: E1EpochManifest = {
    workspace_uuid: arr[2]!,
    epoch: arr[3]!,
    key_id: arr[4]!,
    key_commitment: arr[5]!,
    previous_epoch_digest: arr[6]!,
    issuer_pubkey: arr[7]!,
    operation_uuid: arr[8]!,
    prev_key_proof: arr[9]!,
  };
  if (e.issuer_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'E[7] issuer_pubkey must match event.pubkey');
  }
  buildEpochManifestJ(e);
  return e;
}

async function assertKeyMatchesCommitment(key: Uint8Array, e: E1EpochManifest, label: string): Promise<void> {
  const commitment = await computeKeyCommitment(key, e.workspace_uuid, e.epoch, e.key_id);
  if (!constantTimeStringEqual(commitment, e.key_commitment)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${label} does not match commit(K) of epoch ${e.epoch}`);
  }
}

/**
 * Fail-closed epoch verification (B5).
 * - Epoch 1 (genesis) carries no continuity proof; its trust comes from the pinned policy
 *   or anchor that references it.
 * - Epoch N > 1 requires BOTH `previousEpochEvent` and `previousEpochKey` (Opus F1,
 *   Neon R-4), OR an explicit `pinnedEpochEventId` equal to this event's id (an anchor
 *   pinned out of band, e.g. a joiner's IA[9]). Partial inputs are rejected.
 * - `epochKey`, when supplied, must match this epoch's commitment.
 */
export async function verifyEpochManifestEvent(
  event: Event,
  opts?: {
    previousEpochEvent?: Event;
    previousEpochKey?: Uint8Array;
    pinnedEpochEventId?: string;
    epochKey?: Uint8Array;
  },
): Promise<E1EpochManifest> {
  const e = parseEpochManifestEvent(event);
  const epochNum = Number(e.epoch);
  const hasPrev = opts?.previousEpochEvent !== undefined;
  const hasPrevKey = opts?.previousEpochKey !== undefined;
  if (hasPrev !== hasPrevKey) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'Epoch continuity requires both previousEpochEvent and previousEpochKey',
    );
  }
  if (opts?.epochKey) {
    await assertKeyMatchesCommitment(opts.epochKey, e, 'epochKey');
  }
  if (hasPrev) {
    const prevEvent = opts!.previousEpochEvent!;
    const prevKey = opts!.previousEpochKey!;
    const prev = parseEpochManifestEvent(prevEvent);
    if (prev.workspace_uuid !== e.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Epoch predecessor workspace mismatch');
    }
    if (epochNum !== Number(prev.epoch) + 1) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Epoch must increment strictly by 1');
    }
    if (e.previous_epoch_digest !== prevEvent.id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'E[6] previous_epoch_digest does not match predecessor event id');
    }
    await assertKeyMatchesCommitment(prevKey, prev, 'previousEpochKey');
    const expectedProof = await computeEpochPrevKeyProof({
      previousEpochKey: prevKey,
      previousKeyId: prev.key_id,
      manifest: {
        workspace_uuid: e.workspace_uuid,
        epoch: e.epoch,
        key_id: e.key_id,
        key_commitment: e.key_commitment,
        previous_epoch_digest: e.previous_epoch_digest,
        issuer_pubkey: e.issuer_pubkey,
        operation_uuid: e.operation_uuid,
      },
    });
    if (!constantTimeStringEqual(expectedProof, e.prev_key_proof)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'E[9] prev_key_proof HMAC verification failed');
    }
    return e;
  }
  if (epochNum === 1) return e;
  if (opts?.pinnedEpochEventId !== undefined && opts.pinnedEpochEventId === event.id) return e;
  throw new E1Error(
    E1_ERROR_CODES.INVALID_E1_ENVELOPE,
    `Epoch ${e.epoch} requires predecessor + previous key or an out-of-band pinned anchor id`,
  );
}

// ============================================================================
// 4.7 Workspace Policy P (kind 9340, nstack-policy-v1) & Capabilities
// ============================================================================

export type E1CapabilityRow = [
  componentId: string,
  family: string,
  contentVersion: string,
  instructionVersion: string,
  maxPlaintextBytes: string,
  state: E1CapabilityState,
];

export async function computeCapabilitySetDigest(rows: readonly E1CapabilityRow[]): Promise<string> {
  const seenKeys = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Capability row must have 6 strings');
    }
    assertNamespace(row[0], 'capability.component_id');
    assertNamespace(row[1], 'capability.family');
    assertValidJString(row[2], 'capability.content_version');
    assertValidJString(row[3], 'capability.instruction_version');
    assertDecimal(row[4], 'capability.max_plaintext_bytes', { min: 0 });
    if (row[5] !== 'enabled' && row[5] !== 'reader_only' && row[5] !== 'disabled' && row[5] !== 'blocked') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Invalid capability state ${row[5]}`);
    }
    const pairKey = `${row[0]}\u0000${row[1]}`;
    if (seenKeys.has(pairKey)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Duplicate (component_id, family) in capabilities');
    }
    seenKeys.add(pairKey);
  }
  // Verify sorted unique by (component_id, family)
  for (let i = 1; i < rows.length; i++) {
    const cmp = compareStringTuples([rows[i - 1]![0], rows[i - 1]![1]], [rows[i]![0], rows[i]![1]]);
    if (cmp >= 0) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Capability rows must be sorted unique by (component_id, family)');
    }
  }
  return sha256Hex(encodeJBytes(['nstack-capabilities', '1', rows.map((r) => [...r])]));
}

export type E1PolicyManifest = {
  workspace_uuid: string;
  generation: string;
  previous_policy_digest: string;
  mode: E1PolicyMode;
  active_epoch: string;
  key_id: string;
  epoch_manifest_digest: string;
  capability_set_digest: string;
  minimum_content_generation: string;
  history_grant_mode: E1HistoryGrantMode;
  compromise_fence: E1CompromiseFence;
  issuer_pubkey: string;
  operation_uuid: string;
  active_key_proof: string;
};

export async function computePolicyActiveKeyProof(input: {
  boundEpochKey: Uint8Array;
  policy: Omit<E1PolicyManifest, 'active_key_proof'>;
}): Promise<string> {
  if (input.boundEpochKey.length !== 32) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'boundEpochKey must be 32 bytes');
  }
  assertDecimal(input.policy.active_epoch, 'P[6] active_epoch', { min: 1 });
  assertUuid(input.policy.key_id, 'P[7] key_id');
  const p0: string[] = [
    'nstack-policy',
    '1',
    input.policy.workspace_uuid,
    input.policy.generation,
    input.policy.previous_policy_digest,
    input.policy.mode,
    input.policy.active_epoch,
    input.policy.key_id,
    input.policy.epoch_manifest_digest,
    input.policy.capability_set_digest,
    input.policy.minimum_content_generation,
    input.policy.history_grant_mode,
    input.policy.compromise_fence,
    input.policy.issuer_pubkey,
    input.policy.operation_uuid,
    '',
  ];
  const info = encodeJBytes([
    'nstack-policy-proof',
    '1',
    input.policy.workspace_uuid,
    input.policy.active_epoch,
    input.policy.key_id,
  ]);
  const kPolicy = await hkdfSha256(input.boundEpochKey, ZERO_SALT_32, info, 32);
  const mac = await hmacSha256(kPolicy, encodeJBytes(p0));
  return encodeBase64Url(mac);
}

export function buildPolicyManifestJ(p: E1PolicyManifest): string[] {
  assertUuid(p.workspace_uuid, 'P[2] workspace_uuid');
  const gen = assertDecimal(p.generation, 'P[3] generation', { min: 1 });
  if (gen === 1) {
    if (p.previous_policy_digest !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy generation 1 requires empty previous_policy_digest');
    }
  } else {
    assertHex64(p.previous_policy_digest, 'P[4] previous_policy_digest');
  }
  if (
    p.mode !== 'standard'
    && p.mode !== 'encrypted_active'
    && p.mode !== 'encrypted_paused'
    && p.mode !== 'converting'
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `P[5] invalid mode ${p.mode}`);
  }
  const isStandardGenesis = gen === 1 && p.previous_policy_digest === '' && p.mode === 'standard';
  if (isStandardGenesis) {
    if (p.active_epoch !== '' || p.key_id !== '' || p.epoch_manifest_digest !== '' || p.active_key_proof !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Standard genesis policy requires empty epoch/key/proof slots');
    }
  } else {
    assertDecimal(p.active_epoch, 'P[6] active_epoch', { min: 1 });
    assertUuid(p.key_id, 'P[7] key_id');
    assertHex64(p.epoch_manifest_digest, 'P[8] epoch_manifest_digest');
    decodeBase64Url(p.active_key_proof, { exactLength: 32, fieldName: 'P[15] active_key_proof' });
  }
  assertHex64(p.capability_set_digest, 'P[9] capability_set_digest');
  const minGen = assertDecimal(p.minimum_content_generation, 'P[10] minimum_content_generation', { min: 1, max: gen });
  if (
    p.history_grant_mode !== 'all_retained'
    && p.history_grant_mode !== 'current_only'
    && p.history_grant_mode !== 'selected'
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'P[11] invalid history_grant_mode');
  }
  if (p.compromise_fence !== 'none' && p.compromise_fence !== 'fenced' && p.compromise_fence !== 'rolled') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'P[12] invalid compromise_fence');
  }
  if (p.compromise_fence === 'fenced' && (p.mode !== 'encrypted_paused' || minGen !== gen)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'compromise_fence=fenced requires mode=encrypted_paused and minimum_content_generation=generation');
  }
  if (p.compromise_fence === 'rolled' && (p.mode !== 'encrypted_active' || minGen !== gen)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'compromise_fence=rolled requires mode=encrypted_active and minimum_content_generation=generation');
  }
  assertHex64(p.issuer_pubkey, 'P[13] issuer_pubkey');
  assertUuid(p.operation_uuid, 'P[14] operation_uuid');

  return [
    'nstack-policy',
    '1',
    p.workspace_uuid,
    p.generation,
    p.previous_policy_digest,
    p.mode,
    p.active_epoch,
    p.key_id,
    p.epoch_manifest_digest,
    p.capability_set_digest,
    p.minimum_content_generation,
    p.history_grant_mode,
    p.compromise_fence,
    p.issuer_pubkey,
    p.operation_uuid,
    p.active_key_proof,
  ];
}

/** Structure-only parse of P: uncached signature, grammar, genesis/fence shape. No chain. */
export function parsePolicyManifestEvent(event: Event): E1PolicyManifest {
  const arr = verifyE1EventEnvelope(event, 'nstack-policy-v1');
  if (arr.length !== 16 || !arr.every((s): s is string => typeof s === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'P must be 16 strings');
  }
  const p: E1PolicyManifest = {
    workspace_uuid: arr[2]!,
    generation: arr[3]!,
    previous_policy_digest: arr[4]!,
    mode: arr[5]! as E1PolicyMode,
    active_epoch: arr[6]!,
    key_id: arr[7]!,
    epoch_manifest_digest: arr[8]!,
    capability_set_digest: arr[9]!,
    minimum_content_generation: arr[10]!,
    history_grant_mode: arr[11]! as E1HistoryGrantMode,
    compromise_fence: arr[12]! as E1CompromiseFence,
    issuer_pubkey: arr[13]!,
    operation_uuid: arr[14]!,
    active_key_proof: arr[15]!,
  };
  if (p.issuer_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'P[13] issuer_pubkey must match event.pubkey');
  }
  buildPolicyManifestJ(p);
  return p;
}

function isStandardGenesisPolicy(p: E1PolicyManifest): boolean {
  return p.generation === '1' && p.previous_policy_digest === '' && p.mode === 'standard';
}

/** Client-persisted pinned policy head (Opus R3/Q8, M2). */
export type E1PolicyHeadPin = { generation: string; id: string };

/**
 * Explicit first-trust input when the client holds no policy head yet (genesis/join).
 * Never derived from server responses alone:
 * - `invite_anchor`: the joiner's out-of-band pin `{ inviter_pubkey, anchor_event_id }` plus the
 *   IA event; P must equal IA[8] and the bound E must equal IA[9] (and IA[10] commitment).
 * - `explicit_pin`: ids the client created locally (genesis creator) or received over a verified
 *   out-of-band channel. `epochEventId` is `""` only for a standard genesis P.
 */
export type E1PolicyBootstrapTrust =
  | {
    kind: 'invite_anchor';
    pin: { inviter_pubkey: string; anchor_event_id: string };
    anchorEvent: Event;
  }
  | { kind: 'explicit_pin'; policyEventId: string; epochEventId: string };

/** One contiguous intermediate epoch between the previous P's epoch and the bound epoch. */
export type E1EpochChainLink = { epochEvent: Event; epochKey: Uint8Array };

export type E1PolicyVerifyOptions = {
  /** Mandatory: client-persisted pinned `E(epoch).id` per decimal epoch (may be empty at bootstrap). */
  pinnedEpochEventIds: ReadonlyMap<string, string>;
  /** Mandatory: client-persisted policy head, or `null` only together with `bootstrap`. */
  pinnedPolicyHead: E1PolicyHeadPin | null;
  /** Required iff `pinnedPolicyHead` is null. */
  bootstrap?: E1PolicyBootstrapTrust;
  /** Required when P is the next generation after the pinned head; its id must equal the head id. */
  previousPolicyEvent?: Event;
  /** Required for every encrypted P. */
  boundEpochEvent?: Event;
  boundEpochKey?: Uint8Array;
  /**
   * Required iff P advances `active_epoch` over an encrypted predecessor: the predecessor's
   * pinned bound E and its key K(previous). The bound E MUST chain from it (Opus R3/Q1).
   */
  previousEpochEvent?: Event;
  previousEpochKey?: Uint8Array;
  /** Contiguous epochs strictly between the previous and bound epoch, ascending, with keys. */
  intermediateEpochs?: readonly E1EpochChainLink[];
  /** Highest epoch this client has already verified for the workspace (B1 floor). */
  highestVerifiedEpoch?: number;
};

function equivocation(message: string): E1Error {
  return new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Equivocation: ${message}`);
}

function assertPolicyPinsShape(opts: E1PolicyVerifyOptions): void {
  if (!opts || !(opts.pinnedEpochEventIds instanceof Map)) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'verifyPolicyManifestEvent requires pinnedEpochEventIds (Map<epoch, event_id>) and pinnedPolicyHead',
    );
  }
  if ('pinnedPolicyEventId' in (opts as object)) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'pinnedPolicyEventId was replaced by pinnedPolicyHead (re-verify) or bootstrap (genesis/join)',
    );
  }
  for (const [epoch, id] of opts.pinnedEpochEventIds) {
    assertDecimal(epoch, 'pinnedEpochEventIds epoch', { min: 1 });
    assertHex64(id, `pinnedEpochEventIds[${epoch}]`);
  }
  if (opts.pinnedPolicyHead === undefined) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'pinnedPolicyHead is required (null only with bootstrap)');
  }
  if (opts.pinnedPolicyHead !== null) {
    assertDecimal(opts.pinnedPolicyHead.generation, 'pinnedPolicyHead.generation', { min: 1 });
    assertHex64(opts.pinnedPolicyHead.id, 'pinnedPolicyHead.id');
    if (opts.bootstrap !== undefined) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'bootstrap trust is only valid when no policy head is pinned');
    }
  } else if (opts.bootstrap === undefined) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'No pinned policy head: explicit bootstrap trust (invite_anchor or explicit_pin) is required',
    );
  }
}

function assertEpochNotEquivocating(pins: ReadonlyMap<string, string>, epoch: string, eventId: string): void {
  const pinned = pins.get(epoch);
  if (pinned !== undefined && pinned !== eventId) {
    throw equivocation(`epoch ${epoch} event ${eventId} conflicts with pinned ${pinned}`);
  }
}

/**
 * Fail-closed policy verification composed with the client's pins (Opus R3/Q1/Q8, M2).
 *
 * Exactly one mode applies:
 * - re-verify: `P.id == pinnedPolicyHead.id` (e.g. restore); bound E must be the pinned E(active_epoch).
 * - advance: `P.generation == head.generation + 1` with `previousPolicyEvent.id == head.id`.
 *   A standard predecessor is conversion and throws 409 unsupported_crypto_capability (ENC-13).
 *   When `active_epoch` advances over an encrypted predecessor, the bound E is verified as a
 *   contiguous chain from the predecessor's pinned E under K(previous) (and each intermediate key)
 *   via `verifyEpochManifestEvent`; proving only the new key is insufficient. An unchanged epoch
 *   must keep key_id/E digest and match the pinned E(active_epoch).
 * - bootstrap: no head pinned; P and its bound E must match explicit out-of-band trust.
 *
 * Always: a different P id at the pinned head generation, or a different E id at any pinned
 * epoch, hard-fails as equivocation (`422 invalid_e1_envelope`). B1/B2 rules are unchanged.
 * On success the caller persists `{ generation: P.generation, id: event.id }` as the new head
 * and pins `P.active_epoch -> P.epoch_manifest_digest` plus any verified intermediate epochs.
 */
export async function verifyPolicyManifestEvent(
  event: Event,
  opts: E1PolicyVerifyOptions,
): Promise<E1PolicyManifest> {
  const p = parsePolicyManifestEvent(event);
  assertPolicyPinsShape(opts);
  const pins = opts.pinnedEpochEventIds;
  const head = opts.pinnedPolicyHead;
  const genNum = Number(p.generation);

  let mode: 'reverify' | 'advance' | 'bootstrap';
  if (head) {
    const headGen = Number(head.generation);
    if (genNum === headGen) {
      if (event.id !== head.id) {
        throw equivocation(`policy generation ${p.generation} event ${event.id} conflicts with pinned head ${head.id}`);
      }
      mode = 'reverify';
    } else if (genNum === headGen + 1) {
      mode = 'advance';
    } else if (genNum < headGen) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Policy generation ${p.generation} is older than the pinned head`);
    } else {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        `Policy generation ${p.generation} skips past pinned head ${head.generation}; verify each generation in order`,
      );
    }
  } else {
    mode = 'bootstrap';
  }
  if (mode !== 'advance' && opts.previousPolicyEvent) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'previousPolicyEvent only applies when advancing from the pinned head');
  }

  if (isStandardGenesisPolicy(p)) {
    if (mode === 'bootstrap') {
      const b = opts.bootstrap!;
      if (b.kind !== 'explicit_pin' || b.policyEventId !== event.id || b.epochEventId !== '') {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Standard genesis policy does not match the explicit pin');
      }
    }
    return p;
  }
  if (p.mode === 'standard') {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'E1 rejects non-genesis standard policy (no downgrade to plaintext; conversion is out of scope)',
    );
  }
  if (mode === 'advance' && opts.previousPolicyEvent && parsePolicyManifestEvent(opts.previousPolicyEvent).mode === 'standard') {
    // Opus C1: standard -> encrypted/converting is conversion, blocked until ENC-13. Greenfield
    // workspaces start at encrypted genesis under explicit bootstrap trust instead.
    throw new E1Error(
      E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
      'Conversion from a standard policy is blocked (ENC-13); start with encrypted genesis',
      409,
    );
  }
  if (!opts.boundEpochEvent || !opts.boundEpochKey) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'Encrypted policy verification requires boundEpochEvent and boundEpochKey',
    );
  }
  const boundEvent = opts.boundEpochEvent;
  if (boundEvent.id !== p.epoch_manifest_digest) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy epoch binding does not match bound E event');
  }
  assertEpochNotEquivocating(pins, p.active_epoch, boundEvent.id);

  let epochAdvance = false;
  let prev: E1PolicyManifest | undefined;
  if (mode === 'advance') {
    if (!opts.previousPolicyEvent) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Advancing the policy head requires previousPolicyEvent');
    }
    const prevEvent = opts.previousPolicyEvent;
    if (prevEvent.id !== head!.id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'previousPolicyEvent is not the pinned policy head');
    }
    prev = parsePolicyManifestEvent(prevEvent);
    if (prev.workspace_uuid !== p.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy predecessor workspace mismatch');
    }
    if (genNum !== Number(prev.generation) + 1) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy generation must increment by 1');
    }
    if (p.previous_policy_digest !== prevEvent.id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'P[4] previous_policy_digest mismatch');
    }
    if (Number(p.minimum_content_generation) < Number(prev.minimum_content_generation)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'P[10] minimum_content_generation cannot decrease');
    }
    if (p.mode === 'converting') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'E1 rejects encrypted -> converting transition');
    }
    const prevEpoch = Number(prev.active_epoch);
    const nextEpoch = Number(p.active_epoch);
    if (nextEpoch < prevEpoch) {
      throw new E1Error(E1_ERROR_CODES.STALE_EPOCH, 'P[6] active_epoch cannot decrease (epoch rollback)', 409);
    }
    if (nextEpoch === prevEpoch && (p.key_id !== prev.key_id || p.epoch_manifest_digest !== prev.epoch_manifest_digest)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Unchanged active_epoch must keep key_id and epoch manifest');
    }
    epochAdvance = nextEpoch > prevEpoch;
    if (!epochAdvance && pins.get(p.active_epoch) !== boundEvent.id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unchanged active_epoch requires pinned E(${p.active_epoch})`);
    }
    if (p.compromise_fence === 'rolled') {
      if (!epochAdvance) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'compromise_fence=rolled must advance active_epoch');
      }
    }
  } else if (mode === 'reverify') {
    if (pins.get(p.active_epoch) !== boundEvent.id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Re-verifying the policy head requires pinned E(${p.active_epoch})`);
    }
  } else {
    const b = opts.bootstrap!;
    if (b.kind === 'invite_anchor') {
      assertHex64(b.pin?.inviter_pubkey ?? '', 'bootstrap.pin.inviter_pubkey');
      assertHex64(b.pin?.anchor_event_id ?? '', 'bootstrap.pin.anchor_event_id');
      const anchor = verifyInviteAnchorEvent(b.anchorEvent);
      if (b.anchorEvent.id !== b.pin.anchor_event_id || anchor.inviter_pubkey !== b.pin.inviter_pubkey) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Invite anchor is not the out-of-band pinned anchor');
      }
      if (
        anchor.workspace_uuid !== p.workspace_uuid
        || anchor.policy_digest !== event.id
        || anchor.epoch_manifest_digest !== boundEvent.id
      ) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Policy/epoch do not match the pinned invite anchor IA[8]/IA[9]');
      }
      const boundManifest = parseEpochManifestEvent(boundEvent);
      if (anchor.key_commitment !== boundManifest.key_commitment) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Bound E commitment does not match IA[10]');
      }
    } else if (b.kind === 'explicit_pin') {
      if (b.policyEventId !== event.id || b.epochEventId !== boundEvent.id) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Policy/epoch do not match the explicit out-of-band pin');
      }
    } else {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Unknown bootstrap trust kind');
    }
  }
  if (!epochAdvance && (opts.previousEpochEvent || opts.previousEpochKey || opts.intermediateEpochs?.length)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'previousEpochEvent/Key and intermediateEpochs only apply to an epoch advance');
  }
  if (opts.highestVerifiedEpoch !== undefined && Number(p.active_epoch) < opts.highestVerifiedEpoch) {
    throw new E1Error(E1_ERROR_CODES.STALE_EPOCH, 'P[6] active_epoch is below the highest verified epoch', 409);
  }

  const e = parseEpochManifestEvent(boundEvent);
  if (e.workspace_uuid !== p.workspace_uuid || e.epoch !== p.active_epoch || e.key_id !== p.key_id) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Policy epoch binding does not match bound E event');
  }

  if (epochAdvance) {
    // Opus R3/Q1: E(next) must chain from the predecessor's pinned E under K(previous).
    if (!opts.previousEpochEvent || !opts.previousEpochKey) {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        'Epoch advance requires previousEpochEvent and previousEpochKey of the predecessor policy epoch',
      );
    }
    if (opts.previousEpochEvent.id !== prev!.epoch_manifest_digest) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'previousEpochEvent does not match predecessor P[8]');
    }
    if (pins.get(prev!.active_epoch) !== opts.previousEpochEvent.id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Epoch advance requires pinned E(${prev!.active_epoch})`);
    }
    const links = opts.intermediateEpochs ?? [];
    if (links.length !== Number(p.active_epoch) - Number(prev!.active_epoch) - 1) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'intermediateEpochs must cover every epoch between predecessor and bound epoch');
    }
    let chainEvent = opts.previousEpochEvent;
    let chainKey = opts.previousEpochKey;
    for (const link of links) {
      if (!link || !link.epochEvent || !link.epochKey) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'intermediateEpochs entries require epochEvent and epochKey');
      }
      const linkManifest = await verifyEpochManifestEvent(link.epochEvent, {
        previousEpochEvent: chainEvent,
        previousEpochKey: chainKey,
        epochKey: link.epochKey,
      });
      assertEpochNotEquivocating(pins, linkManifest.epoch, link.epochEvent.id);
      chainEvent = link.epochEvent;
      chainKey = link.epochKey;
    }
    await verifyEpochManifestEvent(boundEvent, { previousEpochEvent: chainEvent, previousEpochKey: chainKey });
  }

  await assertKeyMatchesCommitment(opts.boundEpochKey, e, 'boundEpochKey');
  const expectedProof = await computePolicyActiveKeyProof({
    boundEpochKey: opts.boundEpochKey,
    policy: {
      workspace_uuid: p.workspace_uuid,
      generation: p.generation,
      previous_policy_digest: p.previous_policy_digest,
      mode: p.mode,
      active_epoch: p.active_epoch,
      key_id: p.key_id,
      epoch_manifest_digest: p.epoch_manifest_digest,
      capability_set_digest: p.capability_set_digest,
      minimum_content_generation: p.minimum_content_generation,
      history_grant_mode: p.history_grant_mode,
      compromise_fence: p.compromise_fence,
      issuer_pubkey: p.issuer_pubkey,
      operation_uuid: p.operation_uuid,
    },
  });
  if (!constantTimeStringEqual(expectedProof, p.active_key_proof)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'P[15] active_key_proof HMAC verification failed');
  }
  return p;
}

// ============================================================================
// 4.8 Invite Anchor IA, Recipient Proof RP, and Key Grant G
// ============================================================================

export type E1InviteAnchor = {
  workspace_uuid: string;
  invitation_uuid: string;
  inviter_pubkey: string;
  recipient_pubkey: string;
  anchor_mode: E1AnchorMode;
  binding_mode: E1BindingMode;
  policy_digest: string;
  epoch_manifest_digest: string;
  key_commitment: string;
  expires_seconds: string;
  recipient_challenge: string;
};

export function buildInviteAnchorJ(ia: E1InviteAnchor): string[] {
  assertUuid(ia.workspace_uuid, 'IA[2] workspace_uuid');
  assertUuid(ia.invitation_uuid, 'IA[3] invitation_uuid');
  assertHex64(ia.inviter_pubkey, 'IA[4] inviter_pubkey');
  if (ia.anchor_mode === 'known_recipient') {
    assertHex64(ia.recipient_pubkey, 'IA[5] recipient_pubkey');
  } else if (ia.anchor_mode === 'open_onboarding') {
    if (ia.recipient_pubkey !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'open_onboarding invite anchor requires empty recipient_pubkey');
    }
  } else {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'IA[6] invalid anchor_mode');
  }
  if (ia.binding_mode !== 'oob_secret_hmac' && ia.binding_mode !== 'interactive_fingerprint') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'IA[7] invalid binding_mode');
  }
  assertHex64(ia.policy_digest, 'IA[8] policy_digest');
  assertHex64(ia.epoch_manifest_digest, 'IA[9] epoch_manifest_digest');
  decodeBase64Url(ia.key_commitment, { exactLength: 32, fieldName: 'IA[10] key_commitment' });
  assertUnixSeconds(ia.expires_seconds, 'IA[11] expires_seconds');
  decodeBase64Url(ia.recipient_challenge, { exactLength: 32, fieldName: 'IA[12] recipient_challenge' });

  return [
    'nstack-invite-anchor',
    '1',
    ia.workspace_uuid,
    ia.invitation_uuid,
    ia.inviter_pubkey,
    ia.recipient_pubkey,
    ia.anchor_mode,
    ia.binding_mode,
    ia.policy_digest,
    ia.epoch_manifest_digest,
    ia.key_commitment,
    ia.expires_seconds,
    ia.recipient_challenge,
  ];
}

export function verifyInviteAnchorEvent(event: Event): E1InviteAnchor {
  const arr = verifyE1EventEnvelope(event, 'nstack-invite-anchor-v1');
  if (arr.length !== 13 || !arr.every((s): s is string => typeof s === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'IA must be 13 strings');
  }
  const ia: E1InviteAnchor = {
    workspace_uuid: arr[2]!,
    invitation_uuid: arr[3]!,
    inviter_pubkey: arr[4]!,
    recipient_pubkey: arr[5]!,
    anchor_mode: arr[6]! as E1AnchorMode,
    binding_mode: arr[7]! as E1BindingMode,
    policy_digest: arr[8]!,
    epoch_manifest_digest: arr[9]!,
    key_commitment: arr[10]!,
    expires_seconds: arr[11]!,
    recipient_challenge: arr[12]!,
  };
  if (ia.inviter_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'IA[4] inviter_pubkey must match event.pubkey');
  }
  buildInviteAnchorJ(ia);
  return ia;
}

export type E1RecipientProof = {
  workspace_uuid: string;
  invitation_uuid: string;
  inviter_pubkey: string;
  recipient_pubkey: string;
  anchor_event_id: string;
  policy_digest: string;
  recipient_challenge: string;
  expires_seconds: string;
  oob_binding_mac: string;
};

export async function computeInviteBindingMac(input: {
  inviteSecret: Uint8Array;
  proof: Omit<E1RecipientProof, 'oob_binding_mac'>;
}): Promise<string> {
  if (input.inviteSecret.length !== 32) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'inviteSecret must be 32 bytes');
  }
  const rp0: string[] = [
    'nstack-recipient-proof',
    '1',
    input.proof.workspace_uuid,
    input.proof.invitation_uuid,
    input.proof.inviter_pubkey,
    input.proof.recipient_pubkey,
    input.proof.anchor_event_id,
    input.proof.policy_digest,
    input.proof.recipient_challenge,
    input.proof.expires_seconds,
    '',
  ];
  const info = encodeJBytes([
    'nstack-invite-binding',
    '1',
    input.proof.workspace_uuid,
    input.proof.invitation_uuid,
    input.proof.anchor_event_id,
  ]);
  const kInvite = await hkdfSha256(input.inviteSecret, ZERO_SALT_32, info, 32);
  const mac = await hmacSha256(kInvite, encodeJBytes(rp0));
  return encodeBase64Url(mac);
}

export function buildRecipientProofJ(rp: E1RecipientProof): string[] {
  assertUuid(rp.workspace_uuid, 'RP[2] workspace_uuid');
  assertUuid(rp.invitation_uuid, 'RP[3] invitation_uuid');
  assertHex64(rp.inviter_pubkey, 'RP[4] inviter_pubkey');
  assertHex64(rp.recipient_pubkey, 'RP[5] recipient_pubkey');
  assertHex64(rp.anchor_event_id, 'RP[6] anchor_event_id');
  assertHex64(rp.policy_digest, 'RP[7] policy_digest');
  decodeBase64Url(rp.recipient_challenge, { exactLength: 32, fieldName: 'RP[8] recipient_challenge' });
  assertUnixSeconds(rp.expires_seconds, 'RP[9] expires_seconds');
  if (rp.oob_binding_mac !== '') {
    decodeBase64Url(rp.oob_binding_mac, { exactLength: 32, fieldName: 'RP[10] oob_binding_mac' });
  }
  return [
    'nstack-recipient-proof',
    '1',
    rp.workspace_uuid,
    rp.invitation_uuid,
    rp.inviter_pubkey,
    rp.recipient_pubkey,
    rp.anchor_event_id,
    rp.policy_digest,
    rp.recipient_challenge,
    rp.expires_seconds,
    rp.oob_binding_mac,
  ];
}

/** Structure-only parse of RP: uncached signature, grammar, `RP[5] == event.pubkey`. */
export function parseRecipientProofEvent(event: Event): E1RecipientProof {
  const arr = verifyE1EventEnvelope(event, 'nstack-recipient-proof-v1');
  if (arr.length !== 11 || !arr.every((s): s is string => typeof s === 'string')) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'RP must be 11 strings');
  }
  const proof: E1RecipientProof = {
    workspace_uuid: arr[2]!,
    invitation_uuid: arr[3]!,
    inviter_pubkey: arr[4]!,
    recipient_pubkey: arr[5]!,
    anchor_event_id: arr[6]!,
    policy_digest: arr[7]!,
    recipient_challenge: arr[8]!,
    expires_seconds: arr[9]!,
    oob_binding_mac: arr[10]!,
  };
  if (proof.recipient_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'RP[5] recipient_pubkey must match proof event.pubkey');
  }
  buildRecipientProofJ(proof);
  return proof;
}

/** Structural IA <-> RP binding shared by the inviter gate and the recipient grant check. */
function matchRecipientProofToAnchor(
  anchorEvent: Event,
  anchor: E1InviteAnchor,
  proofEvent: Event,
  proof: E1RecipientProof,
  nowSeconds?: number,
): void {
  if (
    proof.workspace_uuid !== anchor.workspace_uuid
    || proof.invitation_uuid !== anchor.invitation_uuid
    || proof.inviter_pubkey !== anchor.inviter_pubkey
    || proof.anchor_event_id !== anchorEvent.id
    || proof.policy_digest !== anchor.policy_digest
    || proof.recipient_challenge !== anchor.recipient_challenge
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Recipient proof does not match invite anchor');
  }
  if (anchor.anchor_mode === 'known_recipient' && proof.recipient_pubkey !== anchor.recipient_pubkey) {
    throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Recipient pubkey does not match known_recipient anchor', 409);
  }
  const proofExp = Number(proof.expires_seconds);
  const anchorExp = Number(anchor.expires_seconds);
  if (proofExp <= proofEvent.created_at || proofExp > anchorExp) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'RP expires_seconds out of bounds');
  }
  if (nowSeconds !== undefined && nowSeconds > proofExp) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Recipient proof expired');
  }
}

export async function verifyRecipientProofAgainstAnchor(input: {
  anchorEvent: Event;
  proofEvent: Event;
  inviteSecret?: Uint8Array;
  confirmedRecipientPubkey?: string;
  nowSeconds?: number;
}): Promise<{ anchor: E1InviteAnchor; proof: E1RecipientProof }> {
  const anchor = verifyInviteAnchorEvent(input.anchorEvent);
  const proof = parseRecipientProofEvent(input.proofEvent);
  matchRecipientProofToAnchor(input.anchorEvent, anchor, input.proofEvent, proof, input.nowSeconds);

  // Opus N1 recipient identity binding gate
  if (anchor.binding_mode === 'oob_secret_hmac') {
    if (!input.inviteSecret || !proof.oob_binding_mac) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Missing out-of-band invite_secret or oob_binding_mac', 409);
    }
    const expectedMac = await computeInviteBindingMac({
      inviteSecret: input.inviteSecret,
      proof: {
        workspace_uuid: proof.workspace_uuid,
        invitation_uuid: proof.invitation_uuid,
        inviter_pubkey: proof.inviter_pubkey,
        recipient_pubkey: proof.recipient_pubkey,
        anchor_event_id: proof.anchor_event_id,
        policy_digest: proof.policy_digest,
        recipient_challenge: proof.recipient_challenge,
        expires_seconds: proof.expires_seconds,
      },
    });
    if (!constantTimeStringEqual(expectedMac, proof.oob_binding_mac)) {
      throw new E1Error(
        E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
        'Out-of-band invite_secret HMAC failed (possible host recipient substitution)',
        409,
      );
    }
  } else {
    if (proof.oob_binding_mac !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'interactive_fingerprint mode requires empty oob_binding_mac');
    }
    if (!input.confirmedRecipientPubkey || input.confirmedRecipientPubkey !== proof.recipient_pubkey) {
      throw new E1Error(
        E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
        'Interactive recipient fingerprint confirmation required before wrapping keys',
        409,
      );
    }
  }

  return { anchor, proof };
}

export type E1GrantEpochHeader = [
  epoch: string,
  keyId: string,
  keyCommitment: string,
  epochManifestDigest: string,
];

export type E1GrantKeyEntry = [
  epoch: string,
  keyId: string,
  keyCommitment: string,
  epochManifestDigest: string,
  keyB64Url32: string,
];

export type E1KeyGrantOuter = {
  workspace_uuid: string;
  recipient_pubkey: string;
  issuer_pubkey: string;
  grant_uuid: string;
  invitation_uuid: string;
  recipient_proof_event_id: string;
  grant_reason: E1GrantReason;
  policy_generation: string;
  created_seconds: string;
  epoch_entries: E1GrantEpochHeader[];
  nip44_ciphertext: string;
};

export function validateGrantEpochEntries(entries: readonly E1GrantEpochHeader[]): void {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > E1_MAX_EPOCHS_PER_GRANT) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `epoch_entries must have 1..${E1_MAX_EPOCHS_PER_GRANT} items`);
  }
  let prevEpoch = 0;
  const seenKeyIds = new Set<string>();
  for (const e of entries) {
    if (!Array.isArray(e) || e.length !== 4) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epoch_entry must have 4 strings');
    }
    const epochNum = assertDecimal(e[0], 'epoch_entry.epoch', { min: 1 });
    if (epochNum <= prevEpoch) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epoch_entries must be strictly ascending by numeric epoch');
    }
    prevEpoch = epochNum;
    assertUuid(e[1], 'epoch_entry.key_id');
    if (seenKeyIds.has(e[1])) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Duplicate key_id in epoch_entries');
    }
    seenKeyIds.add(e[1]);
    decodeBase64Url(e[2], { exactLength: 32, fieldName: 'epoch_entry.key_commitment' });
    assertHex64(e[3], 'epoch_entry.epoch_manifest_digest');
  }
}

export function buildKeyGrantJ(g: E1KeyGrantOuter): JValue[] {
  assertUuid(g.workspace_uuid, 'G[2] workspace_uuid');
  assertHex64(g.recipient_pubkey, 'G[3] recipient_pubkey');
  assertHex64(g.issuer_pubkey, 'G[4] issuer_pubkey');
  assertUuid(g.grant_uuid, 'G[5] grant_uuid');
  if (g.grant_reason !== 'invite' && g.grant_reason !== 'epoch_roll' && g.grant_reason !== 'recovery_rewrap') {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'G[8] invalid grant_reason');
  }
  if (g.grant_reason === 'invite') {
    assertUuid(g.invitation_uuid, 'G[6] invitation_uuid');
    assertHex64(g.recipient_proof_event_id, 'G[7] recipient_proof_event_id');
  } else {
    if (g.invitation_uuid !== '' || g.recipient_proof_event_id !== '') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Non-invite grant requires empty invitation_uuid and recipient_proof_event_id');
    }
  }
  assertDecimal(g.policy_generation, 'G[9] policy_generation', { min: 1 });
  assertUnixSeconds(g.created_seconds, 'G[10] created_seconds');
  validateGrantEpochEntries(g.epoch_entries);
  assertNip44Base64(g.nip44_ciphertext, 'G[12] nip44_ciphertext');

  return [
    'nstack-key-grant',
    '1',
    g.workspace_uuid,
    g.recipient_pubkey,
    g.issuer_pubkey,
    g.grant_uuid,
    g.invitation_uuid,
    g.recipient_proof_event_id,
    g.grant_reason,
    g.policy_generation,
    g.created_seconds,
    g.epoch_entries.map((e) => [...e]),
    g.nip44_ciphertext,
  ];
}

/**
 * B4: who a grant may be wrapped to. Membership asserted by the server is never an
 * authorization.
 * - `invite`: a verified IA/RP pair passing the inviter gate (Opus N1).
 * - `verified_holder` (`epoch_roll`, `recovery_rewrap`): the recipient must be in the
 *   issuer's client-verified holder set, i.e. identities that previously received keys
 *   through verified grant lineage. Never populate it from the server membership list.
 */
export type E1GrantRecipientAuthorization =
  | {
    kind: 'invite';
    anchorEvent: Event;
    recipientProofEvent: Event;
    inviteSecret?: Uint8Array;
    confirmedRecipientPubkey?: string;
    nowSeconds?: number;
  }
  | {
    kind: 'verified_holder';
    verifiedHolderPubkeys: ReadonlySet<string>;
  };

export type E1CreateKeyGrantCommon = {
  workspace_uuid: string;
  recipient_pubkey: string;
  grant_uuid: string;
  invitation_uuid: string;
  recipient_proof_event_id: string;
  grant_reason: E1GrantReason;
  policy_generation: string;
  created_seconds: number;
  keys: {
    epoch: string;
    key_id: string;
    epoch_manifest_digest: string;
    keyBytes: Uint8Array;
  }[];
  recipientAuthorization: E1GrantRecipientAuthorization;
};

/** Exactly one issuer identity: a direct secret key or an identity provider. */
export type E1CreateKeyGrantInput = E1CreateKeyGrantCommon & (
  | { issuerSecretKey: Uint8Array; issuerIdentity?: undefined }
  | { issuerIdentity: E1IdentityProvider; issuerSecretKey?: undefined }
);

function grantIssuerSigner(input: E1CreateKeyGrantInput): E1Signer {
  const hasSecret = input.issuerSecretKey !== undefined;
  const hasIdentity = input.issuerIdentity !== undefined;
  if (hasSecret === hasIdentity) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'createKeyGrantEvent requires exactly one of issuerSecretKey or issuerIdentity');
  }
  return hasSecret ? input.issuerSecretKey! : input.issuerIdentity!;
}

async function assertGrantRecipientAuthorized(input: E1CreateKeyGrantInput, issuerPubkey: string): Promise<void> {
  const auth = input.recipientAuthorization;
  if (!auth) {
    throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'createKeyGrantEvent requires recipientAuthorization', 409);
  }
  if (input.grant_reason === 'invite') {
    if (auth.kind !== 'invite') {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Invite grant requires invite recipientAuthorization', 409);
    }
    const { anchor, proof } = await verifyRecipientProofAgainstAnchor({
      anchorEvent: auth.anchorEvent,
      proofEvent: auth.recipientProofEvent,
      inviteSecret: auth.inviteSecret,
      confirmedRecipientPubkey: auth.confirmedRecipientPubkey,
      nowSeconds: auth.nowSeconds,
    });
    if (
      anchor.inviter_pubkey !== issuerPubkey
      || anchor.workspace_uuid !== input.workspace_uuid
      || anchor.invitation_uuid !== input.invitation_uuid
      || proof.recipient_pubkey !== input.recipient_pubkey
      || auth.recipientProofEvent.id !== input.recipient_proof_event_id
    ) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Invite grant fields do not match the verified IA/RP', 409);
    }
    return;
  }
  if (auth.kind !== 'verified_holder' || !auth.verifiedHolderPubkeys?.has(input.recipient_pubkey)) {
    throw new E1Error(
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
      `${input.grant_reason} grant recipient is not in the client-verified holder set`,
      409,
    );
  }
}

async function createKeyGrantEventWithNonce(
  input: E1CreateKeyGrantInput,
  nip44Nonce: Uint8Array | undefined,
): Promise<{ event: Event; grant: E1KeyGrantOuter; innerPlaintext: string }> {
  const signer = grantIssuerSigner(input);
  if (nip44Nonce !== undefined && !(signer instanceof Uint8Array)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Deterministic grant vectors require issuerSecretKey');
  }
  const issuer_pubkey = e1SignerPubkey(signer);
  assertHex64(input.recipient_pubkey, 'recipient_pubkey');
  await assertGrantRecipientAuthorized(input, issuer_pubkey);
  const sortedKeys = [...input.keys].sort((a, b) => Number(a.epoch) - Number(b.epoch));
  const epoch_entries: E1GrantEpochHeader[] = [];
  const key_entries: E1GrantKeyEntry[] = [];

  for (const k of sortedKeys) {
    const commitment = await computeKeyCommitment(k.keyBytes, input.workspace_uuid, k.epoch, k.key_id);
    epoch_entries.push([k.epoch, k.key_id, commitment, k.epoch_manifest_digest]);
    key_entries.push([k.epoch, k.key_id, commitment, k.epoch_manifest_digest, encodeBase64Url(k.keyBytes)]);
  }

  const createdStr = String(input.created_seconds);
  const innerJ: JValue[] = [
    'nstack-key-bag',
    '1',
    input.workspace_uuid,
    input.recipient_pubkey,
    issuer_pubkey,
    input.grant_uuid,
    input.invitation_uuid,
    input.recipient_proof_event_id,
    input.grant_reason,
    input.policy_generation,
    createdStr,
    key_entries.map((e) => [...e]),
  ];
  const innerPlaintext = encodeJ(innerJ);
  let nip44_ciphertext: string;
  if (signer instanceof Uint8Array) {
    const convKey = nip44.v2.utils.getConversationKey(signer, input.recipient_pubkey);
    nip44_ciphertext = nip44.v2.encrypt(innerPlaintext, convKey, nip44Nonce);
  } else {
    nip44_ciphertext = await providerEncryptExact(signer, issuer_pubkey, input.recipient_pubkey, innerPlaintext);
  }

  const grant: E1KeyGrantOuter = {
    workspace_uuid: input.workspace_uuid,
    recipient_pubkey: input.recipient_pubkey,
    issuer_pubkey,
    grant_uuid: input.grant_uuid,
    invitation_uuid: input.invitation_uuid,
    recipient_proof_event_id: input.recipient_proof_event_id,
    grant_reason: input.grant_reason,
    policy_generation: input.policy_generation,
    created_seconds: createdStr,
    epoch_entries,
    nip44_ciphertext,
  };
  const outerJ = buildKeyGrantJ(grant);
  const event = await signE1EventWith(signer, 'nstack-key-grant-v1', outerJ, input.created_seconds, { expectedPubkey: issuer_pubkey });
  return { event, grant, innerPlaintext };
}

/**
 * Provider NIP-44 encryption of the key-bag. The SDK checks canonical NIP-44 v2 wire framing
 * (version 2, non-zero 32-byte nonce, exact padded length for this plaintext, MAC slot) and a
 * symmetric round-trip through the same provider. This detects accidental format, passthrough,
 * peer or plaintext errors under an honest `nip44Decrypt`. It is NOT proof against a colluding
 * provider: the provider is trusted custody that necessarily sees the plaintext key-bag, and peer
 * ECDH correctness and nonce quality remain inside that trust boundary.
 */
function assertNip44V2Framing(ciphertext: string, plaintext: string): void {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(ciphertext), (c) => c.charCodeAt(0));
  } catch {
    throw providerFailure('returned undecodable NIP-44 ciphertext');
  }
  const plaintextLength = UTF8_ENC.encode(plaintext).length;
  const expectedLength = 1 + 32 + 2 + nip44.v2.utils.calcPaddedLen(plaintextLength) + 32;
  if (bytes.length !== expectedLength || bytes[0] !== 2) {
    throw providerFailure('returned output that is not NIP-44 v2 framing for this key-bag');
  }
  if (bytes.subarray(1, 33).every((b) => b === 0)) {
    throw providerFailure('returned NIP-44 ciphertext with an all-zero nonce');
  }
}

async function providerEncryptExact(
  provider: E1IdentityProvider,
  issuerPubkey: string,
  peerPubkey: string,
  plaintext: string,
): Promise<string> {
  let ciphertext: unknown;
  try {
    ciphertext = await provider.nip44Encrypt(peerPubkey, plaintext);
  } catch {
    throw providerFailure('failed to encrypt');
  }
  if (typeof ciphertext !== 'string') {
    throw providerFailure('returned a non-string ciphertext');
  }
  assertNip44Base64(ciphertext, 'G[11] nip44_ciphertext');
  assertNip44V2Framing(ciphertext, plaintext);
  let roundtrip: unknown;
  try {
    roundtrip = await provider.nip44Decrypt(peerPubkey, ciphertext);
  } catch {
    throw providerFailure('ciphertext does not decrypt for the intended peer');
  }
  assertProviderIdentityStable(provider, issuerPubkey);
  if (roundtrip !== plaintext) {
    throw providerFailure('ciphertext does not round-trip to the expected key-bag');
  }
  return ciphertext;
}

/**
 * Production grant creation: NIP-44 nonce is always library CSPRNG output (M4) and the
 * recipient must be authorized per B4. Fixtures use `e1DeterministicVectorsOnly`.
 */
export async function createKeyGrantEvent(
  input: E1CreateKeyGrantInput,
): Promise<{ event: Event; grant: E1KeyGrantOuter; innerPlaintext: string }> {
  if ((input as { nip44Nonce?: unknown }).nip44Nonce !== undefined) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'createKeyGrantEvent does not accept nip44Nonce; use e1DeterministicVectorsOnly for fixtures',
    );
  }
  return createKeyGrantEventWithNonce(input, undefined);
}

export function verifyKeyGrantOuterEvent(event: Event): E1KeyGrantOuter {
  const arr = verifyE1EventEnvelope(event, 'nstack-key-grant-v1');
  if (arr.length !== 13 || !Array.isArray(arr[11])) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'G must have 13 elements');
  }
  for (let i = 0; i < 13; i++) {
    if (i !== 11 && typeof arr[i] !== 'string') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `G[${i}] must be a string`);
    }
  }
  const epoch_entries: E1GrantEpochHeader[] = arr[11].map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 4 || !entry.every((s): s is string => typeof s === 'string')) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid G[11] epoch_entry tuple');
    }
    return [entry[0]!, entry[1]!, entry[2]!, entry[3]!];
  });
  const grant: E1KeyGrantOuter = {
    workspace_uuid: arr[2] as string,
    recipient_pubkey: arr[3] as string,
    issuer_pubkey: arr[4] as string,
    grant_uuid: arr[5] as string,
    invitation_uuid: arr[6] as string,
    recipient_proof_event_id: arr[7] as string,
    grant_reason: arr[8] as E1GrantReason,
    policy_generation: arr[9] as string,
    created_seconds: arr[10] as string,
    epoch_entries,
    nip44_ciphertext: arr[12] as string,
  };
  if (grant.issuer_pubkey !== event.pubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'G[4] issuer_pubkey must match event.pubkey');
  }
  if (grant.created_seconds !== String(event.created_at)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'G[10] created_seconds must equal event.created_at');
  }
  buildKeyGrantJ(grant);
  return grant;
}

/**
 * B3: how the recipient authenticates the grant's lineage. The server is never a trust root.
 * - `invite`: pin `{ inviter_pubkey, anchor_event_id }` (optionally `key_commitment`)
 *   received over the operator-independent channel together with invite_secret (Opus N1).
 *   G.issuer must be that inviter, G must reference the IA/RP, and every granted epoch
 *   must hash-chain back from the pinned anchor epoch IA[9].
 * - `epoch_roll`: the recipient's currently held, verified epoch event and key. Every
 *   granted epoch must forward-verify from it with prev_key_proof (Opus F1, Neon R-4).
 * - `recovery_rewrap`: pin `{ issuer_pubkey, anchor_epoch_event_id }` from the owner's
 *   out-of-band recovery configuration; epochs hash-chain back from that anchor.
 */
export type E1GrantTrust =
  | {
    kind: 'invite';
    pin: { inviter_pubkey: string; anchor_event_id: string; key_commitment?: string };
    anchorEvent: Event;
    recipientProofEvent: Event;
  }
  | {
    kind: 'epoch_roll';
    heldEpochEvent: Event;
    heldEpochKey: Uint8Array;
  }
  | {
    kind: 'recovery_rewrap';
    pin: { issuer_pubkey: string; anchor_epoch_event_id: string };
  };

type E1StagedGrantKey = {
  epoch: string;
  key_id: string;
  key_commitment: string;
  epoch_manifest_digest: string;
  keyBytes: Uint8Array;
};

function lookupEpochEvent(epochEvents: Map<string, Event>, epoch: number): { event: Event; manifest: E1EpochManifest } {
  const event = epochEvents.get(String(epoch));
  if (!event) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Missing E event for epoch ${epoch}`);
  }
  const manifest = parseEpochManifestEvent(event);
  if (manifest.epoch !== String(epoch)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `E event keyed ${epoch} declares epoch ${manifest.epoch}`);
  }
  return { event, manifest };
}

function assertEntryMatchesEpoch(entry: E1StagedGrantKey, event: Event, manifest: E1EpochManifest, workspace: string): void {
  if (
    event.id !== entry.epoch_manifest_digest
    || manifest.workspace_uuid !== workspace
    || manifest.key_id !== entry.key_id
    || !constantTimeStringEqual(manifest.key_commitment, entry.key_commitment)
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Grant epoch ${entry.epoch} does not match its lineage E event`);
  }
}

/** Hash-chain every granted epoch back from a pinned anchor epoch event. */
async function verifyBackwardLineage(
  grant: E1KeyGrantOuter,
  staged: E1StagedGrantKey[],
  epochEvents: Map<string, Event>,
  anchorEpochEventId: string,
  anchorKeyCommitment: string | undefined,
): Promise<void> {
  let head: { event: Event; manifest: E1EpochManifest } | undefined;
  for (const ev of epochEvents.values()) {
    if (ev.id === anchorEpochEventId) head = { event: ev, manifest: parseEpochManifestEvent(ev) };
  }
  if (!head) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Pinned anchor epoch event not supplied');
  }
  if (head.manifest.workspace_uuid !== grant.workspace_uuid) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Anchor epoch workspace mismatch');
  }
  if (anchorKeyCommitment !== undefined && !constantTimeStringEqual(head.manifest.key_commitment, anchorKeyCommitment)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Anchor key_commitment does not match anchor epoch');
  }
  const headEpoch = Number(head.manifest.epoch);
  const minEpoch = Number(staged[0]!.epoch);
  if (Number(staged[staged.length - 1]!.epoch) > headEpoch) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Grant contains epochs newer than the pinned anchor');
  }
  const verified = new Map<number, { event: Event; manifest: E1EpochManifest }>([[headEpoch, head]]);
  for (let k = headEpoch - 1; k >= minEpoch; k--) {
    const next = verified.get(k + 1)!;
    const cur = lookupEpochEvent(epochEvents, k);
    if (next.manifest.previous_epoch_digest !== cur.event.id || cur.manifest.workspace_uuid !== grant.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Epoch ${k} is not the hash-chained predecessor of ${k + 1}`);
    }
    verified.set(k, cur);
  }
  const keysByEpoch = new Map(staged.map((k) => [Number(k.epoch), k.keyBytes]));
  for (const entry of staged) {
    const v = verified.get(Number(entry.epoch))!;
    assertEntryMatchesEpoch(entry, v.event, v.manifest, grant.workspace_uuid);
    const prevKey = keysByEpoch.get(Number(entry.epoch) - 1);
    const prev = verified.get(Number(entry.epoch) - 1);
    if (prevKey && prev) {
      await verifyEpochManifestEvent(v.event, { previousEpochEvent: prev.event, previousEpochKey: prevKey });
    }
  }
}

/** Forward-verify every granted epoch from the recipient's held epoch (epoch_roll). */
async function verifyForwardLineage(
  grant: E1KeyGrantOuter,
  staged: E1StagedGrantKey[],
  epochEvents: Map<string, Event>,
  heldEpochEvent: Event,
  heldEpochKey: Uint8Array,
): Promise<void> {
  const held = await verifyEpochManifestEvent(heldEpochEvent, { epochKey: heldEpochKey, pinnedEpochEventId: heldEpochEvent.id });
  if (held.workspace_uuid !== grant.workspace_uuid) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Held epoch workspace mismatch');
  }
  const heldEpoch = Number(held.epoch);
  const keysByEpoch = new Map(staged.map((k) => [Number(k.epoch), k]));
  const maxEpoch = Number(staged[staged.length - 1]!.epoch);
  if (Number(staged[0]!.epoch) <= heldEpoch) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'epoch_roll grant must only contain epochs after the held epoch');
  }
  let prevEvent = heldEpochEvent;
  let prevKey = heldEpochKey;
  for (let k = heldEpoch + 1; k <= maxEpoch; k++) {
    const entry = keysByEpoch.get(k);
    if (!entry) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `epoch_roll grant missing contiguous epoch ${k}`);
    }
    const cur = lookupEpochEvent(epochEvents, k);
    await verifyEpochManifestEvent(cur.event, { previousEpochEvent: prevEvent, previousEpochKey: prevKey });
    assertEntryMatchesEpoch(entry, cur.event, cur.manifest, grant.workspace_uuid);
    prevEvent = cur.event;
    prevKey = entry.keyBytes;
  }
}

async function verifyGrantLineage(
  grant: E1KeyGrantOuter,
  staged: E1StagedGrantKey[],
  epochEvents: Map<string, Event>,
  trust: E1GrantTrust,
): Promise<void> {
  if (trust.kind === 'invite') {
    if (grant.grant_reason !== 'invite') {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Invite trust used for a non-invite grant', 409);
    }
    assertHex64(trust.pin.inviter_pubkey, 'pin.inviter_pubkey');
    assertHex64(trust.pin.anchor_event_id, 'pin.anchor_event_id');
    const anchor = verifyInviteAnchorEvent(trust.anchorEvent);
    const proof = parseRecipientProofEvent(trust.recipientProofEvent);
    matchRecipientProofToAnchor(trust.anchorEvent, anchor, trust.recipientProofEvent, proof);
    if (
      trust.anchorEvent.id !== trust.pin.anchor_event_id
      || anchor.inviter_pubkey !== trust.pin.inviter_pubkey
      || grant.issuer_pubkey !== anchor.inviter_pubkey
      || anchor.workspace_uuid !== grant.workspace_uuid
      || grant.invitation_uuid !== anchor.invitation_uuid
      || grant.recipient_proof_event_id !== trust.recipientProofEvent.id
      || proof.recipient_pubkey !== grant.recipient_pubkey
    ) {
      throw new E1Error(
        E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
        'Invite grant is not from the out-of-band pinned inviter/anchor',
        409,
      );
    }
    if (trust.pin.key_commitment !== undefined && trust.pin.key_commitment !== anchor.key_commitment) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Anchor key_commitment does not match pin', 409);
    }
    await verifyBackwardLineage(grant, staged, epochEvents, anchor.epoch_manifest_digest, anchor.key_commitment);
    return;
  }
  if (trust.kind === 'recovery_rewrap') {
    assertHex64(trust.pin.issuer_pubkey, 'pin.issuer_pubkey');
    if (grant.grant_reason !== 'recovery_rewrap' || grant.issuer_pubkey !== trust.pin.issuer_pubkey) {
      throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Recovery grant is not from the pinned issuer', 409);
    }
    await verifyBackwardLineage(grant, staged, epochEvents, trust.pin.anchor_epoch_event_id, undefined);
    return;
  }
  if (trust.kind === 'epoch_roll') {
    if (grant.grant_reason !== 'epoch_roll') {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Roll trust used for a non-roll grant');
    }
    await verifyForwardLineage(grant, staged, epochEvents, trust.heldEpochEvent, trust.heldEpochKey);
    return;
  }
  throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Unknown grant trust kind', 409);
}

/**
 * Fail-closed grant installation (B3/B5). Verifies the outer event, inner key-bag
 * binding and every commit(K), then REQUIRES `verifiedEpochEventsByEpoch` and `trust`
 * and authenticates the full lineage before returning any key. No partial install.
 */
export async function unwrapAndVerifyKeyGrant(input: {
  grantEvent: Event;
  recipientSecretKey?: Uint8Array;
  decryptNip44?: (issuerPubkeyHex: string, ciphertext: string) => Promise<string> | string;
  expectedRecipientPubkey: string;
  verifiedEpochEventsByEpoch: Map<string, Event>;
  trust: E1GrantTrust;
}): Promise<{
  grant: E1KeyGrantOuter;
  installedKeys: E1StagedGrantKey[];
}> {
  const grant = verifyKeyGrantOuterEvent(input.grantEvent);
  if (grant.recipient_pubkey !== input.expectedRecipientPubkey) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Grant recipient_pubkey does not match expected recipient');
  }
  let innerText: string;
  if (input.decryptNip44) {
    innerText = await input.decryptNip44(grant.issuer_pubkey, grant.nip44_ciphertext);
  } else if (input.recipientSecretKey) {
    if (getPublicKey(input.recipientSecretKey) !== input.expectedRecipientPubkey) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'recipientSecretKey pubkey mismatch');
    }
    const convKey = nip44.v2.utils.getConversationKey(input.recipientSecretKey, grant.issuer_pubkey);
    innerText = nip44.v2.decrypt(grant.nip44_ciphertext, convKey);
  } else {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Either recipientSecretKey or decryptNip44 callback is required');
  }

  const inner = parseJ(innerText);
  if (inner.length !== 12 || inner[0] !== 'nstack-key-bag' || inner[1] !== '1' || !Array.isArray(inner[11])) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Invalid inner nstack-key-bag envelope');
  }
  const outerSlots = [
    grant.workspace_uuid,
    grant.recipient_pubkey,
    grant.issuer_pubkey,
    grant.grant_uuid,
    grant.invitation_uuid,
    grant.recipient_proof_event_id,
    grant.grant_reason,
    grant.policy_generation,
    grant.created_seconds,
  ];
  for (let i = 0; i < outerSlots.length; i++) {
    if (inner[i + 2] !== outerSlots[i]) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Inner key-bag slot ${i + 2} does not match outer G`);
    }
  }
  const keyEntries = inner[11];
  if (keyEntries.length !== grant.epoch_entries.length) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Inner key_entries length mismatch with outer epoch_entries');
  }

  const staged: E1StagedGrantKey[] = [];
  for (let i = 0; i < keyEntries.length; i++) {
    const entry = keyEntries[i];
    const outerEntry = grant.epoch_entries[i]!;
    if (!Array.isArray(entry) || entry.length !== 5 || !entry.every((s): s is string => typeof s === 'string')) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Invalid key_entry at index ${i}`);
    }
    if (
      entry[0] !== outerEntry[0]
      || entry[1] !== outerEntry[1]
      || entry[2] !== outerEntry[2]
      || entry[3] !== outerEntry[3]
    ) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Inner key_entry[${i}] metadata mismatch with outer G`);
    }
    const keyBytes = decodeBase64Url(entry[4]!, { exactLength: 32, fieldName: `key_entry[${i}].key` });
    const recomputed = await computeKeyCommitment(keyBytes, grant.workspace_uuid, entry[0]!, entry[1]!);
    if (!constantTimeStringEqual(recomputed, entry[2]!)) {
      throw new E1Error(
        E1_ERROR_CODES.INVALID_E1_ENVELOPE,
        `Key commitment mismatch at epoch ${entry[0]} (possible key equivocation)`,
      );
    }
    staged.push({
      epoch: entry[0]!,
      key_id: entry[1]!,
      key_commitment: entry[2]!,
      epoch_manifest_digest: entry[3]!,
      keyBytes,
    });
  }

  if (!(input.verifiedEpochEventsByEpoch instanceof Map) || !input.trust) {
    throw new E1Error(
      E1_ERROR_CODES.RECIPIENT_UNVERIFIED,
      'Grant installation requires verifiedEpochEventsByEpoch and a pinned trust lineage',
      409,
    );
  }
  await verifyGrantLineage(grant, staged, input.verifiedEpochEventsByEpoch, input.trust);
  return { grant, installedKeys: staged };
}

// ============================================================================
// 5. Request Idempotency Digests
// ============================================================================

export async function computeContentRequestDigest(input: {
  manifest: E1WriteManifest;
  mEventId: string;
}): Promise<string> {
  assertHex64(input.mEventId, 'm_event_id');
  const h = input.manifest.header;
  return sha256Hex(
    encodeJBytes([
      'nstack-content-request',
      '1',
      h.workspace_uuid,
      h.app_namespace,
      h.family,
      h.record_uuid,
      h.revision_write_uuid,
      h.scope_uuid,
      h.parent_family,
      h.parent_record_uuid,
      h.channel_uuid,
      h.thread_uuid,
      h.thread_mode,
      input.manifest.content_digest,
      input.mEventId,
      input.manifest.attachment_refs.map((r) => [...r]),
      [...input.manifest.notify_pubkeys],
    ]),
  );
}

export async function computeInstructionRequestDigest(mEventId: string, iEventId: string): Promise<string> {
  assertHex64(mEventId, 'm_event_id');
  assertHex64(iEventId, 'i_event_id');
  return sha256Hex(encodeJBytes(['nstack-instruction-request', '1', mEventId, iEventId]));
}

// ============================================================================
// 7. Shared Media Chunk/Range Sub-Contract (E1-chunk / NSTKE1C!)
// ============================================================================

export type E1ChunkManifest = {
  workspace_uuid: string;
  file_uuid: string;
  immutable_version_uuid: string;
  epoch: string;
  key_id: string;
  policy_generation: string;
  chunk_size_bytes: string;
  total_plaintext_bytes: string;
  chunk_count: string;
  file_salt: string;
  chunks_digest: string;
};

async function deriveChunkParams(input: {
  epochKey: Uint8Array;
  workspace_uuid: string;
  file_uuid: string;
  immutable_version_uuid: string;
  epoch: string;
  key_id: string;
  fileSalt: Uint8Array;
  chunkIndex: number;
  chunkCount: number;
  chunkPlaintextBytes: number;
  totalPlaintextBytes: number;
}): Promise<{ key: Uint8Array; nonce: Uint8Array; aad: Uint8Array }> {
  const idxStr = String(input.chunkIndex);
  const isFinal = input.chunkIndex === input.chunkCount - 1 ? '1' : '0';
  const keyInfo = encodeJBytes([
    'nstack-chunk-key',
    '1',
    input.workspace_uuid,
    input.file_uuid,
    input.immutable_version_uuid,
    input.epoch,
    input.key_id,
    idxStr,
  ]);
  const nonceInfo = encodeJBytes([
    'nstack-chunk-nonce',
    '1',
    input.workspace_uuid,
    input.file_uuid,
    input.immutable_version_uuid,
    input.epoch,
    input.key_id,
    idxStr,
  ]);
  const aad = encodeJBytes([
    'nstack-chunk-aad',
    '1',
    input.workspace_uuid,
    input.file_uuid,
    input.immutable_version_uuid,
    input.epoch,
    input.key_id,
    idxStr,
    String(input.chunkCount),
    String(input.chunkPlaintextBytes),
    String(input.totalPlaintextBytes),
    isFinal,
  ]);
  const [key, nonce] = await Promise.all([
    hkdfSha256(input.epochKey, input.fileSalt, keyInfo, 32),
    hkdfSha256(input.epochKey, input.fileSalt, nonceInfo, 12),
  ]);
  return { key, nonce, aad };
}

export type E1ChunkedStreamInput = {
  epochKey: Uint8Array;
  workspace_uuid: string;
  file_uuid: string;
  immutable_version_uuid: string;
  epoch: string;
  key_id: string;
  policy_generation: string;
  plaintext: Uint8Array;
  chunkSizeBytes?: number;
};

export type E1ChunkedStreamResult = {
  manifest: E1ChunkManifest;
  manifestJ: string[];
  streamBytes: Uint8Array;
  streamDigest: string;
  chunkDigests: string[];
};

/**
 * Production chunked encryption. `file_salt` is always fresh CSPRNG output (M4): chunk
 * keys and nonces are derived deterministically from (salt, ids, idx), so a reused salt
 * with the same immutable_version_uuid and different plaintext would reuse GCM nonces.
 * A retry or any content change MUST use a new immutable_version_uuid and a fresh salt.
 */
export async function encryptE1ChunkedStream(input: E1ChunkedStreamInput): Promise<E1ChunkedStreamResult> {
  if ((input as { fileSalt?: unknown }).fileSalt !== undefined) {
    throw new E1Error(
      E1_ERROR_CODES.INVALID_E1_ENVELOPE,
      'encryptE1ChunkedStream does not accept fileSalt; use e1DeterministicVectorsOnly for fixtures',
    );
  }
  return encryptE1ChunkedStreamWithSalt(input, encodeBase64Url(randomBytes(32)));
}

async function encryptE1ChunkedStreamWithSalt(
  input: E1ChunkedStreamInput,
  fileSaltStr: string,
): Promise<E1ChunkedStreamResult> {
  validateChunkIdentity(input);
  const chunkSize = input.chunkSizeBytes ?? E1_DEFAULT_CHUNK_SIZE;
  if (chunkSize < E1_MIN_CHUNK_SIZE || chunkSize > E1_MAX_CHUNK_SIZE) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `chunk_size_bytes must be in ${E1_MIN_CHUNK_SIZE}..${E1_MAX_CHUNK_SIZE}`);
  }
  const totalBytes = input.plaintext.byteLength;
  if (totalBytes < 1) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Chunked stream plaintext must be >= 1 byte');
  }
  const chunkCount = Math.ceil(totalBytes / chunkSize);
  if (chunkCount > E1_MAX_CHUNK_COUNT) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `chunk_count ${chunkCount} exceeds ${E1_MAX_CHUNK_COUNT}`);
  }
  const fileSalt = decodeBase64Url(fileSaltStr, { exactLength: 32, fieldName: 'file_salt' });

  const encryptedChunks: Uint8Array[] = [];
  const chunkDigests: string[] = [];
  let totalCipherLen = 0;

  for (let idx = 0; idx < chunkCount; idx++) {
    const start = idx * chunkSize;
    const end = Math.min(start + chunkSize, totalBytes);
    const slice = input.plaintext.subarray(start, end);
    const { key, nonce, aad } = await deriveChunkParams({
      epochKey: input.epochKey,
      workspace_uuid: input.workspace_uuid,
      file_uuid: input.file_uuid,
      immutable_version_uuid: input.immutable_version_uuid,
      epoch: input.epoch,
      key_id: input.key_id,
      fileSalt,
      chunkIndex: idx,
      chunkCount,
      chunkPlaintextBytes: slice.byteLength,
      totalPlaintextBytes: totalBytes,
    });
    const ct = await aes256GcmSeal(key, nonce, slice, aad);
    encryptedChunks.push(ct);
    chunkDigests.push(await sha256Hex(ct));
    totalCipherLen += ct.byteLength;
  }

  const chunks_digest = await sha256Hex(encodeJBytes(['nstack-chunk-digests', '1', chunkDigests]));
  const manifest: E1ChunkManifest = {
    workspace_uuid: input.workspace_uuid,
    file_uuid: input.file_uuid,
    immutable_version_uuid: input.immutable_version_uuid,
    epoch: input.epoch,
    key_id: input.key_id,
    policy_generation: input.policy_generation,
    chunk_size_bytes: String(chunkSize),
    total_plaintext_bytes: String(totalBytes),
    chunk_count: String(chunkCount),
    file_salt: fileSaltStr,
    chunks_digest,
  };
  const manifestJ: string[] = [
    'nstack-chunk-manifest',
    '1',
    manifest.workspace_uuid,
    manifest.file_uuid,
    manifest.immutable_version_uuid,
    manifest.epoch,
    manifest.key_id,
    manifest.policy_generation,
    manifest.chunk_size_bytes,
    manifest.total_plaintext_bytes,
    manifest.chunk_count,
    manifest.file_salt,
    manifest.chunks_digest,
  ];
  const headerBytes = encodeJBytes([
    'nstack-chunk-stream',
    '1',
    manifest.workspace_uuid,
    manifest.file_uuid,
    manifest.immutable_version_uuid,
    manifest.chunk_size_bytes,
    manifest.chunk_count,
    manifest.chunks_digest,
  ]);
  const streamBytes = new Uint8Array(8 + 4 + headerBytes.byteLength + totalCipherLen);
  streamBytes.set(E1_CHUNK_MAGIC, 0);
  new DataView(streamBytes.buffer).setUint32(8, headerBytes.byteLength, false);
  streamBytes.set(headerBytes, 12);
  let offset = 12 + headerBytes.byteLength;
  for (const ct of encryptedChunks) {
    streamBytes.set(ct, offset);
    offset += ct.byteLength;
  }
  const streamDigest = await sha256Hex(streamBytes);
  return { manifest, manifestJ, streamBytes, streamDigest, chunkDigests };
}

function validateChunkIdentity(m: {
  workspace_uuid: string;
  file_uuid: string;
  immutable_version_uuid: string;
  epoch: string;
  key_id: string;
  policy_generation: string;
}): void {
  assertUuid(m.workspace_uuid, 'chunk.workspace_uuid');
  assertUuid(m.file_uuid, 'chunk.file_uuid');
  assertUuid(m.immutable_version_uuid, 'chunk.immutable_version_uuid');
  assertDecimal(m.epoch, 'chunk.epoch', { min: 1 });
  assertUuid(m.key_id, 'chunk.key_id');
  assertDecimal(m.policy_generation, 'chunk.policy_generation', { min: 1 });
}

/** M5: full grammar check of a decrypted chunk manifest CM. */
export function validateChunkManifest(m: E1ChunkManifest): void {
  validateChunkIdentity(m);
  decodeBase64Url(m.file_salt, { exactLength: 32, fieldName: 'CM[11] file_salt' });
  assertHex64(m.chunks_digest, 'CM[12] chunks_digest');
}

/**
 * Chunked decrypt with validated manifest and range (M5). Range reads are authenticated
 * per chunk by AEAD (idx, count, length and final flag are in the AAD). When the caller
 * holds the per-chunk ciphertext digest list, pass `chunkDigests`: it is checked against
 * `chunks_digest` and each read chunk is checked against its entry.
 */
export async function decryptE1ChunkedStream(input: {
  epochKey: Uint8Array;
  manifest: E1ChunkManifest;
  streamBytes: Uint8Array;
  chunkIndexRange?: { startIndex: number; endIndexInclusive: number };
  chunkDigests?: readonly string[];
}): Promise<Uint8Array> {
  validateChunkManifest(input.manifest);
  if (input.streamBytes.byteLength < 12) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Chunk stream truncated');
  }
  for (let i = 0; i < 8; i++) {
    if (input.streamBytes[i] !== E1_CHUNK_MAGIC[i]) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Chunk stream missing NSTKE1C! magic');
    }
  }
  const headerLen = new DataView(
    input.streamBytes.buffer,
    input.streamBytes.byteOffset,
    input.streamBytes.byteLength,
  ).getUint32(8, false);
  if (headerLen === 0 || headerLen > E1_MAX_BINARY_HEADER_BYTES || 12 + headerLen > input.streamBytes.byteLength) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Chunk stream invalid header length');
  }
  const headerJ = parseJ(UTF8_DEC.decode(input.streamBytes.subarray(12, 12 + headerLen)));
  const expectedHeader = [
    'nstack-chunk-stream',
    '1',
    input.manifest.workspace_uuid,
    input.manifest.file_uuid,
    input.manifest.immutable_version_uuid,
    input.manifest.chunk_size_bytes,
    input.manifest.chunk_count,
    input.manifest.chunks_digest,
  ];
  if (encodeJ(headerJ) !== encodeJ(expectedHeader)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Chunk stream header mismatch with manifest');
  }

  const chunkSize = assertDecimal(input.manifest.chunk_size_bytes, 'chunk_size_bytes', {
    min: E1_MIN_CHUNK_SIZE,
    max: E1_MAX_CHUNK_SIZE,
  });
  const totalBytes = assertDecimal(input.manifest.total_plaintext_bytes, 'total_plaintext_bytes', { min: 1 });
  const chunkCount = assertDecimal(input.manifest.chunk_count, 'chunk_count', { min: 1, max: E1_MAX_CHUNK_COUNT });
  if (Math.ceil(totalBytes / chunkSize) !== chunkCount) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'chunk_count inconsistent with total_plaintext_bytes');
  }
  const expectedBodyLen = totalBytes + chunkCount * 16;
  const bodyOffset = 12 + headerLen;
  if (input.streamBytes.byteLength - bodyOffset !== expectedBodyLen) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Chunk stream length mismatch (truncated or trailing bytes)');
  }

  const fileSalt = decodeBase64Url(input.manifest.file_salt, { exactLength: 32, fieldName: 'file_salt' });
  const startIdx = input.chunkIndexRange?.startIndex ?? 0;
  const endIdx = input.chunkIndexRange?.endIndexInclusive ?? (chunkCount - 1);
  if (
    !Number.isSafeInteger(startIdx)
    || !Number.isSafeInteger(endIdx)
    || startIdx < 0
    || endIdx < startIdx
    || endIdx >= chunkCount
  ) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Invalid chunk range ${startIdx}..${endIdx} for ${chunkCount} chunks`);
  }
  if (input.chunkDigests !== undefined) {
    if (input.chunkDigests.length !== chunkCount) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'chunkDigests length does not match chunk_count');
    }
    for (const d of input.chunkDigests) assertHex64(d, 'chunkDigests[]');
    const listDigest = await sha256Hex(encodeJBytes(['nstack-chunk-digests', '1', [...input.chunkDigests]]));
    if (!constantTimeStringEqual(listDigest, input.manifest.chunks_digest)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'chunkDigests do not match chunks_digest');
    }
  }

  // Full digest check when reading whole stream
  if (startIdx === 0 && endIdx === chunkCount - 1) {
    const digests: string[] = [];
    let pos = bodyOffset;
    for (let idx = 0; idx < chunkCount; idx++) {
      const plainLen = idx === chunkCount - 1 ? totalBytes - idx * chunkSize : chunkSize;
      const ctLen = plainLen + 16;
      digests.push(await sha256Hex(input.streamBytes.subarray(pos, pos + ctLen)));
      pos += ctLen;
    }
    const recomputed = await sha256Hex(encodeJBytes(['nstack-chunk-digests', '1', digests]));
    if (!constantTimeStringEqual(recomputed, input.manifest.chunks_digest)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Chunk stream chunks_digest mismatch');
    }
  }

  const outChunks: Uint8Array[] = [];
  let totalOut = 0;
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const plainLen = idx === chunkCount - 1 ? totalBytes - idx * chunkSize : chunkSize;
    const ctOffset = bodyOffset + idx * (chunkSize + 16);
    const ct = input.streamBytes.subarray(ctOffset, ctOffset + plainLen + 16);
    if (input.chunkDigests !== undefined && !constantTimeStringEqual(await sha256Hex(ct), input.chunkDigests[idx]!)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Chunk ${idx} ciphertext digest mismatch`);
    }
    const { key, nonce, aad } = await deriveChunkParams({
      epochKey: input.epochKey,
      workspace_uuid: input.manifest.workspace_uuid,
      file_uuid: input.manifest.file_uuid,
      immutable_version_uuid: input.manifest.immutable_version_uuid,
      epoch: input.manifest.epoch,
      key_id: input.manifest.key_id,
      fileSalt,
      chunkIndex: idx,
      chunkCount,
      chunkPlaintextBytes: plainLen,
      totalPlaintextBytes: totalBytes,
    });
    const plain = await aes256GcmOpen(key, nonce, ct, aad);
    outChunks.push(plain);
    totalOut += plain.byteLength;
  }

  const out = new Uint8Array(totalOut);
  let writePos = 0;
  for (const c of outChunks) {
    out.set(c, writePos);
    writePos += c.byteLength;
  }
  return out;
}

// ============================================================================
// Deterministic fixture-only entry points (M4)
// ============================================================================

/**
 * FIXTURE GENERATION AND CROSS-LANGUAGE VECTORS ONLY. Never call from application,
 * runtime or server code: caller-chosen salt/nonce values are only safe when each value
 * is used for exactly one plaintext, which a fixture generator controls and a
 * production writer cannot guarantee. Production callers use `encryptE1Content`,
 * `encryptE1ChunkedStream` and `createKeyGrantEvent`, which always draw fresh CSPRNG
 * randomness. All other validation (including B4 recipient authorization) is identical.
 */
export const e1DeterministicVectorsOnly = Object.freeze({
  encryptE1Content(input: {
    epochKey: Uint8Array;
    header: Omit<E1ContentHeader, 'salt' | 'nonce'> & { salt: string; nonce: string };
    plaintext: Uint8Array;
  }): Promise<E1EncryptedContent> {
    const { salt, nonce, ...header } = input.header;
    return encryptE1ContentWithRandomness({ epochKey: input.epochKey, header, plaintext: input.plaintext }, salt, nonce);
  },
  encryptE1ChunkedStream(input: E1ChunkedStreamInput & { fileSalt: string }): Promise<E1ChunkedStreamResult> {
    const { fileSalt, ...rest } = input;
    return encryptE1ChunkedStreamWithSalt(rest, fileSalt);
  },
  createKeyGrantEvent(
    input: E1CreateKeyGrantCommon & { issuerSecretKey: Uint8Array; nip44Nonce: Uint8Array },
  ): Promise<{ event: Event; grant: E1KeyGrantOuter; innerPlaintext: string }> {
    const { nip44Nonce, ...rest } = input;
    return createKeyGrantEventWithNonce(rest, nip44Nonce);
  },
});

/** Named aliases of `e1DeterministicVectorsOnly` for fixture generators. Never production. */
export const encryptE1ContentForTestVectors = e1DeterministicVectorsOnly.encryptE1Content;
export const encryptE1ChunkedStreamForTestVectors = e1DeterministicVectorsOnly.encryptE1ChunkedStream;
export const createKeyGrantEventForTestVectors = e1DeterministicVectorsOnly.createKeyGrantEvent;
