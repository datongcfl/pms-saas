import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import ExcelJS from 'exceljs';
import {full,rawGetFile,ok} from './fixture.mjs';
import {checkIn,audit,DAY,DEPARTURE} from '../integration-b02/helpers.mjs';

const metricNames={'物理房数':'physicalRooms','停用房数':'disabledRooms','维修房数':'maintenanceRooms','可售房数':'sellableRooms','已售房晚':'soldRoomNights','零房价房晚':'zeroRoomNights','房费收入(分)':'roomRevenueCents','钟点房收入(分)':'hourlyRevenueCents','钟点房笔数':'hourlyPostingsCount','出租率(bp)':'occupancyBps','平均房价(分)':'adrCents','单房收益(分)':'revparCents'};
function rows(sheet){const out=[];sheet.eachRow(r=>out.push(r.values));return out;}
function headerAt(all,label){const i=all.findIndex(r=>Array.isArray(r)&&r.includes(label));assert.ok(i>=0,'missing header '+label);return {i,cols:Object.fromEntries(all[i].map((v,j)=>[v,j]).filter(([v])=>typeof v==='string'))};}
async function workbook(bytes){const wb=new ExcelJS.Workbook();await wb.xlsx.load(Buffer.from(bytes));return wb;}

test('B08 operating xlsx is a store-filtered report copy, cents-exact, idempotent and ticket-downloadable',{timeout:180000},async t=>{
  const f=await full(t),s=f.stores[0];
  const bookId=await s.book(s.room,DAY,'2027-04-11','B08-EXPORT-1');
  await checkIn(s.admin,bookId,s.room);
  await audit(s.admin);
  const report=ok(await s.admin.get('reports/operating',{from:DAY,to:DAY,role:'admin'}));
  assert.equal(report.complete,true);assert.ok(report.stores[0].days[0].metrics.roomRevenueCents>0);
  const desk=await f.client(f.secondApi,s.scope,s.desk);
  assert.equal((await desk.post('exports/operating',{role:'frontdesk',from:DAY,to:DAY})).status,403);
  const op=randomUUID();
  const result=ok(await s.admin.post('exports/operating',{role:'admin',from:DAY,to:DAY},op));
  assert.equal(result.kind,'operating');assert.ok(result.attachmentId);assert.ok(result.sha256);
  const replay=ok(await s.admin.post('exports/operating',{role:'admin',from:DAY,to:DAY},op));
  assert.deepEqual(replay,result);
  const receipt=await s.admin.get('operations/'+op,{command:'export.operating',role:'admin'});
  assert.equal(receipt.status,200);assert.equal(receipt.data.status,'completed');assert.deepEqual(receipt.data.result,result);
  assert.equal((await s.admin.get('operations/'+op,{command:'export.operating'})).status,403,'export receipt lookup requires an explicit allowed working role');
  assert.equal((await f.root.query('SELECT count(*)::int n FROM pms_app.report_exports')).rows[0].n,1,'idempotent export creates one record and one file');
  const listed=ok(await s.admin.get('exports',{role:'admin'})).items;
  assert.ok(listed.some(x=>x.id===result.exportId&&x.attachmentId===result.attachmentId));
  assert.equal(ok(await f.stores[1].admin.get('exports',{role:'admin'})).items.length,0,'export records stay store-scoped');

  const ticket=ok(await s.admin.post('attachments/'+result.attachmentId+'/download-tickets',{role:'admin'}));
  const file=await rawGetFile(s.admin,result.attachmentId,ticket.ticket,'admin');assert.equal(file.status,200);
  assert.equal((await rawGetFile(s.admin,result.attachmentId,ticket.ticket,'admin')).status,403);
  assert.equal(file.bytes.length,result.bytes);
  const wb=await workbook(file.bytes);const sheet=wb.worksheets.find(w=>w.name==='经营报表');assert.ok(sheet);
  const all=rows(sheet),{i,cols}=headerAt(all,'营业日');
  for(const day of report.stores[0].days){
    const row=all.slice(i+1).find(r=>r[cols['营业日']]===day.businessDay);assert.ok(row,'missing day '+day.businessDay);
    for(const [label,key] of Object.entries(metricNames)) assert.equal(row[cols[label]]??null,day.metrics?.[key]??null,'day '+day.businessDay+' '+key);
    assert.equal(row[cols['已归档夜审房费(分)']]??null,day.archivedRoomRevenueCents);
    assert.equal(row[cols['已归档入账(分)']]??null,day.archivedTotalPostedCents);
  }
  const total=all.find(r=>r[cols['营业日']]==='合计');assert.ok(total);
  for(const [label,key] of Object.entries(metricNames)) assert.equal(total[cols[label]]??null,report.stores[0].totals[key],'total '+key);
  assert.equal(JSON.stringify(all).includes(f.stores[1].label),false,'export contains no other store');
  assert.equal(JSON.stringify(all).includes(f.stores[1].scope.propertyId),false);
  const manager=await f.client(s.api,s.scope,s.manager);
  const managerExport=ok(await manager.post('exports/operating',{role:'manager',from:DAY,to:DAY},randomUUID()));
  assert.ok(ok(await s.admin.get('exports',{role:'admin'})).items.some(x=>x.id===managerExport.exportId),'store admin can see manager export record');
  const adminTicket=ok(await s.admin.post('attachments/'+managerExport.attachmentId+'/download-tickets',{role:'admin'}));
  const adminFile=await rawGetFile(s.admin,managerExport.attachmentId,adminTicket.ticket,'admin');
  assert.equal(adminFile.status,200,'store admin can download a manager export from the same store');
});

