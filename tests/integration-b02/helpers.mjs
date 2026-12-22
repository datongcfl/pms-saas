import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
export {seed,DAY,NIGHT2,DEPARTURE,NEXT,ok,artifact,screenshot,browserDesk,matches,eventual,signIn,choose} from './fixture.mjs';
import {ok} from './fixture.mjs';
export const rp=(id,route='')=>'reservations/'+id+'/'+route;
export const reject=(r,status=409,code)=>{assert.equal(r.status,status,JSON.stringify(r));if(code)assert.equal(r.data.code,code);return r;};
export const reservation=async(a,id)=>ok(await a.get('reservations/'+id));
export const account=async(a,id)=>ok(await a.get(rp(id,'account')));
export const rows=async(db,table,id)=>(await db.query('SELECT to_jsonb(x) row FROM pms_app.'+table+' x WHERE reservation_id=$1 ORDER BY to_jsonb(x)::text',[id])).rows.map(x=>x.row);
export async function snapshot(db){const {rows}=await db.query("SELECT tablename FROM pg_tables WHERE schemaname='pms_app' ORDER BY tablename");const result={};for(const {tablename:n}of rows){assert.match(n,/^[a-z_][a-z0-9_]*$/);result[n]=(await db.query('SELECT to_jsonb(x)::text row FROM pms_app.'+n+' x ORDER BY row')).rows.map(x=>x.row);}return result;}
export async function noWrite(db,run,status=409,code){const before=await snapshot(db),r=await run();reject(r,status,code);assert.deepEqual(await snapshot(db),before,'refused command changed a pms_app row');return r;}
export async function preview(a,id,action,extra={}){return ok(await a.post(rp(id,'change-preview'),{action,...extra}));}
export function changes(q,extra={}){return {action:q.action,quoteVersion:q.quoteVersion,expectedTotalCents:q.expectedTotalCents,...extra};}
export async function commit(a,id,action,input={},key=randomUUID()){const q=await preview(a,id,action,input);return {q,result:ok(await a.post(rp(id,action==='no_show'?'no-show':action),changes(q,input),key)),key};}
export async function checkIn(a,id,roomId,extra={}){const r=await reservation(a,id),v=await account(a,id);return ok(await a.post(rp(id,'check-in'),{roomId,revision:r.revision,quotedCents:v.plannedCents,depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null,...extra}));}
export async function audit(a){return ok(await a.post('night-audit/run',ok(await a.get('night-audit/preview'))));}
export async function type(s,code,cents,dates=['2027-04-10','2027-04-11','2027-04-12','2027-04-13','2027-04-14']){const id=ok(await s.admin.catalog('room_type.create',{code,displayName:'合成'+code})).id;for(const date of dates)ok(await s.admin.post('daily-rates',{roomTypeId:id,date,cents,revision:null}));return id;}
export async function stopWorker(f){const result=await f.worker.stop();assert.equal(result.code,0,'worker must stop naturally before all-table snapshot checks');assert.equal(result.signal,null,'worker must drain naturally, not be terminated by a signal');}
export async function injected(db,key,run){await db.query(`CREATE FUNCTION pms_app.b02_test_final_fault() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.operation_id='${key}'::uuid THEN RAISE EXCEPTION 'synthetic B02 final audit failure'; END IF; RETURN NEW; END$$; CREATE TRIGGER b02_test_final_fault BEFORE INSERT ON pms_app.audit_events FOR EACH ROW EXECUTE FUNCTION pms_app.b02_test_final_fault()`);try{const before=await snapshot(db),r=await run();assert.ok(r.status>=500,JSON.stringify(r));assert.deepEqual(await snapshot(db),before,'injected final failure must roll back every pms_app row');return r;}finally{await db.query('DROP TRIGGER b02_test_final_fault ON pms_app.audit_events; DROP FUNCTION pms_app.b02_test_final_fault()');}}
