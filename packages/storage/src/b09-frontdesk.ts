import type { PoolClient } from 'pg';
import { uid } from '../../identity/src/types.js';
import type { Database } from './postgres.js';
import { withEmployeeScope } from './scope.js';
import { InventoryError, bookingRoles } from './inventory.js';
import { activeStayAccounts } from './settlement.js';
import { signedCents } from './b04-misc.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
type Counts = { arrivalsCount:number; departuresCount:number; activeTotal:number; pendingRefundTotal:number };
type Candidate = { reservationId:string; roomId:string|null; roomNo:string|null; channelOrderNo:string|null;
  kind:string; status:'checked_in'|'checked_out'; pending:string };
const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const fail = (status: number, code: string) => new InventoryError(status, code);
const validDay = (day: string) => { if (!dateRe.test(day)) return false; try { return new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) === day; } catch { return false; } };

// B04: approved post-checkout reductions mark a pending refund. No actual
// refund/ledger movement is implied. Pre-checkout adjustments never qualify.
const pendingRefunds = `WITH refund_due AS (
  SELECT reservation_id,(-sum(cents))::text pending FROM pms_app.misc_entries
  WHERE (tenant_id,property_id)=($1,$2) AND after_checkout
  GROUP BY reservation_id HAVING sum(cents)<0
)`;

// Keep the bounded overview and paged searches on the same authorization,
// accounting and repeatable-read path. A page never reads the next page's folios.
function deskRead<T>(database:Database,s:Scope,read:(tx:PoolClient)=>Promise<T>){
  const working=s.activeRole;
  if(!working||!(bookingRoles as readonly string[]).includes(working))throw fail(403,'STORE_ROLE_REQUIRED');
  return withEmployeeScope(database,s,async(tx,roles)=>{
    if(!roles.includes(working))throw fail(403,'STORE_ROLE_REQUIRED');
    await tx.query("SELECT set_config('pms.active_role',$1,true)",[working]);
    return read(tx);
  },true);
}

async function dayCounts(tx:PoolClient,s:Scope,day:string){
  if(!validDay(day))throw fail(422,'INVALID_DAY');
  const scope=[s.tenantId,s.propertyId];
  const counts = await tx.query<Counts>(`${pendingRefunds}
    SELECT (SELECT count(*)::int FROM pms_app.reservations r WHERE (r.tenant_id,r.property_id)=($1,$2)
      AND r.status IN ('checked_in','checked_out')
      AND (r.begin_at AT TIME ZONE 'Asia/Shanghai')::date=$3::date) AS "arrivalsCount",
    (SELECT count(*)::int FROM pms_app.stay_settlements st WHERE (st.tenant_id,st.property_id)=($1,$2)
      AND st.business_day=$3::date) AS "departuresCount",
    (SELECT count(*)::int FROM pms_app.reservations r WHERE (r.tenant_id,r.property_id)=($1,$2)
      AND r.status='checked_in') AS "activeTotal",
    (SELECT count(*)::int FROM refund_due d JOIN pms_app.reservations r
      ON (r.tenant_id,r.property_id,r.id)=($1,$2,d.reservation_id)
      WHERE r.status='checked_out') AS "pendingRefundTotal"`, [...scope,day]);
  const countsRow=counts.rows[0];
  const totals={businessDay:day,...countsRow,unsettledTotal:countsRow.activeTotal+countsRow.pendingRefundTotal};
  return totals;
}

const refundRank="CASE WHEN r.status='checked_out' THEN 0 ELSE 1 END";
const candidatesFrom=`FROM pms_app.reservations r LEFT JOIN pms_app.rooms rm
    ON (rm.tenant_id,rm.property_id,rm.id)=(r.tenant_id,r.property_id,r.held_room_id)
  LEFT JOIN refund_due d ON d.reservation_id=r.id
  WHERE (r.tenant_id,r.property_id)=($1,$2)
    AND (r.status='checked_in' OR (r.status='checked_out' AND d.reservation_id IS NOT NULL))`;
const candidateFields=`r.id AS "reservationId",r.held_room_id AS "roomId",rm.room_no AS "roomNo",
    r.channel_order_no AS "channelOrderNo",r.kind,r.status,COALESCE(d.pending,'0') pending`;

