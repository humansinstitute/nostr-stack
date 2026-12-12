import { getDb } from '../db';
import type { PrivateRecordItem, PrivateRecordWrite } from '../types';

export async function listPrivateRecords(owner: string, namespace: string, after: string) {
  const sql = getDb();
  const rows = await sql<PrivateRecordItem[]>`
    SELECT key, revision::text, ciphertext, updated_at FROM account_private_records
    WHERE owner_npub = ${owner} AND namespace = ${namespace} AND key > ${after}
    ORDER BY key LIMIT 17`;
  return { items: rows.slice(0, 16), next_after: rows.length > 16 ? rows[15].key : null };
}

export async function writePrivateRecord(owner: string, namespace: string, key: string, body: PrivateRecordWrite) {
  const sql = getDb();
  // A nonzero revision must never create a missing row, even during a race.
  if (body.expected_revision === '0') {
    return sql.begin(async tx => {
      // Serialize only creates for this signer so concurrent namespaces share one budget.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'private-records:' + owner}, 0))`;
      const [usage] = await tx`SELECT count(*)::int AS used FROM account_private_records WHERE owner_npub = ${owner}`;
      if (usage.used >= 1024) {
        const [exists] = await tx`SELECT 1 FROM account_private_records
          WHERE owner_npub = ${owner} AND namespace = ${namespace} AND key = ${key}`;
        return exists ? null : 'limit' as const;
      }
      const rows = await tx<PrivateRecordItem[]>`
        INSERT INTO account_private_records (owner_npub, namespace, key, ciphertext)
        VALUES (${owner}, ${namespace}, ${key}, ${body.ciphertext})
        ON CONFLICT DO NOTHING RETURNING key, revision::text, ciphertext, updated_at`
      return rows[0] ?? null;
    });
  }
  const rows = await sql<PrivateRecordItem[]>`
        UPDATE account_private_records SET ciphertext = ${body.ciphertext},
          revision = revision + 1, updated_at = clock_timestamp()
        WHERE owner_npub = ${owner} AND namespace = ${namespace} AND key = ${key}
          AND revision = ${body.expected_revision}
        RETURNING key, revision::text, ciphertext, updated_at`;
  return rows[0];
}
