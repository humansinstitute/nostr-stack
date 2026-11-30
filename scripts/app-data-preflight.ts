import postgres from 'postgres';
import { inventory } from '../src/app-data/migration';
const path=Bun.argv[2];if(!path||!process.env.NSTACK_APP_DATA_INVENTORY_URL)throw new Error('Usage: NSTACK_APP_DATA_INVENTORY_URL=<read-only database connection> bun scripts/app-data-preflight.ts <target.json>');
const awaitTarget=await Bun.file(path).json();
const sql=postgres(process.env.NSTACK_APP_DATA_INVENTORY_URL,{max:1,onnotice:()=>{}});
try {console.log(JSON.stringify(await sql.begin('read only',tx=>inventory(tx as any,awaitTarget)),null,2));}finally{await sql.end();}
