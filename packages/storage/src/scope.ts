import type { PoolClient } from 'pg';
import {markMaintenanceVersion,type Database} from './postgres.js';
import { runtimeRoleEligible, type RuntimeGroup } from './scope-role.js';

type PropertyScope = { tenantId: string; propertyId: string };
type EmployeeScope = PropertyScope & { actorId: string; authorizationVersion: number; propertyVersion?: number; b01Ready?: boolean; b02Ready?: boolean; b03Ready?: boolean; b04Ready?: boolean; b05Ready?: boolean; b06Ready?: boolean; b07Ready?: boolean; b05ShiftReadReady?: boolean; b08Ready?: boolean; invoiceReady?:boolean; supportReady?:boolean; integrationReady?:boolean; aiReady?:boolean; recoveryReady?:boolean; subscriptionReady?:boolean; paymentChannelsReady?: boolean; activeRole?: PropertyRole };
export type ApplicationScope=Omit<EmployeeScope,'actorId'|'activeRole'|'authorizationVersion'|'propertyVersion'>&{
 caller:'application'; grantId:string; approvalId:string; externalOperationId:string; approvedBy:string; credentialDigest:string;
};
type PropertyRole = 'admin' | 'manager' | 'frontdesk' | 'housekeeping';

export class PropertyScopeError extends Error {
  constructor(readonly code: 'INVALID_SCOPE' | 'RUNTIME_ROLE_REQUIRED' | 'SCOPE_DENIED' | 'UNCLEAN_CONNECTION' | 'TRANSACTION_NOT_COMMITTED') {
    super(code);
  }
}

function uuid(value: string): string {
  if (typeof value !== 'string'
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new PropertyScopeError('INVALID_SCOPE');
  }
  return value.toLowerCase();
}

async function clean(connection: PoolClient): Promise<void> {
  const result = await connection.query<{ clean: boolean }>(
    `SELECT coalesce(current_setting('pms.tenant_id', true), '') = ''
        AND coalesce(current_setting('pms.property_id', true), '') = ''
        AND coalesce(current_setting('pms.actor_id', true), '') = ''
        AND coalesce(current_setting('pms.authorization_version', true), '') = ''
        AND coalesce(current_setting('pms.property_version', true), '') = ''
        AND coalesce(current_setting('pms.inventory_write_version', true), '') = ''
        AND coalesce(current_setting('pms.linked_write_version', true), '') = '' AND coalesce(current_setting('pms.business_write_version', true), '') = ''
        AND coalesce(current_setting('pms.b01_write_version', true), '') = '' AND coalesce(current_setting('pms.b02_write_version', true), '') = '' AND coalesce(current_setting('pms.b03_write_version', true), '') = '' AND coalesce(current_setting('pms.b04_write_version', true), '') = '' AND coalesce(current_setting('pms.b05_write_version', true), '') = '' AND coalesce(current_setting('pms.b06_write_version', true), '') = '' AND coalesce(current_setting('pms.b07_write_version', true), '') = '' AND coalesce(current_setting('pms.b08_write_version', true), '') = '' AND coalesce(current_setting('pms.integration_execution',true),'')='' AND coalesce(current_setting('pms.integration_approver',true),'')='' AND coalesce(current_setting('pms.integration_request',true),'')='' AND coalesce(current_setting('pms.integration_digest',true),'')='' AND coalesce(current_setting('pms.integration_write_version',true),'')='' AND coalesce(current_setting('pms.recovery_write_version',true),'')='' AND coalesce(current_setting('pms.ai_write_version',true),'')='' AND coalesce(current_setting('pms.support_write_version',true),'')='' AND coalesce(current_setting('pms.subscription_write_version',true),'')='' AND coalesce(current_setting('pms.invoice_write_version',true),'')='' AND coalesce(current_setting('pms.payment_channels_write_version', true), '') = '' AND coalesce(current_setting('pms.active_role', true), '') = '' AND coalesce(current_setting('pms.maintenance_write_version',true),'')='' AND coalesce(current_setting('pms.maintenance_revoke',true),'')='' AS clean`,
  );
  if (result.rows[0]?.clean !== true) throw new PropertyScopeError('UNCLEAN_CONNECTION');
}

