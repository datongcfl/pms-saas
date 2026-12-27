import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runPgCtl} from '../../ops/staging/pgctl.mjs';
test('pg_ctl launcher handles a finite parent independently of inherited file handles',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'preview ctl path ')),output=join(dir,'private output.log'),release=join(dir,'release'),finished=join(dir,'finished');
 try{
  const descendant="const fs=require('node:fs');const [release,finished]=process.argv.slice(1);const start=Date.now();function poll(){if(fs.existsSync(release)){fs.writeFileSync(finished,'done');return;}if(Date.now()-start<12000)setTimeout(poll,30);}poll();";
  const parent="const{spawn}=require('node:child_process');const p=spawn(process.execPath,['-e',...process.argv.slice(1)],{stdio:'inherit',windowsHide:true});p.unref();console.log('parent finished');";
  assert.equal(await runPgCtl(process.execPath,['-e',parent,descendant,release,finished],output,7000),'success');
  assert.equal(existsSync(finished),false);
  assert.match(readFileSync(output,'utf8'),/parent finished/);
  writeFileSync(release,'release');
  for(let i=0;i<100&&!existsSync(finished);i++)await new Promise(r=>setTimeout(r,30));
  assert.ok(existsSync(finished),'descendant really held the inherited files beyond parent exit');
  assert.equal(await runPgCtl(process.execPath,['-e','process.exit(5)'],output,1000),'exit');
  assert.equal(await runPgCtl(process.execPath,['-e','setTimeout(()=>{},9000)'],output,150),'timeout');
  assert.equal(await runPgCtl(join(dir,'missing binary'),[],output,1000),'error');
 }finally{writeFileSync(release,'release');for(let i=0;i<100&&!existsSync(finished);i++)await new Promise(r=>setTimeout(r,30));rmSync(dir,{recursive:true,force:true});}
});
