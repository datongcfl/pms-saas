// Pure browser-side checks complement (do not replace) the real Chromium
// approval/revocation flow. No generated bearer or digest is printed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {grantValid,approvalValid,canApprove,newCredential,toolsValid,pageValid,validName} from '../../apps/web/src/s03-model.ts';

test('S03 application credential is independent per issuance; the submitted digest binds all 68 ASCII characters',async()=>{
 const x=await newCredential(),y=await newCredential();
 assert.ok(/^s03_[a-f0-9]{64}$/.test(x.secret)&&/^s03_[a-f0-9]{64}$/.test(y.secret));
 assert.ok(/^[a-f0-9]{64}$/.test(x.credentialHash)&&x.secret!==y.secret&&x.credentialHash!==y.credentialHash);
 assert.ok(x.credentialHash===createHash('sha256').update(x.secret,'ascii').digest('hex'));
});
test('S03 frontend offers only scoped decisions against pending requests and still-effective matching grants',()=>{
 const now=Date.UTC(2030,0,1),g={grantId:randomUUID(),displayName:'模拟应用',tools:['list_rooms','assign_room'],expiresAt:new Date(now+1).toISOString(),createdAt:new Date(now-1000).toISOString(),status:'active'};
 const a={grantStatus:'active',grantExpiresAt:g.expiresAt,approvalId:randomUUID(),grantId:g.grantId,displayName:g.displayName,operationId:randomUUID(),tool:'assign_room',reservationId:randomUUID(),roomId:randomUUID(),revision:1,status:'pending',createdAt:g.createdAt};
 assert.ok(grantValid(g)&&approvalValid(a)&&canApprove(a,g,now));
 for(const change of [{status:'revoked'},{status:'expired'},{tools:['list_rooms']},{grantId:randomUUID()}])assert.equal(canApprove(a,{...g,...change},now),false);
 assert.equal(canApprove(a,g,now+1),false);
 for(const status of ['approved','executed'])assert.equal(canApprove({...a,status},g,now),false);
 assert.equal(canApprove(a,undefined,now),true); // Grant and approvals paginate independently.
 for(const grantStatus of ['expired','revoked'])assert.equal(canApprove({...a,grantStatus},undefined,now),false);
 assert.equal(canApprove(a,undefined,now+1),false);
 for(const t of [[],['assign_room'],['list_rooms','list_rooms'],['list_rooms','unknown']])assert.equal(toolsValid(t),false);
 for(const revision of [0,NaN,2147483647])assert.equal(approvalValid({...a,revision}),false);
 assert.equal(approvalValid({...a,grantExpiresAt:''}),false);
});

test('S03 list cursors, record limits and names match the API',()=>{
 const cursor=randomUUID(), row=s=>typeof s==='string';
 assert.ok(pageValid({items:['ok'],nextBefore:cursor},row,null));
 for(const v of [{items:[],nextBefore:cursor},{items:['bad'],nextBefore:'invalid'},{items:['loop'],nextBefore:cursor},{items:Array(51).fill('x'),nextBefore:null}])assert.equal(pageValid(v,row,cursor),false);
 assert.ok(validName(' 某应用 '));for(const v of [' '.repeat(4),'x'.repeat(65),'a'+String.fromCharCode(127),'a\nb'])assert.equal(validName(v),false);
});
