import type {PoolClient} from 'pg';

// Rehearsal only. No production cutover routine exists. The caller supplies
// an already connected, newly migrated, empty synthetic target, not a URL.
const facts=[
 'properties','floors','room_types','rooms','business_days','room_type_daily_rates','room_manual_rates','hourly_rules','price_limits',
 'reservations','reservation_nightly_price_versions','reservation_price_baselines','price_adjustments','folio_entries',
 'booking_deposit_dispositions','stay_settlements','early_checkout_fees','nightly_postings','hourly_postings','misc_entries',
 'linked_groups','linked_group_members','linked_transactions','linked_allocations','cleaning_orders','room_faults','room_maintenance_periods',
 'day_audits','shift_state','shift_sessions','shift_closures','shift_receipt_queue','shift_receipt_allocations',
 'channel_expectations','channel_statement_lines','report_day_facts','feedback_reports','attachments','report_exports','order_invoice_notes',
 'operations','audit_events','outbox','job_receipts','job_failures','approvals','b07_event_heads','b07_events','attachment_deletion_jobs',
] as const;
export const recoveryFacts=Object.freeze([...facts]);
type Result={tableCounts:Record<string,number>;attachmentCount:number;folioByCategory:Record<string,string>;sha256:string};
export class IsolatedRecoveryError extends Error {constructor(readonly code:string){super(code);}}
function fail(code:string):never{throw new IsolatedRecoveryError(code);}

/** Exact JSON text from the retained archive DB (not a JS number round trip).
 * Restored fact rows are typed using the target schema and stored in inert
 * pms_s05_restore tables; no employee, credential, grant, operation replay,
 * approval execution or event delivery table of the live runtime is changed.
 * Historical operation references remain available for reconciliation only.
 */
export async function restoreIsolatedArchive(tx:PoolClient, archiveText:string, expectedDigest:string,onFirstTable?:()=>Promise<void>):Promise<Result>{
 if(!/^[0-9a-f]{64}$/.test(expectedDigest)||typeof archiveText!=='string'||Buffer.byteLength(archiveText)>67108864)fail('S05_ARCHIVE_INVALID');
 await tx.query('BEGIN');
 try{
  const guard=(await tx.query(`SELECT current_database() AS db,coalesce(host(inet_server_addr()),'local') AS host,
    to_regnamespace('pms_s05_restore') IS NULL AS untouched`)).rows[0];
  if(!/^pms_s05_restore_[a-z0-9_]+$/.test(guard.db)||!['127.0.0.1','::1','local'].includes(guard.host)||!guard.untouched)fail('S05_ISOLATED_TARGET_REQUIRED');
  const current=(await tx.query('SELECT max(version) AS version FROM pms_meta.schema_migrations')).rows[0].version;
  if(current!=='0030')fail('S05_RESTORE_SCHEMA_MISMATCH');
  // The dedicated synthetic target has no business rows. Explicitly fail if
  // policies prevent a complete emptiness check rather than infer emptiness.
  await tx.query('SET LOCAL row_security=off');
  await tx.query("SET LOCAL TIME ZONE 'UTC'");
  for(const table of facts){
   if((await tx.query(`SELECT EXISTS(SELECT FROM pms_app.${table}) AS populated`)).rows[0].populated)fail('S05_ISOLATED_TARGET_REQUIRED');
  }
  const validated=(await tx.query(`SELECT encode(sha256(convert_to(($1::jsonb)::text,'UTF8')),'hex') AS sha,
    $1::jsonb->>'schema' AS schema,$1::jsonb->>'tenantId' AS tenant,$1::jsonb->>'propertyId' AS property,
    jsonb_typeof($1::jsonb->'tables') AS tables`,[archiveText])).rows[0];
  if(validated.sha!==expectedDigest||validated.schema!=='pms-s05-v1'||validated.tables!=='object')fail('S05_ARCHIVE_INTEGRITY');
  const fields=(await tx.query("SELECT jsonb_object_keys($1::jsonb->'tables') AS field",[archiveText])).rows.map(r=>r.field).sort();
  if(fields.length!==facts.length||fields.some((f,i)=>f!==[...facts].sort()[i]))fail('S05_ARCHIVE_INTEGRITY');
  if(!validated.tenant||!validated.property)fail('S05_ARCHIVE_SCOPE');
  await tx.query('CREATE SCHEMA pms_s05_restore');
  const tableCounts:Record<string,number>={};
  for(const table of facts){
   const propertyKey=table==='properties'?'id':'property_id';
   const shape=(await tx.query(`SELECT jsonb_typeof($1::jsonb->'tables'->$2)='array' AS valid,
    EXISTS(SELECT FROM jsonb_array_elements($1::jsonb->'tables'->$2) e WHERE e->>'tenant_id' IS DISTINCT FROM $3 OR e->>$4 IS DISTINCT FROM $5) AS outside`,
    [archiveText,table,validated.tenant,propertyKey,validated.property])).rows[0];
   if(!shape.valid||shape.outside)fail('S05_ARCHIVE_SCOPE');
   await tx.query(`CREATE TABLE pms_s05_restore.${table} AS SELECT * FROM jsonb_populate_recordset(NULL::pms_app.${table},$1::jsonb->'tables'->$2)`,[archiveText,table]);
   const r=(await tx.query(`SELECT count(*)::int AS n,coalesce(jsonb_agg(to_jsonb(q) ORDER BY to_jsonb(q)::text),'[]'::jsonb)=($1::jsonb->'tables'->$2) AS same FROM pms_s05_restore.${table} q`,[archiveText,table])).rows[0];
   if(!r.same)fail('S05_RESTORE_ROW_MISMATCH');tableCounts[table]=r.n;
   if(table==='properties'&&onFirstTable)await onFirstTable();
  }
  if(tableCounts.properties!==1)fail('S05_ARCHIVE_SCOPE');
  const invalid=(await tx.query(`SELECT EXISTS(SELECT FROM pms_s05_restore.attachments WHERE
   (deleted_at IS NULL AND (content IS NULL OR octet_length(content)<>bytes OR encode(sha256(content),'hex')<>sha256))
   OR (deleted_at IS NOT NULL AND content IS NOT NULL)) AS bad`)).rows[0].bad;
  if(invalid)fail('S05_ATTACHMENT_INTEGRITY');
  const totals=(await tx.query('SELECT category,sum(cents)::text AS total FROM pms_s05_restore.folio_entries GROUP BY category')).rows;
  const folioByCategory=Object.fromEntries(totals.map(r=>[r.category,r.total]));
  await tx.query('COMMIT');
  return {tableCounts,attachmentCount:tableCounts.attachments,folioByCategory,sha256:expectedDigest};
 }catch(error){await tx.query('ROLLBACK');throw error;}
}

