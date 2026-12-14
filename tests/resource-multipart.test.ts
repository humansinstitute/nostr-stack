import { test, expect } from 'bun:test';
import { validatePart } from '../src/app-data/multipart';
import { partBytes, verifyStream } from '../src/app-data/multipart-provider';
import { singleRange } from '../src/app-data/multipart-read';

const first = { part_number: 1, size_bytes: partBytes, sha256_hex: 'a'.repeat(64) };
const tail = { ...first, part_number: 2, size_bytes: 4 };
test('recording receipts are immutable, sequential and seal on a short part', () => {
  expect(validatePart(first, null, [])).toBe(true);
  expect(validatePart(first, null, [first])).toBe(false);
  expect(() => validatePart({ ...first, sha256_hex: 'b'.repeat(64) }, null, [first])).toThrow('part_reused');
  expect(() => validatePart(tail, null, [])).toThrow('part_order');
  expect(validatePart(tail, null, [first])).toBe(true);
  expect(() => validatePart({ ...tail, part_number: 3 }, null, [first, tail])).toThrow('part_order');
});
test('known size allows out of order PUT but enforces offset, tail and object bound', () => {
  expect(validatePart(tail, partBytes + 4, [])).toBe(true);
  expect(() => validatePart(tail, partBytes + 5, [])).toThrow('invalid_part_size');
  expect(() => validatePart({ ...first, part_number: 641 }, null, [])).toThrow('object_limit');
});
test('single range parser clips ends and rejects malformed, multiple or empty ranges', () => {
  expect(singleRange(undefined, 100)).toBeNull();
  expect(singleRange('bytes=5-', 100)).toEqual({ start: 5, end: 99 });
  expect(singleRange('bytes=-9', 100)).toEqual({ start: 91, end: 99 });
  expect(singleRange('bytes=99-120', 100)).toEqual({ start: 99, end: 99 });
  for (const h of ['bytes=100-', 'bytes=1-0', 'bytes=0-1,3-5', 'bytes=-0', 'bytes=-', 'items=0-1'])
    expect(singleRange(h, 100)).toBe(false);
});
test('true SHA256 across chunks rejects corruption, truncation and extra bytes', async () => {
  async function* chunks() {
    yield Uint8Array.of(97);
    yield Uint8Array.of(98, 99);
  }
  const sha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  expect(await verifyStream(chunks(), 3, sha)).toBe(true);
  expect(await verifyStream(chunks(), 3, '0'.repeat(64))).toBe(false);
  for (const n of [2, 4]) expect(await verifyStream(chunks(), n, sha)).toBe(false);
});
