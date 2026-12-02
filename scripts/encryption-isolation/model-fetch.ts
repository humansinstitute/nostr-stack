// Verified, concurrency-safe file download for pinned model weights.
// Each call writes its own uniquely named partial file next to the destination, enforces the exact
// byte size while streaming and the SHA-256 at the end, then atomically renames the verified file into
// place. On any failure (stream error, oversize, wrong size or hash) only this call's partial is removed;
// other concurrent downloads and an existing verified destination are never touched.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export type VerifiedDownloadSpec = { sha256: string; sizeBytes: number };

export function partialPathFor(dest: string): string {
  return join(dirname(dest), `.${basename(dest)}.${process.pid}-${randomUUID()}.partial`);
}

export async function writeVerifiedStream(
  source: AsyncIterable<Uint8Array>,
  dest: string,
  spec: VerifiedDownloadSpec,
): Promise<{ partial: string }> {
  const partial = partialPathFor(dest);
  const hash = createHash('sha256');
  let size = 0;
  let renamed = false;
  const writer = Bun.file(partial).writer();
  try {
    try {
      for await (const chunk of source) {
        size += chunk.byteLength;
        if (size > spec.sizeBytes) throw new Error('download exceeded the pinned size');
        hash.update(chunk);
        writer.write(chunk);
      }
    } finally {
      await writer.end();
    }
    const digest = hash.digest('hex');
    if (size !== spec.sizeBytes || digest !== spec.sha256) {
      throw new Error(`download failed verification (size ${size}, sha256 ${digest})`);
    }
    // Same directory, so rename is atomic. A concurrent winner may already have placed identical
    // verified bytes; replacing them with this verified copy is equivalent.
    renameSync(partial, dest);
    renamed = true;
    return { partial };
  } finally {
    if (!renamed && existsSync(partial)) rmSync(partial, { force: true });
  }
}
