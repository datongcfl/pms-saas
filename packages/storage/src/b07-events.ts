import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import type {PoolClient} from 'pg';
import {IdentityError,type Role} from '../../identity/src/types.js';
import type {Database} from './postgres.js';
import {withEmployeeScope} from './scope.js';

export type LiveScope={tenantId:string;propertyId:string;actorId:string;authorizationVersion:number;propertyVersion:number;activeRole?:Role};
export type Binding=Readonly<{sessionSecret:string;version:number;role:Role}>;
type Sequence=string; // PostgreSQL bigint: do not round through a JS number.
function fingerprint(s:LiveScope,b:Binding,seq:Sequence){
  return createHmac('sha256',b.sessionSecret).update(JSON.stringify(['pms-b07-cursor-v1',s.tenantId,s.propertyId,s.actorId,
    b.version,b.role,s.authorizationVersion,s.propertyVersion,seq])).digest('base64url');
}
export function cursor(s:LiveScope,b:Binding,seq:Sequence){return seq+'.'+fingerprint(s,b,seq);}
function previous(s:LiveScope,b:Binding,v:unknown):Sequence{
  const parts=typeof v==='string'?/^(0|[1-9][0-9]{0,18})\.([\w-]{43})$/.exec(v):null;
  if(!parts||!timingSafeEqual(Buffer.from(parts[2]),Buffer.from(fingerprint(s,b,parts[1]))))throw new IdentityError(409,'REALTIME_CURSOR_SCOPE_CHANGED');
  return parts[1];
}
function scoped<T>(db:Database,s:LiveScope,b:Binding,work:(tx:PoolClient)=>Promise<T>){
  if(s.activeRole!==b.role)throw new IdentityError(403,'STORE_ROLE_REQUIRED');
  return withEmployeeScope(db,s,async(tx,roles)=>{
    if(!roles.includes(b.role))throw new IdentityError(403,'STORE_ROLE_REQUIRED');
    await tx.query("SELECT set_config('pms.active_role',$1,true)",[b.role]);
    return work(tx);
  });
}
// Token/session digests have distinct domains; neither is accepted as a bearer token.
const sessionHash=(raw:string)=>createHash('sha256').update('b07-session:').update(raw).digest();
const ticketHash=(raw:string)=>createHash('sha256').update('b07-ticket:').update(raw).digest();
export function issueRealtimeTicket(db:Database,s:LiveScope,b:Binding,after:unknown){
  return scoped(db,s,b,async tx=>{
    const seq=after===undefined?(await tx.query<{seq:string}>(
      'SELECT COALESCE(MAX(seq),0)::text seq FROM pms_app.b07_events WHERE tenant_id=$1 AND property_id=$2',[s.tenantId,s.propertyId])).rows[0].seq:previous(s,b,after);
    const ticket=randomBytes(32).toString('base64url');
    const row=await tx.query<{expires_at:Date}>(`INSERT INTO pms_app.b07_tickets(ticket_hash,session_hash,
      tenant_id,property_id,actor_id,role,selection_version,authorization_version,property_version,after_seq)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING expires_at`,[ticketHash(ticket),sessionHash(b.sessionSecret),
      s.tenantId,s.propertyId,s.actorId,b.role,b.version,s.authorizationVersion,s.propertyVersion,seq]);
    return {ticket,cursor:cursor(s,b,seq),expiresAt:row.rows[0].expires_at.toISOString()};
  });
}
export function consumeRealtimeTicket(db:Database,s:LiveScope,b:Binding,raw:unknown){
  if(typeof raw!=='string'||!/^[\w-]{43}$/.test(raw))throw new IdentityError(403,'REALTIME_TICKET_INVALID');
  return scoped(db,s,b,async tx=>{
    const row=await tx.query<{seq:string}>(`DELETE FROM pms_app.b07_tickets WHERE ticket_hash=$1 AND session_hash=$2
      AND (tenant_id,property_id,actor_id,role,selection_version,authorization_version,property_version)=($3,$4,$5,$6,$7,$8,$9)
      AND expires_at>clock_timestamp() RETURNING after_seq::text AS seq`,[ticketHash(raw),sessionHash(b.sessionSecret),
      s.tenantId,s.propertyId,s.actorId,b.role,b.version,s.authorizationVersion,s.propertyVersion]);
    if(row.rowCount!==1)throw new IdentityError(403,'REALTIME_TICKET_INVALID');
    return row.rows[0].seq;
  });
}
export function readRealtimeBatch(db:Database,s:LiveScope,b:Binding,after:Sequence){
  return scoped(db,s,b,async tx=>(await tx.query<{seq:string;event_id:string;approval_id:string|null}>(`
    SELECT seq::text AS seq,event_id,approval_id FROM pms_app.b07_events e
    WHERE tenant_id=$1 AND property_id=$2 AND e.seq>$3::bigint ORDER BY e.seq LIMIT 64`,
    [s.tenantId,s.propertyId,after])).rows);
}
