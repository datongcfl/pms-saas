import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {seed,stopWorker,ok} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
export {ok,checkIn,account,audit,noWrite,snapshot,signIn,choose,eventual,matches,DAY,NIGHT2} from '../integration-b02/helpers.mjs';
export const BASE='148b4052fe01c84973fbaf9434cfb31b2f2c0c28';
export async function full(t,{keepWorker=false}={}){
 const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
  const m=await nodeProcess(migrations,{cwd,args:['up','0021'],env:{DATABASE_URL:ownerUrl}}).exited;
  assert.equal(m.code,0,m.stderr);assert.equal((await root.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v,'0021');
 }});if(!keepWorker)await stopWorker(f);return f;
}
export const prepare=async(a,role,fields)=>ok(await a.get('approvals/preview',{role,...fields}));
export async function request(a,role,fields){
 const preview=await prepare(a,role,fields),body={role,...fields,businessDay:preview.businessDay,previewVersion:preview.previewVersion};
 const result=ok(await a.post('approvals',body));assert.equal(result.status,'pending');assert.ok(result.approvalId);
 return {preview,body,id:result.approvalId};
}
export const decide=(a,role,r,action='approve',key)=>a.post('approvals/'+r.id+'/'+action,{role,previewVersion:r.preview.previewVersion},key);
export const list=(a,role)=>a.get('approvals',{role}).then(ok).then(r=>{assert.ok(Array.isArray(r.approvals));return r.approvals;});
export async function artifact(name,obj){const dir=process.env.PMS_B07_EVIDENCE_DIR;if(dir){await mkdir(dir,{recursive:true});await writeFile(join(dir,name+'.json'),JSON.stringify(obj,null,2)+'\n');}}
export async function photo(page,role,width){const dir=process.env.PMS_B07_EVIDENCE_DIR;if(dir){await mkdir(dir,{recursive:true});await page.screenshot({path:join(dir,'B07-ui-'+role+'-'+width+'.png'),animations:'disabled'});}}
