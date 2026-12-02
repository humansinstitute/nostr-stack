import postgres from 'postgres';
import { loadSourceCatalogue } from '../src/source-snapshots/runtime';
import { inspectSource, installProvider, grantSourceReader } from '../src/source-snapshots/install';

// Explicit privileged operator action. No .env loading, startup hook, default
// target, credentials, arbitrary SQL or source-table adoption.
const target=process.env.NSTACK_SOURCE_INSTALL_URL;
if(!target)throw new Error('Set NSTACK_SOURCE_INSTALL_URL to the reviewed target');
const mode=process.argv[2]??'--check';
if(!['--check','--apply','--grant-reader'].includes(mode))throw new Error('Use --check, --apply or --grant-reader');
const sql=postgres(target,{max:1,onnotice:()=>{}});
try {
  const providers=[...(await loadSourceCatalogue()).values()];
  if(mode==='--grant-reader') {
    await sql.begin(tx=>grantSourceReader(tx as unknown as typeof sql,providers));
    console.log('Granted exact source projection/auth reads to pre-provisioned nstack_source_reader; runtime privilege verification remains mandatory.');
  } else for(const p of providers) {
    if(mode==='--check') {
      const actual=await inspectSource(sql,p);
      console.log(JSON.stringify({provider_id:p.descriptor.id,provider_version:p.descriptor.version,checksum:p.checksum,
        schema_fingerprint:actual.fingerprint,schema_matches:actual.fingerprint===p.descriptor.schema_fingerprint,
        retained_parent_index:actual.retainedParentIndex,action:'check_only'}));
    } else {
      const result=await installProvider(sql,p);
      console.log(JSON.stringify({provider_id:p.descriptor.id,provider_version:p.descriptor.version,...result,baseline:'retained_at_install'}));
    }
  }
} finally {await sql.end();}
