import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {calendarInventory} from '../../apps/web/src/calendar-inventory.ts';

// Node 24 strips types, while the Vite entry uses extensionless imports.
const model=new URL('../../apps/web/desk/model.ts',import.meta.url).href;
const hook=registerHooks({
 resolve(specifier,context,nextResolve){
   if(context.parentURL===model&&['../src/calendar-inventory','../src/b01-time','../src/c09-math'].includes(specifier)){
     return nextResolve(specifier+'.ts',context);
   }
   return nextResolve(specifier,context);
 }
});
const {project,validate,orderLabel,openOrder,money,stayBalance}=await import(model);
hook.deregister();

const day='2027-04-10',tomorrow='2027-04-11';
const view={selected:{tenant_id:'tenant',property_id:'property',roles:['frontdesk']}};
const board=()=>({
 tenantId:'tenant',propertyId:'property',role:'frontdesk',businessDay:day,begin:day,days:7,version:'1',b01:true,b03:true,
 floors:[{id:'f',display_name:'一层'}],roomTypes:[{id:'t',display_name:'大床'}],
 rooms:[{id:'a',room_no:'A01',floor_id:'f',room_type_id:'t',enabled:true,maintenance_locked:false,status:'available',overduePhysicalHold:false}],
 blocks:[],reservations:[],cleaningOrders:[],faults:[]
});
function booking(b,overrides={},begin=day,end=tomorrow){
 const o={id:'o',assigned_room_id:null,held_room_id:'a',room_type_id:'t',status:'confirmed',kind:'overnight',room_locked:false,
   begin_at:day+'T00:00:00+08:00',end_at:tomorrow+'T00:00:00+08:00',...overrides};
 b.reservations.push(o);
 b.blocks.push({roomId:'a',kind:o.status==='checked_in'?'occupied':'reserved',begin,end,reservationId:o.id});
 return o;
}
const read=b=>project(validate(b,view,b.days));
test('a private hold consumes stock once but never supplies the public room number or order target',()=>{
 const b=board(),o=booking(b);
 const m=read(b);
 assert.equal(m.cards[0].state,'hold');
 assert.equal(m.name(o),'待排房');
 assert.equal(openOrder(o).room,undefined);
 assert.deepEqual(calendarInventory(b).available.slice(0,2),[0,1]);
 o.assigned_room_id='a';
 assert.equal(read(b).name(o),'A01');
 assert.equal(read(b).cards[0].state,'arrive');
 assert.equal(openOrder(o).room,'a');
});
test('hourly spill and buffer-only days use Beijing times and are not new arrivals',()=>{
 const b=board();
 const o=booking(b,{kind:'hourly',begin_at:'2027-04-09T14:00:00Z',end_at:'2027-04-09T15:50:00Z',blocked_until:'2027-04-09T16:20:00Z'},'2027-04-09');
 assert.equal(read(b).arrival.length,0);
 assert.equal(read(b).cards[0].state,'buffer');
 assert.equal(orderLabel(o,day),'待排占位 · 缓冲至 00:20');
 assert.equal(calendarInventory(b).available[0],0);
 o.end_at='2027-04-09T16:10:00Z';
 assert.equal(orderLabel(o,day),'待排占位 · 钟点 00:00–00:10 · 缓冲至 00:20');
 assert.equal(read(b).arrival.length,0);
 booking(b,{id:'later',assigned_room_id:'a',kind:'hourly',begin_at:day+'T11:00:00+08:00',end_at:day+'T12:00:00+08:00',blocked_until:day+'T12:15:00+08:00'});
 assert.equal(read(b).arrival.length,1);
 assert.deepEqual([...read(b).cards[0].states],['hold','arrive']);
});
test('cleaning, a blocking fault and an assigned reservation coexist without inventing an inventory lock',()=>{
 const b=board();
 b.rooms[0].status='dirty';
 b.cleaningOrders.push({id:'c',roomId:'a',roomNo:'A01'});
 b.blocks.push({roomId:'a',kind:'cleaning',begin:day,end:tomorrow});
 b.faults.push({roomId:'a',impact:'advisory'},{roomId:'a',impact:'blocking'});
 assert.equal(calendarInventory(b).available[0],1);
 booking(b,{assigned_room_id:'a'});
 const m=read(b);
 assert.deepEqual([...m.cards[0].states],['fix','dirty','arrive']);
 assert.equal(m.cards[0].fault.impact,'blocking');
 assert.equal(m.cells(b.rooms[0],tomorrow).length,0);
});
test('physical occupancy survives the planned departure day and remains visible beside a blocking fault',()=>{
 const b=board();
 b.rooms[0].status='occupied';
 b.rooms[0].overduePhysicalHold=true;
 b.faults.push({roomId:'a',impact:'blocking'});
 const o=booking(b,{assigned_room_id:'a',status:'checked_in',begin_at:'2027-04-08T00:00:00+08:00',end_at:'2027-04-09T00:00:00+08:00'},'2027-04-08','2027-04-17');
 const m=read(b);
 assert.deepEqual([...m.cards[0].states],['stay','fix']);
 assert.equal(m.depart[0],o);
 assert.equal(orderLabel(o,tomorrow),'未退占用');
 assert.equal(calendarInventory(b).available.at(-1),0);
});
test('unknown room flags, missing cleaning or maintenance blocks, and inconsistent links fail closed',()=>{
 for(const change of [
   b=>delete b.rooms[0].maintenance_locked,b=>b.rooms[0].enabled='false',
   b=>b.rooms[0].status='dirty',b=>b.rooms[0].status='maintenance',
   b=>b.blocks.push({roomId:'a',kind:'maintenance',begin:tomorrow,end:'2027-04-12',reservationId:'x'}),
   b=>b.cleaningOrders.push({roomId:'a'}),b=>b.faults.push({roomId:'unknown',impact:'blocking'}),
   b=>booking(b,{room_locked:true}),b=>booking(b,{assigned_room_id:'other'})
 ]){
   const b=board();change(b);
   assert.throws(()=>read(b));
 }
});
test('housekeeping sees anonymous occupancy only and cannot accept an order-bearing projection',()=>{
 const b=board();
 b.role='housekeeping';
 const cleaner={selected:{...view.selected,roles:['housekeeping']}};
 delete b.reservations;
 b.blocks.push({roomId:'a',kind:'reserved',begin:day,end:tomorrow});
 const m=project(validate(b,cleaner,b.days));
 assert.equal(m.cards[0].state,'hold');
 assert.equal(m.orders.length,0);
 b.blocks[0].reservationId='o';
 assert.throws(()=>validate(b,cleaner,b.days));
});
test('maintenance is half-open and a room in a future maintenance interval stays free today',()=>{
 const b=board();
 b.blocks.push({roomId:'a',kind:'maintenance',begin:tomorrow,end:'2027-04-12'});
 assert.equal(read(b).cards[0].state,'free');
 assert.deepEqual(calendarInventory(b).available.slice(0,3),[1,0,1]);
 b.blocks[0].begin=day;
 b.rooms[0].status='maintenance';
 assert.equal(read(b).cards[0].state,'fix');
 assert.deepEqual(calendarInventory(b).available.slice(0,3),[0,0,1]);
});
test('a buffer overlapping the first Beijing day is only an anonymous hold for housekeeping',()=>{
 const b=board(),cleaner={selected:{...view.selected,roles:['housekeeping']}};
 b.role='housekeeping';
 delete b.reservations;
 b.blocks.push({roomId:'a',kind:'reserved',begin:'2027-04-09',end:tomorrow});
 const m=project(validate(b,cleaner,b.days));
 assert.deepEqual([...m.cards[0].states],['hold']);
 assert.equal(m.cards[0].order,undefined);
 assert.equal(m.arrival.length,0);
 assert.equal(m.cells(b.rooms[0],day).length,1);
 assert.equal(m.cells(b.rooms[0],tomorrow).length,0);
 // A stale, non-overlapping interval must not render as a free room.
 for(const patch of [{end:day},{begin:'2027-04-17',end:'2027-04-18'},{reservationId:''},
   {channel_order_no:'fixture'},{cents:7200},{guestName:'fixture'}]){
   const broken=structuredClone(b);
   Object.assign(broken.blocks[0],patch);
   assert.throws(()=>validate(broken,cleaner,b.days),JSON.stringify(patch));
 }
});
test('a checked-in room remains anonymously occupied through the whole visible range',()=>{
 const b=board(),cleaner={selected:{...view.selected,roles:['housekeeping']}};
 b.role='housekeeping';
 delete b.reservations;
 Object.assign(b.rooms[0],{status:'occupied',overduePhysicalHold:true});
 b.blocks.push({roomId:'a',kind:'occupied',begin:'2027-04-08',end:'2027-04-17'});
 const m=project(validate(b,cleaner,b.days));
 assert.deepEqual([...m.cards[0].states],['stay']);
 assert.equal(m.cells(b.rooms[0],'2027-04-16').length,1);
 assert.equal(m.orders.length,0);
 b.blocks[0].end=tomorrow;
 assert.throws(()=>validate(b,cleaner,b.days));
});

test('desk: quoted cents stay distinct up to the safe-integer boundary',()=>{
  assert.equal(money(9007199254740990),'¥90071992547409.90');
  assert.equal(money(Number.MAX_SAFE_INTEGER),'¥90071992547409.91');
  assert.equal(money(24100),'¥241');
  assert.equal(money(12050),'¥120.50');
  assert.equal(money(null),'—');
});

test('desk: retain only the current stay balance when room and overview reads cross a move or checkout',()=>{
 const order={id:'stay',status:'checked_in',kind:'overnight',assigned_room_id:'A'};
 const row={reservationId:'stay',status:'checked_in',kind:'overnight',roomId:'A',
   plannedBalanceCents:0,postedBalanceCents:12050};
 assert.equal(stayBalance(order,row),row);
 assert.equal(stayBalance(order,undefined),undefined);
 for(const patch of [{roomId:'B'},{reservationId:'other'},{status:'checked_out'},{kind:'hourly'}]){
   assert.equal(stayBalance(order,{...row,...patch}),undefined);
 }
 assert.equal(stayBalance({...order,status:'confirmed'},row),undefined);
});
