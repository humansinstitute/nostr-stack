// Runs the unmodified Tower entrypoint on 127.0.0.1 only (src/index.ts's default export would
// otherwise be served on every interface when started directly on the host).
// Refuses to start without the explicit run environment created by enc-iso.ts.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');
if (process.env.ENC_ISO_RUN_ID === undefined) throw new Error('enc-iso tower launcher requires ENC_ISO_RUN_ID');
// Tower writes a generated service key into <checkout>/.env when none is supplied; Bun would then
// auto-load it on later runs. Require the explicit key and an absent checkout .env.
if (!process.env.SUPERBASED_SERVICE_NSEC) throw new Error('SUPERBASED_SERVICE_NSEC must be supplied by the run environment');
for (const name of ['.env', '.env.local']) {
  if (existsSync(resolve(root, name))) throw new Error(`refusing to start: ${name} exists in the Tower checkout`);
}

const tower = (await import('../../src/index')).default as { port: number; fetch: (request: Request, server: unknown) => Response | Promise<Response> };
const server = Bun.serve({ hostname: '127.0.0.1', port: tower.port, fetch: tower.fetch });
console.log(`[enc-iso] tower bound to http://127.0.0.1:${server.port}`);
