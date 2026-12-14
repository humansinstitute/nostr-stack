import type { V4StorageObject } from '../types';
import { openVerifiedStorageStream } from '../services/storage';
import { fail } from './manifest';

export function singleRange(header: string | undefined, size: number) {
  if (header === undefined) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return false;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end && Number.isSafeInteger(start) && Number.isSafeInteger(end) ? { start, end } : false;
}
export async function streamMultipart(row: V4StorageObject, header: string | undefined) {
  const size = Number(row.size_bytes),
    range = singleRange(header, size);
  if (!row.completed_at || !row.sha256_hex || !row.sha256_verified_etag || !Number.isSafeInteger(size) || size < 1)
    fail('unavailable', 404);
  if (range === false) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
  const stream = await openVerifiedStorageStream(row, range);
  if (!stream) fail('storage_integrity_unavailable', 503);
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Content-Type': row.content_type,
    'Content-Disposition': 'attachment',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(range ? range.end - range.start + 1 : size),
  });
  if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  return new Response(stream, { status: range ? 206 : 200, headers });
}
