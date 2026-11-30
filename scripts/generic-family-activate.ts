import postgres from 'postgres';
import { activateGenericFamily } from '../src/services/generic-family-compat';
// Explicit operator release step. Never loads .env and never runs at request startup.
// Order: approve the app manifest -> import the typed rows with provenance (importRows) -> this script -> clients use App Data.
const url = process.env.NSTACK_FAMILY_ACTIVATION_URL;
if (!url) throw new Error('Set NSTACK_FAMILY_ACTIVATION_URL to the reviewed platform connection of the target database');
const args = new Map<string, string>();
const flags = new Set<string>();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!;
  if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
  if (['--dry-run', '--seed-missing-rollouts', '--retire-typed-rows'].includes(a)) flags.add(a);
  else args.set(a, process.argv[++i] ?? '');
}
const need = (name: string) => { const v = args.get(name); if (!v) throw new Error(`${name} is required`); return v; };
const family = args.get('--family') ?? 'resource_view_state';
if (family !== 'resource_view_state') throw new Error('only resource_view_state is an approved generic family');
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  const report = await activateGenericFamily(sql as never, {
    workspaceId: need('--workspace'), appNpub: need('--app-npub'), expectedManifestChecksum: need('--manifest-checksum'),
    activatedBy: need('--activated-by'), family, expectedImportedRows: Number(need('--expect-imported-rows')), retireTypedRows: flags.has('--retire-typed-rows'), dryRun: flags.has('--dry-run'), seedMissingRollouts: flags.has('--seed-missing-rollouts'),
  });
  console.log(JSON.stringify(report, null, 2));
} finally { await sql.end(); }
