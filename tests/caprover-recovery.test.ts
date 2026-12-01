import { test, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { LIMITS, seal, unseal, targetConfirmation, type Source } from '../src/installation/caprover-recovery';
test('authenticated bounded archive rejects tampering, wrong keys, truncation and oversize', () => {
    const key = randomBytes(32), plain = Buffer.from('opaque identity and database');
    const encrypted = seal(plain, key);
    expect(unseal(encrypted, key)).toEqual(plain);
    expect(encrypted.includes(plain)).toBe(false);
    for (const index of [0, 11, encrypted.length - 20, encrypted.length - 1]) {
        const changed = Buffer.from(encrypted);
        changed[index] ^= 1;
        expect(() => unseal(changed, key)).toThrow();
    }
    expect(() => unseal(encrypted, randomBytes(32))).toThrow();
    expect(() => unseal(encrypted.subarray(1), key)).toThrow();
    expect(() => seal(new Uint8Array(LIMITS.archiveBytes + 1), key)).toThrow();
});
test('confirmation binds explicit resource identities without exposing credentials', () => {
    const source: Source = { installation: 'fresh', database: 'postgres://user:secret@db:5432/fresh', storage: { endpoint: 'http://s3:9000', bucket: 'fresh', accessKeyId: 'a', secretAccessKey: 's' }, identityDirectory: '/run/source', configFile: '/run/config', identitySha256: 'a'.repeat(64) };
    const confirmation = targetConfirmation(source);
    expect(confirmation).toHaveLength(64);
    expect(targetConfirmation({ ...source, database: 'postgres://other:password@db:5432/fresh' })).toBe(confirmation);
    expect(targetConfirmation({ ...source, installation: 'other' })).not.toBe(confirmation);
    expect(targetConfirmation({ ...source, database: 'postgres://user:secret@db:5432/other' })).not.toBe(confirmation);
    expect(() => targetConfirmation({ ...source, identitySha256: '' })).toThrow();
});