test('B08 channel reconciliation xlsx matches the filtered report cents row by row',{timeout:180000},async t=>{
  const f=await full(t),s=f.stores[0],no='B08-OTA-0001';
  const bookId=await s.book(s.room,DAY,DEPARTURE,no);
  ok(await s.admin.post('reports/channel/expected',{role:'admin',reservationId:bookId,saleCents:12050,commissionCents:1500,subsidyCents:250,expectedSettlementCents:10800,expectedDay:DEPARTURE}));
  ok(await s.admin.post('reports/channel/actual',{role:'admin',channel:'FIXTURE',channelOrderNo:no,actualRef:'SYN-B08-REC-0001',actualCents:10799,departureDay:DEPARTURE,settledDay:DEPARTURE}));
  const report=ok(await s.admin.get('reports/channel',{from:DEPARTURE,to:DEPARTURE,role:'admin',channel:'FIXTURE'}));
  assert.equal(report.items.length,1);
  const result=ok(await s.admin.post('exports/channel',{role:'admin',from:DEPARTURE,to:DEPARTURE,channel:'FIXTURE'},randomUUID()));
  assert.equal(result.kind,'channel');
  const ticket=ok(await s.admin.post('attachments/'+result.attachmentId+'/download-tickets',{role:'admin'}));
  const file=await rawGetFile(s.admin,result.attachmentId,ticket.ticket,'admin');assert.equal(file.status,200);
  const wb=await workbook(file.bytes),sheet=wb.worksheets.find(w=>w.name==='渠道核账');assert.ok(sheet);
  const all=rows(sheet),{i,cols}=headerAt(all,'渠道');
  for(const item of report.items){
    const row=all.slice(i+1).find(r=>r[cols['渠道订单号']]===item.channelOrderNo);assert.ok(row);
    for(const [label,key] of [['房费售价(分)','saleCents'],['佣金(分)','commissionCents'],['平台补贴(分)','subsidyCents'],['应收结算(分)','expectedSettlementCents'],['实收结算(分)','actualSettlementCents'],['差额(分)','differenceCents']]) assert.equal(row[cols[label]]??null,item[key],'channel '+key);
    assert.equal(row[cols['状态']],item.status);assert.equal(row[cols['离店日']],item.departureDay);
  }
  assert.equal(JSON.stringify(all).includes(f.stores[1].label),false);
});
