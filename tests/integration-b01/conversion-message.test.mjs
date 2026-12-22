import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,DAY,browserDesk,ok,matches,screenshot,artifact} from './pricing-fixture.mjs';

test('B01 Chromium: early hourly conversion returns its actionable Chinese explanation without changing the order', {timeout:120000}, async t=>{
  // Retain the original review date, but keep the regression usable after it passes.
  const futureDay=new Date(Date.now()+2*86400000).toISOString().slice(0,10);
  const day=futureDay>DAY?futureDay:DAY;
  const f=await seed(t,{bootstrapEvidence:false,days:[day,day,day]}),[s]=f.stores;
  await s.admin.post('hourly-rules',{roomTypeId:s.type,baseMinutes:90,bufferMinutes:17,graceMinutes:7,cents:7200,revision:null}).then(ok);
  const begin=s.day+'T09:00',end=s.day+'T10:30';
  // The frozen threshold is in the future, not a stubbed browser response.
  assert.ok(Date.now()<Date.parse(s.day+'T10:37:00+08:00'));
  const {id}=ok(await s.admin.post('reservations',{kind:'hourly',roomTypeId:s.type,roomId:s.room,begin,end,channel:'DIRECT'}));
  ok(await s.admin.post('reservations/'+id+'/check-in',{
    roomId:s.room,revision:1,quotedCents:7200,depositWaived:true,depositCents:0,
    depositMethod:null,roomPaymentCents:7200,roomPaymentMethod:'cash',
  }));
  const snapshot=async()=> (await f.root.query(`SELECT
    (SELECT row_to_json(r) FROM pms_app.reservations r WHERE id=$1) order_row,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM pms_app.folio_entries e WHERE reservation_id=$1) movements,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY stay_date) FROM pms_app.reservation_nightly_prices p WHERE reservation_id=$1) nights`,[id])).rows[0];
  const before=await snapshot();
  const {page}=await browserDesk(f,s,{width:1440,height:900});
  await page.getByTestId('c09-room-101').click();
  await page.getByTestId('b01-convert-open').click();
  const form=page.getByTestId('b01-convert');
  await form.getByLabel('确认按门市价转全天',{exact:true}).check();
  const [response]=await Promise.all([
    page.waitForResponse(r=>matches(r,'POST','/reservations/'+id+'/convert-overnight')),
    form.getByRole('button',{name:'确认转全天',exact:true}).click(),
  ]);
  assert.equal(response.status(),409);
  const body=await response.json();
  assert.equal(body.code,'HOURLY_CONVERSION_NOT_DUE');
  const expected='未达到本单冻结的超时转全天时点。';
  // Wait for the real UI to consume the response, then assert exact rendered text.
  await form.getByRole('status').filter({hasText:/未达到本单冻结的超时转全天时点。|未完成，请核对原单和输入。/}).waitFor();
  const actual=(await form.getByRole('status').textContent()).trim();
  await screenshot(page,'B01-P2-conversion-message');
  assert.deepEqual(await snapshot(),before);
  await artifact('B01-P2-conversion-message.json',{businessDay:s.day,status:response.status(),code:body.code,actual,expected,unchanged:true});
  assert.equal(actual,expected);
});
