import type { PoolClient } from 'pg';

export type Store = {tenantId:string; propertyId:string};
const day = 86400000;
const china = 8*3600000;

// Distinct lock mode/key namespaces: a type gate holds against room enable,
// disable and static maintenance mutations; day locks serialize overlapping
// room-night decisions while non-overlapping dates of a type can run together.
export async function lockRoomType(tx: PoolClient, scope: Store,typeId:string, exclusive = false) {
  const key=['c06-type',scope.tenantId,scope.propertyId,typeId].join('/');
  await tx.query(exclusive
    ? 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))'
    : 'SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',[key]);
}
export async function lockRoomNights(tx: PoolClient, scope: Store, typeId:string, begin:string, until:string) {
  const first=Math.floor((Date.parse(begin)+china)/day);
  const end=Math.floor((Date.parse(until)+china-1)/day);
  // Hash ordering rather than date ordering also stays deterministic in
  // the unlikely event different advisory lock namespaces hash identically.
  const keys=Array.from({length:end-first+1},(_,i)=>
    ['c06-night',scope.tenantId,scope.propertyId,typeId,first+i].join('/'));
  const hashes=await tx.query<{ id:string }>(
    'SELECT DISTINCT hashtextextended(key,0)::text id FROM unnest($1::text[]) AS key ORDER BY id',[keys]);
  for(const row of hashes.rows) await tx.query('SELECT pg_advisory_xact_lock($1::bigint)',[row.id]);
}
export async function requireUnoccupiedRoom(tx:PoolClient,scope:Store,roomId:string,typeId:string,stateReady=false) {
  await lockRoomType(tx,scope,typeId,true);
  const {rows:[row]}=await tx.query<{ occupied:boolean }>(`SELECT EXISTS(
    SELECT FROM pms_app.reservations
      WHERE (tenant_id,property_id,held_room_id)=($1,$2,$3)
        AND ${stateReady ? "pms_app.reservation_blocks(status, begin_at, blocked_until, clock_timestamp(), NULL)" : "blocked_until > clock_timestamp()"}
  ) AS occupied`,[scope.tenantId,scope.propertyId,roomId]);
  return row?.occupied === false;
}