async function balances(tx:PoolClient,s:Scope,candidates:Candidate[]){
  const accounts=await activeStayAccounts(tx,s,candidates.filter(row=>row.status==='checked_in').map(row=>row.reservationId));
  const unsettled:unknown[]=[];
  for(const {pending,...row} of candidates){
    if(row.status==='checked_out'){
      unsettled.push({...row,settlementClosed:true,postedBalanceCents:null,plannedBalanceCents:null,pendingRefundCents:signedCents(pending)});
      continue;
    }
    const account=accounts.get(row.reservationId);
    if(!account||account.status!=='checked_in')throw fail(409,'OVERVIEW_CHANGED');
    unsettled.push({...row,postedBalanceCents:account.postedBalanceCents,plannedBalanceCents:account.plannedBalanceCents??null,
      settlementClosed:false,pendingRefundCents:0});
  }
  return unsettled;
}

// Keep the legacy overview payload, SQL bounds and counts-only KPI intact.
export function frontdeskOverview(database:Database,s:Scope,day:string,summaryOnly=false){
  return deskRead(database,s,async tx=>{
    const totals=await dayCounts(tx,s,day);
    if(summaryOnly)return totals;
    const {rows}=await tx.query<Candidate>(`${pendingRefunds}
      SELECT ${candidateFields} ${candidatesFrom}
      ORDER BY ${refundRank},r.begin_at,r.id LIMIT 100`,[s.tenantId,s.propertyId]);
    const unsettled=await balances(tx,s,rows);
    return {...totals,unsettledTruncated:totals.unsettledTotal>unsettled.length,unsettled};
  });
}

type Query=Record<string,unknown>;
const invalidSearch=()=>fail(422,'INVALID_ORDER_SEARCH');
const searchWhere=`($3::text='' OR strpos(lower(r.id::text),lower($3))>0
  OR strpos(lower(rm.room_no),lower($3))>0 OR strpos(lower(r.channel_order_no),lower($3))>0)`;
function terms(input:Query,allowed:readonly string[]){
  const {q='',status=''}=input;
  if(typeof q!=='string'||q.length>128||q.includes('\0')||typeof status!=='string'||(status&&!allowed.includes(status)))throw invalidSearch();
  return {q:q.trim(),status};
}
async function lookupContext(tx:PoolClient,s:Scope){
  const {rows:[row]}=await tx.query("SELECT to_char(business_day,'YYYY-MM-DD') AS value FROM pms_app.business_days WHERE (tenant_id,property_id)=($1,$2)",[s.tenantId,s.propertyId]);
  if(!row)throw fail(409,'BUSINESS_DAY_UNSET');
  return {tenantId:s.tenantId,propertyId:s.propertyId,actorId:s.actorId,role:s.activeRole,businessDay:row.value as string};
}

// C09 checks live employee access once per 51-row projection. Walk it inside
// PostgreSQL so a rare channel number does not join every old row to rooms or
// require one HTTP / SQL round trip per page. Only matching UUIDs leave this
// query. Advance past the last scanned UUID, including on a page with no hits.
async function historyMatches(tx:PoolClient,s:Scope,q:string,status:string,cursor:string|null){
  const {rows}=await tx.query<{ids:string[]}>(`WITH RECURSIVE
    matching_rooms AS MATERIALIZED (
      SELECT id FROM pms_app.rooms WHERE (tenant_id,property_id)=($1,$2)
        AND $3::text<>'' AND strpos(lower(room_no),lower($3))>0
    ),
    pages(after_id,ids,done) AS (
      SELECT $5::uuid,ARRAY[]::uuid[],false
      UNION ALL
      SELECT batch.last_id,p.ids||batch.matches,batch.finished
      FROM pages p CROSS JOIN LATERAL (
        SELECT max((item->>'id') COLLATE "C")::uuid AS last_id, count(*)<51 AS finished,
          coalesce(array_agg((item->>'id')::uuid ORDER BY (item->>'id')::uuid) FILTER (
            WHERE ($4::text='' OR item->>'status'=$4) AND
              ($3::text='' OR strpos(item->>'id',lower($3))>0 OR strpos(lower(item->>'channel_order_no'),lower($3))>0
                OR (item->>'assigned_room_id')::uuid IN (SELECT id FROM matching_rooms))
          ),ARRAY[]::uuid[]) AS matches
        FROM pms_app.c09_history_page(p.after_id) AS h(item)
      ) batch
      WHERE NOT p.done AND cardinality(p.ids)<51
    )
    SELECT ids[1:51] AS ids FROM pages WHERE done OR cardinality(ids)>=51 LIMIT 1`,[s.tenantId,s.propertyId,q,status,cursor]);
  return rows[0].ids;
}

