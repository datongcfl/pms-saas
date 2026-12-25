import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,snapshot,stopWorker,ok} from '../integration-b02/helpers.mjs';
import {nodeProcess,migrations} from '../helpers/process.mjs';
import {PNG} from './fixture.mjs';

test('B08 0023 upgrade preserves every existing pms_app row; only the five new tables are added',{timeout:120000},async t=>{
  let before,after;
  const f=await seed(t,{bootstrapEvidence:false,migrateBeyondB02:async({root,ownerUrl,cwd})=>{
    let r=await nodeProcess(migrations,{cwd,args:['up','0022'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(r.code,0,r.stderr);
    before=await snapshot(root);
    r=await nodeProcess(migrations,{cwd,args:['up','0023'],env:{DATABASE_URL:ownerUrl}}).exited;
    assert.equal(r.code,0,r.stderr);
    after=await snapshot(root);
    for(const [name,rows] of Object.entries(before)) assert.deepEqual(after[name],rows,'0023 changed existing table '+name);
    const added=Object.keys(after).filter(name=>!(name in before)).sort();
    assert.deepEqual(added,['attachment_deletion_jobs','attachment_tickets','attachments','feedback_reports','report_exports']);
    for(const name of added) assert.deepEqual(after[name],[],name+' must start empty');
  }});
  await stopWorker(f);
  assert.equal((await f.root.query('SELECT max(version) v FROM pms_meta.schema_migrations')).rows[0].v,'0023');
  const s=f.stores[0],desk=await f.client(s.api,s.scope,s.desk);
  const uploaded=ok(await desk.post('attachments',{role:'frontdesk',originalName:'upgrade.png',mimeType:'image/png',dataBase64:PNG}));
  assert.ok(uploaded.id);
});
