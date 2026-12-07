// `bun run dev` / `bun run start` launcher. Bun has already loaded `.env` natively
// (no shell sourcing, so unquoted spaces are literal and nothing is executed);
// variables already set in the calling environment take precedence over `.env`.
// Keeps the historic dev/start port rule: PORT = COWORKER_BE_PORT, else 3100.
// Usage: bun scripts/tower-run.ts [--watch] [entry]   (entry defaults to src/index.ts)
import { fileURLToPath } from 'node:url';

export function towerRunPort(env: Record<string, string | undefined>): string {
  return env.COWORKER_BE_PORT || '3100';
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const watch = args[0] === '--watch';
  const entry = (watch ? args[1] : args[0]) || fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const child = Bun.spawn([process.execPath, ...(watch ? ['--watch'] : []), entry], {
    env: { ...process.env, PORT: towerRunPort(process.env) },
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal));
  process.exit((await child.exited) ?? 1);
}
