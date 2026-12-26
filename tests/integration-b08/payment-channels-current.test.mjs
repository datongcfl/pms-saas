import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
import {seed,stopWorker,ok,signIn,choose,eventual,checkIn,audit,account,rp,matches,snapshot,noWrite,preview as changePreview,changes} from '../integration-b02/helpers.mjs';
import {begin,preview,hand,PASS} from '../integration-b05/fixture.mjs';
import {rawGetFile,rawGet} from './fixture.mjs';
import {cleaner,board,confirmUri} from '../integration-b03/fixture.mjs';
const button=(p,n)=>p.getByRole('button',{name:n,exact:true});
const allocate=(ids,parts,method,extra={})=>({category:'room_payment',method,cents:parts.reduce((a,b)=>a+b,0),allocations:parts.map((cents,i)=>({reservationId:ids[i],cents})).filter(x=>x.cents>0),...extra});
const external=rows=>rows.map(x=>[x.method,Number(x.cents)]).sort((a,b)=>a[0].localeCompare(b[0]));
async function submit(page,form,label,path){
 await eventual(()=>button(form,label).isEnabled(),'valid confirmed form: '+label);
 const [r]=await Promise.all([page.waitForResponse(x=>matches(x,'POST','/'+path)),button(form,label).click()]);
 assert.ok([200,201].includes(r.status()),'normal business '+path+' returned '+r.status());const receipt=await r.json();
 // Do not reload before the actual workbench has processed the response and
 // cleared its saved operation. The next action must not repeat an open operation.
 await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('pms.c09.pending.v1.')));
 return receipt;
}
async function methods(select){const opts=await select.locator('option').evaluateAll(xs=>xs.map(x=>x.value).filter(Boolean).sort());assert.deepEqual(opts,['alipay','bank_transfer','cash','pos_card','wechat']);assert.match(await select.locator('option[value="pos_card"]').innerText(),/POS 机刷卡/);assert.match(await select.locator('option[value="bank_transfer"]').innerText(),/银行卡转账/);}
async function full24(t){const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({cwd,ownerUrl,root})=>{
 const run=await nodeProcess(migrations,{cwd,args:['up','0024'],env:{DATABASE_URL:ownerUrl}}).exited;assert.equal(run.code,0,run.stderr);
 assert.equal((await root.query('select max(version) v from pms_meta.schema_migrations')).rows[0].v,'0024');
 }});await stopWorker(f);return f;}

