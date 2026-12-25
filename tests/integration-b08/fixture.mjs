import assert from 'node:assert/strict';
import {seed,stopWorker,ok,eventual} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';

export {ok,eventual,stopWorker};
export const PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

export async function full(t,{keepWorker=false}={}){
  const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
    const m=await nodeProcess(migrations,{cwd,args:['up','0023'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(m.code,0,m.stderr);
    assert.equal((await root.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v,'0023');
  }});
  if(!keepWorker)await stopWorker(f);
  return f;
}

export async function upload(client,role,name='B08-synthetic.png',extra={}){
  return ok(await client.post('attachments',{role,originalName:name,mimeType:'image/png',dataBase64:PNG,...extra}));
}

export async function rawGet(client,path){
  return client.page.evaluate(async url=>{
    const r=await fetch(url);
    const buf=new Uint8Array(await r.arrayBuffer());
    return {status:r.status,headers:Object.fromEntries(r.headers),bytes:Array.from(buf)};
  },'/api/saas/v1'+path);
}
export async function rawGetFile(client,attachmentId,ticket,role){
  const q=new URLSearchParams({role,selectionVersion:String(client.selectionVersion)});
  return rawGet(client,client.prefix+'attachments/download/'+encodeURIComponent(ticket)+'?'+q);
}
