import assert from 'node:assert/strict';
import test from 'node:test';
import { centsText, yuanToCents, yuan, splitCents, groupCheckoutOversize } from '../../apps/web/src/c09-math.ts';

test('front-desk input parses yuan directly to integer cents without floating rounding',()=>{
  assert.equal(yuanToCents('0'),0);
  assert.equal(yuanToCents('120.50'),12050);
  assert.equal(yuanToCents(' 0.29 '),29);
  assert.equal(yuanToCents('90071992547409.91'),Number.MAX_SAFE_INTEGER);
  for (const bad of ['','0.001','1e2','10,00','-1','90071992547409.92','Infinity','NaN']) assert.equal(yuanToCents(bad),null);
  assert.equal(yuan(0),'¥0.00');
  assert.equal(yuan(-1),'−¥0.01');
  assert.equal(yuan(null),'未确认');
});
test('money controls round-trip canonical yuan text without rounding high safe-integer cents',()=>{
  assert.equal(centsText(0),'0');
  assert.equal(centsText(1),'0.01');
  assert.equal(centsText(10),'0.1');
  assert.equal(centsText(100),'1');
  assert.equal(centsText(9007199254740963),'90071992547409.63');
  assert.equal(centsText(Number.MAX_SAFE_INTEGER),'90071992547409.91');
  for (let n=Number.MAX_SAFE_INTEGER-100; n<=Number.MAX_SAFE_INTEGER; n++) {
    assert.equal(yuanToCents(centsText(n)),n);
  }
  for (const bad of [-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) {
    assert.equal(centsText(bad),'');
    assert.equal(yuanToCents(centsText(bad)),null);
  }
});
test('linked amount uses largest remainder, stable reservation ID tie, and explicit equal only',()=>{
  const rooms=[{reservationId:'b',dueCents:3},{reservationId:'a',dueCents:3},{reservationId:'c',dueCents:0}];
  assert.deepEqual(splitCents(7,rooms),{a:4,b:3,c:0});
  assert.deepEqual(splitCents(7,[...rooms].reverse()),{a:4,b:3,c:0});
  assert.deepEqual(splitCents(5,[{reservationId:'a',dueCents:1},{reservationId:'b',dueCents:2},{reservationId:'c',dueCents:4}]),{a:1,b:1,c:3});
  const zeros=rooms.map(r=>({...r,dueCents:0}));
  assert.equal(splitCents(1,zeros),null);
  assert.deepEqual(splitCents(1,zeros,true),{a:1,b:0,c:0});
  const high=Number.MAX_SAFE_INTEGER;
  assert.deepEqual(splitCents(high,[{reservationId:'a',dueCents:high},{reservationId:'b',dueCents:high}]),
    {a:4503599627370496,b:4503599627370495});
});
test('combined checkout size considers command projection, not just room count or raw body length',()=>{
  const uuid=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
  const rooms=Array.from({length:30},(_,i)=>uuid(i));
  const body={reservationIds:rooms,quoteVersion:'a'.repeat(64),refunds:[],earlyCheckoutFees:[]};
  const id=uuid(32);
  assert.equal(groupCheckoutOversize(id,body,2),false,'30 rooms with no refund can fit');
  const withRefunds=n=>({...body,reservationIds:rooms.slice(0,7),refunds:Array.from({length:n},(_,i)=>({
    category:'stay_deposit',reservationId:rooms[i%7],originalId:uuid(33+i),cents:100,method:'alipay',
  }))});
  assert.equal(groupCheckoutOversize(id,withRefunds(18),2),false);
  assert.equal(groupCheckoutOversize(id,withRefunds(28),2),true,'seven rooms can exceed command limit');
  assert.equal(groupCheckoutOversize(id,{...body,reservationIds:[...rooms,uuid(31)]},2),true,'actual member count limit');
});
