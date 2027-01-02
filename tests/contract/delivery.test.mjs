import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {defineBuild} from '../../scripts/build-version.mjs';

const read = path => readFileSync(new URL('../../'+path, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const workflow = read('.github/workflows/c01-ci.yml').replaceAll('\r\n','\n');
test('default start, preview and build include the desk and keep the compatibility target explicit', ()=>{
  const {scripts} = pkg;
  assert.equal(scripts.start, scripts['start:desk']);
  assert.match(scripts.start, /dist\/desk\/server/);
  assert.match(scripts.preview, /vite\.desk\.config/);
  assert.match(scripts.build, /build:compat && npm run build:desk/);
  assert.match(scripts['test:desk'], /tests\/desk/);
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].version, pkg.version);
  for(const entry of ['web','desk']){
    const label = JSON.parse(defineBuild(entry).__PMS_BUILD__);
    assert.ok(label.startsWith(entry+'@'+pkg.version+'+'));
    assert.ok(label.length<=30);
  }
});

test('desk regressions run in both B08 jobs and every parallel CI suite participates in the protected check', ()=>{
  const jobs = [...workflow.split('\njobs:\n')[1].matchAll(/^  ([a-z][\w-]*):\s*$/gm)]
    .map(m=>m[1]).filter(k=>k!=='linux');
  const needs = workflow.match(/^  linux:\n    if: always\(\)\n    needs: \[([^\]]+)\]/m);
  assert.ok(needs,'linux must aggregate parallel jobs even on failure');
  assert.deepEqual(needs[1].split(', ').sort(),jobs.sort());
  // Comparing needs with declared jobs alone misses a merge that drops
  // both S06 jobs together with their dependencies.
  if(existsSync(new URL('../integration-s06/',import.meta.url))||
     existsSync(new URL('../../db/migrations/0031-store-maintenance.up.sql',import.meta.url))){
    for(const name of ['linux-s06','windows-s06'])assert.ok(jobs.includes(name),'missing '+name);
  }
  for(const name of ['linux-b08','windows-b08']){
    const block = workflow.split('\n  '+name+':\n')[1].split(/\n  [\w-]+:\n/)[0];
    assert.match(block,/npm run test:desk/);
    assert.match(block,/npm run test:integration:b08/);
  }
});

test('the actual CI summary rejects missing, failed, cancelled or skipped jobs', ()=>{
  const script = workflow.split("node <<'JS'\n").at(-1).split('\n          JS')[0];
  const check = results => spawnSync(process.execPath, ['-e',script],{
    env:{...process.env,RESULTS:JSON.stringify(results)}
  }).status;
  const ok = {result:'success'};
  assert.equal(check({a:ok,b:ok}),0);
  assert.equal(check({}),1);
  for(const result of ['failure','cancelled','skipped'])assert.equal(check({a:ok,b:{result}}),1);
});