test('0024 explicit POS and bank transfers: real check-in/folio/group/refund, cash-only shift, reporting, XLSX and print',{timeout:300000},async t=>{
 const f=await full24(t),s=f.stores[0],a=s.admin,b=await f.client(f.secondApi,s.scope,s.desk),db=f.root;
 const room2=await s.makeRoom('102'),ids=[await s.book(),await s.book(room2)],p1=rp(ids[0],'folio');
 assert.equal(ok(await a.get('workbench',{role:'admin',days:1})).paymentMethodsV2,true);
 assert.equal(ok(await b.get('workbench',{role:'frontdesk',days:1})).paymentMethodsV2,true);
 await begin(a,500);
 const page=await f.browser.newPage({viewport:{width:1440,height:900}});page.setDefaultTimeout(12000);
 const reopen=async(label)=>{await page.reload();await page.getByTestId('c09-room-101').click();await button(page,label).click();};
 try{
   await signIn(page,s.api,s.desk);await choose(page,s,'前台');
   await page.getByTestId('c09-room-101').click();await button(page,'原单办理入住').click();
   const ci=page.getByTestId('c09-check-in');
   await ci.getByLabel('入住押金',{exact:true}).fill('100.00');await methods(ci.getByLabel('押金渠道'));
   await ci.getByLabel('押金渠道').selectOption('pos_card');
   await ci.getByLabel('房款',{exact:true}).fill('141.00');await methods(ci.getByLabel('房款渠道'));
   await ci.getByLabel('房款渠道').selectOption('bank_transfer');
   assert.equal((await db.query('select count(*)::int n from pms_app.folio_entries')).rows[0].n,0,'selecting method is not collection');
   await submit(page,ci,'确认入住',rp(ids[0],'check-in'));
   await checkIn(b,ids[1],room2,{role:'frontdesk',depositWaived:false,depositCents:3000,depositMethod:'bank_transfer',roomPaymentCents:4000,roomPaymentMethod:'pos_card'});
   const firstBank=ok(await a.get(p1)).entries.find(x=>x.method==='bank_transfer'&&x.category==='room_payment');assert.ok(firstBank);
   await reopen('客账收退款');let form=page.getByTestId('c09-folio');await methods(form.getByLabel('支付渠道'));
   await form.getByLabel('金额（元）').fill('2.00');await form.getByLabel('支付渠道').selectOption('pos_card');
   await submit(page,form,'确认收款',p1);
   await reopen('客账收退款');form=page.getByTestId('c09-folio');await button(form,'原路退款').click();
   const source=form.getByLabel('原流水');await source.selectOption(firstBank.id);assert.match(await source.locator('option:checked').innerText(),/银行卡转账/);
   await form.getByLabel('金额（元）').fill('1.00');const refund=await submit(page,form,'确认原路退款',p1);
   const refundRow=ok(await a.get(p1)).entries.find(x=>x.id===refund.id);assert.deepEqual([refundRow.method,Number(refundRow.cents),refundRow.original_id],['bank_transfer',-100,firstBank.id]);
   const group=ok(await a.post('linked-groups',{reservationIds:ids,payerReservationId:ids[0]})).id,gPath='linked-groups/'+group+'/folio';
   await reopen('联房办理');let g=page.getByTestId('c09-group-folio');
   await g.getByLabel('联房款项').selectOption('room_payment');await methods(g.getByLabel('联房支付渠道'));
   await g.getByLabel('联房支付渠道').selectOption('bank_transfer');
   await g.getByLabel('实收总额（元）').fill('23.03');
   await g.getByLabel('101 房分摊（元）',{exact:true}).fill('10.01');await g.getByLabel('102 房分摊（元）',{exact:true}).fill('13.02');
   const bank=await submit(page,g,'确认联房收款',gPath);
   await reopen('联房办理');g=page.getByTestId('c09-group-folio');await button(g,'联房原路退款').click();
   await g.getByLabel('联房原交易').selectOption(bank.id);assert.match(await g.getByLabel('联房原交易').locator('option:checked').innerText(),/银行卡转账/);
   await g.getByLabel('原路退款总额（元）').fill('3.03');
   await g.getByLabel('101 房分摊（元）',{exact:true}).fill('1.01');await g.getByLabel('102 房分摊（元）',{exact:true}).fill('2.02');
   const bankRefund=await submit(page,g,'确认联房原路退款',gPath);
   const pos=ok(await b.post(gPath,{role:'frontdesk',...allocate(ids,[1101,2202],'pos_card')}));
   const posRefund=ok(await b.post(gPath,{role:'frontdesk',...allocate(ids,[101,202],'pos_card',{originalTransactionId:pos.id})}));
   ok(await b.post(p1,{role:'frontdesk',category:'room_payment',method:'cash',cents:999}));
   const detail=ok(await a.get('linked-groups/'+group));
   for(const [receipt,method,cents,parts,original] of [[bank,'bank_transfer',2303,[1001,1302],null],[bankRefund,'bank_transfer',-303,[-101,-202],bank.id],[pos,'pos_card',3303,[1101,2202],null],[posRefund,'pos_card',-303,[-101,-202],pos.id]]){
     const row=detail.transactions.find(x=>x.id===receipt.id);assert.deepEqual([row.method,Number(row.cents),row.originalTransactionId],[method,cents,original]);
     assert.deepEqual(row.allocations.map(x=>[x.reservationId,Number(x.cents)]).sort(),ids.map((id,i)=>[id,parts[i]]).sort());
   }
   const ledger=(await db.query('select category,method,cents::int,original_id from pms_app.folio_entries')).rows;assert.equal(ledger.length,15);
   assert.equal(ledger.filter(x=>x.method==='card').length,0);
   assert.deepEqual((await Promise.all(ids.map(id=>account(a,id)))).map(x=>[x.externalCents,x.stayDepositHeldCents]),[[27099,10000],[10100,3000]]);
   const p=await preview(a);assert.equal(p.openingCashCents,500);
   assert.deepEqual([p.summary.receivedCents,p.summary.refundedCents,p.summary.netCents,p.summary.cashNetCents,p.summary.count],[37905,706,37199,999,15]);
   assert.deepEqual(p.summary.byMethod.map(x=>[x.method,x.receivedCents,x.refundedCents,x.netCents,x.count]),[['bank_transfer',19403,403,19000,7],['cash',999,0,999,1],['pos_card',17503,303,17200,7]]);
   await noWrite(db,()=>b.post(p1,{role:'frontdesk',category:'room_payment',method:'pos_card',cents:1,originalId:firstBank.id}),409);
   await reopen('打印与凭证');const print=page.locator('.c09-op-print');await print.getByRole('heading',{name:'客账流水凭证'}).waitFor();
   assert.match(await print.innerText(),/POS 机刷卡/);assert.match(await print.innerText(),/银行卡转账/);
   const beforePrint=await snapshot(db);await page.evaluate(()=>{window.syntheticPrintCount=0;window.print=()=>{window.syntheticPrintCount++;};});
   await button(print,'打印本单').click();assert.equal(await page.evaluate(()=>window.syntheticPrintCount),1);assert.deepEqual(await snapshot(db),beforePrint);
   await audit(a);
   const expected=[['bank_transfer',19000],['cash',999],['pos_card',17200]];
   const daily=ok(await a.get('day-reconciliation',{role:'admin',businessDay:s.day}));assert.equal(daily.status,'archived');assert.deepEqual(external(daily.external),expected);
   const report=ok(await a.get('reports/operating',{role:'admin',from:s.day,to:s.day}));assert.equal(report.complete,true);assert.deepEqual(external(report.stores[0].days[0].externalByMethod),expected);
   const exported=ok(await a.post('exports/operating',{role:'admin',from:s.day,to:s.day}));
   const ticket=ok(await a.post('attachments/'+exported.attachmentId+'/download-tickets',{role:'admin'}));
   const file=await rawGetFile(a,exported.attachmentId,ticket.ticket,'admin');assert.equal(file.status,200);
   const wb=new ExcelJS.Workbook();await wb.xlsx.load(Buffer.from(file.bytes));const sheet=wb.worksheets.find(x=>x.name==='经营报表');assert.ok(sheet);
   const rows=[];sheet.eachRow(row=>rows.push(row.values));const header=rows.find(row=>row.includes('外部实收(JSON)'));assert.ok(header);
   const dateIndex=header.indexOf('营业日'),methodIndex=header.indexOf('外部实收(JSON)'),dayRow=rows.find(row=>row[dateIndex]===s.day);assert.ok(dayRow);
   assert.deepEqual(external(JSON.parse(dayRow[methodIndex])),expected);
   const p1shift=await preview(a);const closed=ok(await a.post('shifts/handover',hand(p1shift,s.deskId,PASS,1499,'admin')));
   assert.deepEqual([closed.expectedCashCents,closed.countedCashCents,closed.varianceCents,closed.netCents],[1499,1499,0,37199]);
   const archived=ok(await a.get('shifts/'+closed.shiftId,{role:'admin'}));assert.equal(archived.lines.length,15);
   assert.deepEqual([...new Set(archived.lines.map(x=>x.method))].sort(),['bank_transfer','cash','pos_card']);
   const csv=await rawGet(a,a.prefix+'shifts/'+closed.shiftId+'/export?'+new URLSearchParams({role:'admin',selectionVersion:String(a.selectionVersion)}));
   assert.equal(csv.status,200);const csvLines=Buffer.from(csv.bytes).toString('utf8').split(/\r?\n/);
   const headerIndex=csvLines.findIndex(x=>x.startsWith('明细序号,流水ID,订单ID,房间ID,类别,支付方式,金额(分)'));assert.ok(headerIndex>=0);
   const totals=new Map();const csvRows=csvLines.slice(headerIndex+1).filter(Boolean);
   assert.equal(csvRows.length,15);for(const row of csvRows){const cols=row.split(',');totals.set(cols[5],(totals.get(cols[5])??0)+Number(cols[6]));}
   assert.deepEqual([...totals.entries()].sort(),expected);
   const other=f.stores[1],oa=other.admin;
   for(const [i,mode,method] of [[0,'cancel','pos_card'],[1,'no_show','bank_transfer']]){
     const room=await other.makeRoom('20'+i),id=await other.book(room);
     const originalId=ok(await oa.post(rp(id,'folio'),{category:'booking_deposit',cents:601,method})).id;
     const q=await changePreview(oa,id,mode);ok(await oa.post(rp(id,mode==='no_show'?'no-show':mode),changes(q,{refunds:[{originalId,method,cents:601}],forfeitedCents:0})));
     const v=await account(oa,id);assert.deepEqual([v.externalCents,v.bookingDepositHeldCents,v.status],[0,0,mode==='cancel'?'cancelled':'no_show']);
     assert.ok(ok(await oa.get(rp(id,'folio'))).entries.some(x=>x.original_id===originalId&&x.method===method&&Number(x.cents)===-601));
   }
   const arrive=async(no,depositMethod,roomPaymentMethod)=>{
     const room=await other.makeRoom(no),id=await other.book(room);
     const deposit=ok(await oa.post(rp(id,'folio'),{category:'booking_deposit',cents:999,method:depositMethod}));
     const moved=await checkIn(oa,id,room,{depositWaived:false,roomPaymentCents:777,roomPaymentMethod});
     assert.equal(moved.transferredDepositCents,999);
     const entries=ok(await oa.get(rp(id,'folio'))).entries,originals=entries.filter(x=>x.method!==null&&Number(x.cents)>0);
     assert.equal(originals.length,2,'booking deposit and room receipt only; transfer has no extra external method');
     assert.ok(entries.some(x=>x.category==='stay_deposit'&&x.method===null&&Number(x.cents)===999&&x.original_id===deposit.id));
     assert.deepEqual([(await account(oa,id)).stayDepositHeldCents,(await account(oa,id)).externalCents],[999,1776]);
     return {id,room,refunds:originals.map(x=>({category:x.category==='booking_deposit'?'stay_deposit':x.category,method:x.method,cents:Number(x.cents),originalId:x.id}))};
   };
   const refundProof=async(stay)=>{const v=await account(oa,stay.id);assert.deepEqual([v.externalCents,v.stayDepositHeldCents,v.postedBalanceCents,v.status],[0,0,0,'checked_out']);
     const rows=ok(await oa.get(rp(stay.id,'folio'))).entries;for(const refund of stay.refunds)assert.ok(rows.some(x=>x.original_id===refund.originalId&&x.method===refund.method&&Number(x.cents)===-refund.cents));};
   const single=await arrive('202','pos_card','bank_transfer'),singleQuote=ok(await oa.get(rp(single.id,'checkout-preview')));
   ok(await oa.post(rp(single.id,'check-out'),{quoteVersion:singleQuote.quoteVersion,earlyCheckoutFeeCents:0,refunds:single.refunds}));await refundProof(single);
   const linked=[await arrive('203','pos_card','bank_transfer'),await arrive('204','bank_transfer','pos_card')],members=linked.map(x=>x.id);
   const g2=ok(await oa.post('linked-groups',{reservationIds:members,payerReservationId:members[0]})).id,g2path='linked-groups/'+g2;
   const g2quote=ok(await oa.get(g2path+'/checkout-preview',{reservationIds:members.join(',')}));
   ok(await oa.post(g2path+'/checkout',{reservationIds:members,quoteVersion:g2quote.quoteVersion,earlyCheckoutFees:members.map(reservationId=>({reservationId,cents:0})),refunds:linked.flatMap(x=>x.refunds.map(r=>({...r,reservationId:x.id})))}));
   for(const stay of linked)await refundProof(stay);
   const hk=await cleaner(f,other,'payment-v2-cleaner');
   const dirty=await board(hk.client,'housekeeping');assert.equal(dirty.canConfirmClean,true);
   const task=dirty.cleaningOrders.find(x=>x.roomId===single.room);assert.ok(task);
   const cleaned=ok(await hk.client.post(confirmUri(task.id),{role:'housekeeping'}));assert.equal(cleaned.roomId,single.room);
   const boardAfter=await board(oa);assert.equal(boardAfter.rooms.find(x=>x.id===single.room).status,'available');assert.ok(!boardAfter.cleaningOrders.some(x=>x.id===task.id));

 }finally{await page.close();}
 t.diagnostic('0024 real UI + dual API: POS 17200, bank 19000, cash 999, net 37199; shift expected cash 1499; reconciled archive/XLSX and print labels. Synthetic only.');
});
