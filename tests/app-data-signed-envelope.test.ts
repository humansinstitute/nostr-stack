import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {finalizeEvent,getPublicKey,nip19} from 'nostr-tools';
import {validateManifest} from '../src/app-data/manifest';
import {verifyRowEnvelopes} from '../src/app-data/signed-envelope';
const secret=new Uint8Array(createHash('sha256').update('signed-envelope-fixture').digest());
const author=nip19.npubEncode(getPublicKey(secret));
const scope={workspace:'11111111-1111-4111-8111-111111111111',app:author,key:'record'};
const manifest=()=>({version:1,app_slug:'approvals',verbs:{},tables:{approvals:{profile:'MR',policy:{mode:'owner_only'},indexes:[],columns:{
 id:{type:'text',max_len:128},body:{type:'text',max_len:1024},proof:{type:'text',max_len:8192},subject:{type:'uuid',immutable:true},
},signed_envelopes:[{event_column:'proof',content_column:'body',kind:33358,tags:{workspace:{context:'workspace_id'},app:{context:'app_npub'},record:{context:'record_id'},subject:{column:'subject'}}}]}}});
test('durable signature declarations cannot omit namespace/key binding or accept hidden execution fields',()=>{
 expect(()=>validateManifest(manifest())).not.toThrow();
 for(const context of ['workspace','app','record']) {
  const m:any=manifest();delete m.tables.approvals.signed_envelopes[0].tags[context];
  expect(()=>validateManifest(m)).toThrow();
 }
 const nullable:any=manifest();nullable.tables.approvals.columns.subject.nullable=true;expect(()=>validateManifest(nullable)).toThrow();
 const sql:any=manifest();sql.tables.approvals.signed_envelopes[0].sql='SELECT 1';expect(()=>validateManifest(sql)).toThrow();
 const open:any=manifest();open.tables.approvals.signed_envelopes[0].tags.subject.extra=true;expect(()=>validateManifest(open)).toThrow();
});
test('signed row fields authenticate their original author and exact contextual values',()=>{
 const m:any=manifest(),subject='22222222-2222-4222-8222-222222222222';
 const event=finalizeEvent({kind:33358,created_at:1,content:'approved',tags:[['workspace',scope.workspace],['app',scope.app],['record',scope.key],['subject',subject]]},secret);
 const row={body:'approved',proof:JSON.stringify(event),subject};
 expect(()=>verifyRowEnvelopes(m.tables.approvals,row,author,scope)).not.toThrow();
 expect(()=>verifyRowEnvelopes(m.tables.approvals,{...row,subject:'33333333-3333-4333-8333-333333333333'},author,scope)).toThrow();
 expect(()=>verifyRowEnvelopes(m.tables.approvals,row,author,{...scope,workspace:'44444444-4444-4444-8444-444444444444'})).toThrow();
 const bad={...event,sig:'0'.repeat(128)};expect(()=>verifyRowEnvelopes(m.tables.approvals,{...row,proof:JSON.stringify(bad)},author,scope)).toThrow();
});
