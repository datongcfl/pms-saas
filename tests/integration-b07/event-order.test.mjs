import test from 'node:test';
import assert from 'node:assert/strict';
import {makeFixture,ok} from '../integration-2b1/helpers.mjs';

// Hold the first legitimate command after its outbox insert, at the final
// operation receipt. Observe database lock state, not elapsed-time guesses.
test('same-store cursor follows commit visibility and rollback creates neither a notification nor a hole',{timeout:60000},async t=>{
  const f=await makeFixture(t);await f.upgrade('0021');
  const [first,other]=await Promise.all([f.open(),f.open()]);
  const [a,b,c]=await Promise.all([f.client(first,f.S),f.client(other,f.S),f.client(other,f.T)]);
  const create=(client,code)=>client.catalog('floor.create',{code,displayName:'Synthetic '+code});
  const state=async(scope)=>(await f.root.query(`SELECT e.seq::int n,o.subject_id AS subject FROM pms_app.b07_events e
    JOIN pms_app.outbox o ON (o.tenant_id,o.property_id,o.id)=(e.tenant_id,e.property_id,e.event_id)
    WHERE (e.tenant_id,e.property_id)=($1,$2) ORDER BY e.seq`,[scope.tenantId,scope.propertyId])).rows;
  await f.root.query(`CREATE FUNCTION pms_app.b07_test_commit_gate() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.command='catalog.floor.create' AND NEW.input->>'code'='HOLD' THEN PERFORM pg_advisory_xact_lock(70721,19); END IF;
      IF NEW.command='catalog.floor.create' AND NEW.input->>'code'='ABORT' THEN RAISE EXCEPTION 'synthetic final-step failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER b07_test_commit_gate BEFORE UPDATE OF result ON pms_app.operations
    FOR EACH ROW EXECUTE FUNCTION pms_app.b07_test_commit_gate()`);
  const waits=async(sql)=>{
    for(let i=0;i<80;i++){
      if((await f.root.query(sql)).rows[0]?.ok)return;
      await new Promise(r=>setTimeout(r,8));
    }
    assert.fail('expected transaction lock was not observed');
  };
  let one,two,elsewhere;
  await f.root.query('SELECT pg_advisory_lock(70721,19)');
  try{
    one=create(a,'HOLD');
    await waits("SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND classid=70721 AND objid=19 AND NOT granted) AS ok");
    two=create(b,'SECOND');elsewhere=create(c,'OTHER');
    await waits(`SELECT EXISTS(SELECT FROM pg_locks w JOIN pg_locks g ON g.locktype='transactionid' AND w.transactionid=g.transactionid AND g.granted
       JOIN pg_locks barrier ON barrier.pid=g.pid AND barrier.locktype='advisory' AND barrier.classid=70721 AND barrier.objid=19 AND NOT barrier.granted
       WHERE w.locktype='transactionid' AND NOT w.granted) AS ok`);
    ok(await elsewhere);
    assert.deepEqual(await state(f.S),[]);assert.equal((await state(f.T)).length,1);
  }finally{await f.root.query('SELECT pg_advisory_unlock(70721,19)');}
  const [x,y]=(await Promise.all([one,two])).map(ok);
  assert.deepEqual(await state(f.S),[{n:1,subject:x.id},{n:2,subject:y.id}]);
  const failed=await create(a,'ABORT');assert.ok(failed.status>=500);
  const z=ok(await create(a,'LAST'));
  assert.deepEqual(await state(f.S),[{n:1,subject:x.id},{n:2,subject:y.id},{n:3,subject:z.id}]);
  assert.equal((await f.root.query("SELECT count(*)::int n FROM pms_app.floors WHERE code='ABORT'")).rows[0].n,0);
});