type ExportSelection={tenantId:string;propertyId:string;archiveId:string;sha256:string;kind:'backup'|'exit'};
/** Local synthetic rehearsal only. Read an explicitly identified already
 * verified package. No file/URL destination, no browser raw export, no
 * credential material; the caller receives the exact portable JSON text.
 */
export async function readIsolatedArchive(tx:PoolClient,selection:ExportSelection):Promise<{archiveText:string;sha256:string}>{
 const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
 if(![selection.tenantId,selection.propertyId,selection.archiveId].every(x=>uuid.test(x))||
 !/^[0-9a-f]{64}$/.test(selection.sha256)||!['exit','backup'].includes(selection.kind))fail('S05_ARCHIVE_INVALID');
 await tx.query('BEGIN');
 try{
  const guard=(await tx.query("SELECT current_database() AS db,coalesce(host(inet_server_addr()),'local') AS host")).rows[0];
  if(!/^(?:pms_2a_[0-9]+_[0-9]+|pms_s05_source_[a-z0-9_]+)$/.test(guard.db)||!['127.0.0.1','::1','local'].includes(guard.host))fail('S05_ISOLATED_SOURCE_REQUIRED');
  const args=[selection.tenantId,selection.propertyId,selection.archiveId];
  const found=(await tx.query(`SELECT data::text AS "archiveText",sha256,kind,verified_at IS NOT NULL AS verified,
    encode(sha256(convert_to(data::text,'UTF8')),'hex') AS "actualSha" FROM pms_recovery.archives
    WHERE tenant_id=$1 AND property_id=$2 AND id=$3 FOR UPDATE`,args)).rows[0];
  if(!found||!found.verified||found.sha256!==selection.sha256||found.actualSha!==selection.sha256||found.kind!==selection.kind)fail('S05_ARCHIVE_INTEGRITY');
  await tx.query('UPDATE pms_recovery.archives SET exported_at=coalesce(exported_at,clock_timestamp()) WHERE tenant_id=$1 AND property_id=$2 AND id=$3',args);
  await tx.query('COMMIT');
  return {archiveText:found.archiveText,sha256:found.sha256};
 }catch(error){await tx.query('ROLLBACK');throw error;}
}
