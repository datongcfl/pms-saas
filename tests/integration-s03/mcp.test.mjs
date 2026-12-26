import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {app,setup,keypair,legacy,tools,seed,assignBody,approve,roomState,deny,ok} from './fixture.mjs';
const max={timeout:180000};
test('REST enumeration: baseline 18+9 entries; 2 scoped adapters; all 25 explicitly disabled (no fallback command or business writes)',max,async t=>{
 const f=await setup(t),s=await seed(f),g=await keypair(f.a),call=app(f.first,f.S,g.credential);
 assert.equal(new Set(legacy).size,27);const disabled=legacy.filter(n=>!tools.includes(n));assert.equal(disabled.length,25);
 const before=await roomState(f,s.reservationId);
 // Only the adapter-level disabled guard is tested. No business command payload
 // is sent, nor any destructive or non-synthetic operation performed.
 for(const [i,name] of disabled.entries()){
  deny(await call.cmd(name,{},randomUUID()),403,'INTEGRATION_TOOL_DISABLED');
  const reply=ok(await call.rpc('tools/call',{name,arguments:{}},i+100,randomUUID()));
  assert.equal(reply.id,i+100);assert.equal(reply.result?.isError,true);assert.deepEqual(reply.result.content,[{type:'text',text:'INTEGRATION_TOOL_DISABLED'}]);
 }
 assert.equal((await f.root.query('SELECT count(*)::int AS n FROM pms_integration.requests WHERE grant_id=$1',[g.grantId])).rows[0].n,0);
 assert.deepEqual(await roomState(f,s.reservationId),before);
});
test('local MCP client negotiation, scoped list, one read, one owner-reviewed request, and original-operation wire recovery',max,async t=>{
 const f=await setup(t),s=await seed(f),q=assignBody(s);
 const g=await keypair(f.a),client=app(f.first,f.S,g.credential),ro=await keypair(f.a,'只读',['list_rooms']),reader=app(f.second,f.S,ro.credential);
 const init={protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'synthetic-local-s03',version:'1'}};
 for(const [c,allowed] of [[client,tools],[reader,['list_rooms']]]){
  const initReply=ok(await c.rpc('initialize',init,11));assert.equal(initReply.jsonrpc,'2.0');assert.equal(initReply.id,11);assert.equal(initReply.result.protocolVersion,init.protocolVersion);
  const initialized=await c.rpc('notifications/initialized',{},null);assert.ok([202,204].includes(initialized.status));assert.equal(initialized.data,null);
  const listed=ok(await c.rpc('tools/list',{},12));assert.equal(listed.id,12);
  assert.deepEqual(listed.result.tools.map(x=>x.name).sort(),[...allowed].sort());
 }
 const read=ok(await reader.rpc('tools/call',{name:'list_rooms',arguments:{}},13));
 assert.equal(read.id,13);assert.ok(!read.result.isError);const projection=JSON.parse(read.result.content[0].text);
 assert.deepEqual(projection,ok(await reader.cmd('list_rooms',{})));
 const key=randomUUID(),posted=ok(await client.rpc('tools/call',{name:'assign_room',arguments:q},14,key));
 assert.ok(!posted.result.isError);const submitted=JSON.parse(posted.result.content[0].text);
 assert.equal(submitted.status,'pending');assert.equal(submitted.operationId,key);assert.equal((await roomState(f,s.reservationId)).room,null);
 const repeated=ok(await client.cmd('assign_room',q,key));assert.equal(repeated.approvalId,submitted.approvalId);
 ok(await approve(f.b,submitted.approvalId));
 const viaMCP=async(phase,id,op)=>{const response=ok(await client.rpc('tools/call',{name:'assign_room',arguments:{phase,approvalId:submitted.approvalId}},id,op));assert.equal(response.id,id);assert.ok(!response.result.isError);return JSON.parse(response.result.content[0].text);};
 assert.equal((await viaMCP('status',15)).status,'approved');
 const executed=await viaMCP('execute',16,key);assert.equal(executed.result.assignedRoomId,s.roomId);
 assert.deepEqual(await viaMCP('status',17),executed);assert.deepEqual(ok(await client.exec(submitted.approvalId,key)),executed);
 assert.deepEqual(await roomState(f,s.reservationId),{room:s.roomId,revision:q.revision+1});
});