export function frontdeskOrders(database:Database,s:Scope,input:Query){
  return deskRead(database,s,async tx=>{
    const {range='window'}=input;
    if(range!=='window'&&range!=='active'&&range!=='history'&&range!=='all')throw invalidSearch();
    const active=['confirmed','checked_in','pending'],terminal=['cancelled','no_show','checked_out'];
    const {q,status}=terms(input,range==='history'?terminal:range==='all'?[...active,...terminal]:active);
    const cursor=input.cursor===undefined?null:uid(input.cursor);
    const context=await lookupContext(tx,s);
    const ids=(range==='history'||range==='all')&&!active.includes(status)
      ?await historyMatches(tx,s,q,status,cursor):[];
    // Use the active partial index independently. A private capacity hold
    // never supplies an assigned room number or matches a room search.
    if(range!=='history'&&!terminal.includes(status)){
      const args=[s.tenantId,s.propertyId,q,status,cursor];
      const window=range==='window'?`AND pms_app.reservation_blocks(r.status,r.begin_at,r.blocked_until,
          $6::date::timestamp AT TIME ZONE 'Asia/Shanghai',($6::date+30)::timestamp AT TIME ZONE 'Asia/Shanghai')`:'';
      if(window)args.push(context.businessDay);
      const {rows}=await tx.query<{id:string}>(`SELECT r.id
        FROM pms_app.reservations r LEFT JOIN pms_app.rooms rm
          ON (rm.tenant_id,rm.property_id,rm.id)=(r.tenant_id,r.property_id,r.assigned_room_id)
        WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.status IN ('checked_in','confirmed') ${window}
          AND ${searchWhere} AND ($4::text='' OR r.status=$4 OR ($4='pending' AND r.status='confirmed' AND r.assigned_room_id IS NULL))
          AND ($5::uuid IS NULL OR r.id>$5)
        ORDER BY r.id LIMIT 51`,args);
      ids.push(...rows.map(o=>o.id));
    }
    // Canonical UUID text has the same ascending order as PostgreSQL uuid.
    const keys=ids.sort().slice(0,50);
    const reservations=keys.length?(await tx.query(`SELECT r.id,r.assigned_room_id,rm.room_no,r.room_type_id,r.kind,r.begin_at,r.end_at,
        r.room_locked,r.channel,r.channel_order_no,r.status
      FROM pms_app.reservations r LEFT JOIN pms_app.rooms rm
        ON (rm.tenant_id,rm.property_id,rm.id)=(r.tenant_id,r.property_id,r.assigned_room_id)
      WHERE (r.tenant_id,r.property_id)=($1,$2) AND r.id=ANY($3::uuid[])
      ORDER BY r.id`,[s.tenantId,s.propertyId,keys])).rows:[];
    if(reservations.length!==keys.length)throw fail(409,'OVERVIEW_CHANGED');
    return {...context,range,status,reservations,nextCursor:ids.length>50?keys[49]:null};
  });
}

// Preserve the overview's refund-first / arrival / UUID ordering, including
// PostgreSQL microseconds. No dependency on the prior order still being open.
function unsettledCursor(input:unknown){
  if(input===undefined)return [null,null,null];
  const parts=typeof input==='string'&&/^([01])\|(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z)\|(.+)$/.exec(input);
  if(!parts||!validDay(parts[2].slice(0,10))||parts[2].startsWith('0000'))throw invalidSearch();
  return [parts[1],parts[2],uid(parts[3])];
}

export function frontdeskUnsettled(database:Database,s:Scope,input:Query){
  return deskRead(database,s,async tx=>{
    const {q,status}=terms(input,['checked_in','checked_out']);
    const cursor=unsettledCursor(input.cursor);
    const context=await lookupContext(tx,s);
    const totals=await dayCounts(tx,s,context.businessDay);
    const {rows}=await tx.query<Candidate&{stamp:string}>(`${pendingRefunds}
      SELECT ${candidateFields},to_char(r.begin_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
      ${candidatesFrom} AND ${searchWhere} AND ($4::text='' OR r.status=$4)
        AND ($5::int IS NULL OR (${refundRank},r.begin_at,r.id)>($5::int,$6::timestamptz,$7::uuid))
      ORDER BY ${refundRank},r.begin_at,r.id LIMIT 101`,[s.tenantId,s.propertyId,q,status,...cursor]);
    const last=rows[99];
    const nextCursor=rows.length>100?[last.status==='checked_out'?0:1,last.stamp,last.reservationId].join('|'):null;
    const unsettled=await balances(tx,s,rows.slice(0,100).map(({stamp,...row})=>row));
    return {...context,...totals,status,nextCursor,unsettled};
  });
}
