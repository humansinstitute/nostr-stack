import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListObjectVersionsCommand,
  ListPartsCommand,
  ListMultipartUploadsCommand,
  CompleteMultipartUploadCommand,
  HeadObjectCommand,
  GetObjectCommand,
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash } from 'node:crypto';
import { config } from '../config';
import { fail } from './manifest';

export const partBytes = 8388608;
export const maxBytes = Number(process.env.NSTACK_MULTIPART_MAX_BYTES ?? 5368709120);
export const quota = Number(process.env.NSTACK_MULTIPART_WORKSPACE_BYTES ?? 53687091200);
const s = config.storage;
const seaweed = process.env.NSTACK_MULTIPART_PROVIDER === 'seaweedfs-4.55-sha256-v1' && s.provider === 'seaweedfs';
export function enabled() {
  return (
    (seaweed || (process.env.NSTACK_MULTIPART_PROVIDER === 's3-sha256-v1' && s.provider === 'external-s3')) &&
    s.providerExplicit &&
    /^https:\/\//.test(s.s3PublicEndpoint) &&
    Number.isSafeInteger(maxBytes) &&
    maxBytes > 0 &&
    maxBytes <= 5368709120 &&
    Number.isSafeInteger(quota) &&
    quota >= maxBytes
  );
}
const client = (endpoint: string) =>
  new S3Client({
    endpoint,
    region: s.s3Region,
    forcePathStyle: s.s3ForcePathStyle,
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 10000, requestTimeout: 120000 },
    credentials: { accessKeyId: s.s3AccessKey, secretAccessKey: s.s3SecretKey },
  });
