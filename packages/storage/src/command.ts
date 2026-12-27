import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Database } from './postgres.js';
import { withEmployeeScope,withApprovedAssignment,type ApplicationScope } from './scope.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
type Role = Parameters<Parameters<typeof withEmployeeScope>[2]>[1][number];
// Command contracts must project safe semantic inputs and a minimal receipt.
// Never pass raw request data, credentials, guest text or provider payloads.
type SafeValue = string | boolean | number | null;
type Fields = Readonly<Record<string, SafeValue>>;
type Receipt = Fields;
type Definition = {
  name: string;
  roles: readonly Role[];
  authorize?: (tx:PoolClient,roles:readonly Role[])=>Promise<void>;
  execute: (transaction: PoolClient, input: Fields) => Promise<{
    receipt: Receipt;
    event: { topic: string; subjectId: string };
    secondaryEvent?: { topic: string; subjectId: string };
  }>;
};
export class CommandError extends Error {
  constructor(readonly code: 'FORBIDDEN' | 'INVALID_COMMAND' | 'OPERATION_CONFLICT') { super(code); }
}
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const name = /^[a-z][a-z0-9_.]{0,79}$/;
function encode(value: Fields): string {
  const result = JSON.stringify(value);
  if (!value || Array.isArray(value) || Object.values(value).some(item =>
    item !== null && typeof item !== 'string' && typeof item !== 'boolean' && !Number.isSafeInteger(item))
    || Buffer.byteLength(result) > 4096) throw new CommandError('INVALID_COMMAND');
  return result;
}
export function runPropertyCommand(
  database: Database, scope: Scope|ApplicationScope, definition: Definition, operationId: string, input: Fields,
): Promise<Receipt> {
  const application='caller' in scope;
  if (!uuid.test(operationId) || !name.test(definition.name) || (application ? definition.name!=='inventory.assign' : scope.propertyVersion===undefined)) {
    throw new CommandError('INVALID_COMMAND');
  }
  const encoded = encode(input);
  const transact=async(tx:PoolClient,roles?:readonly Role[])=>{
    if(!application){if(!roles||!definition.roles.some(role=>roles.includes(role)))throw new CommandError('FORBIDDEN');}
    await definition.authorize?.(tx,roles??[]);
    if (scope.recoveryReady) await tx.query("SELECT set_config('pms.recovery_write_version','0030',true)");
    if (scope.aiReady) await tx.query("SELECT set_config('pms.ai_write_version','0029',true)");
    if (scope.integrationReady) await tx.query("SELECT set_config('pms.integration_write_version','0028',true)");
    if (scope.supportReady) await tx.query("SELECT set_config('pms.support_write_version','0027',true)");
    if (scope.subscriptionReady) await tx.query("SELECT set_config('pms.subscription_write_version','0026',true)");
    if (scope.invoiceReady) await tx.query("SELECT set_config('pms.invoice_write_version','0025',true)");
    if (scope.paymentChannelsReady) await tx.query("SELECT set_config('pms.payment_channels_write_version','0024',true)");
    if (scope.b08Ready) await tx.query("SELECT set_config('pms.b08_write_version','0023',true)");
    if (scope.b07Ready) await tx.query("SELECT set_config('pms.b07_write_version','0021',true)");
    if (scope.b06Ready) await tx.query("SELECT set_config('pms.b06_write_version','0020',true)");
    if (scope.b05Ready) await tx.query("SELECT set_config('pms.b05_write_version','0019',true)");
    if (scope.b04Ready) await tx.query("SELECT set_config('pms.b04_write_version','0018',true)");
    if (scope.b03Ready) await tx.query("SELECT set_config('pms.b03_write_version','0017',true)");
    if (scope.b02Ready) await tx.query("SELECT set_config('pms.b02_write_version','0016',true)");
    await tx.query("SELECT set_config('pms.business_write_version','0013',true)");
    // One scoped financial coordination gate precedes operation, day, room and
    // ledger locks for both single-room and group commands. No guest-level data
    // or configurable lock identifiers are accepted from callers.
    if ((scope.b07Ready && definition.name==='b01.price_limit') || definition.name.startsWith('approval.') || definition.name.startsWith('shift.') || definition.name.startsWith('misc.') || definition.name.startsWith('b02.') || definition.name.startsWith('folio.') || definition.name.startsWith('linked.') || definition.name==='stay.checkout' || definition.name==='day.audit' || definition.name==='night.price_lock' || definition.name==='b01.price_adjust' || definition.name==='hourly.convert') {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['2a-money/'+scope.tenantId+'/'+scope.propertyId]);
      await tx.query("SELECT set_config('pms.linked_write_version','0012',true)");
    }
    const key = [scope.tenantId, scope.propertyId, application?scope.approvedBy:scope.actorId, definition.name, operationId];
    const claim = await tx.query(`INSERT INTO pms_app.operations
      (tenant_id,property_id,actor_id,command,operation_id,input)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [...key, encoded]);
    if (!claim.rowCount) {
      const previous = (await tx.query<{ same: boolean; result: Receipt | null }>(`
        SELECT input = $6::jsonb AS same, result FROM pms_app.operations
        WHERE (tenant_id,property_id,actor_id,command,operation_id)=($1,$2,$3,$4,$5)`, [...key, encoded])).rows[0];
      if (!previous?.same || !previous.result) throw new CommandError('OPERATION_CONFLICT');
      return previous.result;
    }
    if (scope.b01Ready) await tx.query("SELECT set_config('pms.b01_write_version','0015',true)");
    const { receipt, event, secondaryEvent } = await definition.execute(tx, JSON.parse(encoded) as Fields);
    const events=secondaryEvent ? [event,secondaryEvent] : [event];
    if (events.some(item=>!name.test(item.topic) || !uuid.test(item.subjectId))) throw new CommandError('INVALID_COMMAND');
    const auditId = randomUUID();
    if(receipt.depositWaived===true) await tx.query(`INSERT INTO pms_app.audit_events(tenant_id,property_id,id,actor_id,command,operation_id,deposit_waived) VALUES($1,$2,$6,$3,$4,$5,true)`,[...key,auditId]);
    else await tx.query(`INSERT INTO pms_app.audit_events(tenant_id,property_id,id,actor_id,command,operation_id) VALUES($1,$2,$6,$3,$4,$5)`,[...key,auditId]);
    for (const item of events) await tx.query(`INSERT INTO pms_app.outbox
      (tenant_id,property_id,id,topic,subject_id,audit_id) VALUES($1,$2,$3,$4,$5,$6)`,
    [scope.tenantId, scope.propertyId, randomUUID(), item.topic, item.subjectId, auditId]);
    const saved = await tx.query(`UPDATE pms_app.operations SET result=$6
      WHERE (tenant_id,property_id,actor_id,command,operation_id)=($1,$2,$3,$4,$5)`, [...key, encode(receipt)]);
    if (saved.rowCount !== 1) throw new CommandError('FORBIDDEN');
    return receipt;
  };
  return application?withApprovedAssignment(database,scope,operationId,tx=>transact(tx)):withEmployeeScope(database,scope,transact);
}


export function findPropertyCommandResult(
  database: Database, scope: Scope, definition: Pick<Definition, 'name' | 'roles' | 'authorize'>, operationId: string,
): Promise<Receipt | null> {
  if (!uuid.test(operationId) || !name.test(definition.name) || scope.propertyVersion === undefined) {
    throw new CommandError('INVALID_COMMAND');
  }
  return withEmployeeScope(database, scope, async (tx, roles) => {
    if (!definition.roles.some(role => roles.includes(role))) throw new CommandError('FORBIDDEN');
    await definition.authorize?.(tx,roles);
    if (scope.b03Ready) await tx.query("SELECT set_config('pms.b03_write_version','0017',true)");
    if (scope.b02Ready) await tx.query("SELECT set_config('pms.b02_write_version','0016',true)");
    const response = await tx.query<{ result: Receipt }>(`SELECT result FROM pms_app.operations
      WHERE (tenant_id,property_id,actor_id,command,operation_id)=($1,$2,$3,$4,$5)`,
    [scope.tenantId,scope.propertyId,scope.actorId,definition.name,operationId]);
    return response.rows[0]?.result ?? null;
  });
}
