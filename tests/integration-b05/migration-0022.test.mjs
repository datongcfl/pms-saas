import test from 'node:test';
import assert from 'node:assert/strict';
import {makeFixture,snap} from '../integration-2b1/helpers.mjs';

test('0021 to 0022 migration only adds fixed read projections and changes no application row',{timeout:180000},async t=>{
 const f=await makeFixture(t);await f.upgrade('0021');
 const before=await snap(f.root);
 await f.upgrade('0022');
 assert.deepEqual(await snap(f.root),before,'0022 must not rewrite application rows');
 const fns=(await f.root.query(`select p.proname,p.prosecdef from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='pms_app' and p.proname in ('b05_shift_totals','b05_pending_totals') order by p.proname`)).rows;
 assert.deepEqual(fns,[{proname:'b05_pending_totals',prosecdef:true},{proname:'b05_shift_totals',prosecdef:true}]);
 assert.equal((await f.root.query("select count(*)::int n from pms_meta.schema_migrations where version='0022'")).rows[0].n,1);
 assert.equal((await f.root.query("select has_function_privilege('public','pms_app.b05_shift_totals(uuid)'::regprocedure,'EXECUTE') h")).rows[0].h,false);
 assert.equal((await f.root.query("select has_function_privilege('pms_web_runtime','pms_app.b05_shift_totals(uuid)'::regprocedure,'EXECUTE') h")).rows[0].h,true);
 assert.equal((await f.root.query("select has_function_privilege('public','pms_app.b05_pending_totals(uuid)'::regprocedure,'EXECUTE') h")).rows[0].h,false);
 assert.equal((await f.root.query("select has_function_privilege('pms_web_runtime','pms_app.b05_pending_totals(uuid)'::regprocedure,'EXECUTE') h")).rows[0].h,true);
});
