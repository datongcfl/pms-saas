import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeFixture,hotel,day,check,rp,ok,snap} from '../integration-2b1/helpers.mjs';
import {uri,charge,artifact,refused} from './fixture.mjs';

test('physical upgrade of a live 0017 property: preserve receipts/old business rows, stop in-flight old writer, admit new 0018 charges',{timeout:150000},async t=>{
 const f=await makeFixture(t),db=f.root;await f.upgrade('0017');
 const prev=process.env.PMS_B04_OLD_API_ENTRYPOINT;assert.ok(prev,'build the actual pinned 0017 API (4d8dd249); current code is not a stand-in');
 const old=await f.open(prev),a=await f.client(old,f.S);
 ok(await a.post('business-day/initialize',{businessDay:day}));const h=await hotel(a),room=await h.room(),id=await h.book(room);
 const k=randomUUID(),input={category:'room_payment',method:'cash',cents:150},base=rp(id);
 ok(await a.post(base+'check-in',check(room,{depositWaived:true})));const paid=ok(await a.post(base+'folio',input,k));
 const k2=randomUUID(),fInput={role:'admin',impact:'advisory',summary:'合成检查'},faultPath='rooms/'+room+'/faults',fault=ok(await a.post(faultPath,fInput,k2));
 const dayPreview=ok(await a.get('night-audit/preview'));const original=await snap(db);
 await f.upgrade('0018');
 const upgraded=await snap(db);assert.deepEqual(upgraded.misc_entries,[]);
 for(const table of Object.keys(original))assert.deepEqual(upgraded[table],original[table],'migration modified existing rows in '+table);
 assert.equal((await fetch(old+'/api/saas/v1/ready')).status,503);
 for(const [p,v] of [[faultPath,fInput],[base+'folio',input],['night-audit/run',dayPreview]]){
  const r=await refused(db,()=>a.post(p,v),[503]);assert.equal(r.data.code,'DATABASE_WRITE_VERSION_MISMATCH');
 }
 const now=await f.open(),b=await f.client(now,f.S);
 assert.equal((await fetch(now+'/api/saas/v1/ready')).status,200);
 for(const [key,p,v,receipt,command] of [[k,base+'folio',input,paid,'folio.post'],[k2,faultPath,fInput,fault,'b03.fault_report']]){
  const before=await snap(db);assert.deepEqual(ok(await b.get('operations/'+key,{command})),{status:'completed',result:receipt});
  assert.deepEqual(ok(await b.post(p,v,key)),receipt);assert.deepEqual(await snap(db),before);
 }
 const e=ok(await b.post(uri(id),charge(day,3000)));assert.equal(e.cents,3000);
 const scope=(await db.query("select relrowsecurity,relforcerowsecurity,has_table_privilege('pms_web_runtime',oid,'UPDATE, DELETE') writable from pg_class where oid='pms_app.misc_entries'::regclass")).rows[0];
 assert.deepEqual(scope,{relrowsecurity:true,relforcerowsecurity:true,writable:false});
 await artifact('B04-upgrade.json',{old:'0017',new:'0018',oldSource:'4d8dd249599914ac3c6318b99cee5f2e01afbba1',priorTables:Object.keys(original).length,oldWriteFamilies:['B03 fault','folio','night audit'],oldRowsUnchanged:true,historicalReceiptReplays:2,newManualCents:e.cents,scope});
});
