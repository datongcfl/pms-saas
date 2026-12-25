import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {migrations, nodeProcess} from '../helpers/process.mjs';
import {seed as baseSeed,stopWorker, snapshot} from '../integration-b02/helpers.mjs';
export {DAY,NIGHT2,DEPARTURE,ok,rp,account,rows,checkIn,audit,signIn,choose,matches,eventual,noWrite,snapshot,injected} from '../integration-b02/helpers.mjs';
export async function seed(t) {
  const f=await baseSeed(t,{bootstrapEvidence:false,migrateBeyondB02:async({root,cwd,ownerUrl})=>{
    const r=await nodeProcess(migrations,{cwd,args:['up','0018'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(r.code,0,r.stderr);
    assert.deepEqual((await root.query('SELECT version FROM pms_meta.schema_migrations ORDER BY version')).rows.map(x=>x.version),
        Array.from({length:18},(_,i)=>String(i+1).padStart(4,'0')));
  }});
  await stopWorker(f); // worker acquired a real PG connection and drained naturally, before whole-table comparisons
  return f;
}
export const uri=id=>'reservations/'+id+'/misc-charges';
export const charge=(day,cents,label='合成迷你吧')=>({role:'admin',businessDay:day,label,cents});
export const adjust=(day,cents)=>({role:'admin',businessDay:day,reasonCode:'AMOUNT_CORRECTION',...(cents===undefined?{}:{cents})});
export async function refused(db,fn,statuses){
 const before=await snapshot(db), r=await fn();
 assert.ok(statuses.includes(r.status),'unexpected response '+JSON.stringify(r));assert.deepEqual(await snapshot(db),before,'denied command wrote a pms_app row');
 return r;
}
const dir=()=>process.env.PMS_B04_EVIDENCE_DIR;
export async function artifact(name,obj){if(dir()){await mkdir(dir(),{recursive:true});await writeFile(join(dir(),name),JSON.stringify(obj,null,2)+'\n');}}
export async function screenshot(page,name){if(dir()){await mkdir(dir(),{recursive:true});await page.screenshot({path:join(dir(),name+'.png'),animations:'disabled'});}}

// Ledger-only scenarios need two APIs and one real shop; they do not enroll six
// extra employees or start a worker per example. The role/browser scenarios
// above independently exercise the complete three-shop topology with its worker.
export async function ledgerSeed(t) {
 const {makeFixture,hotel,ok,day}=await import('../integration-2b1/helpers.mjs');
 const f=await makeFixture(t);await f.upgrade('0018');
 const firstApi=await f.open(),secondApi=await f.open(),admin=await f.client(firstApi,f.S);
 ok(await admin.post('business-day/initialize',{businessDay:day}));
 const h=await hotel(admin),room=await h.room();
 return {...f,firstApi,secondApi,stores:[{scope:f.S,owner:'linked-fixture',desk:'linked-clerk',admin,room,type:h.type,
  book:(id=room,...args)=>h.book(id,...args),
  makeRoom:n=>admin.catalog('room.create',{roomNo:n,roomTypeId:h.type,floorId:h.floor}).then(ok).then(x=>x.id)}, {scope:f.T,admin:await f.client(secondApi,f.T)}]};
}
