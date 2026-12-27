import assert from 'node:assert/strict';
import test from 'node:test';
import {bookingQuote,bookingRooms} from '../../apps/web/desk/booking-quote.ts';

const overnight={kind:'overnight',roomTypeId:'a',begin:'2028-02-28',end:'2028-03-01'};
const nights=[{date:'2028-02-28',cents:0},{date:'2028-02-29',cents:710}];
const quote={...overnight,ready:true,totalCents:710,missingDates:[],nights};
test('overnight quote matches each night, including explicit zero and leap day',()=>{
  assert.equal(bookingQuote(overnight,quote).totalCents,710);
  const zero=nights.map(n=>({...n,cents:0}));
  assert.equal(bookingQuote(overnight,{...quote,nights:zero,totalCents:0}).totalCents,0);
  const missing={...quote,ready:false,totalCents:null,nights:[{...nights[0],cents:null},nights[1]],missingDates:[nights[0].date]};
  assert.deepEqual(bookingQuote(overnight,missing),{ready:false,missingDates:missing.missingDates});
  assert.equal(bookingQuote(overnight,{...missing,ready:true,totalCents:710}),null);
});
test('stale, malformed, negative and incomplete prices never become bookable',()=>{
  for(const patch of [{roomTypeId:'b'},{kind:'hourly'},{begin:'2028-02-27'},{end:'2028-03-02'},
    {ready:undefined},{totalCents:711},{nights:[...nights].reverse()},{nights:[nights[0]]},{nights:null},
    {nights:[{...nights[0],cents:-1},nights[1]],totalCents:709},{nights:[null,null]}]){
    assert.equal(bookingQuote(overnight,{...quote,...patch}),null);
  }
});
test('hourly quotes use Beijing input with separate cleaning and grace periods',()=>{
  const input={kind:'hourly',roomTypeId:'a',begin:'2027-01-01T23:30'};
  const rule={roomTypeId:'a',revision:2,baseMinutes:60,bufferMinutes:20,graceMinutes:10,cents:0};
  const q={...input,rule,ready:true,totalCents:0,begin:'2027-01-01T15:30:00.000Z',end:'2027-01-01T16:30:00.000Z',
    blockedUntil:'2027-01-01T16:50:00.000Z',overstayAt:'2027-01-01T16:40:00.000Z'};
  assert.equal(bookingQuote(input,q).revision,2);
  for(const patch of [{begin:q.end},{end:'bad'},{blockedUntil:q.overstayAt},{overstayAt:q.end},{totalCents:50},
    {rule:null},{rule:{...rule,revision:0}},{rule:{...rule,roomTypeId:'b'}}]){
    assert.equal(bookingQuote(input,{...q,...patch}),null);
  }
});
test('availability is distinct from sold out and cannot mix room types',()=>{
  const room={id:'r',room_no:'101'};
  const board=[{...room,room_type_id:'a',enabled:true,maintenance_locked:false}];
  const result={available:1,rooms:[room]};
  assert.deepEqual(bookingRooms('a',board,result),[room]);
  assert.deepEqual(bookingRooms('a',board,{available:0,rooms:[]}),[]);
  assert.equal(bookingRooms('b',board,result),null);
  assert.equal(bookingRooms('a',[{...board[0],maintenance_locked:true}],result),null);
  for(const bad of [null,{available:0,rooms:[room]},{available:2,rooms:[room,room]},{available:1,rooms:[null]},
    {available:1,rooms:[{...room,room_no:'102'}]}])assert.equal(bookingRooms('a',board,bad),null);
});
