import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, NIGHT2, DEPARTURE, artifact, browserDesk, choose, matches, ok, screenshot, seed, signIn } from './fixture.mjs';

const button = (node, name) => node.getByRole('button', { name, exact: true });
const field = (node, label) => node.getByLabel(label, { exact: true });
const post = (page, path, click) => Promise.all([page.waitForResponse(r=>matches(r,'POST',path)), click()]).then(([r])=>r);

test('2B-2 UI transfers paid booking deposit without allowing waiver; missing night requires a confirmed exact zero', {timeout:100000}, async t=>{
  const f=await seed(t), s=f.stores[0];
  const id=await s.book(s.room,DAY,NIGHT2);
  const base='/reservations/'+id;
  ok(await s.admin.post(base.slice(1)+'/folio',{category:'booking_deposit',cents:6500,method:'cash'}));
  const desk=await browserDesk(f,s,{width:390,height:850});
  try {
    await desk.page.getByTestId('c09-room-101').click();
    await button(desk.page,'原单办理入住').click();
    const form=desk.page.getByTestId('c09-check-in');
    assert.equal(await field(form,'免押金入住').isDisabled(),true,'held booking deposit disables the contradictory waiver');
    assert.match(await form.innerText(),/¥65\.00/);
    await screenshot(desk.page,'C09-booking-deposit-transfer');
    const rr=await post(desk.page,base+'/check-in',()=>button(form,'确认入住').click());
    assert.equal(rr.status(),200,await rr.text());
    const receipt=await rr.json();
    assert.equal(receipt.transferredDepositCents,6500);
    assert.equal(receipt.depositWaived,undefined);
    const acct=ok(await s.admin.get(base.slice(1)+'/account'));
    assert.equal(acct.bookingDepositHeldCents,0);
    assert.equal(acct.stayDepositHeldCents,6500);
    assert.equal(acct.externalCents,6500,'internal move cannot create a second cash receipt');
    assert.equal(await button(desk.page,'夜审 / 日核对').count(),0,'front desk cannot see a night audit entry');
  } finally { await desk.context.close(); }

  const owner=await f.browser.newPage({viewport:{width:1024,height:850}});
  try {
    await signIn(owner,f.secondApi,'qa-owner-a'); await choose(owner,s,'店长');
    await owner.getByTestId('c09-room-101').waitFor();
    await button(owner,'夜审 / 日核对').click();
    const form=owner.getByTestId('c09-audit');
    await field(form,'确认核对当日账目并日结').check();
    const first=await post(owner,'/night-audit/run',()=>button(form,'确认执行夜审').click());
    assert.equal(first.status(),200,await first.text()); assert.equal((await first.json()).businessDay,NIGHT2);
    await form.getByText(/有在住房缺当日冻结价/).waitFor();
    assert.equal(await button(form,'确认执行夜审').count(),0);
    assert.match(await form.innerText(),/101 房/);
    assert.ok(await button(form,'确认补锁').isDisabled());
    await screenshot(owner,'C09-night-missing');
    await field(form,'补锁价格（元）').fill('0');
    assert.ok(await button(form,'确认补锁').isDisabled(),'typed amount is not confirmation');
    await form.getByRole('checkbox',{name:/确认仅补锁本营业日/}).check();
    const locked=await post(owner,base+'/night-price',()=>button(form,'确认补锁').click());
    assert.equal(locked.status(),200,await locked.text());
    const lockReceipt=await locked.json();
    assert.equal(lockReceipt.cents,0);
    assert.equal(lockReceipt.stayDate,NIGHT2);
    await field(form,'确认核对当日账目并日结').check();
    const second=await post(owner,'/night-audit/run',()=>button(form,'确认执行夜审').click());
    assert.equal(second.status(),200,await second.text());
    const audit=await second.json();
    assert.equal(audit.postedCents,0); assert.equal(audit.count,1); assert.equal(audit.businessDay,DEPARTURE);
    const rows=(await f.root.query('SELECT stay_date::text AS date,cents::int FROM pms_app.nightly_postings WHERE reservation_id=$1 ORDER BY stay_date',[id])).rows;
    assert.deepEqual(rows,[{date:DAY,cents:s.first},{date:NIGHT2,cents:0}]);
    await artifact('C09-deposit-and-zero-price.json',{lockReceipt,audit,rows});
  } finally { await owner.close(); }
});