let internal: S3Client, publicSigner: S3Client;
const api = () => (internal ??= client(s.s3Endpoint));
const object = (Key: string) => ({ Bucket: s.s3Bucket, Key });
export type Upload = { storage_path: string; upload_id: string; expires_at: Date };
export type Part = import('../types').ResourceMultipartPart;
const params = (u: Upload) => ({ ...object(u.storage_path), UploadId: u.upload_id });
const checksum = (p: Part) => Buffer.from(p.sha256_hex, 'hex').toString('base64');
// The key is reserved durably before Create. Recover an interrupted Create
// without handing out another capability or trusting a client-supplied ID.
async function outstanding(path: string) {
  const listing = await api().send(new ListMultipartUploadsCommand({ Bucket: s.s3Bucket, Prefix: path }));
  if (listing.IsTruncated) fail('provider_incompatible', 503);
  return (listing.Uploads ?? [])
    .filter((item) => item.Key === path)
    .map((item) => item.UploadId || fail('provider_incompatible', 503));
}
async function abort(path: string, id: string) {
  try {
    await api().send(new AbortMultipartUploadCommand({ ...object(path), UploadId: id }));
  } catch (e: any) {
    if (e.name !== 'NoSuchUpload') throw e;
  }
}
export async function initiate(path: string) {
  const [existing, ...extra] = await outstanding(path);
  for (const id of extra) await abort(path, id);
  if (existing) return existing;
  const result = await api().send(
    new CreateMultipartUploadCommand({
      ...object(path),
      ChecksumAlgorithm: 'SHA256',
      ContentType: 'application/octet-stream',
    }),
  );
  return result.UploadId || fail('provider_incompatible', 503);
}
export async function signPart(u: Upload, p: Part) {
  const now = new Date(),
    ttl = Math.min(900, Math.floor((+u.expires_at - +now) / 1000));
  if (ttl < 1) fail('expired', 410);
  const header = 'x-amz-checksum-sha256';
  const url = await getSignedUrl(
    (publicSigner ??= client(s.s3PublicEndpoint)),
    new UploadPartCommand({
      ...params(u),
      PartNumber: p.part_number,
      ContentLength: p.size_bytes,
      ChecksumSHA256: checksum(p),
    }),
    {
      signingDate: now,
      expiresIn: ttl,
      unhoistableHeaders: new Set([header]),
      signableHeaders: new Set(['content-length', header]),
    },
  );
  const signed = new URL(url).searchParams.get('X-Amz-SignedHeaders')?.split(';');
  if (!signed?.includes('content-length') || !signed.includes(header)) fail('provider_incompatible', 503);
  return { url, headers: { [header]: checksum(p) }, expires_at: new Date(+now + ttl * 1000) };
}
export async function reconcile(u: Upload, expected: Part[]) {
  // The service caps a session at 640, below one S3 page.
  const result = await api().send(new ListPartsCommand({ ...params(u), MaxParts: 1000 }));
  if (result.IsTruncated) fail('provider_incompatible', 503);
  const seen = new Set<number>();
  return (result.Parts ?? [])
    .map((p) => {
      const local = expected.find((e) => e.part_number === p.PartNumber);
      // SeaweedFS 4.55 omits the checksum here but enforces it at PUT and Complete.
      if (
        !local ||
        seen.has(local.part_number) ||
        !p.ETag ||
        p.Size !== local.size_bytes ||
        (!(seaweed && p.ChecksumSHA256 === undefined) && p.ChecksumSHA256 !== checksum(local))
      )
        return fail('part_mismatch', 422);
      seen.add(local.part_number);
      return { local, remote: { ETag: p.ETag, PartNumber: p.PartNumber, ChecksumSHA256: checksum(local) } };
    })
    .sort((a, b) => a.local.part_number - b.local.part_number);
}
export async function head(path: string) {
  try {
    return await api().send(new HeadObjectCommand(object(path)));
  } catch (e: any) {
    if (e.$metadata?.httpStatusCode === 404) return null;
    throw e;
  }
}
export async function assemble(u: Upload, expected: Part[]) {
  // A committed object under this server-generated key survives loss of Complete's response.
  if (await head(u.storage_path)) return;
  const parts = await reconcile(u, expected);
  if (parts.length !== expected.length) fail('parts_incomplete', 409);
  await api().send(
    new CompleteMultipartUploadCommand({ ...params(u), MultipartUpload: { Parts: parts.map((p) => p.remote) } }),
  );
}
export async function verifyStream(body: AsyncIterable<Uint8Array>, size: number, sha: string) {
  const hash = createHash('sha256');
  let length = 0;
  for await (const chunk of body) {
    length += chunk.length;
    if (length > size) return false;
    hash.update(chunk);
  }
  return length === size && hash.digest('hex') === sha;
}
export async function verify(path: string, size: number, sha: string) {
  return (await verifyIdentity(path,size,sha,false))?.etag ?? null;
}
export async function verifyIdentity(path: string, size: number, sha: string, staged: boolean) {
  const info = await head(path);
  if (!info?.ETag) return fail('verification_pending', 503);
  if (info.ContentLength !== size) return null;
  const version = staged ? info.VersionId : undefined;
  if (staged && (!version || version === 'null')) fail('immutable_version_required',503);
  const result = await api().send(new GetObjectCommand({ ...object(path), VersionId: version, IfMatch: info.ETag }));
  if (staged && result.VersionId !== version) {
    await result.Body?.transformToWebStream().cancel();
    return fail('immutable_version_required',503);
  }
  if (!result.Body || result.ETag !== info.ETag) return fail('verification_pending', 503);
  return (await verifyStream(result.Body as AsyncIterable<Uint8Array>, size, sha)) ? {etag:info.ETag,version} : null;
}
export async function discard(u: Upload) {
  const ids = new Set(await outstanding(u.storage_path));
  if (u.upload_id) ids.add(u.upload_id);
  for (const id of ids) await abort(u.storage_path, id);
  if (u.storage_path.startsWith('execution-stage/')) {
    // Normal delete leaves private bytes behind in versioned buckets.
    const versions = () => api().send(new ListObjectVersionsCommand({
      Bucket:s.s3Bucket, Prefix:u.storage_path, MaxKeys:10,
    }));
    const page = await versions();
    for (const item of [...(page.Versions??[]), ...(page.DeleteMarkers??[])]) {
      if (item.Key===u.storage_path && item.VersionId)
        await api().send(new DeleteObjectCommand({...object(u.storage_path),VersionId:item.VersionId}));
    }
    const left=await versions();
    if (left.IsTruncated || left.Versions?.length || left.DeleteMarkers?.length) fail('cleanup_pending',503);
  } else if (await head(u.storage_path)) await api().send(new DeleteObjectCommand(object(u.storage_path)));
  if ((await outstanding(u.storage_path)).length || (await head(u.storage_path))) fail('cleanup_pending', 503);
}
