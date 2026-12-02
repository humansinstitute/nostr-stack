// Runs a Bun module as a child with exactly the variables in a run env file (0600), so secrets never
// appear in argv and nothing leaks in from the operator shell. The child is the module's entrypoint
// (import.meta.main holds). Signals are forwarded and the child's exit code is returned.
// Usage: bun run-env.ts <envFile> <module> [args...]
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const [envFile, modulePath, ...rest] = Bun.argv.slice(2);
if (!envFile || !modulePath) throw new Error('usage: run-env.ts <envFile> <module> [args...]');
if ((statSync(envFile).mode & 0o077) !== 0) throw new Error(`${envFile} must not be group/world readable`);

const env: Record<string, string> = {};
for (const line of readFileSync(envFile, 'utf8').split('\n')) {
  if (!line.trim() || line.startsWith('#')) continue;
  const index = line.indexOf('=');
  if (index <= 0) throw new Error('malformed env file line');
  env[line.slice(0, index)] = line.slice(index + 1);
}

const child = Bun.spawn([process.execPath, resolve(modulePath), ...rest], { env, stdio: ['inherit', 'inherit', 'inherit'] });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
process.exit(await child.exited);
