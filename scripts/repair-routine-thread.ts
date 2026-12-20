// Privileged local maintenance only. Resolve the executor from the exact
// completion, then repeat all live delivery checks in the locked transaction.
import { closeDb, getDb } from '../src/db';
import { executionAdmission } from '../src/app-data/execution-admission';

export async function repairRoutineThread(workspace:string,channel:string,occurrence:string,
  messageId:string,bytes:number,apply=false) {
  if(!Number.isSafeInteger(bytes) || bytes<1 || bytes>8000) throw Error('Invalid repair inputs');
  const sql=getDb();
  const rows=await sql`SELECT a.app_npub,a.subject_id,u.npub,d.id,d.signer_npub,
      (SELECT checksum FROM nstack_app.manifests WHERE workspace_id=a.workspace_id
       AND app_npub=a.app_npub AND approved ORDER BY version DESC LIMIT 1) AS checksum
    FROM nstack_app.execution_admissions a
    JOIN nstack_app.execution_deliveries r ON r.occurrence_id=a.occurrence_id
    JOIN nstack_app.execution_events e ON e.workspace_id=a.workspace_id AND e.app_npub=a.app_npub
      AND e.channel_id=a.channel_id AND e.subject_id=a.subject_id AND e.action='complete'
      AND e.intent->>'occurrence_id'=a.occurrence_id::text
    LEFT JOIN flightdeck_pg_actors u ON u.id=e.actor_id
    LEFT JOIN nstack_app.execution_devices d ON d.id=e.actor_id AND d.workspace_id=a.workspace_id
      AND d.app_npub=a.app_npub
    WHERE a.workspace_id=${workspace} AND a.channel_id=${channel}
      AND a.occurrence_id=${occurrence} AND r.message_id=${messageId}`;
  const [row]=rows;
  if(rows.length!==1 || !row || !!row.npub===!!row.signer_npub) throw Error('Missing or ambiguous completion');
  return executionAdmission({workspace,app:row.app_npub,actor:row.npub??row.signer_npub,
    ...(row.id?{device:{id:row.id,grants:new Map()},deviceManifest:row.checksum}:{})},
    {action:'deliver',channel_id:channel,subject_id:row.subject_id,occurrence_id:occurrence},
    {messageId,bytes,apply});
}

if(import.meta.main) {
  const [workspace,channel,occurrence,message,bytes,flag,...rest]=process.argv.slice(2);
  if(!workspace || !channel || !occurrence || !message || rest.length ||
     (flag!==undefined && flag!=='--apply')) {
    throw Error('Expected workspace channel occurrence message byte-count [--apply]');
  }
  try {
    console.log(await repairRoutineThread(workspace,channel,occurrence,message,Number(bytes),flag==='--apply'));
  } finally {
    await closeDb();
  }
}
