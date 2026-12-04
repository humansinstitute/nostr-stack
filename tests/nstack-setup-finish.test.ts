import {expect,test} from 'bun:test';
import {readFileSync,existsSync} from 'node:fs';
import {formatSetupFinish} from '../scripts/nstack-setup-finish';
const state={project:'my-nstack',path:'/private/clone/nstack-my-nstack-setup.txt',url:'http://127.0.0.1:3199/ui',ready:true,claimed:false,storageProvider:'seaweedfs',helperRegistered:true,packaged:false};
test('plain finish has distinct success, actual URL, private claim instructions, persistence and ordered update',()=>{
 const out=formatSetupFinish(state);
 expect(out).toContain('SUCCESS');expect(out).toContain('Storage backend: SeaweedFS');expect(out).toContain(state.url);
 expect(out).toContain(state.path);expect(out).toContain('one-time claim code');expect(out).toContain('NEXT STEPS');
 expect(out).toContain('1. Open');expect(out).toContain('4. Keep');expect(out).toContain('close this terminal');
 expect(out).toContain('git pull --ff-only\n  bun install --frozen-lockfile\n  bun run nstack:setup my-nstack');
 expect(out).not.toContain('\x1b');expect(formatSetupFinish(state,true)).toContain('\x1b[1;32m');
});
test('claimed finish directs existing signer and omits unused-code instructions',()=>{
 const out=formatSetupFinish({...state,claimed:true,packaged:true});
 expect(out).toContain('already claimed');expect(out).toContain('existing administrator');expect(out).not.toContain('Enter its one-time');
 expect(out).toContain('./nstack setup my-nstack');expect(out).not.toContain('git pull');
});
test('no successful finish on unhealthy API, wrong backend or incomplete helper',()=>{
 for(const changed of [{ready:false},{storageProvider:'minio'},{helperRegistered:false}])expect(()=>formatSetupFinish({...state,...changed})).toThrow('Setup incomplete');
});
test('ordinary package command and packaged launcher share SeaweedFS-only setup with no MinIO recipe',()=>{
 const root=import.meta.dir+'/..';const read=(p:string)=>readFileSync(root+'/'+p,'utf8');
 expect(JSON.parse(read('package.json')).scripts['nstack:setup']).toBe('bun scripts/nstack-start.ts');
 expect(read('scripts/nstack-bundle-entry.ts')).toContain("command==='setup'?'nstack-start.js'");
 const compose=read('docker-compose.setup.yml');expect(compose).toContain('  seaweedfs:');
 expect(compose).not.toMatch(/minio|storage-init:/i);
 expect(existsSync(root+'/docker/Dockerfile.setup-storage')).toBe(false);
 expect(read('scripts/nstack-start.ts')).not.toContain("storageProvider==='minio'");
});

test('explicit external storage is labelled accurately instead of claiming SeaweedFS',()=>{
 const out=formatSetupFinish({...state,storageProvider:'external-s3'});
 expect(out).toContain('external S3 (explicit configuration)');expect(out).not.toContain('Storage backend: SeaweedFS');
});

test('unused setup code appears only for interactive completion; claimed/managed and redirected output stay private',()=>{
 const claimCode='a'.repeat(48);
 expect(formatSetupFinish({...state,claimCode},false,true)).toContain(`Unused one-time administrator claim code: ${claimCode}`);
 expect(formatSetupFinish({...state,claimCode},true,false)).not.toContain(claimCode);
 expect(formatSetupFinish({...state,claimCode,claimed:true},false,true)).not.toContain(claimCode);
 expect(formatSetupFinish({...state,claimCode:'invalid'},false,true)).not.toContain('Unused one-time administrator claim code:');
});
