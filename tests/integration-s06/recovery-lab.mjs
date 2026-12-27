import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import pg from 'pg';
import {migrations,nodeProcess} from '../helpers/process.mjs';
const exec=promisify(execFile);

// All destructive cleanup addresses only databases CREATED by this call. Never
// accept a target name, archive path, shell command, or connection option from input.
export async function lab(f){
 const url=new URL(process.env.PMS_C02_TEST_ADMIN_URL);
 assert.equal(url.hostname,'127.0.0.1');assert.match(url.protocol,/^postgres(ql)?:$/);
 assert.equal(url.search+url.hash,'');assert.match(url.pathname,/^\/pms_c0[1234]_[a-z0-9_]+$/);
 const db=(await f.root.query('SELECT current_database() AS name')).rows[0].name;
 assert.match(db,/^pms_2a_[0-9]+_[0-9]+$/);
 assert.equal((await f.root.query('SHOW server_version_num')).rows[0].server_version_num.slice(0,2),'17');
 const owner='test_2a_owner_'+db.slice(7);
 assert.equal((await f.root.query('SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1',[db])).rows[0].owner,owner);
 const directory=await mkdtemp(join(tmpdir(),'pms-s06-lab-'));await chmod(directory,0o700);
 const urlFor=(name,role,password)=>{const u=new URL(url);u.pathname='/'+name;if(role){u.username=role;u.password=password;}return u;};
 async function target(inert=false){
  const name=(inert?'pms_s05_restore_':'pms_s06_rollback_')+randomUUID().replaceAll('-','');
  await f.root.query('CREATE DATABASE '+name+' OWNER '+owner+' TEMPLATE template0');
  const client=new pg.Client({connectionString:urlFor(name).href});let connected=false;
  const close=async()=>{try{if(connected)await client.end();}finally{await f.root.query('DROP DATABASE '+name);}};
  try{
   await f.root.query('REVOKE CONNECT ON DATABASE '+name+' FROM PUBLIC');
   const operationalRoles=['web','auth','worker'].map(k=>'test_2a_'+k+'_'+db.slice(7));
   const permitted=await f.root.query("SELECT has_database_privilege(r,$1,'CONNECT') AS allowed FROM unnest($2::text[]) r",[name,operationalRoles]);
   assert.deepEqual(permitted.rows.map(v=>v.allowed),[false,false,false],'restore target must not admit running service roles');
   await client.connect();connected=true;
   if(inert){const r=await nodeProcess(migrations,{cwd:process.cwd(),args:['up','0030'],env:{DATABASE_URL:urlFor(name,owner,'synthetic_2a').href}}).exited;assert.equal(r.code,0,'isolated migration failed');}
  }catch(e){await close();throw e;}
  return {client,name,close};
 }
 // No DSN, role secret or dump contents in argv, output, diagnostic or TAP.
 function nativeEnv(){
  const env={};for(const k of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','LD_LIBRARY_PATH','LANG'])if(process.env[k])env[k]=process.env[k];
  Object.assign(env,{PGHOST:'127.0.0.1',PGPORT:url.port||'5432',PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password),PGCONNECT_TIMEOUT:'5'});
  return env;
 }
 // psql's documented password change encrypts the password client-side; do
 // not send ALTER ROLE ... PASSWORD <plaintext> to the server's statement log.
 async function rotateWorker(role,pass){
  assert.equal(role,'test_2a_worker_'+db.slice(7));assert.match(pass,/^[a-f0-9]{64}$/);
  // PG17 src/common/sprompt.c prefers CONIN$ even when stdin is piped.
  // Its Windows MSYS compatibility branch explicitly selects stdin/stderr.
  // Scope that input mode to this one disposable psql; authentication is unchanged.
  const env=nativeEnv();if(process.platform==='win32')env.OSTYPE='msys';
  const task=exec('psql',['-X','-w','-v','ON_ERROR_STOP=1','-d',db,'-c','\\password '+role],{env,windowsHide:true,timeout:10000,maxBuffer:8192});
  task.child.stdin.on('error',()=>{});task.child.stdin.end(pass+'\n'+pass+'\n');
  try{const r=await task;return !r.stdout.includes(pass)&&!r.stderr.includes(pass);}catch{return false;}
 }
 async function native(command,name,args){
  assert.ok(['pg_dump','pg_restore'].includes(command));assert.ok(name===db||/^pms_s06_rollback_[a-f0-9]{32}$/.test(name));
  const env=nativeEnv();
  try{const v=await exec(command,['--version'],{env});assert.match(v.stdout,/PostgreSQL\) 17\./);await exec(command,['--no-password','--dbname',name,...args],{env,timeout:120000,maxBuffer:512000});return true;}
  catch{return false;} // Caller asserts exact artifact and DB outcomes, never echoes tool error containing DSNs.
 }
 return {db,owner,urlFor,native,rotateWorker,target,dir:directory,archive:join(directory,'synthetic.dump'),dispose:()=>rm(directory,{recursive:true,force:true})};
}
export async function projection(db){
 const tables=(await db.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname LIKE 'pms\\_%' ESCAPE '\\' ORDER BY 1,2")).rows;
 assert.ok(tables.length>50);
 const hash=createHash('sha256');let total=0;
 for(const {schemaname:s,tablename:n} of tables){
  assert.match(s,/^pms_[a-z_]+$/);assert.match(n,/^[a-z][a-z0-9_]+$/);
  const rows=(await db.query('SELECT to_jsonb(x)::text AS row FROM '+s+'.'+n+' x ORDER BY to_jsonb(x)::text COLLATE "C"')).rows;
  hash.update(JSON.stringify([s,n,rows.map(r=>r.row)]));total+=rows.length;
 }
 return {tables:tables.length,rows:total,digest:hash.digest('hex')};
}
