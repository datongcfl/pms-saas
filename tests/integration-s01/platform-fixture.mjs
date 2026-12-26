import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {repo} from '../helpers/process.mjs';
export const prefix='/api/saas/v1';
export const platformName='s01-fixture-platform';
export const platformPass='synthetic-s01-platform-password';
export const clerkPass='synthetic-2a-employee';

// Execute the documented operator CLI as an isolated login inheriting *only*
// the production provisioner group, never as the DB owner/application runtime.
export async function withOperator(db,run){
  const local=new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.equal(local.hostname,'127.0.0.1');assert.equal(local.search+local.hash,'');
  const name=(await db.query('select current_database() as name')).rows[0].name;
  assert.match(name,/^pms_2a_[0-9]+_[0-9]+$/);
  const user='s01_op_'+randomUUID().replaceAll('-','');
  const pass='synthetic_s01_'+randomUUID().replaceAll('-','');
  await db.query("CREATE ROLE "+user+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '"+pass+"'");
  try {
    await db.query('GRANT pms_identity_operator TO '+user);
    local.username=user;local.password=pass;local.pathname='/'+name;
    async function operator(action,body){
      const handle=spawn(process.execPath,[join(repo,'dist/server/packages/identity/src/operator.js'),action],{
        cwd:repo,env:{...process.env,DATABASE_URL:'',PMS_IDENTITY_OPERATOR_URL:local.href},stdio:['pipe','pipe','pipe']});
      let stdout='',stderr='';
      handle.stdout.setEncoding('utf8').on('data',s=>{stdout+=s;});handle.stderr.setEncoding('utf8').on('data',s=>{stderr+=s;});
      const closed=once(handle,'close');
      handle.stdin.end(JSON.stringify(body));const timer=setTimeout(()=>handle.kill('SIGKILL'),20000);
      try {const [code,signal]=await closed;assert.equal(signal,null,'operator CLI unexpectedly killed');return {code,stderr,data:code===0?JSON.parse(stdout):null};}
      finally{clearTimeout(timer);}
    }
    return await run(operator);
  } finally {await db.query('DROP ROLE '+user);}
}
export async function session(origin,name,password) {
  let cookie='';
  async function request(path,body,key,discard=false){
    const r=await fetch(origin+prefix+path,{
      method:body===undefined?'GET':'POST',headers:{cookie,origin,...(body===undefined?{}:{'content-type':'application/json'}),...(key?{'Idempotency-Key':key}:{})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    const next=r.headers.getSetCookie()[0];if(next)cookie=next.split(';',1)[0];
    if(discard){assert.ok([200,201].includes(r.status),'expected committed response headers after server write');await r.body?.cancel();return;}
    return {status:r.status,data:r.status===204?null:await r.json()};
  }
  assert.equal((await request('/auth/login',{account:name,password})).status,204);
  return {get:path=>request(path),post:(path,body,key=randomUUID())=>request(path,body,key),lost:(path,body,key)=>request(path,body,key,true)};
}
export const sub=id=>'/platform/subscriptions/'+id;
export const call=(client,id,body,key)=>client.post(sub(id)+'/commands',body,key);
export const future=(days=30)=>new Date(Date.now()+days*86400000).toISOString();
export async function platformUser(f,operator,first,second){
  const create=await operator('platform-provision',{account:platformName,password:platformPass});assert.equal(create.code,0,create.stderr);
  const [a,b]=await Promise.all([session(first,platformName,platformPass),session(second,platformName,platformPass)]);
  return {a,b,actor:create.data.userId};
}
export function reject(r,status,code) {assert.equal(r.status,status,JSON.stringify(r));if(code)assert.equal(r.data.code,code);}
