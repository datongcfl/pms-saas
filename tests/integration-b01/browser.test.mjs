import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,signIn,choose,browserDesk,ok,matches,screenshot,artifact} from './pricing-fixture.mjs';

test('B01 actual browser: configured rule is saved by admin and unavailable to frontdesk settings', {timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s,other]=f.stores;
 const page=await f.browser.newPage({viewport:{width:1440,height:900}});
 await signIn(page,s.api,s.owner);
 await choose(page,s,'店长');
 const open=page.getByTestId('b01-settings-open');
 await open.click();
 const form=page.getByTestId('b01-hourly-rule');
 await form.waitFor();
 // Stable form order: three integral minute inputs then the CNY price.
 // Submit exact data and inspect both backend response and reload/persistence.
 for(const [label,value] of [['基准时长（分钟）','115'],['清扫缓冲（分钟）','23'],['超时宽限（分钟）','7'],['钟点基准价（元）','81.20']])
  await form.getByLabel(label,{exact:true}).fill(value);
 const [response]=await Promise.all([
  page.waitForResponse(r=>matches(r,'POST','/hourly-rules')),
  form.getByRole('button',{name:/保存/}).click(),
 ]);
 assert.equal(response.status(),200,await response.text());
 const saved=await response.json();
 assert.deepEqual([saved.baseMinutes,saved.bufferMinutes,saved.graceMinutes,saved.cents],[115,23,7,8120]);
 const quote=ok(await s.admin.get('price-preview',{kind:'hourly',roomTypeId:s.type,begin:s.day+'T09:00'}));
 assert.equal(quote.totalCents,8120);
 const missing=await other.admin.get('price-preview',{kind:'hourly',roomTypeId:other.type,begin:other.day+'T09:00'});
 assert.equal(missing.status,409);
 assert.equal(missing.data.code,'HOURLY_RATE_NOT_CONFIGURED');
 await screenshot(page,'B01-browser-admin-settings');
 const desk=await browserDesk(f,s,{width:390,height:844});
 assert.equal(await desk.page.getByTestId('b01-settings-open').count(),0);
 await screenshot(desk.page,'B01-browser-mobile-frontdesk');
 const front=desk.page;
 const b=(view,name)=>view.getByRole('button',{name,exact:true});
 const submit=async(view,name,path)=>{
  const [r]=await Promise.all([front.waitForResponse(r=>matches(r,'POST',path)),b(view,name).click()]);
  assert.ok([200,201].includes(r.status()),await r.text());
  return r.json();
 };
 await front.getByTestId('c09-room-101').click();
 const book=front.getByTestId('c09-book');
 await book.getByTestId('b01-kind').selectOption('hourly');
 await book.getByTestId('b01-hourly-begin').fill(s.day+'T09:00');
 await book.getByTestId('b01-hourly-quote').getByText('清扫缓冲截止',{exact:true}).waitFor();
 await screenshot(front,'B01-browser-hourly-quote');
 const reserved=await submit(book,'确认预订','/reservations');
 // Re-select from the live room list rather than relying on drawer retention.
 await front.reload();
 await front.getByTestId('c09-room-101').click();
 await front.getByTestId('b01-price-adjust-open').click();
 const adjust=front.getByTestId('b01-price-adjust');
 await adjust.getByLabel('差额（元）',{exact:true}).fill('0.01');
 await adjust.getByLabel('改价原因',{exact:true}).fill('验收：未配置额度须由本店授权');
 await adjust.getByRole('alert').getByText(/超过本岗免批额度/).waitFor();
 assert.equal(await b(adjust,'确认改价').isEnabled(),false);
 await screenshot(front,'B01-browser-price-limit-hint');
 await front.reload();
 await front.getByTestId('c09-room-101').click();
 await b(front,'原单办理入住').click();
 const check=front.getByTestId('c09-check-in');
 await check.getByLabel('免押金入住').check();
 await check.getByLabel('房款',{exact:true}).fill('81.20');
 await check.getByLabel('房款渠道',{exact:true}).selectOption('cash');
 await submit(check,'确认入住','/reservations/'+reserved.id+'/check-in');
 await front.reload();
 await front.getByTestId('c09-room-101').click();
 await b(front,'退房预览').click();
 const closure=front.getByTestId('c09-checkout');
 await closure.getByLabel('确认本次收退已核对，退房后房间转待清扫',{exact:true}).check();
 const settled=await submit(closure,'确认退房','/reservations/'+reserved.id+'/check-out');
 assert.equal(settled.externalCents,8120);
 assert.equal(settled.balanceCents,0);
 await screenshot(front,'B01-browser-hourly-checkout');
 await artifact('B01-browser-configuration.json',{saved,quote,mobileSettingsHidden:true,otherUnconfigured:missing.data.code,reserved,settled});
});
