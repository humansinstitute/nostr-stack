import postgres from 'postgres';
import { readFile } from 'node:fs/promises';
import { compileCatalogue, descriptorDigest, reject } from '../src/source-snapshots/descriptor';
import { inspectSource } from '../src/source-snapshots/install';
import { evaluatorFingerprint } from '../src/source-snapshots/postgres';
import { flightDeckPgStorageReadEntityTypes } from '../src/services/flightdeck-pg-storage-access';

// Read-only package preparation, never approval or activation. Input is an
// operator-reviewed app/package-owned {alias:descriptor} template. No defaults.
const target=process.env.NSTACK_SOURCE_INSPECT_URL, input=process.argv[2];
if(!target||!input)throw new Error('Set explicit NSTACK_SOURCE_INSPECT_URL and pass an app-owned descriptor-template JSON file');
const text=await readFile(input,'utf8');
if(Buffer.byteLength(text)>1_000_000)reject('descriptor_invalid');
const templates=JSON.parse(text);
if(!templates||typeof templates!=='object'||Array.isArray(templates)||Object.keys(templates).length>32)reject('descriptor_invalid');
const fingerprint=await evaluatorFingerprint();
const evaluators={'storage-read-v1':{fingerprint,entities:flightDeckPgStorageReadEntityTypes}};
const sql=postgres(target,{max:1,onnotice:()=>{}});
try {
  const prepared=await sql.begin('isolation level repeatable read read only',async tx=>{
    const db=tx as unknown as typeof sql;
    await db`SET LOCAL statement_timeout='5s'`;
    await db`SET LOCAL lock_timeout='1s'`;
    await db`SET LOCAL search_path=pg_catalog,public,pg_temp`;
    const catalogue:unknown[]=[],source_providers:Record<string,unknown>={};
    for(const [alias,template] of Object.entries(templates) as [string,any][]) {
      if(!/^[a-z][a-z0-9_]{0,62}$/.test(alias))reject('descriptor_invalid');
      // Fingerprint placeholders remain mandatory grammar fields; only these
      // two values are replaced by inspected/candidate-code provenance.
      if(!/^[a-f0-9]{64}$/.test(template?.acl?.fingerprint)||!/^[a-f0-9]{64}$/.test(template?.schema_fingerprint))reject('descriptor_invalid');
      template.acl.fingerprint=fingerprint;
      let descriptor=template;
      const compile=()=>compileCatalogue([{descriptor,checksum:descriptorDigest(descriptor)}],evaluators).values().next().value!;
      compile();
      let alreadyInstalled=false;
      const [hasInstall]=await db`SELECT to_regclass('nstack_source.installations') IS NOT NULL AS installed`;
      if(hasInstall.installed) {
        const [old]=await db`SELECT descriptor FROM nstack_source.installations WHERE provider_id=${descriptor.id} AND provider_version=${descriptor.version}`;
        if(old) {
          const withoutSchema=(d:any)=>({...d,schema_fingerprint:''});
          if(descriptorDigest(withoutSchema(descriptor))!==descriptorDigest(withoutSchema(old.descriptor)))reject('provider_version_reused');
          descriptor=old.descriptor;alreadyInstalled=true;
        }
      }
      const candidate=compile();
      for(const relation of [candidate.descriptor.parent,candidate.descriptor.child])
        await db.unsafe(`SELECT "${relation.id}" FROM public."${relation.relation}" WHERE false`);
      const actual=await inspectSource(db,candidate);
      if(alreadyInstalled&&descriptor.schema_fingerprint!==actual.fingerprint)reject('schema_changed');
      descriptor={...descriptor,schema_fingerprint:actual.fingerprint};
      const approvedInput=compile();
      catalogue.push({descriptor:approvedInput.descriptor,checksum:approvedInput.checksum});
      source_providers[alias]={provider_id:descriptor.id,provider_version:descriptor.version,checksum:approvedInput.checksum};
    }
    return {catalogue,source_providers,evaluator_code_fingerprint:fingerprint,provenance:'read_only_target_inspection; candidate_source_code; approval_required'};
  });
  console.log(JSON.stringify(prepared,null,2));
} finally {await sql.end();}
