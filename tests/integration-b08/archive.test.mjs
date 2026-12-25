import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import {full,upload,rawGet,ok,PNG} from './fixture.mjs';

test('B08 screenshot archive has a manifest and byte-for-byte hashes for every included image',{timeout:180000},async t=>{
  const f=await full(t),s=f.stores[0];
  const desk=await f.client(s.api,s.scope,s.desk),manager=await f.client(s.api,s.scope,s.manager);
  const a=await upload(desk,'frontdesk','截图一.png'),b=await upload(desk,'frontdesk','截图二.png');
  const made=ok(await desk.post('feedback',{role:'frontdesk',description:'用于截图归档的合成反馈',pageName:'前台工作台',appVersion:'b08-test',attachmentIds:[a.id,b.id]},randomUUID()));
  assert.equal(Boolean(made.feedbackId),true);
  const q=new URLSearchParams({role:'admin',selectionVersion:String(s.admin.selectionVersion)});
  assert.equal((await rawGet(manager,s.admin.prefix+'feedback/screenshots/archive?'+new URLSearchParams({role:'manager',selectionVersion:String(manager.selectionVersion)}))).status,403);
  assert.equal((await rawGet(desk,s.admin.prefix+'feedback/screenshots/archive?'+new URLSearchParams({role:'frontdesk',selectionVersion:String(desk.selectionVersion)}))).status,403);
  const res=await rawGet(s.admin,s.admin.prefix+'feedback/screenshots/archive?'+q);
  assert.equal(res.status,200);assert.match(res.headers['content-type'],/^application\/zip/);
  const zip=await JSZip.loadAsync(Buffer.from(res.bytes));
  const manifest=JSON.parse(await zip.file('manifest.json').async('string'));
  assert.equal(manifest.count,2);assert.equal(manifest.schema,'pms-b08-screenshot-archive-v1');
  const expectedSha=createHash('sha256').update(Buffer.from(PNG,'base64')).digest('hex');
  for(const item of manifest.items){
    assert.equal(String(item.sha256),expectedSha);assert.equal(item.bytes,Buffer.from(PNG,'base64').length);
    const data=await zip.file(item.path).async('nodebuffer');
    assert.equal(createHash('sha256').update(data).digest('hex'),item.sha256);
    assert.equal(Boolean([a.id,b.id].includes(item.attachmentId)),true);
  }
  assert.deepEqual(manifest.items.map(x=>x.attachmentId).sort(),[a.id,b.id].sort());
  assert.equal(JSON.stringify(manifest).includes('synthetic-b02-employee'),false);
  await f.root.query("UPDATE pms_app.attachments SET sha256=$1 WHERE id=$2",['0'.repeat(64),a.id]);
  const bad=await rawGet(s.admin,s.admin.prefix+'feedback/screenshots/archive?'+q);assert.equal(bad.status,409,'corrupt bytes must not produce a complete archive');
});
