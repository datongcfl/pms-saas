import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {seed as base,stopWorker} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
export {ok,checkIn,account,audit,noWrite,snapshot,signIn,choose,eventual,matches,DAY,NIGHT2,DEPARTURE,type} from '../integration-b02/helpers.mjs';
export const BASE='c41d92a6b273de0b2abf5389e069461a23ef08ad', ROLE='admin';
export const operating=(a,from,to=from,role=ROLE)=>a.get('reports/operating',{from,to,role});
export const group=(a,from,to=from,role=ROLE)=>a.call('/me/reports/operating?'+new URLSearchParams({from,to,role,selectionVersion:a.selectionVersion}));
export const channel=(a,from,to=from,more={})=>a.get('reports/channel',{from,to,role:ROLE,...more});
export async function full(t,options={}){
 const f=await base(t,{...options,bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
 const r=await nodeProcess(migrations,{cwd,args:['up','0020'],env:{DATABASE_URL:ownerUrl}}).exited;assert.equal(r.code,0,r.stderr);
 assert.equal((await root.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v,'0020');
 }});await stopWorker(f);return f;
}
export async function artifact(name,obj){const dir=process.env.PMS_B06_EVIDENCE_DIR;if(!dir)return;await mkdir(dir,{recursive:true});await writeFile(join(dir,name+'.json'),JSON.stringify(obj,null,2)+'\n');}
export async function photo(page,role,width){const dir=process.env.PMS_B06_EVIDENCE_DIR;if(!dir)return;await mkdir(dir,{recursive:true});await page.screenshot({path:join(dir,'B06-ui-'+role+'-'+width+'.png'),animations:'disabled'});}
