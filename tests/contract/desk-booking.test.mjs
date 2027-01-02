import assert from 'node:assert/strict';
import test from 'node:test';
import {bookingQuote,bookingRooms} from '../../apps/web/desk/booking-quote.ts';

import {bookingQuoteVersion} from '../../packages/contracts/src/booking-quote.ts';

const scope={tenantId:'hotel',propertyId:'one',actorId:'clerk',role:'frontdesk',selectionVersion:2};
const overnight={...scope,kind:'overnight',roomTypeId:'a',begin:'2028-02-28',end:'2028-03-01'};
const nights=[{date:'2028-02-28',cents:0},{date:'2028-02-29',cents:710}].map((n,i)=>({...n,
  rateId:'11111111-1111-1111-1111-11111111111'+i,revision:3,source:'public_calendar'}));
const priced={...overnight,blockedUntil:'2028-02-29T16:00:00.000Z',ready:true,totalCents:710,missingDates:[],nights};
const quote={...priced,quoteVersion:await bookingQuoteVersion(priced)};
test('overnight quote matches each night, including explicit zero and leap day',async()=>{
  assert.equal(await bookingQuoteVersion(bookingQuote(overnight,quote)),quote.quoteVersion);
  assert.equal(bookingQuote(overnight,quote).totalCents,710);
  const zero=nights.map(n=>({...n,cents:0}));
  const zeroQuote={...priced,nights:zero,totalCents:0};
  assert.equal(bookingQuote(overnight,{...zeroQuote,quoteVersion:await bookingQuoteVersion(zeroQuote)}).totalCents,0);
  const missing={...quote,ready:false,quoteVersion:null,totalCents:null,
    nights:[{...nights[0],cents:null,source:null,rateId:null,revision:null},nights[1]],missingDates:[nights[0].date]};
  assert.deepEqual(bookingQuote(overnight,missing),{ready:false,missingDates:missing.missingDates});
  assert.equal(bookingQuote(overnight,{...missing,ready:true,totalCents:710}),null);
});
test('stale, malformed, negative and incomplete prices never become bookable',()=>{
  for(const patch of [{roomTypeId:'b'},{kind:'hourly'},{begin:'2028-02-27'},{end:'2028-03-02'},
    {tenantId:'wrong'},{propertyId:'two'},{actorId:'other'},{role:'housekeeping'},{selectionVersion:1},
    {quoteVersion:undefined},{quoteVersion:null},{quoteVersion:'bad'},{blockedUntil:undefined},
    {ready:undefined},{totalCents:711},{nights:[...nights].reverse()},{nights:[nights[0]]},{nights:null},
    {nights:[{...nights[0],cents:-1},nights[1]],totalCents:709},{nights:[null,null]}]){
    assert.equal(bookingQuote(overnight,{...quote,...patch}),null);
  }
});
test('same-total swaps and source-only changes cannot reuse the displayed booking version',async()=>{
  const swap=nights.map((n,i)=>({...n,cents:nights[1-i].cents}));
  const changed=patch=>[{...nights[0],...patch},nights[1]];
  for(const patch of [{nights:swap},{nights:changed({revision:4})},
    {nights:changed({rateId:'00000000-0000-0000-0000-000000000001'})}]){
    const displayed=bookingQuote(overnight,{...quote,...patch});
    assert.equal(displayed.totalCents,quote.totalCents);
    assert.notEqual(await bookingQuoteVersion(displayed),quote.quoteVersion);
  }
  for(const patch of [{tenantId:'other'},{propertyId:'two'},{actorId:'other'},{role:'admin'},{selectionVersion:3},
    {roomTypeId:'b'},{begin:'2028-02-27'},{end:'2028-03-02'},{nights:changed({source:'other'})}])
    assert.notEqual(await bookingQuoteVersion({...priced,...patch}),quote.quoteVersion);
  for(const patch of [{rateId:null},{rateId:'abc'},{source:undefined},{source:'manual'},
    {revision:0},{revision:1.5},{revision:'1'},{revision:undefined}])
    assert.equal(bookingQuote(overnight,{...quote,nights:changed(patch)}),null);
});

test('hourly quotes use Beijing input with separate cleaning and grace periods',async()=>{
  const input={...scope,kind:'hourly',roomTypeId:'a',begin:'2027-01-01T23:30'};
  const rule={roomTypeId:'a',revision:2,baseMinutes:60,bufferMinutes:20,graceMinutes:10,cents:0};
  const q={...input,rule,ready:true,totalCents:0,begin:'2027-01-01T15:30:00.000Z',end:'2027-01-01T16:30:00.000Z',
    blockedUntil:'2027-01-01T16:50:00.000Z',overstayAt:'2027-01-01T16:40:00.000Z'};
  q.quoteVersion=await bookingQuoteVersion(q);
  assert.equal(bookingQuote(input,q).revision,2);
  const checked=bookingQuote(input,q);
  assert.equal(await bookingQuoteVersion(checked),q.quoteVersion);
  const free={...q,ruleRevision:rule.revision,available:0,rooms:[]};
  assert.deepEqual(bookingRooms(checked,[],free),[]);
  for(const patch of [{ruleRevision:1},{overstayAt:q.blockedUntil},{blockedUntil:q.end},{begin:input.begin},{end:'2027-01-02T00:30'}])
    assert.equal(bookingRooms(checked,[],{...free,...patch}),null);
  assert.notEqual(await bookingQuoteVersion({...checked,rule:{...rule,revision:3}}),q.quoteVersion);
  for(const patch of [{begin:q.end},{end:'bad'},{blockedUntil:q.overstayAt},{overstayAt:q.end},{totalCents:50},
    {rule:null},{rule:{...rule,revision:0}},{rule:{...rule,roomTypeId:'b'}}]){
    assert.equal(bookingQuote(input,{...q,...patch}),null);
  }
});
test('availability is distinct from sold out and cannot mix room types',()=>{
  const room={id:'r',room_no:'101'};
  const board=[{...room,room_type_id:'a',enabled:true,maintenance_locked:false}];
  const context={...overnight,blockedUntil:quote.blockedUntil,quoteVersion:quote.quoteVersion};
  const result={...context,available:1,rooms:[room]};
  const checked=bookingQuote(overnight,quote);
  assert.deepEqual(bookingRooms(checked,board,result),[room]);
  assert.deepEqual(bookingRooms(checked,board,{...context,available:0,rooms:[]}),[]);
  assert.equal(bookingRooms({...checked,roomTypeId:'b'},board,{...result,roomTypeId:'b'}),null);
  assert.equal(bookingRooms(checked,[{...board[0],maintenance_locked:true}],result),null);
  assert.equal(bookingRooms(checked,board,null),null);
  for(const bad of [{available:0,rooms:[room]},{available:2,rooms:[room,room]},{available:1,rooms:[null]},
    {available:1,rooms:[{...room,room_no:'102'}]}])assert.equal(bookingRooms(checked,board,{...context,...bad}),null);
  for(const patch of [{tenantId:'another'},{propertyId:'two'},{actorId:'other'},{role:'admin'},{selectionVersion:1},
    {kind:'hourly'},{roomTypeId:'b'},{begin:'2028-02-27'},{end:'2028-03-02'},{blockedUntil:undefined},
    {quoteVersion:undefined},{quoteVersion:'f'.repeat(64)}]){
    assert.equal(bookingRooms(checked,board,{...result,...patch}),null);
    assert.equal(bookingRooms(checked,board,{...result,available:0,rooms:[],...patch}),null);
  }
});
