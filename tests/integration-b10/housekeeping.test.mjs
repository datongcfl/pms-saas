import assert from 'node:assert/strict';
import test from 'node:test';
import {full} from '../integration-b08/fixture.mjs';
import {signIn,choose} from '../integration-b02/helpers.mjs';
import {api,freePort,nodeProcess} from '../helpers/process.mjs';

test('B10-2 housekeeping room card opens a 520 drawer, never the booking modal',{timeout:240000},async t=>{
  const f=await full(t),s=f.stores[0];
  const housekeeping='b10-2-housekeeping';
  await f.employee(housekeeping,[[s,'housekeeping']]);
  const port=await freePort(),origin='http://127.0.0.1:'+port;
  const extra=nodeProcess(api,{cwd:process.cwd(),env:{DATABASE_URL:f.dbUrls.web,PMS_IDENTITY_DATABASE_URL:f.dbUrls.auth,PMS_HOST:'127.0.0.1',PMS_PORT:String(port),PMS_ORIGIN:origin}});
  try{
    await extra.waitFor('PMS_API_LISTENING');await extra.waitForPage(origin,'栖云智宿 PMS · 工程底座');
    const hk=await f.browser.newPage({viewport:{width:1440,height:900}});
    try{
      await signIn(hk,origin,housekeeping);await choose(hk,s,'客房');
      await hk.getByTestId('c09-workbench').waitFor();
      await hk.getByTestId('c09-room-101').click();
      const dialog=hk.getByRole('dialog');await dialog.waitFor();
      assert.equal(await dialog.getAttribute('data-variant'),'drawer');
      assert.ok(Math.abs((await dialog.boundingBox()).width-520)<2,'housekeeping detail drawer width');
      assert.equal(await dialog.locator('form.c09-op-columns').count(),0);
    }finally{await hk.close();}
  }finally{
    if(extra.child.exitCode===null)extra.child.kill();
    await extra.exited;
  }
});
