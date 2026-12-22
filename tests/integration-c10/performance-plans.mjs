import assert from 'node:assert/strict';

// Use the exact captured product SQL and the actual migrated history function's
// inner SELECT. Keep normal planner settings, EXPLAIN ANALYZE only. Deliberately
// run the read-only plan probes as the migration owner, which is the history
// projection's execution identity. This does not replace the runtime/UI check.
export async function plans(root, scope, actorAccount, captured, cursor=null) {
  const {rows:[{owner, definition}]}=await root.query(
    "SELECT pg_get_userbyid(proowner) owner, pg_get_functiondef(oid) definition FROM pg_proc WHERE oid='pms_app.c09_history_page(uuid)'::regprocedure");
  assert.match(owner,/^[a-z][a-z0-9_]{0,62}$/);
  const {rows:[actor]}=await root.query("SELECT id FROM pms_app.users WHERE account_name=$1",[actorAccount]);
  assert.ok(actor);
  const source=definition.match(/RETURN QUERY (SELECT to_jsonb\(page\)[\s\S]*?\) page);/);
  assert.ok(source,'real history projection SQL was not found');
  const history=source[1].replace(/\btenant_id=t\b/,'tenant_id=$1::uuid')
    .replace(/\bproperty_id=p\b/,'property_id=$2::uuid').replace(/\bafter_id\b/g,'$3::uuid');
  const [t,p]=[scope.tenantId,scope.propertyId];
  assert.deepEqual(captured.params.slice(0,2),[t,p]);
  async function explain(sql,values) {
    const {rows:[row]}=await root.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,values);
    return row['QUERY PLAN'][0];
  }
  await root.query('BEGIN READ ONLY');
  try {
    await root.query('SET LOCAL ROLE '+owner);
    await root.query("SELECT set_config('pms.tenant_id',$1,true),set_config('pms.property_id',$2,true),set_config('pms.actor_id',$3,true)",[t,p,actor.id]);
    const board=await explain(captured.board,captured.params);
    const historyArgs=[t,p,cursor];
    const historyFirst=await explain(history,[t,p,null]);
    const historyAfter=cursor===null?null:await explain(history,historyArgs);
    return {board,historyFirst,historyAfter};
  } finally {
    await root.query('ROLLBACK');
  }
}

export function reservationScans(explanation) {
  const result=[];
  const visit=(node)=>{
    if(node['Relation Name']==='reservations'||node['Index Name']?.startsWith('c09_')) {
      result.push({node:node['Node Type'],relation:node['Relation Name']??null,index:node['Index Name']??null,
        actualRows:node['Actual Rows'],loops:node['Actual Loops'],
        sharedHit:node['Shared Hit Blocks'],sharedRead:node['Shared Read Blocks'],
        removedByFilter:node['Rows Removed by Filter']??0});
    }
    for(const child of node.Plans??[])visit(child);
  };
  visit(explanation.Plan);
  return result;
}
