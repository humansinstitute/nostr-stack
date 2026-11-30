import { AppDbError } from '../services/app-db';
import { fail } from './manifest';
/** Reviewed bounds for the per-actor recovery snapshot. Defaults preserve the original 2,000 row / 8 MB behaviour. */
export const SNAPSHOT_DEFAULT_ROWS=2000,SNAPSHOT_HARD_ROWS=10000;
export const SNAPSHOT_DEFAULT_BYTES=8_000_000,SNAPSHOT_HARD_BYTES=8_388_608;
const integer=(name:string,fallback:number,min:number,max:number)=>{
 const raw=process.env[name];
 if(raw===undefined||raw==='')return fallback;
 // Strict decimal integers only: no signs, exponents, separators or whitespace.
 if(!/^[1-9][0-9]{0,9}$/.test(raw)){console.error('[app-data] invalid '+name);return fail('app_data_bad_config',503);}
 const n=Number(raw);
 if(n<min||n>max){console.error('[app-data] out-of-range '+name);return fail('app_data_bad_config',503);}
 return n;
};
/** Invalid or unsafe configuration fails closed (503) rather than silently widening or clamping a bound. */
export function snapshotLimits(){
 return {max_rows:integer('NSTACK_APP_DATA_SNAPSHOT_MAX_ROWS',SNAPSHOT_DEFAULT_ROWS,1,SNAPSHOT_HARD_ROWS),
  max_bytes:integer('NSTACK_APP_DATA_SNAPSHOT_MAX_BYTES',SNAPSHOT_DEFAULT_BYTES,65_536,SNAPSHOT_HARD_BYTES),
  hard_rows:SNAPSHOT_HARD_ROWS,hard_bytes:SNAPSHOT_HARD_BYTES,per_actor_quota:16,expiry_seconds:3600};
}
/** 413 that tells the client exactly which reviewed bound was hit; counts are of rows the actor may read only. */
export class SnapshotLimitError extends AppDbError {
 details:Record<string,unknown>;
 constructor(limits:ReturnType<typeof snapshotLimits>,rows:number,bytes:string){
  super('snapshot_limit',413,'snapshot_limit');
  this.details={limits:{max_rows:limits.max_rows,max_bytes:limits.max_bytes},observed:{rows_at_least:rows,bytes_at_least:Number(bytes)},reason:rows>limits.max_rows?'rows':'bytes'};
 }
}
