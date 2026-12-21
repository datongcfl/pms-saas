import assert from 'node:assert/strict';
import {makeFixture} from '../integration-2a/fixture.mjs';
export {makeFixture};
export const day='2027-04-10', next='2027-04-11', last='2027-04-12';
export function ok(r){assert.ok([200,201].includes(r.status),JSON.stringify(r));return r.data;}
export async function snap(db){
 const {rows}=await db.query("SELECT tablename FROM pg_tables WHERE schemaname='pms_app' ORDER BY tablename");
 const contents={};
 for(const {tablename:n} of rows){assert.match(n,/^[a-z_][a-z0-9_]*$/);
 contents[n]=(await db.query('SELECT to_jsonb(x)::text body FROM pms_app.'+n+' x ORDER BY body')).rows.map(x=>x.body);}
 return contents;
}
export async function rejects(db,fn,statuses,code){
 const before=await snap(db),r=await fn();assert.ok(statuses.includes(r.status),JSON.stringify(r));
 if(code)assert.equal(r.data.code,code,JSON.stringify(r));assert.deepEqual(await snap(db),before);return r;
}
export async function setup(t){
 const f=await makeFixture(t);await f.upgrade('0013');const o=await f.open(),o2=await f.open();
 const [a,b,desk,two,three]=await Promise.all([f.client(o,f.S),f.client(o2,f.S),f.client(o2,f.S,'linked-clerk'),f.client(o2,f.T),f.client(o2,f.U)]);
 ok(await a.post('business-day/initialize',{businessDay:day}));
 t.diagnostic('PostgreSQL '+(await f.root.query('SHOW server_version')).rows[0].server_version+'; Chromium '+f.browserVersion+'; two API processes');
 return {...f,a,b,desk,two,three};
}
export async function hotel(a){
 const floor=ok(await a.catalog('floor.create',{code:'F1',displayName:'Synthetic 1'})).id;
 const type=ok(await a.catalog('room_type.create',{code:'T1',displayName:'Synthetic room'})).id;
 for(const d of [day,next,last])ok(await a.post('daily-rates',{roomTypeId:type,date:d,cents:12050,revision:null}));
 let n=0;
 const room=async()=>ok(await a.catalog('room.create',{roomNo:String(++n+100),floorId:floor,roomTypeId:type})).id;
 const book=async(roomId,begin=day,end=last)=>ok(await a.post('reservations',{kind:'overnight',begin,end,channel:'FIXTURE',roomId,roomTypeId:type})).id;
 return {floor,type,room,book};
}
export const check=(roomId,extra={})=>({roomId,revision:1,quotedCents:24100,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null,...extra});
export const rp=id=>'reservations/'+id+'/';
export const folio=async(a,id)=>ok(await a.get(rp(id)+'folio')).entries;
export const quote=async(a,id)=>ok(await a.get(rp(id)+'checkout-preview')).quoteVersion;
export async function audit(a){return ok(await a.post('night-audit/run',ok(await a.get('night-audit/preview'))));}
