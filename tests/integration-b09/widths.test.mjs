import assert from 'node:assert/strict';
import test from 'node:test';
import {full} from '../integration-b08/fixture.mjs';
import {signIn,choose} from '../integration-b02/helpers.mjs';
import {preview,begin,hand,PASS} from '../integration-b05/fixture.mjs';
import {api,freePort,nodeProcess} from '../helpers/process.mjs';

const widths=[1440,1024,390];
async function noOverflow(page,label,width){
  const r=await page.evaluate(()=>({
    scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,
    dialogs:[...document.querySelectorAll('dialog[open]')].map(d=>({scroll:d.scrollWidth,client:d.clientWidth})),
  }));
  assert.ok(r.scroll<=r.client+1,`${label} ${width}: page overflow ${r.scroll} > ${r.client}`);
  for(const dialog of r.dialogs)assert.ok(dialog.scroll<=dialog.client+1,`${label} ${width}: dialog overflow ${dialog.scroll} > ${dialog.client}`);
}
async function closeDialog(page){
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'关闭操作'}).click();
  await dialog.waitFor({state:'detached'});
}

test('B09 every role and three widths keep the real workbench panels visible without page overflow',{timeout:600000},async t=>{
  const f=await full(t),s=f.stores[0];
  const housekeeping='b09-width-hk';
  await f.employee(housekeeping,[[s,'housekeeping']]);
  await begin(s.admin,0,'admin');
  const handed=await s.admin.post('shifts/handover',hand(await preview(s.admin,'admin'),s.deskId,PASS,0,'admin'));
  assert.equal(handed.status,200);
  const shiftId=(await f.root.query('SELECT shift_id FROM pms_app.shift_closures ORDER BY closed_at DESC LIMIT 1')).rows[0].shift_id;
  const port=await freePort(),origin='http://127.0.0.1:'+port;
  const extra=nodeProcess(api,{cwd:process.cwd(),env:{DATABASE_URL:f.dbUrls.web,PMS_IDENTITY_DATABASE_URL:f.dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
  try {
    await extra.waitFor('PMS_API_LISTENING');await extra.waitForPage(origin,'栖云智宿 PMS · 工程底座');
    const login=await f.browser.newPage({viewport:{width:390,height:900}});
    try{await login.goto(origin);await login.getByRole('textbox',{name:'账号',exact:true}).waitFor();await noOverflow(login,'登录页',390);}finally{await login.close();}
    for(const [role,account,label] of [['admin',s.owner,'店长'],['manager',s.manager,'值班经理'],['frontdesk',s.desk,'前台'],['housekeeping',housekeeping,'客房']]){
      const page=await f.browser.newPage({viewport:{width:1440,height:900}});
      try{
        await signIn(page,origin,account);await choose(page,s,label);
        for(const width of widths){
          await page.setViewportSize({width,height:900});
          await page.getByTestId('c09-workbench').waitFor();
          await page.getByTestId('c09-room-101').waitFor();
          await noOverflow(page,label+' 房态',width);
          await page.getByTestId('b08-feedback-open').click();
          await page.getByTestId('b08-feedback').waitFor();
          await noOverflow(page,label+' 问题反馈',width);
          await closeDialog(page);
          if(role==='housekeeping'){
            assert.equal(await page.getByTestId('b09-unsettled-open').count(),0);
            assert.equal(await page.getByTestId('b05-open').count(),0);
            assert.equal(await page.getByTestId('b06-open').count(),0);
          }else{
            await page.getByTestId('b09-unsettled-open').click();
            await page.getByTestId('b09-frontdesk').waitFor();
            await page.getByTestId('b09-counts').waitFor();
            await noOverflow(page,label+' 未结清',width);
            await closeDialog(page);
            await page.getByTestId('b05-open').click();
            await page.getByTestId('b05-history').waitFor();
            await page.getByTestId('b05-history').locator('button').first().click();
            await page.getByTestId('b05-detail-open-'+shiftId).click();
            await page.getByTestId('b05-shift-detail').waitFor();
            await page.getByTestId('b05-shift-export').waitFor();
            await noOverflow(page,label+' 班次明细',width);
            await closeDialog(page);
            if(role==='admin'||role==='manager'){
              await page.getByTestId('b06-open').click();
              await page.getByTestId('b08-export-panel').waitFor();
              await page.getByTestId('b08-export-submit').waitFor();
              await noOverflow(page,label+' 报表导出',width);
              await page.locator('.c09-top .c09-view-switch').getByRole('button',{name:'今日房态',exact:true}).click();
              await page.getByTestId('c09-room-101').waitFor();
            }else{
              assert.equal(await page.getByTestId('b06-open').count(),0);
              assert.equal(await page.getByTestId('b08-export-panel').count(),0);
            }
          }
        }
      }finally{await page.close();}
    }
  } finally {
    if(extra.child.exitCode===null)extra.child.kill();
    await extra.exited;
  }
});
