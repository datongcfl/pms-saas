import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {migrations,nodeProcess} from '../helpers/process.mjs';
import {seed as baseSeed, DAY, DEPARTURE, ok, checkIn, rp, rows, stopWorker} from '../integration-b02/helpers.mjs';
export {DAY,DEPARTURE,ok,checkIn,rp,rows,stopWorker};
export {snapshot,noWrite,preview,changes,injected,reservation,account,reject,browserDesk,signIn,choose,matches,eventual} from '../integration-b02/helpers.mjs';
export async function seed(t,options={}) {
  const f=await baseSeed(t,{bootstrapEvidence:false,...options,migrateBeyondB02:async({ownerUrl,root,cwd})=>{
    const run=await nodeProcess(migrations,{cwd,args:['up','0017'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(run.code,0,'0016 -> 0017 failed: '+run.stderr);
    assert.deepEqual((await root.query('SELECT version FROM pms_meta.schema_migrations ORDER BY version')).rows.map(x=>x.version),
      Array.from({length:17},(_,i)=>String(i+1).padStart(4,'0')));
  }});
  // Before all-row comparisons, drain the genuine worker and verify it exited.
  await stopWorker(f);return f;
}
export const assignUri=id=>'cleaning-orders/'+id+'/assign', confirmUri=id=>'cleaning-orders/'+id+'/confirm';
export const reportUri=id=>'rooms/'+id+'/faults', resolveUri=id=>'room-faults/'+id+'/resolve';
export const releaseUri=id=>'maintenance/'+id+'/release', lockUri=id=>'rooms/'+id+'/maintenance-lock';
export const board=async(c,role='admin',days=1)=>ok(await c.get('workbench',{role,days}));
export async function checkout(c,id){const q=ok(await c.get(rp(id,'checkout-preview')));return ok(await c.post(rp(id,'check-out'),{quoteVersion:q.quoteVersion,earlyCheckoutFeeCents:0}));}
export async function dirty(f,s,roomId=s.room){
  const id=await s.book(roomId);await checkIn(s.admin,id,roomId);await checkout(s.admin,id);
  const tasks=await rows(f.root,'cleaning_orders',id);
  assert.equal(tasks.length,1);assert.equal(tasks[0].completed_at,null);return {id,task:tasks[0].id};
}
export async function cleaner(f,s,account){
  const id=await f.employee(account,[[s,'housekeeping']]);
  ok(await s.admin.post('cleaning-confirm-permissions/'+id,{enabled:true}));
  return {id,account,client:await f.client(f.secondApi,s.scope,account)};
}
export async function artifact(name,contents){
  const dir=process.env.PMS_B03_EVIDENCE_DIR;if(!dir)return;await mkdir(dir,{recursive:true});
  await writeFile(join(dir,name),JSON.stringify(contents,null,2)+'\n');
}
export async function screenshot(page,name){
  const dir=process.env.PMS_B03_EVIDENCE_DIR;if(!dir)return;await mkdir(dir,{recursive:true});
  await page.screenshot({path:join(dir,name+'.png'),animations:'disabled'});
}
export function noPrivateFields(data,forbidden=[]){
  function walk(x){if(!x||typeof x!=='object')return;for(const [k,v] of Object.entries(x)){
    assert.doesNotMatch(k,/^(?:reservation_?id|reservations|rates|folio|ledger|guest.*|.*(?:price|cents|balance|amount|phone|passport|credential|identityNumber).*)$/i,'private key: '+k);walk(v);
  }} walk(data);for(const marker of forbidden)assert.equal(JSON.stringify(data).includes(marker),false,'private value in projection');
}
