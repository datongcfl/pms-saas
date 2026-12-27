import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import pg from 'pg';
import {makeFixture} from '../integration-2b1/helpers.mjs';
import {hashPassword} from '../../dist/server/packages/identity/src/secrets.js';
import {clerkPass} from '../integration-s01/platform-fixture.mjs';
import {gracefulWorker} from '../integration-b02/worker-process.mjs';
import {worker,sandbox} from '../helpers/process.mjs';
import {lab} from './recovery-lab.mjs';

export const role={role:'admin'},path='store-maintenance';
export function ok(r){assert.ok([200,201].includes(r.status),'HTTP '+r.status+'/'+(r.data?.code??'none'));return r.data;}
export function reject(r,status,code){assert.equal(r.status,status,'unexpected HTTP status: '+r.data?.code);if(code)assert.equal(r.data?.code,code);return r;}
export const status=(a,r='admin')=>a.get(path,{role:r}).then(ok);
export const request=(enabled,expectedVersion)=>({...role,enabled,expectedVersion,confirmed:true});
export const change=(a,body,key=randomUUID())=>a.post(path,body,key);
export const cash=(a,r,cents,key,extra={})=>a.post('reservations/'+r+'/folio',{...role,category:'room_payment',cents,method:'cash',...extra},key);
export const receipt=(a,id,role='admin')=>a.get('operations/'+id,{role,command:'folio.post'}).then(ok);

export async function fixture(t,version='0031'){
 const f=await makeFixture(t,{transport:'http'});await f.upgrade(version);
 const callers=[];
 for(const [index,s] of [f.S,f.T,f.U].entries()){
  // Distinct named users and no cross-property membership; never rely on
  // the common seeded linked-fixture multi-property employee for business checks.
  const account='s06-maint-admin-'+index,id=randomUUID();
  await employee(f,s,account,id,'admin');
  callers.push({scope:s,account,id});
 }
 for(const r of ['manager','frontdesk','housekeeping'])await employee(f,f.S,'s06-maint-'+r,randomUUID(),r);
 const lx=await lab(f);
 return {...f,callers,lx,disposeLab:lx.dispose};
}
async function employee(f,s,account,id,r){
 await f.root.query('INSERT INTO pms_app.users(id,account_name) VALUES($1,$2)',[id,account]);
 await f.root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES($1,$2)',[id,await hashPassword(clerkPass)]);
 await f.root.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES($1,$2)',[s.tenantId,id]);
 await f.root.query('INSERT INTO pms_app.property_roles VALUES($1,$2,$3,$4)',[s.tenantId,s.propertyId,id,r]);
 await f.root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES($1,$2,$3)',[s.tenantId,s.propertyId,id]);
}
export async function actor(f,origin,index){const s=f.callers[index];return f.client(origin,s.scope,s.account);}
export async function workerFor(t,f,entry=worker){
 const cwd=await sandbox(t),db=f.lx.db,user='test_2a_worker_'+db.slice(7);
 assert.match(user,/^test_2a_worker_[0-9]+_[0-9]+$/);
 const process=gracefulWorker(entry,{cwd,env:{DATABASE_URL:f.lx.urlFor(db,user,'synthetic_2a').href,PMS_WORKER_PROPERTY_SCOPES:f.callers.map(x=>x.scope.tenantId+'/'+x.scope.propertyId).join(',')}});
 try{await process.waitFor('PMS_WORKER_READY');}catch(e){await process.stop().catch(()=>{});throw e;}
 return process;
}
export async function until(read,label,ms=15000){
 const deadline=Date.now()+ms;do{const value=await read();if(value)return value;await pause(30);}while(Date.now()<deadline);
 assert.fail(label);
}
export async function allScopeRows(db,s){
 const tables=(await db.query("SELECT table_name FROM information_schema.columns WHERE table_schema='pms_app' AND column_name='property_id' ORDER BY table_name")).rows.map(r=>r.table_name);
 const scoped={};for(const name of tables){
  assert.match(name,/^[a-z][a-z0-9_]*$/);
  const rows=(await db.query('SELECT to_jsonb(x)::text AS row FROM pms_app.'+name+' x WHERE property_id=$1 ORDER BY to_jsonb(x)::text COLLATE "C"',[s.propertyId])).rows;
  scoped[name]=rows.map(x=>x.row);
 }
 return scoped;
}
export async function blockFinalAudit(f,key,run){
 // Only a synthetic test app's operation is delayed in its last audit insert.
 // The source business transaction holds all genuine locks and commits legally.
 assert.match(key,/^[a-f0-9-]{36}$/);
 const gate=new pg.Client({connectionString:f.lx.urlFor(f.lx.db).href});await gate.connect();
 const lockName='s06-maint-audit-'+key;
 try{
  await f.root.query('CREATE FUNCTION pms_app.s06_test_hold_final_audit() RETURNS trigger AS $$BEGIN IF NEW.operation_id=\''+key+'\'::uuid THEN PERFORM pg_advisory_xact_lock(hashtextextended(\''+lockName+'\',0)); END IF; RETURN NEW; END$$ LANGUAGE plpgsql; CREATE TRIGGER s06_test_hold_final_audit BEFORE INSERT ON pms_app.audit_events FOR EACH ROW EXECUTE FUNCTION pms_app.s06_test_hold_final_audit()');
  await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[lockName]);
  const pid=(await gate.query('select pg_backend_pid() pid')).rows[0].pid;
  await run(async()=>{await until(async()=>Number((await f.root.query('SELECT count(*) AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rows[0].n)>0,'real write did not reach final audit lock',1000);},async()=>gate.query('COMMIT'));
 }finally{await gate.query('ROLLBACK');await gate.end();await f.root.query('DROP TRIGGER IF EXISTS s06_test_hold_final_audit ON pms_app.audit_events; DROP FUNCTION IF EXISTS pms_app.s06_test_hold_final_audit()');}
}
