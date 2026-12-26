import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {action,purpose,toExpiry,inScope,usable,validPage,grantShape,grantFreshMs,grantRefreshMs,grantFreshUntil,freshAt} from '../../apps/web/src/s02-model.ts';
test('customer must supply a real future Beijing expiry; absent, clock-boundary and normalized invalid days reject',()=>{
 const now=Date.UTC(2032,1,29,2);
 assert.equal(toExpiry('2032-02-29T10:01',now),'2032-02-29T02:01:00.000Z');
 for(const x of ['', '2032-02-29T10:00','2032-02-29T09:59','2032-02-30T10:01','2032-02-29','2032-02-29T24:00'])assert.throws(()=>toExpiry(x,now));
});
test('an old, revoked or unknown-action browser projection is not authorization; same room ID or tenant alone is insufficient',()=>{
 const now=Date.UTC(2032,1,29,2),g={grantId:randomUUID(),tenantId:randomUUID(),propertyId:randomUUID(),operatorId:randomUUID(),displayName:'测试客服',purpose,actions:[action],createdAt:new Date(now-60000).toISOString(),expiresAt:new Date(now+1).toISOString(),status:'active'};
 assert.equal(usable(g,now),true);assert.equal(usable(g,now+1),false);
 for(const status of ['expired','revoked'])assert.equal(usable({...g,status},now),false);
 for(const change of [{purpose:'unknown'},{actions:[]},{actions:[action,'unknown']}])assert.equal(usable({...g,...change},now),false);
 assert.equal(inScope(g,{...g,propertyId:randomUUID()}),false);assert.equal(inScope(g,{...g,tenantId:randomUUID()}),false);
 const ok={items:[g],nextBefore:'90071992547409931'};assert.equal(validPage(ok,grantShape).nextBefore,ok.nextBefore);
 for(const r of [{items:[{...g,expiresAt:'?'}],nextBefore:null},{items:[{...g,actions:['unknown']}],nextBefore:null},{items:[],nextBefore:'?'},{items:Array.from({length:51},()=>g),nextBefore:null}])assert.throws(()=>validPage(r,grantShape));
});

test('diagnostic visibility ends at the earlier of grant expiry or short recheck deadline, even while transport hangs',()=>{
 const requestStart=100000;
 assert.equal(grantRefreshMs,3000);
 assert.equal(grantFreshMs,5000);
 const long={expiresAt:new Date(requestStart+90000).toISOString()};
 const short={expiresAt:new Date(requestStart+4500).toISOString()};
 assert.equal(grantFreshUntil([long,short],requestStart),104500);
 const until=grantFreshUntil([long],requestStart);
 assert.equal(until,105000);
 assert.equal(freshAt(until,104999),true);
 assert.equal(freshAt(until,105000),false);
 // Response arrival at 6 seconds cannot authorize displaying data for another five.
 assert.equal(freshAt(until,106000),false);
 assert.equal(freshAt(grantFreshUntil([long],requestStart+7000),108000),true);
 assert.equal(freshAt(grantFreshUntil([],requestStart),105000),false);
});