async function inTransaction<T>(
  database: Database, group: RuntimeGroup, scope: PropertyScope,
  actor: string, version: string, storeVersion: string, work: (connection: PoolClient) => Promise<T>, consistentSnapshot=false,
): Promise<T> {
  const tenant = uuid(scope.tenantId);
  const property = uuid(scope.propertyId);
  const connection = await database.connect();
  let active = false;
  let discard = true;
  try {
    if (!await runtimeRoleEligible(connection, group)) {
      throw new PropertyScopeError('RUNTIME_ROLE_REQUIRED');
    }
    await clean(connection);
    await connection.query(consistentSnapshot?'BEGIN ISOLATION LEVEL REPEATABLE READ':'BEGIN');
    active = true;
    await connection.query(
      `SELECT set_config('pms.tenant_id', $1, true), set_config('pms.property_id', $2, true),
        set_config('pms.actor_id', $3, true), set_config('pms.authorization_version', $4, true), set_config('pms.property_version', $5, true)`,
      [tenant, property, actor, version, storeVersion],
    );
    await markMaintenanceVersion(database,connection);
    const result = await work(connection);
    const completion = await connection.query('COMMIT');
    active = false;
    try {
      await clean(connection);
      discard = false;
    } catch {
      // Do not reuse the connection. Cleanup is not part of the known outcome
      // after PostgreSQL has acknowledged the end of this transaction.
    }
    if (completion.command !== 'COMMIT') {
      throw new PropertyScopeError('TRANSACTION_NOT_COMMITTED');
    }
    return result;
  } catch (error) {
    if (active) {
      try {
        await connection.query('ROLLBACK');
        await clean(connection);
        discard = false;
      } catch {
        // Broken or dirty connections are destroyed, not pooled for another request.
      }
    }
    throw error;
  } finally {
    connection.release(discard);
  }
}

// Only pass server-authenticated actor and authorization version here. Login,
// store chooser and revocation flows are intentionally not implemented in C02.
export function withEmployeeScope<T>(
  database: Database, scope: EmployeeScope,
  work: (connection: PoolClient, roles: readonly PropertyRole[]) => Promise<T>, consistentSnapshot=false,
): Promise<T> {
  const actor = uuid(scope.actorId);
  if (!Number.isSafeInteger(scope.authorizationVersion)
    || scope.authorizationVersion < 1 || scope.authorizationVersion > 2147483647) {
    throw new PropertyScopeError('INVALID_SCOPE');
  }
  const storeVersion = scope.propertyVersion;
  if (storeVersion !== undefined && (!Number.isInteger(storeVersion) || storeVersion < 1 || storeVersion > 2147483647)) {
    throw new PropertyScopeError('INVALID_SCOPE');
  }
  return inTransaction(database, 'pms_web_runtime', scope, actor, String(scope.authorizationVersion),
    storeVersion === undefined ? '' : String(storeVersion), async connection => {
    const result = await connection.query<{ role: PropertyRole }>(
      `SELECT role FROM pms_app.property_roles
        WHERE pms_app.employee_can_access(tenant_id, property_id, false) ORDER BY role`,
    );
    if (result.rows.length === 0) throw new PropertyScopeError('SCOPE_DENIED');
    return work(connection, result.rows.map(row => row.role));
  },consistentSnapshot);
}

// Deliberately leave employee actor_id, roles and authority versions EMPTY.
export function withApprovedAssignment<T>(database:Database,s:ApplicationScope,operationId:string,work:(tx:PoolClient)=>Promise<T>){
 return inTransaction(database,'pms_web_runtime',s,'','','',async tx=>{
   await tx.query("SELECT set_config('pms.integration_digest',$1,true)",[s.credentialDigest]);
   const {rows}=await tx.query('SELECT pms_integration.begin_assignment($1,$2,$3,$4,$5,$6) AS approved_by',
    [s.tenantId,s.propertyId,s.grantId,s.approvalId,operationId,s.externalOperationId]);
   if(!rows[0]?.approved_by||rows[0].approved_by!==s.approvedBy)throw new PropertyScopeError('SCOPE_DENIED');
   return work(tx);
 });
}

// Only dispatch an explicitly property-bound, internally trusted job here.
// C02 provides read-only scoping; job delivery and write authority are not implemented.
export function withWorkerScope<T>(
  database: Database, scope: PropertyScope, work: (connection: PoolClient) => Promise<T>, consistentSnapshot=false,
): Promise<T> {
  return inTransaction(database, 'pms_worker_runtime', scope, '', '', '', async connection => {
    const result = await connection.query('SELECT 1 FROM pms_app.properties');
    if (result.rowCount !== 1) throw new PropertyScopeError('SCOPE_DENIED');
    return work(connection);
  });
}
