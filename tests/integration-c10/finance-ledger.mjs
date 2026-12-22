import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const specs = {
  reservations: 'id,tenant_id,property_id,status,assigned_room_id,held_room_id,deposit_waived,room_type_id',
  folio_entries: 'id,tenant_id,property_id,reservation_id,business_day::text,category,method,cents::text,original_id,transfer_id,room_id,room_type_id',
  nightly_postings: 'tenant_id,property_id,reservation_id,stay_date::text,room_id,room_type_id,cents::text',
  reservation_nightly_prices: 'tenant_id,property_id,reservation_id,stay_date::text,cents::text,source',
  early_checkout_fees: 'tenant_id,property_id,reservation_id,business_day::text,cents::text',
  stay_settlements: 'tenant_id,property_id,reservation_id,business_day::text,deposit_applied_cents::text',
  day_audits: 'tenant_id,property_id,business_day::text,posted_cents::text,posted_count,accounting_snapshot',
  linked_groups: 'id,tenant_id,property_id,payer_reservation_id',
  linked_group_members: 'tenant_id,property_id,group_id,reservation_id',
  linked_transactions: 'id,tenant_id,property_id,group_id,business_day::text,category,method,cents::text,original_transaction_id',
  linked_allocations: 'tenant_id,property_id,transaction_id,reservation_id,entry_id,cents::text',
  cleaning_orders: 'tenant_id,property_id,reservation_id,room_id,completed_at',
};
export async function ledgerSnapshot(db) {
  const tables = {};
  for (const [table,columns] of Object.entries(specs)) {
    tables[table]=(await db.query('SELECT '+columns+' FROM pms_app.'+table+' ORDER BY 1,2,3,4')).rows;
  }
  return tables;
}
const amount = (x, field='cents') => {
  assert.match(String(x[field]), /^-?\d+$/);
  const n=Number(x[field]);assert.ok(Number.isSafeInteger(n));return n;
};
const total = (rows, field='cents') => rows.reduce((a,x)=>{
  const next=a+amount(x,field);assert.ok(Number.isSafeInteger(next));return next;
},0);
const same = (a,b) => a.tenant_id===b.tenant_id && a.property_id===b.property_id;
const forOrder = (x,r) => same(x,r) && x.reservation_id===r.id;
const byDay = (row) => row.business_day ?? row.stay_date;
const withoutBalance = () => ({nightlyReceivable:0,earlyFee:0,receivable:0,roomCollected:0,bookingCollected:0,stayCollected:0,refunds:0,
  roomNet:0,bookingNet:0,stayNet:0,depositApplied:0,externalNet:0});
