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
  const held=Promise.withResolvers(), release=Promise.withResolvers();
  try {
    await signIn(owner,f.secondApi,'qa-owner-a'); await choose(owner,s,'店长');
    await owner.getByTestId('c09-room-101').waitFor();
    const previewFor = businessDay => owner.waitForResponse(async response =>
      matches(response,'GET','/night-audit/preview') && response.ok() && (await response.json()).businessDay===businessDay);
    const [initial] = await Promise.all([previewFor(DAY),button(owner,'夜审 / 日核对').click()]);
    const form=owner.getByTestId('c09-audit');
    const auditConfirm=field(form,'确认核对当日账目并日结');
    const runAudit=button(form,'确认执行夜审');
    await auditConfirm.check();
    const boardUrl = '**/properties/'+s.scope.propertyId+'/workbench?*';
    let boardHeld=false;
    await owner.route(boardUrl,async route=>{
      if (boardHeld) { await route.continue(); return; }
      const actual=await route.fetch();
      if (!boardHeld&&actual.ok()&&(await actual.json()).businessDay===NIGHT2) {
        boardHeld=true;
        held.resolve();
        await release.promise;
      }
      await route.fulfill({response:actual});
    });
    const [first,missingSnapshot]=await Promise.all([
      post(owner,'/night-audit/run',()=>runAudit.click()),previewFor(NIGHT2),
    ]);
    assert.equal(first.status(),200,await first.text()); assert.equal((await first.json()).businessDay,NIGHT2);
    const missing=await missingSnapshot.json();
    assert.equal(missing.ready,false);
    assert.notEqual(missing.previewVersion,(await initial.json()).previewVersion);
    assert.deepEqual(missing.missingPrices.map(x=>[x.reservationId,x.roomNo,x.stayDate]),[[id,'101',NIGHT2]]);
    const rowLabel='101 房 · '+NIGHT2;
    const row=form.getByRole('heading',{name:rowLabel,exact:true});
    await row.waitFor();
    await form.getByText(/有在住房缺当日冻结价/).waitFor();
    assert.equal(await runAudit.count(),0);
    assert.ok(await button(form,'确认补锁').isDisabled());
    await held.promise;
    assert.match(await owner.getByTestId('c09-day').innerText(),new RegExp(DAY));
    const amount=field(form,'补锁价格（元）');
    await amount.fill('0');
    await owner.evaluate(label=>{
      const present=()=>Array.from(document.querySelectorAll('[data-testid="c09-audit"] h4')).some(h=>h.textContent===label);
      window.c09MissingWasRemoved=false;
      const observer=new MutationObserver(records=>{
        if(!present()||records.some(r=>[...r.removedNodes].some(node=>node instanceof Element&&
          (node.matches('h4')&&node.textContent===label||[...node.querySelectorAll('h4')].some(h=>h.textContent===label))))) {
          window.c09MissingWasRemoved=true;
        }
      });
      observer.observe(document.body,{childList:true,subtree:true});
      window.c09ObserveStop=()=>observer.disconnect();
    },rowLabel);
    release.resolve();
    await owner.getByTestId('c09-day').and(owner.getByText('营业日 '+NIGHT2,{exact:true})).waitFor();
    assert.equal(await owner.getByTestId('c09-store').innerText(),s.label);
    assert.ok(await row.isVisible(),'the same authoritative missing row remains as the board catches up');
    assert.equal(await owner.evaluate(()=>{ window.c09ObserveStop();return window.c09MissingWasRemoved; }),false);
    assert.equal(await amount.inputValue(),'0','board refresh must not discard the entered value');
    await owner.unrouteAll({behavior:'wait'});
    assert.equal(await runAudit.count(),0);
    assert.ok(await button(form,'确认补锁').isDisabled(),'typed amount is not confirmation');
    await screenshot(owner,'C09-night-missing');
    await form.getByRole('checkbox',{name:/确认仅补锁本营业日/}).check();
    const locked=await post(owner,base+'/night-price',()=>button(form,'确认补锁').click());
    assert.equal(locked.status(),200,await locked.text());
    const lockReceipt=await locked.json();
    assert.equal(lockReceipt.cents,0);
    assert.equal(lockReceipt.stayDate,NIGHT2);
    await auditConfirm.waitFor();
    assert.equal(await auditConfirm.isChecked(),false,'a new preview never inherits the earlier confirmation');
    assert.equal(await runAudit.isDisabled(),true);
    await auditConfirm.check();
    const second=await post(owner,'/night-audit/run',()=>button(form,'确认执行夜审').click());
    assert.equal(second.status(),200,await second.text());
    const audit=await second.json();
    assert.equal(audit.postedCents,0); assert.equal(audit.count,1); assert.equal(audit.businessDay,DEPARTURE);
    const rows=(await f.root.query('SELECT stay_date::text AS date,cents::int FROM pms_app.nightly_postings WHERE reservation_id=$1 ORDER BY stay_date',[id])).rows;
    assert.deepEqual(rows,[{date:DAY,cents:s.first},{date:NIGHT2,cents:0}]);
    await artifact('C09-deposit-and-zero-price.json',{lockReceipt,audit,rows});
  } finally { release.resolve();await owner.unrouteAll({behavior:'wait'});await owner.close(); }
});
