import assert from 'node:assert/strict';
import test from 'node:test';
import {calendarInventory} from '../../apps/web/src/calendar-inventory.ts';
const day='2027-04-10';
const room=(id,extra={})=>({id,room_type_id:'t',status:'available',enabled:true,maintenance_locked:false,overduePhysicalHold:false,...extra});
const block=(roomId,kind,begin=day,end='2027-04-11',extra={})=>({roomId,kind,begin,end,...extra});
const board=()=>({businessDay:day,begin:day,days:2,roomTypes:[{id:'t'},{id:'empty'}],rooms:[room('a'),room('b',{status:'dirty'}),room('c',{maintenance_locked:true}),room('d',{enabled:false})],reservations:[{id:'r',room_type_id:'t',held_room_id:'a',assigned_room_id:null,status:'confirmed',kind:'overnight',begin_at:day+'T00:00:00+08:00',end_at:'2027-04-11T00:00:00+08:00'}],blocks:[block('a','reserved',day,'2027-04-11',{reservationId:'r'}),block('b','cleaning'),block('b','maintenance','2027-04-11','2027-04-12')]});
test('daily stock counts private holds once, static and half-open date locks, known zero-capacity type; dirty is not a reservation lock',()=>{
 const s=calendarInventory(board());
 assert.deepEqual(s.available,[1,1]);assert.deepEqual(s.byType.get('t'),{available:[1,1],pending:[1,0]});assert.deepEqual(s.byType.get('empty'),{available:[0,0],pending:[0,0]});
});
test('missing source, conflicting hold, repeated rows or malformed assignment do not turn unknown into zero',()=>{
 for(const change of [b=>{delete b.reservations;}, b=>{b.blocks.shift();}, b=>{delete b.reservations[0].assigned_room_id;}, b=>{b.blocks[0].roomId='b';}, b=>b.rooms.push(b.rooms[0]),b=>{b.rooms[0].status='occupied';},b=>{b.rooms[0].overduePhysicalHold=true;}]){
   const b=board();change(b);assert.throws(()=>calendarInventory(b),/INVALID_CALENDAR_INVENTORY/);
 }
});
test('an actual in-house hold is not pending; overlapping blocks never double count; released holds leave no deductions',()=>{
 const b=board();b.rooms[0].status='occupied';b.rooms[0].overduePhysicalHold=true;
 b.reservations[0].status='checked_in';b.reservations[0].begin_at='2027-04-09T00:00:00+08:00';b.reservations[0].end_at=day+'T00:00:00+08:00';b.reservations[0].assigned_room_id='a';b.blocks[0]=block('a','occupied','2027-04-09','2027-04-12',{reservationId:'r'});
 b.blocks.push(block('b','maintenance'),block('b','maintenance'));
 assert.deepEqual(calendarInventory(b).byType.get('t'),{available:[0,0],pending:[0,0]});
 b.rooms[0].status='available';b.rooms[0].overduePhysicalHold=false;b.blocks.shift();b.reservations=[];
 assert.deepEqual(calendarInventory(b).available,[1,1]);
});

test('a checked-in hold must extend through the whole requested calendar; stale/shifted ranges are rejected',()=>{
 const b=board();b.days=7;b.rooms[0].status='occupied';b.rooms[0].overduePhysicalHold=true;
 Object.assign(b.reservations[0],{status:'checked_in',assigned_room_id:'a',begin_at:'2027-04-09T00:00:00+08:00',end_at:day+'T00:00:00+08:00'});
 b.blocks[0]=block('a','occupied','2027-04-09','2027-04-17',{reservationId:'r'});
 assert.deepEqual(calendarInventory(b).byType.get('t').available,[1,0,1,1,1,1,1]);
 for(const change of [x=>x.blocks[0].end='2027-04-11',x=>x.blocks[0].end='2027-04-18',x=>x.blocks[0].begin=day,x=>x.begin='2027-04-09',x=>x.businessDay='2027-04-11',x=>x.rooms[0].overduePhysicalHold=false]){
   const wrong=structuredClone(b);change(wrong);assert.throws(()=>calendarInventory(wrong),/INVALID_CALENDAR_INVENTORY/);
 }
});
test('reserved blocks must exactly match frozen reservation bounds including overnight and hourly cleaning buffer',()=>{
 const overnight=board();
 for(const change of [x=>x.blocks[0].end='2027-04-12',x=>x.blocks[0].begin='2027-04-09',x=>delete x.reservations[0].end_at]){
   const wrong=structuredClone(overnight);change(wrong);assert.throws(()=>calendarInventory(wrong),/INVALID_CALENDAR_INVENTORY/);
 }
 const hourly=board();hourly.b01=true;
 Object.assign(hourly.reservations[0],{kind:'hourly',begin_at:'2027-04-10T14:00:00.000Z',end_at:'2027-04-10T15:50:00.000Z',blocked_until:'2027-04-10T16:20:00.000Z'});
 hourly.blocks[0].end='2027-04-12';
 assert.deepEqual(calendarInventory(hourly).byType.get('t'),{available:[1,0],pending:[1,1]});
 for(const change of [x=>x.blocks[0].end='2027-04-11',x=>delete x.reservations[0].blocked_until,x=>x.reservations[0].blocked_until='2027-04-10T15:00:00.000Z']){
   const wrong=structuredClone(hourly);change(wrong);assert.throws(()=>calendarInventory(wrong),/INVALID_CALENDAR_INVENTORY/);
 }
});
