import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,DAY,NIGHT2,DEPARTURE,NEXT,ok,artifact,rp,preview,changes,commit,account,rows,checkIn,audit,type,noWrite,stopWorker,browserDesk,screenshot} from './helpers.mjs';

test('B02 linked cancellation traces the original grouped deposit, leaves other members intact, and supports member move/extension with current weights',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,b=await f.client(f.secondApi,s.scope,s.owner);await stopWorker(f);
 const room2=await s.makeRoom('102'),room3=await s.makeRoom('103'),ids=[await s.book(),await s.book(room2),await s.book(room3)];
 const group=ok(await a.post('linked-groups',{reservationIds:ids,payerReservationId:ids[0]})),path='linked-groups/'+group.id;
 const receipt=ok(await b.post(path+'/folio',{category:'booking_deposit',method:'alipay',cents:30000,allocations:ids.map(reservationId=>({reservationId,cents:10000}))}));
 const before=ok(await a.get(path)),original=before.transactions.find(x=>x.id===receipt.id),entry=(await rows(f.root,'folio_entries',ids[0])).find(x=>Number(x.cents)>0);
 const untouched=await account(a,ids[1]),q=await preview(a,ids[0],'cancel');
 ok(await b.post(rp(ids[0],'cancel'),changes(q,{refunds:[{originalId:entry.id,method:'alipay',cents:4000}],forfeitedCents:6000})));
 const noRoom=await s.makeRoom('104'),noPeerRoom=await s.makeRoom('105'),noId=await s.book(noRoom),noPeer=await s.book(noPeerRoom);const noGroup=ok(await a.post('linked-groups',{reservationIds:[noId,noPeer],payerReservationId:noPeer}));const noQ=await preview(a,noId,'no_show');ok(await b.post(rp(noId,'no-show'),changes(noQ,{refunds:[],forfeitedCents:0})));
 const {context,page}=await browserDesk(f,s);try{for(const [openNo,terminalNo,terminalId,status]of [['102','101',ids[0],'已取消'],['105','104',noId,'未到']]){await page.reload();await page.getByTestId('c09-room-'+openNo).click();await page.getByRole('button',{name:'联房办理',exact:true}).click();const section=page.locator('section.c09-op-card').filter({has:page.getByRole('heading',{name:'成员与原交易',exact:true})});await section.waitFor();const pair=section.getByText(terminalNo+' 房',{exact:true}).locator('..');const actual=await pair.locator('strong').innerText();await screenshot(page,'B02-linked-terminal-'+terminalNo);await artifact('B02-linked-terminal-'+terminalNo+'.json',{reservationId:terminalId,status,actual,readOnly:true});assert.equal(actual,status,'terminal member must not appear as a live confirmed booking');await page.getByTestId('c09-group-folio').waitFor();assert.equal(await page.getByLabel(terminalNo+' 房分摊（元）',{exact:true}).count(),0);assert.equal(await page.getByRole('checkbox',{name:terminalNo+' 房',exact:true}).count(),0);}}finally{await page.unrouteAll({behavior:'wait'});await context.close();}
 await noWrite(f.root,()=>a.post(path+'/folio',{category:'booking_deposit',method:'cash',cents:1,allocations:[{reservationId:ids[0],cents:1}]}),409);await noWrite(f.root,()=>b.post('linked-groups/'+noGroup.id+'/folio',{category:'booking_deposit',method:'cash',cents:1,allocations:[{reservationId:noId,cents:1}]}),409);
 const after=ok(await a.get(path));assert.deepEqual(after.transactions.find(x=>x.id===receipt.id),original,'original collection is immutable');
 const refund=after.transactions.find(x=>x.original_transaction_id===receipt.id||x.originalTransactionId===receipt.id);assert.ok(refund,'linked refund must trace grouped original');assert.equal(Number(refund.cents),-4000);
 assert.deepEqual(await account(a,ids[1]),untouched,'other member ledger/status unchanged');assert.equal((await account(a,ids[0])).bookingDepositHeldCents,0);
 for(const [i,id]of ids.slice(1).entries())await checkIn(a,id,[room2,room3][i],{depositWaived:false,roomPaymentCents:14100,roomPaymentMethod:'cash'});
 const deluxe=await type(s,'DLX',20000),target=await s.makeRoom('201',deluxe),beforeBoard=ok(await a.get('workbench',{view:'rack'})).version;
 const move=await commit(a,ids[1],'move',{roomId:target,priceMode:'recalculate'});const extended=await commit(b,ids[2],'extend',{newEnd:NEXT});
 const afterBoard=ok(await b.get('workbench',{view:'rack'})).version;assert.notEqual(afterBoard,beforeBoard,'member changes must invalidate current group read model');
 const balances=await Promise.all(ids.slice(1).map(id=>account(a,id)));assert.deepEqual(balances.map(x=>x.plannedCents),[40000,36150]);
 const groupCurrent=ok(await b.get(path));assert.deepEqual(groupCurrent.transactions.find(x=>x.id===receipt.id),original);
 // Additional original-channel room payments resolve the actual new amounts.
 const extraAllocations=ids.slice(1).map((reservationId,index)=>({reservationId,cents:balances[index].plannedCents-24100}));ok(await a.post(path+'/folio',{category:'room_payment',method:'cash',cents:extraAllocations.reduce((n,x)=>n+x.cents,0),allocations:extraAllocations}));
 await audit(a);await audit(b);
 const oneQuote=ok(await b.get(rp(ids[1],'checkout-preview')));assert.equal(oneQuote.balanceCents,0);ok(await a.post(rp(ids[1],'check-out'),{quoteVersion:oneQuote.quoteVersion}));
 await audit(a);const twoQuote=ok(await b.get(rp(ids[2],'checkout-preview')));assert.equal(twoQuote.balanceCents,0);ok(await a.post(rp(ids[2],'check-out'),{quoteVersion:twoQuote.quoteVersion}));
 const final=await Promise.all(ids.map(id=>account(a,id)));for(const v of final){assert.equal(v.postedBalanceCents,0);assert.equal(v.bookingDepositHeldCents,0);assert.equal(v.stayDepositHeldCents,0);}
 const settlements=(await f.root.query('SELECT reservation_id FROM pms_app.stay_settlements WHERE reservation_id=ANY($1::uuid[])',[ids])).rows;assert.equal(settlements.length,2);assert.ok(settlements.every(x=>x.reservation_id!==ids[0]));
 await artifact('B02-linked.json',{original,refund,untouched,move,extended,balances,final,groupRetained:true,versionChanged:true});
});
