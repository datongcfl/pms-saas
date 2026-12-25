import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {migrations,nodeProcess} from '../helpers/process.mjs';
import {seed as base,stopWorker,ok} from '../integration-b02/helpers.mjs';
import {makeFixture,hotel,day} from '../integration-2b1/helpers.mjs';
export {signIn,choose,eventual,matches,noWrite,snapshot,injected,checkIn,rp,rows,DAY,NIGHT2,ok,audit} from '../integration-b02/helpers.mjs';
export {PASS} from '../integration-b02/fixture.mjs';
export async function full(t){
 const f=await base(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
   const r=await nodeProcess(migrations,{cwd,args:['up','0019'],env:{DATABASE_URL:ownerUrl}}).exited;
   assert.equal(r.code,0,r.stderr);assert.equal((await root.query('select max(version) as v from pms_meta.schema_migrations')).rows[0].v,'0019');
 }});await stopWorker(f);return f;
}
export async function fast(t){
 const f=await makeFixture(t);await f.upgrade('0019');
 const first=await f.open(),second=await f.open(),a=await f.client(first,f.S),b=await f.client(second,f.S),desk=await f.client(second,f.S,'linked-clerk');
 ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),room=await h.room(),id=await h.book(room);
 return {...f,first,second,a,b,desk,h,room,id,db:f.root};
}
export const preview=(a,role='admin')=>a.get('shifts/preview',{role}).then(ok);
export const history=(a,role='admin',params={})=>a.get('shifts/history',{role,...params}).then(ok);
export const begin=async(a,openingCashCents=0,role='admin')=>ok(await a.post('shifts/open',{role,openingCashCents,version:(await preview(a,role)).version}));
export const seal=(v,countedCashCents=0,role='admin',extra={})=>({role,version:v.version,countedCashCents,closeReason:'no_successor',...extra});
export const hand=(v,successorId,password,countedCashCents=0,role='admin',extra={})=>({role,version:v.version,countedCashCents,successorId,successorPassword:password,nextOpeningCashCents:0,...extra});
export async function disable(a,s,id,enabled=false){
 const r=await a.call('/me/staff/access',{selectionVersion:a.selectionVersion,user:id,enabled});assert.equal(r.status,204,'staff access refused');
}
const dir=()=>process.env.PMS_B05_EVIDENCE_DIR;
export async function artifact(name,obj){if(dir()){await mkdir(dir(),{recursive:true});await writeFile(join(dir(),name),JSON.stringify(obj,null,2)+'\n');}}
export async function photo(page,role,width){if(dir()){await mkdir(dir(),{recursive:true});await page.screenshot({path:join(dir(),'B05-ui-'+role+'-'+width+'.png'),animations:'disabled'});}}
