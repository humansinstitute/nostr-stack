import { Hono } from 'hono';
import { requireNip98AuthResolved, verifyStrictNip98Mutation } from '../auth';
import { readBoundedText } from '../http-body';
import { HostingError } from '../services/hosting-billing';
import { listPrivateRecords, writePrivateRecord } from '../services/private-records';
import type { PrivateRecordWrite } from '../types';

export const privateRecordsRouter = new Hono();
const name = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Only framing is visible. The owner must verify the MAC and decrypted contents.
function validWrite(value: unknown): value is PrivateRecordWrite {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2) return false;
  const { expected_revision: rev, ciphertext } = value as PrivateRecordWrite;
  if (typeof rev !== 'string' || !/^(0|[1-9][0-9]{0,17})$/.test(rev)) return false;
  if (typeof ciphertext !== 'string' || ciphertext.length < 132 || ciphertext.length > 87472) return false;
  const bytes = Buffer.from(ciphertext, 'base64');
  const padded = bytes.length - 67; // version, nonce, length prefix, MAC
  if (bytes[0] !== 2 || bytes.toString('base64') !== ciphertext || padded < 32 || padded > 65536) return false;
  return padded % Math.max(32, 2 ** (Math.ceil(Math.log2(padded)) - 3)) === 0;
}

privateRecordsRouter.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
});

privateRecordsRouter.get('/:namespace', async c => {
  const auth = await requireNip98AuthResolved(c);
  if (auth instanceof Response) return auth;
  if (auth.signerNpub !== auth.userNpub) return c.json({ error: 'direct_signature_required' }, 403);
  const namespace = c.req.param('namespace');
  const after = c.req.query('after');
  if (!name.test(namespace) || (after !== undefined && !name.test(after)) ||
      Object.keys(c.req.query()).some(k => k !== 'after') || (c.req.queries('after')?.length ?? 0) > 1)
    return c.json({ error: 'invalid_query' }, 400);
  return c.json(await listPrivateRecords(auth.signerNpub, namespace, after ?? ''));
});

privateRecordsRouter.put('/:namespace/:key', async c => {
  let raw: string;
  try {
    raw = await readBoundedText(c.req.raw, 90000);
  } catch (error) {
    if (error instanceof HostingError) return c.json({ error: error.code }, error.status === 413 ? 413 : 400);
    throw error;
  }
  const auth = await verifyStrictNip98Mutation(c.req.header('authorization') ?? null, c.req.raw, raw);
  if (!auth.ok) return c.json({ error: auth.reasonCode }, 401);
  if (auth.signerNpub !== auth.userNpub) return c.json({ error: 'direct_signature_required' }, 403);
  const { namespace, key } = c.req.param();
  if (!name.test(namespace) || !name.test(key) || Object.keys(c.req.query()).length)
    return c.json({ error: 'invalid_path' }, 400);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return c.json({ error: 'invalid_json' }, 400); }
  if (!validWrite(body)) return c.json({ error: 'invalid_record' }, 400);
  const item = await writePrivateRecord(auth.signerNpub, namespace, key, body);
  if (item === 'limit') return c.json({ error: 'record_limit' }, 429);
  return item ? c.json(item) : c.json({ error: 'revision_conflict' }, 409);
});
