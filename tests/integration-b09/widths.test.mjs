import assert from 'node:assert/strict';
import test from 'node:test';
import {full} from '../integration-b08/fixture.mjs';
import {signIn,choose} from '../integration-b02/helpers.mjs';
import {api,freePort,nodeProcess} from '../helpers/process.mjs';

test('B09 every role can open feedback at desktop, tablet and phone widths',{timeout:240000},async t=>{
  const f=await full(t),s=f.stores[0];
  const housekeeping='b09-width-hk';
  await f.employee(housekeeping,[[s,'housekeeping']]);
  const port=await freePort(),origin='http://127.0.0.1:'+port;
  const extra=nodeProcess(api,{cwd:process.cwd(),env:{DATABASE_URL:f.dbUrls.web,PMS_IDENTITY_DATABASE_URL:f.dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
  try {
  await extra.waitFor('PMS_API_LISTENING');await extra.waitForPage(origin,'栖云智宿 PMS · 工程底座');
  for(const [account,label] of [[s.owner,'店长'],[s.manager,'值班经理'],[s.desk,'前台'],[housekeeping,'客房']]){
    const page=await f.browser.newPage({viewport:{width:1440,height:900}});
    try{
      await signIn(page,origin,account);await choose(page,s,label);
      await page.getByTestId('b08-feedback-open').waitFor();
      await page.getByTestId('b08-feedback-open').click();
      await page.getByTestId('b08-feedback').waitFor();
      for(const width of [1024,390]){
        await page.setViewportSize({width,height:900});
        await page.getByTestId('b08-feedback').getByLabel('问题描述').waitFor({state:'visible'});
        assert.equal(await page.getByTestId('b08-feedback-open').isVisible(),true,label+' '+width);
      }
    }finally{await page.close();}
  }
  } finally {
    if(extra.child.exitCode===null)extra.child.kill();
    await extra.exited;
  }
});
