import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteStoredRates, insertNightlyPrices, editStoredRate } from '../../dist/server/packages/pricing/src/persistence.js';
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const stay = {tenantId:id(1),propertyId:id(2),roomTypeId:id(3),begin:'2027-01-08',end:'2027-01-10'};
const calls = () => {
 const log=[];
 return { log, tx:{async query(sql,args){log.push([sql,args]);return {rows:[]}}} };
};
test('transaction adapter passes half-open original Beijing dates and exact scoped immutable snapshot', async()=>{
 const {tx,log}=calls();
 const original=tx.query;
 tx.query=async(sql,args)=>{
  await original(sql,args);
  return {rows: sql.startsWith('SELECT') ? [
   {date:stay.begin,cents:'12050',rate_id:id(4),revision:1},
   {date:'2027-01-09',cents:'16050',rate_id:id(5),revision:2}
  ] : []};
 };
 const s=await quoteStoredRates(tx,stay);
 assert.equal(s.totalCents,28100);
 assert.deepEqual(log[0][1],[id(1),id(2),id(3),'2027-01-08','2027-01-10']);
 await insertNightlyPrices(tx,id(6),s);
 assert.deepEqual(log[1][1],[id(1),id(2),id(3),id(6),['2027-01-08','2027-01-09'],['12050','16050'],[id(4),id(5)],[1,2]]);
 assert.match(log[1][0],/^INSERT/);
});
test('missing rate refuses before snapshot and stale edit rejects; configured zero is bound as text', async()=>{
 const {tx,log}=calls();
 await assert.rejects(quoteStoredRates(tx,stay),{code:'RATE_NOT_CONFIGURED'});
 await assert.rejects(editStoredRate(tx,stay,stay.begin,0,id(4),2),{code:'RATE_VERSION_CONFLICT'});
 assert.deepEqual(log[1][1],[id(1),id(2),id(3),stay.begin,'0',2]);
 await assert.rejects(editStoredRate(tx,stay,stay.begin,true,id(4),null),{code:'INVALID_PRICING_INPUT'});
 assert.equal(log.length,2);
});
