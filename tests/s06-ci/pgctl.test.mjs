import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runPgCtl} from '../../ops/staging/pgctl.mjs';
test('pg_ctl launcher handles a finite parent independently of inherited file handles',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'preview ctl path ')),output=join(dir,'private output.log'),ready=join(dir,'ready'),release=join(dir,'release'),finished=join(dir,'finished');
 const descendant=join(dir,'descendant.cjs'),parent=join(dir,'parent.cjs');
 try{
  // Use genuine script files, not a nested eval argument, and wait for the
  // child itself to prove it started and wrote through its inherited stdout.
  writeFileSync(descendant,`const fs=require('node:fs');
const [ready,release,finished]=process.argv.slice(2);
fs.writeSync(1,'descendant ready\\n');
fs.writeFileSync(ready,'ready');
const start=Date.now();
function poll(){
 if(fs.existsSync(release)){
  fs.writeSync(1,'descendant released\\n');
  fs.writeFileSync(finished,'done');return;
 }
 if(Date.now()-start<12000)setTimeout(poll,30);
}
poll();`);
  writeFileSync(parent,`const fs=require('node:fs');const {spawn}=require('node:child_process');
const [descendant,ready,...args]=process.argv.slice(2);
// The child must survive parent exit and own the inherited file descriptors.
const p=spawn(process.execPath,[descendant,ready,...args],{stdio:['ignore','inherit','inherit'],detached:true,windowsHide:true});
p.once('error',()=>process.exit(3));p.once('exit',()=>process.exit(4));p.unref();
const start=Date.now();function poll(){
 if(fs.existsSync(ready)){fs.writeSync(1,'parent finished\\n');return;}
 if(Date.now()-start>=6000){process.exit(5);return;}
 setTimeout(poll,30);
}
poll();`);
  assert.equal(await runPgCtl(process.execPath,[parent,descendant,ready,release,finished],output,7000),'success');
  assert.equal(readFileSync(ready,'utf8'),'ready');
  assert.equal(existsSync(finished),false);
  const before=readFileSync(output,'utf8');
  assert.match(before,/descendant ready\r?\nparent finished/);
  assert.doesNotMatch(before,/descendant released/);
  writeFileSync(release,'release');
  for(let i=0;i<100&&!existsSync(finished);i++)await new Promise(r=>setTimeout(r,30));
  assert.equal(readFileSync(finished,'utf8'),'done','descendant really held the inherited files beyond parent exit');
  assert.match(readFileSync(output,'utf8'),/parent finished\r?\ndescendant released/);
  assert.equal(await runPgCtl(process.execPath,['-e','process.exit(5)'],output,1000),'exit');
  assert.equal(await runPgCtl(process.execPath,['-e','setTimeout(()=>{},9000)'],output,150),'timeout');
  assert.equal(await runPgCtl(join(dir,'missing binary'),[],output,1000),'error');
 }finally{writeFileSync(release,'release');for(let i=0;i<100&&!existsSync(finished);i++)await new Promise(r=>setTimeout(r,30));rmSync(dir,{recursive:true,force:true});}
});