function rollup(folio,night,fees,settlements){
  const parts=withoutBalance();
  parts.nightlyReceivable=total(night); parts.earlyFee=total(fees);
  parts.receivable=parts.nightlyReceivable+parts.earlyFee;
  const external=folio.filter(e=>e.method!==null);
  const collected=category=>total(external.filter(e=>e.category===category&&amount(e)>0));
  const net=category=>total(folio.filter(e=>e.category===category));
  parts.roomCollected=collected('room_payment');parts.bookingCollected=collected('booking_deposit');parts.stayCollected=collected('stay_deposit');
  parts.roomNet=net('room_payment');parts.bookingNet=net('booking_deposit');parts.stayNet=net('stay_deposit');
  parts.refunds=0-total(external.filter(e=>amount(e)<0));parts.externalNet=total(external);
  assert.equal(parts.externalNet,parts.roomCollected+parts.bookingCollected+parts.stayCollected-parts.refunds);
  parts.depositApplied=total(settlements,'deposit_applied_cents');
  return {...parts,bookingHeld:parts.bookingNet,stayHeld:parts.stayNet-parts.depositApplied,
    balance:parts.receivable-parts.roomNet-parts.depositApplied};
}
export function reconcile(raw, checks) {
  const {reservations,folio_entries:f,nightly_postings:n,early_checkout_fees:e,stay_settlements:s,
    linked_groups:gs,linked_transactions:tx,linked_allocations:a,linked_group_members:members}=raw;
  const orders=reservations.map(r=>{
    const scoped=rows=>rows.filter(x=>forOrder(x,r));
    const summary=rollup(scoped(f),scoped(n),scoped(e),scoped(s));
    assert.ok(summary.bookingHeld>=0&&summary.stayHeld>=0);
    if(r.status==='checked_out')assert.deepEqual([summary.balance,summary.bookingHeld,summary.stayHeld],[0,0,0],r.id);
    assert.equal(scoped(s).length,r.status==='checked_out'?1:0,'one settlement only');
    assert.equal(scoped(raw.cleaning_orders).length,r.status==='checked_out'?1:0,'one cleaning order only');
    return { id:r.id,tenant:r.tenant_id,store:r.property_id,room:r.assigned_room_id,...summary };
  });
  for(const movement of f.filter(x=>x.original_id&&x.transfer_id===null)){
    const original=f.find(x=>same(x,movement)&&x.id===movement.original_id);
    assert.ok(original&&original.reservation_id===movement.reservation_id&&original.method===movement.method);
    assert.ok(amount(original)>0&&amount(movement)<0);
    const refunds=f.filter(x=>same(x,original)&&x.original_id===original.id&&x.transfer_id===null);
    assert.ok(amount(original)+total(refunds)>=0, 'refund cap by original');
  }
  for(const transfer of new Set(f.filter(x=>x.transfer_id).map(x=>x.transfer_id))){
    const pair=f.filter(x=>x.transfer_id===transfer);
    assert.equal(pair.length,2);assert.equal(total(pair),0);
    assert.ok(pair.every(x=>x.method===null&&same(x,pair[0])&&x.reservation_id===pair[0].reservation_id&&x.original_id===pair[0].original_id));
    assert.deepEqual(pair.map(x=>x.category).sort(),['booking_deposit','stay_deposit']);
  }
  for(const x of tx){
    const allocs=a.filter(y=>same(x,y)&&y.transaction_id===x.id);
    assert.ok(allocs.length); assert.equal(total(allocs),amount(x),'group allocation total '+x.id);
    if(x.original_transaction_id){
      const original=tx.find(y=>same(x,y)&&y.id===x.original_transaction_id&&y.group_id===x.group_id&&amount(y)>0);
      assert.ok(original&&original.method===x.method&&original.category===x.category);
    }
    for(const y of allocs){
      const entry=f.find(z=>same(y,z)&&z.id===y.entry_id&&z.reservation_id===y.reservation_id);
      assert.ok(entry&&entry.method===x.method&&entry.category===x.category&&amount(entry)===amount(y));
    }
  }
  const groups=gs.map(g=>{
    const ids=members.filter(m=>same(m,g)&&m.group_id===g.id).map(m=>m.reservation_id);
    assert.ok(ids.includes(g.payer_reservation_id));
    const scoped = rows=>rows.filter(x=>same(x,g)&&ids.includes(x.reservation_id));
    return {id:g.id,store:g.property_id,memberIds:ids,...rollup(scoped(f),scoped(n),scoped(e),scoped(s))};
  });
  // Daily movement plus cumulative closing holds and balances; internal
  // transfers are reflected in liabilities but never counted as external cash.
  const daily=[];
  const audits=raw.day_audits;
  for(const p of new Set(reservations.map(x=>x.property_id))){
    const all=[...f,...n,...e,...s,...audits].filter(x=>x.property_id===p);
    for(const d of [...new Set(all.map(byDay))].sort()){
      const at = list=>list.filter(x=>x.property_id===p&&byDay(x)===d);
      const through=list=>list.filter(x=>x.property_id===p&&byDay(x)<=d);
      const movement=rollup(at(f),at(n),at(e),at(s)), closing=rollup(through(f),through(n),through(e),through(s));
      daily.push({store:p,day:d,...movement,bookingHeld:closing.bookingHeld,stayHeld:closing.stayHeld,balance:closing.balance});
      const audit=at(audits)[0];
      if(audit){
        assert.equal(movement.nightlyReceivable,amount(audit,'posted_cents'));
        assert.equal(at(n).length,audit.posted_count);
        assert.equal(movement.externalNet,audit.accounting_snapshot.external.reduce((sum,x)=>sum+x.cents,0));
      }
    }
  }
  for(const [id,expected] of Object.entries(checks)){
    const row=orders.find(x=>x.id===id);assert.ok(row,'no journal for '+id);
    for(const [field,value] of Object.entries(expected)) assert.equal(row[field],value,'independent control '+id+' '+field);
  }
  return {orders,groups,daily};
}
export function ledgerCsv(rows){
  const cols=Object.keys(rows[0]);return [cols.join(','),...rows.map(row=>cols.map(k=>JSON.stringify(row[k])).join(','))].join('\n')+'\n';
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {raw,checks}=JSON.parse(await readFile(process.argv[2],'utf8'));
  process.stdout.write(JSON.stringify(reconcile(raw,checks),null,2)+'\n');
}
