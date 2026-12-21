import { randomUUID } from 'node:crypto';
import { uid } from '../../identity/src/types.js';
import { lockRoomType,requireUnoccupiedRoom } from './inventory-locks.js';
import type { Database } from './postgres.js';
import { runPropertyCommand } from './command.js';
import { withEmployeeScope } from './scope.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
export class CatalogError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
const invalid = () => new CatalogError(422, 'INVALID_CATALOG_INPUT');

function text(input: unknown, max: number): string {
  if (typeof input !== 'string' || !input.length || input !== input.trim() || input.length > max
    || /[\x00-\x1f\x7f]/.test(input)) throw invalid();
  return input;
}
function code(input: unknown) {
  const value = text(input,48).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,47}$/.test(value)) throw invalid();
  return value;
}
function flag(input: unknown): boolean {
  if (typeof input !== 'boolean') throw invalid();
  return input;
}
function rate(input: unknown): number | null {
  if (input === null) return null; // Clear a manual override, never equate to zero.
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) throw invalid();
  return input;
}
function revision(input: unknown) {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input >= 2147483647) throw invalid();
  return input;
}
const roles = ['admin'] as const;

export async function listCatalog(db: Database, scope: Scope) {
  return withEmployeeScope(db, scope, async (tx, actorRoles) => {
    if (!actorRoles.includes('admin')) throw new CatalogError(403, 'STORE_ADMIN_REQUIRED');
    const { rows: [property] } = await tx.query('SELECT id,display_name FROM pms_app.properties');
    const { rows: floors } = await tx.query('SELECT id,code,display_name FROM pms_app.floors ORDER BY code');
    const { rows: roomTypes } = await tx.query('SELECT id,code,display_name FROM pms_app.room_types ORDER BY code');
    const { rows: rooms } = await tx.query(`SELECT id,room_no,floor_id,room_type_id,enabled,maintenance_locked,
      mr.cents::text AS manual_rate_cents,r.revision FROM pms_app.rooms r
      LEFT JOIN pms_app.room_manual_rates mr ON (mr.tenant_id,mr.property_id,mr.room_id)=(r.tenant_id,r.property_id,r.id) ORDER BY room_no`);
    return { property,floors,roomTypes,rooms:rooms.map(room=>({
      ...room,manual_rate_cents:room.manual_rate_cents===null?null:Number(room.manual_rate_cents),
    })) };
  });
}

export async function catalogCommand(db: Database, scope: Scope, data: Record<string,unknown>, inventoryReady = false, inventoryWriteFence = false, stateReady = false) {
  const operationId = uid(data.operationId);
  if (data.action==='floor.create' || data.action==='room_type.create') {
    const table=data.action==='floor.create'?'floors':'room_types';
    const input={code:code(data.code),displayName:text(data.displayName,80)};
    return runPropertyCommand(db,scope,{
      name:'catalog.'+data.action,roles,async execute(tx, fields) {
        const id=randomUUID();
        await tx.query(`INSERT INTO pms_app.${table}(tenant_id,property_id,id,code,display_name)
          VALUES($1,$2,$3,$4,$5)`,[scope.tenantId,scope.propertyId,id,fields.code,fields.displayName]);
        return {receipt:{id},event:{topic:'catalog.changed',subjectId:id}};
      },
    },operationId,input);
  }
  if (data.action==='room.create') {
    const input={roomNo:text(data.roomNo,40),floorId:uid(data.floorId),roomTypeId:uid(data.roomTypeId)};
    return runPropertyCommand(db,scope,{
      name:'catalog.room.create',roles,async execute(tx, fields) {
        const id=randomUUID();
        await tx.query(`INSERT INTO pms_app.rooms(tenant_id,property_id,id,room_no,floor_id,room_type_id)
          VALUES($1,$2,$3,$4,$5,$6)`,[scope.tenantId,scope.propertyId,id,fields.roomNo,fields.floorId,fields.roomTypeId]);
        return {receipt:{id,revision:1},event:{topic:'catalog.changed',subjectId:id}};
      },
    },operationId,input);
  }
  let field: string;
  let value: string | boolean | number | null;
  switch(data.action) {
    case 'room.rename': field='room_no'; value=text(data.roomNo,40); break;
    case 'room.enabled': field='enabled'; value=flag(data.enabled); break;
    case 'room.maintenance': field='maintenance_locked'; value=flag(data.locked); break;
    case 'room.manual_rate': field='manual_rate_cents'; value=rate(data.cents); break;
    default: throw invalid();
  }
  const input={id:uid(data.roomId),revision:revision(data.revision),value};
  return runPropertyCommand(db,scope,{
    name:'catalog.'+data.action,roles,async execute(tx, fields) {
      if (field==='enabled' || field==='maintenance_locked') {
        const protectsAvailability=field==='enabled' ? fields.value===false : fields.value===true;
        if (!inventoryReady && field==='enabled' && fields.value===false) {
          throw new CatalogError(409,'OCCUPANCY_NOT_VERIFIED');
        }
        if (inventoryReady) {
          const {rows:[current]}=await tx.query<{room_type_id:string}>(`SELECT room_type_id FROM pms_app.rooms
            WHERE (tenant_id,property_id,id)=($1,$2,$3)`,[scope.tenantId,scope.propertyId,fields.id]);
          if (!current) throw new CatalogError(409,'ROOM_NOT_AVAILABLE_OR_CHANGED');
          if (protectsAvailability) {
            if (!await requireUnoccupiedRoom(tx,scope,input.id,current.room_type_id,stateReady)) {
              throw new CatalogError(409,'ROOM_HAS_OCCUPANCY');
            }
          } else await lockRoomType(tx,scope,current.room_type_id,true);
        }
      }
      if (inventoryWriteFence && (field==='enabled' || field==='maintenance_locked')) {
        await tx.query("SELECT set_config('pms.inventory_write_version', $1, true)",[stateReady ? "0008" : "0007"]);
      }
      const { rows:[room] }=await tx.query<{revision:number}>(`UPDATE pms_app.rooms
       SET ${field==='manual_rate_cents' ? '' : field+'=$5, '}revision=revision+1 WHERE (tenant_id,property_id,id,revision)=($1,$2,$3,$4)
       RETURNING revision`,[scope.tenantId,scope.propertyId,fields.id,fields.revision,...(field==='manual_rate_cents'?[]:[fields.value])]);
      if (!room) throw new CatalogError(409,'ROOM_NOT_AVAILABLE_OR_CHANGED');
      if (field==='manual_rate_cents') {
        await tx.query(`INSERT INTO pms_app.room_manual_rates(tenant_id,property_id,room_id,cents)
          VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,property_id,room_id) DO UPDATE SET cents=excluded.cents`,
        [scope.tenantId,scope.propertyId,fields.id,fields.value]);
      }
      return {receipt:{id:input.id,revision:room.revision},event:{topic:'catalog.changed',subjectId:input.id}};
    },
  },operationId,input);
}

