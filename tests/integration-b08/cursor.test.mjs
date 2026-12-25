import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {full,ok} from './fixture.mjs';

test('B08 feedback cursor keeps microsecond ties without dropping records',{timeout:120000},async t=>{
  const f=await full(t),s=f.stores[0],desk=await f.client(s.api,s.scope,s.desk);
  const ids=[];
  for(let i=0;i<4;i++){
    const made=ok(await desk.post('feedback',{role:'frontdesk',description:'游标合成 '+i,pageName:'前台工作台',appVersion:'b08-test'},randomUUID()));
    ids.push(made.feedbackId);
  }
  const times=['2027-01-01T00:00:00.000900Z','2027-01-01T00:00:00.000800Z','2027-01-01T00:00:00.000700Z','2027-01-01T00:00:00.000600Z'];
  for(let i=0;i<4;i++) await f.root.query('UPDATE pms_app.feedback_reports SET created_at=$1::timestamptz WHERE id=$2',[times[i],ids[i]]);
  const first=ok(await desk.get('feedback',{role:'frontdesk',limit:'2'}));
  assert.equal(first.items.length,2);assert.ok(first.nextCursor);
  const second=ok(await desk.get('feedback',{role:'frontdesk',limit:'2',cursor:first.nextCursor}));
  assert.equal(second.items.length,2,'same-millisecond records must not vanish between pages');
  assert.equal(second.nextCursor,null);
  assert.deepEqual([...first.items,...second.items].map(x=>x.id).sort(),[...ids].sort());
  assert.equal((await desk.get('feedback',{role:'frontdesk',cursor:'not-a-cursor'})).status,422);
});
