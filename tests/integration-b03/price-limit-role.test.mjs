import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {seed,ok,noWrite,signIn,choose,matches,artifact} from './fixture.mjs';

test('0017 price-limit target role is independent of the operator and the receipt lookup role', {timeout:120000},async t=>{
  const f=await seed(t),s=f.stores[0],a=s.admin;
  const page=await f.browser.newPage({viewport:{width:1024,height:768}});
  await signIn(page,s.api,s.owner);await choose(page,s,'店长');
  await page.getByTestId('b01-settings-open').click();
  const limits=page.getByTestId('b01-price-limit');
  for(const [role,yuan,limitCents] of [['frontdesk','30',3000],['manager','50',5000]]){
    await page.getByLabel('改价岗位').selectOption(role);
    await limits.getByLabel('免批额度（元）').fill(yuan);
    const [saved]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/price-limits')),
      limits.getByRole('button',{name:'保存改价额度'}).click()]);
    assert.equal(saved.status(),200,await saved.text());
    assert.deepEqual(await saved.json(),{role,limitCents,revision:1});
  }
  const dualName='b03-admin-desk',desk=await f.client(f.firstApi,s.scope,s.desk);
  await f.employee(dualName,[[s,'frontdesk'],[s,'admin']]);
  const dual=await f.client(f.secondApi,s.scope,dualName),id=randomUUID();
  const update={role:'frontdesk',limitCents:3001,revision:1};
  const receipt=ok(await dual.post('price-limits',update,id));
  assert.deepEqual(receipt,{role:'frontdesk',limitCents:3001,revision:2});
  assert.deepEqual(ok(await dual.post('price-limits',update,id)),receipt);
  const lookup=role=>dual.get('operations/'+id,{command:'b01.price_limit',role});
  assert.deepEqual(ok(await lookup('admin')),{status:'completed',result:receipt});
  assert.equal((await lookup('frontdesk')).status,403,'receipt role is still a working role');
  await noWrite(f.root,()=>a.post('price-limits',{...update,role:'housekeeping'}),422,'INVALID_B01_INPUT');
  await noWrite(f.root,()=>desk.post('price-limits',update),403,'STORE_ADMIN_REQUIRED');
  assert.deepEqual(ok(await a.get('price-limits')).limits,[receipt,{role:'manager',limitCents:5000,revision:1}]);
  assert.deepEqual(ok(await f.stores[1].admin.get('price-limits')).limits,[]);
  await artifact('B03-price-limit-role.json',{schema:'0017',browserAmountsCents:[3000,5000],dualRevision:receipt.revision,
    invalidTarget:422,nonAdmin:403,nonAdminReceipt:403,otherStoreUnchanged:true});
});
