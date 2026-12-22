import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,ok,artifact,dirty,cleaner,signIn,choose,board,eventual,matches,screenshot,reportUri,DAY} from './fixture.mjs';
const roleName={admin:'店长',manager:'值班经理',frontdesk:'前台',housekeeping:'客房'};
async function roomPanel(page,number){await page.getByTestId('c09-room-'+number).click();await page.getByTestId('b03-open').click();await page.getByTestId('b03-room-ops').waitFor();}
async function clickPost(page,selector,path){const [r]=await Promise.all([page.waitForResponse(r=>matches(r,'POST',path)),page.getByTestId(selector).click()]);assert.ok([200,201].includes(r.status()),await r.text());return r.json();}
test('B03 C09 real role entry, accepted operations, Chinese refusals and layout at 1440/1024/390',{timeout:150000},async t=>{
 const f=await seed(t),[s]=f.stores,a=s.admin,clean=await cleaner(f,s,'b03-clean-ui'),{task,id}=await dirty(f,s);
 const other=await s.makeRoom('102');await s.book(other);const results=[];
 for(const role of ['frontdesk','housekeeping','manager','admin']){
  const account=role==='housekeeping'?clean.account:role==='admin'?s.owner:role==='frontdesk'?s.desk:s.manager;
  const context=await f.browser.newContext({viewport:{width:1440,height:960}});const page=await context.newPage(),errors=[];page.setDefaultTimeout(8000);page.on('pageerror',e=>errors.push(e.message));
  try{await signIn(page,s.api,account);await choose(page,s,roleName[role]);await roomPanel(page,'101');
   const impact=page.getByTestId('b03-fault-impact'),text=page.getByTestId('b03-fault-summary');assert.equal(await impact.inputValue(),'');assert.equal(await page.getByTestId('b03-fault-report').isDisabled(),true);
   const manager=['admin','manager'].includes(role);assert.equal(await page.getByTestId('b03-maintenance-toggle').count(),manager?1:0);
   if(role==='frontdesk'){
    await page.getByTestId('b03-assignee').selectOption(clean.id);await clickPost(page,'b03-assign','/cleaning-orders/'+task+'/assign');await page.getByTestId('b03-unassign').waitFor();
    await clickPost(page,'b03-unassign','/cleaning-orders/'+task+'/assign');
   }
   if(role==='housekeeping'){assert.equal(await page.getByTestId('b03-assignee').count(),0);const text=await page.getByTestId('c09-workbench').innerText();assert.doesNotMatch(text,/¥|￥|到店待收|原单办理/);assert.ok(!text.includes(id));}
   await impact.selectOption('advisory');await text.fill('灯罩划痕');const fault=await clickPost(page,'b03-fault-report','/'+reportUri(s.room));
   await page.getByTestId('b03-fault-'+fault.id).waitFor();if(manager){await page.getByTestId('b03-resolution-'+fault.id).fill('更换灯罩');await clickPost(page,'b03-resolve-'+fault.id,'/room-faults/'+fault.id+'/resolve');}
   else assert.equal(await page.getByTestId('b03-resolve-'+fault.id).count(),0);
   for(const width of [1440,1024,390]){await page.setViewportSize({width,height:900});await page.getByTestId('b03-room-ops').waitFor();assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,role+' horizontal overflow at '+width);await screenshot(page,'B03-ui-'+role+'-'+width);results.push({role,width});}
   if(role==='admin'){
    await page.getByTestId('b03-maintenance-begin').fill(DAY+'T07:00');await page.getByTestId('b03-maintenance-end').fill(DAY+'T17:00');
    const maintenance=await clickPost(page,'b03-maintenance-create','/maintenance');await page.getByTestId('b03-maintenance-release-'+maintenance.id).waitFor();
    await clickPost(page,'b03-maintenance-release-'+maintenance.id,'/maintenance/'+maintenance.id+'/release');
    await page.reload();await page.getByTestId('c09-workbench').waitFor();await roomPanel(page,'102');
    const [refused]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/rooms/'+other+'/maintenance-lock')),page.getByTestId('b03-maintenance-toggle').click()]);assert.equal(refused.status(),409);
    await page.getByTestId('b03-result').waitFor();const msg=await page.getByTestId('b03-result').innerText();assert.match(msg,/[\u4e00-\u9fff]/);assert.doesNotMatch(msg,/^\w+(_\w+)+$/);
   }
   assert.deepEqual(errors,[]);assert.ok((await board(a)).rooms.some(x=>x.id===s.room));
  }finally{await context.close();}
 }
 await artifact('B03-browser-results.json',{results,realApiActions:true,javascriptErrors:0,syntheticOnly:true});
});
test('B03 held old-store staff reply and an unsubmitted fault draft cannot enter another store or housekeeping role',{timeout:120000},async t=>{
 const f=await seed(t),[s,s2]=f.stores;
 const account='switch-b03-stores',userId=await f.employee(account,[[s,'frontdesk'],[s2,'housekeeping']]);
 ok(await s2.admin.post('cleaning-confirm-permissions/'+userId,{enabled:true}));await dirty(f,s);await dirty(f,s2);
 const ctx=await f.browser.newContext(),page=await ctx.newPage();page.setDefaultTimeout(8000);
 let ready,release,finished;
 const arrival=new Promise(r=>{ready=r;}),gate=new Promise(r=>{release=r;}),delivery=new Promise(r=>{finished=r;});
 const marker='只属原店的未提交灯罩备注';const atOld='/properties/'+s.scope.propertyId+'/housekeeping/staff';
 let mutations=0;page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/faults'))mutations++;});
 page.on('dialog',d=>d.accept());
 try{
  await signIn(page,s.api,account);await choose(page,s,'前台');
  await page.route('**'+atOld+'?**',async route=>{const real=await route.fetch();ready(await real.json());await gate;try{await route.fulfill({response:real});}catch(e){if(!/abort|closed|canceled|Target/i.test(e.message))throw e;}finally{finished();}});
  await roomPanel(page,'101');const oldDirectory=await arrival;assert.ok(oldDirectory.staff.some(u=>u.userId===s.deskId));
  await page.getByTestId('b03-fault-summary').fill(marker);
  await page.getByRole('dialog').getByRole('button',{name:s2.label,exact:true}).click();
  await page.getByText(s2.label+' · 客房',{exact:true}).waitFor();
  release();await delivery;await roomPanel(page,'101');
  assert.equal(await page.getByTestId('b03-assignee').count(),0);assert.equal(await page.getByTestId('b03-fault-summary').inputValue(),'');assert.equal(await page.getByTestId('b03-maintenance-toggle').count(),0);
  const visible=await page.getByTestId('c09-workbench').innerText();assert.ok(!visible.includes(marker));assert.ok(!visible.includes(s.deskId));assert.equal(mutations,0);
  assert.ok(!(await board(s2.admin)).faults.some(x=>x.summary===marker));
  let original;const path='/properties/'+s2.scope.propertyId+'/'+reportUri(s2.room);
  await page.route('**'+path,async route=>{original=route.request().headers()['idempotency-key'];const real=await route.fetch();assert.equal(real.status(),200);await route.abort();},{times:1});
  await page.getByTestId('b03-fault-impact').selectOption('advisory');await page.getByTestId('b03-fault-summary').fill('合成遥控器待修');await page.getByTestId('b03-fault-report').click();
  const pending=page.getByTestId('c09-pending');await pending.waitFor();assert.ok(original);assert.ok((await pending.innerText()).includes(original));
  await page.reload();await pending.waitFor();const [reply]=await Promise.all([page.waitForResponse(r=>matches(r,'GET','/operations/'+original)),pending.getByRole('button',{name:'查原操作号'}).click()]);
  const receipt=await reply.json();assert.equal(receipt.status,'completed');assert.equal(receipt.result.roomId,s2.room);
  assert.equal(mutations,1,'lost B03 reply must not cause another submission');
  assert.equal((await f.root.query('select count(*)::int n from pms_app.room_faults where room_id=$1',[s2.room])).rows[0].n,1);
  await artifact('B03-role-boundary.json',{actualOldReplyCaptured:true,deliveredAfterShopSwitched:true,oldDraftCleared:true,housekeepingCannotAssign:true,unrequestedWrites:0,oneLostCommittedResponse:true,originalRecovered:true,oneRealFault:true});
 }finally{release();await ctx.close();}
});
