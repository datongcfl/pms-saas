import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import { resolve } from 'node:path';
import pg from 'pg';
import {chromium} from 'playwright';
import {artifact} from './fixture.mjs';
test('B05 environment pins exact source, distinguishes hosted Windows CI from a hotel PC',async()=>{
 const git=args=>{try{return execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{return null;}};
 const top=git(['rev-parse','--show-toplevel']),localCheckout=top!==null&&resolve(top)===resolve(process.cwd());
 const checkoutSha=localCheckout?git(['rev-parse','HEAD']):null,checkoutTree=localCheckout?git(['rev-parse','HEAD^{tree}']):null,candidate=process.env.PMS_B05_CANDIDATE_SHA||checkoutSha;
 if(process.env.GITHUB_ACTIONS==='true'){assert.match(candidate,/^[a-f0-9]{40}$/);assert.match(checkoutTree,/^[a-f0-9]{40}$/);assert.equal(git(['rev-parse',candidate+'^{tree}']),checkoutTree);}
 const url=new URL(process.env.PMS_C02_TEST_ADMIN_URL);assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/^\/pms_c0[1234]_[a-z0-9_]+$/);assert.equal(url.search+url.hash,'');
 const db=new pg.Client({connectionString:url.href});await db.connect();let postgres,encoding;try{postgres=(await db.query('SHOW server_version')).rows[0].server_version;encoding=(await db.query('SHOW server_encoding')).rows[0].server_encoding;}finally{await db.end();}assert.match(postgres,/^17\./);assert.equal(encoding,'UTF8','Unicode application data needs a UTF-8 disposable database');
 const browser=await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});let version;try{version=browser.version();}finally{await browser.close();}
 assert.equal(process.versions.node.split('.')[0],'24');
 await artifact('B05-environment.json',{task:'B05',baseline:'d72392c4a5e522c37a0f1dada7d80a5293772c50',candidate,checkoutSha,checkoutTree,migration:'0019',os:process.platform,arch:process.arch,node:process.version,postgres,encoding,chromium:version,ciRun:process.env.GITHUB_RUN_ID||null,unverified:['hotel Windows machine','receipt printer','historical SQLite migration','real payment','production','B06–B09, S01+']});
});
