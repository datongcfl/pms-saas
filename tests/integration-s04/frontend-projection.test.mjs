import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {answerText,configValid,limitValid,replyValid,statusValid,usageValid} from '../../apps/web/src/s04-model.ts';

test('S04 accepts only the fixed local model option and safe whole-count limits',()=>{
 const base={enabled:true,configured:true,endpointId:'local-synthetic',dailyLimit:20,version:1,secretRef:'synthetic-local'};
 assert.ok(configValid(base));
 for(const endpointId of ['https://example.invalid',null,'other'])assert.equal(configValid({...base,endpointId}),false);
 for(const n of [-1,1.1,100001,NaN,Infinity])assert.equal(configValid({...base,dailyLimit:n}),false);
 for(const x of ['', '-1', '1.5','1e2','100001'])assert.equal(limitValid(x),false);
 for(const x of ['0','100000','20'])assert.ok(limitValid(x));
});
test('S04 displayed use includes held reservations and does not mask a malformed response as zero',()=>{
 const row={businessDate:'2026-12-24',used:4,held:1,attempted:5,limit:7,success:1,failed:1,timedOut:1,unresolved:1};
 assert.ok(usageValid(row));assert.ok(usageValid({...row,limit:2})); // Limit reduction need not erase historical use.
 for(const change of [{held:-1},{success:0},{attempted:4},{businessDate:'bad'},{used:null},{used:NaN}])assert.equal(usageValid({...row,...change}),false);
});
test('S04 result is original request and expected task only, with fixed non-command text',()=>{
 const id=randomUUID(),r={requestId:id,status:'ok',answer:{answerCode:'room_status_help',raw:'untrusted synthetic payload'}};
 assert.ok(replyValid(r,id,'room_status'));assert.equal(answerText(r).includes(r.answer.raw),false);
 assert.equal(replyValid(r,id,'shift_guidance'),false);
 assert.equal(replyValid(r,randomUUID(),'room_status'),false);
 assert.equal(replyValid({...r,answer:{answerCode:'unknown'}},id,'room_status'),false);
 for(const status of ['timeout','unavailable','quota','disabled','pending','unknown','invalid_response']){
  const failure={requestId:id,status};assert.ok(replyValid(failure,id,'room_status'));assert.match(answerText(failure),/人工营业照常/);
  assert.equal(replyValid({...failure,answer:r.answer},id,'room_status'),false);
 }
});

test('S04 non-management status is bounded and explicit',()=>{
 const row={enabled:true,configured:true,available:2,version:1};assert.ok(statusValid(row));
 for(const change of [{available:-1},{available:2.5},{available:100001},{enabled:null},{configured:1},{version:-1}])assert.equal(statusValid({...row,...change}),false);
});
