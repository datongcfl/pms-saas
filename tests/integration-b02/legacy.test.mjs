import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {makeFixture,hotel,day,next,ok,rp,snap} from '../integration-2b1/helpers.mjs';
import {artifact,screenshot,matches} from './fixture.mjs';

test('B02 0014 unpriced historical hourly orders can explicitly cancel/no-show actual deposits without inventing a stay price (real browser)',{timeout:120000},async t=>{
 const f=await makeFixture(t);await f.upgrade('0014');
 const oldEntry=process.env.PMS_B02_LEGACY_API_ENTRYPOINT||process.env.PMS_B01_OLD_API_ENTRYPOINT;assert.ok(oldEntry,'0014 pinned API is required for a genuine legacy unpriced booking');
 const old=await f.client(await f.open(oldEntry),f.S);ok(await old.post('business-day/initialize',{businessDay:day}));const h=await hotel(old),ids=[],rooms=[];
 for(let i=0;i<2;i++){const room=await h.room();rooms.push(room);const r=ok(await old.post('reservations',{roomTypeId:h.type,roomId:room,kind:'hourly',begin:day+'T10:00',end:day+'T11:00',channel:'DIRECT'}));ids.push(r.id);ok(await old.post(rp(r.id)+'folio',{category:'booking_deposit',method:'cash',cents:10000}));}
 const pre=(await f.root.query("SELECT to_jsonb(r)->'hourly_base_cents' hourly_base_cents FROM pms_app.reservations r WHERE id=ANY($1::uuid[])",[ids])).rows;assert.ok(pre.every(x=>x.hourly_base_cents===null),'0014 must genuinely predate hourly snapshots');
 await f.upgrade('0016');const origin=await f.open(),a=await f.client(origin,f.S);
 for(const id of ids){const r=(await f.root.query('SELECT hourly_base_cents FROM pms_app.reservations WHERE id=$1',[id])).rows[0];assert.equal(r.hourly_base_cents,null);}
 const quote=ok(await a.post(rp(ids[0])+'change-preview',{action:'cancel'}));assert.equal(quote.pricingUnavailable,true);assert.deepEqual([quote.beforeTotalCents,quote.expectedTotalCents,quote.deltaCents],[null,null,null]);assert.equal(quote.bookingDepositHeldCents,10000);
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined}),context=await browser.newContext(),page=await context.newPage();page.setDefaultTimeout(10000);
 try{
  await page.goto(origin);const login=page.getByRole('form',{name:'员工登录'});await login.getByLabel('账号',{exact:true}).fill('linked-fixture');await login.getByLabel('密码',{exact:true}).fill('synthetic-2a-employee');await login.getByRole('button',{name:'登录',exact:true}).click();await page.getByText('当前账号：linked-fixture',{exact:true}).waitFor();
  const selected=await page.evaluate(async scope=>{const r=await fetch('/api/saas/v1/me/properties/select',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(scope)});return r.status;},f.S);assert.equal(selected,200);await page.reload();await page.getByTestId('c09-workbench').waitFor();
  await page.getByTestId('c09-room-101').click();await page.getByTestId('b02-cancel-open').click();const form=page.getByTestId('b02-cancel');await form.getByTestId('b02-preview').click();await form.getByText(/未知|未定价/).first().waitFor();
  const original=quote.refundableOriginals[0];await form.getByRole('checkbox',{name:new RegExp('原流水 '+original.id.slice(0,8))}).check();await form.getByLabel('退款金额（元） '+original.id.slice(0,8),{exact:true}).fill('40');await form.getByLabel('违约扣留定金（元，可填 0）',{exact:true}).fill('60');await form.getByTestId('b02-cancel-confirm').check();await screenshot(page,'B02-legacy-unpriced-deposit-only');
  const [result]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/'+rp(ids[0])+'cancel')),form.getByTestId('b02-cancel-submit').click()]);assert.equal(result.status(),200,await result.text());
 }finally{await page.unrouteAll({behavior:'wait'});await context.close();await browser.close();}
 const no=ok(await a.post(rp(ids[1])+'change-preview',{action:'no_show'}));assert.equal(no.pricingUnavailable,true);ok(await a.post(rp(ids[1])+'no-show',{quoteVersion:no.quoteVersion,refunds:[],forfeitedCents:10000}));
 const accounts=[];for(const id of ids){const v=ok(await a.get(rp(id)+'account'));assert.equal(v.legacyHourly,true);assert.equal(v.plannedBalanceCents,null);for(const k of ['bookingDepositHeldCents','stayDepositHeldCents','postedBalanceCents'])assert.equal(v[k],0);accounts.push(v);
 const before=await snap(f.root),back=await a.post(rp(id)+'check-in',{roomId:rooms[ids.indexOf(id)],revision:1,quotedCents:0,depositWaived:true,depositCents:0,depositMethod:null,roomPaymentCents:0,roomPaymentMethod:null});assert.equal(back.status,409);assert.deepEqual(await snap(f.root),before);}
 assert.equal(Number((await f.root.query('SELECT count(*) n FROM pms_app.reservation_nightly_price_versions WHERE reservation_id=ANY($1::uuid[])',[ids])).rows[0].n),0);assert.equal(Number((await f.root.query('SELECT count(*) n FROM pms_app.stay_settlements WHERE reservation_id=ANY($1::uuid[])',[ids])).rows[0].n),0);
 await artifact('B02-legacy-unpriced.json',{sourceMigration:'0014',targetMigration:'0016',quote,accounts,noInventedPrices:true,noStaySettlements:true});
});
