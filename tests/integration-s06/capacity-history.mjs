import assert from 'node:assert/strict';
export async function checkCurrentSchema(f){
 const currentSchema=(await f.root.query('SELECT max(version) AS version FROM pms_meta.schema_migrations')).rows[0].version;
 assert.equal(currentSchema,'0031','run the pressure test on the approved migration, not its predecessor');
 for(const scope of [f.S,f.T,f.U]){
  const states=await f.root.query('SELECT enabled FROM pms_maintenance.states WHERE tenant_id=$1 AND property_id=$2',[scope.tenantId,scope.propertyId]);
  assert.deepEqual(states.rows,[{enabled:false}],'ordinary capacity workload requires maintenance disabled for each store');
 }
 return currentSchema;
}
// Synthetic terminal rows only, on the temporary database built by the guarded fixture.
export async function fillHistory(db,s,historyN=10000){
 await db.query('BEGIN');try{
  await db.query("select set_config('pms.maintenance_write_version','0031',true),set_config('pms.b01_write_version','0015',true),set_config('pms.b02_write_version','0016',true),set_config('pms.recovery_write_version','0030',true),set_config('pms.settlement_write_version','0011',true),set_config('pms.business_write_version','0013',true),set_config('pms.linked_write_version','0012',true),set_config('pms.reservation_write_version','0008',true),set_config('pms.pricing_write_version','0009',true)");
  await db.query(`INSERT INTO pms_app.reservations(tenant_id,property_id,id,room_type_id,held_room_id,assigned_room_id,begin_at,end_at,blocked_until,kind,channel,channel_order_no,status)
   SELECT $1,$2,gen_random_uuid(),$3,$4,$4,TIMESTAMPTZ '2026-03-01 04:00:00+00',TIMESTAMPTZ '2026-03-02 04:00:00+00',TIMESTAMPTZ '2026-03-02 04:00:00+00','overnight','FIXTURE','S06-HIST-'||i,'cancelled' FROM generate_series(1,$5::int) q(i)`,
   [s.scope.tenantId,s.scope.propertyId,s.h.type,s.rooms[0],historyN]);await db.query('COMMIT');
 }catch(e){await db.query('ROLLBACK');throw e;}
}
