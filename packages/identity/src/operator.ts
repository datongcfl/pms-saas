import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Database } from '../../storage/src/postgres.js';
import { openDatabase } from '../../storage/src/postgres.js';
import { runtimeRoleEligible } from '../../storage/src/scope-role.js';
import { hashPassword, issueToken, tokenDigest, validPassword } from './secrets.js';
import { accountName, uid } from './types.js';
import { identityTransaction } from './transaction.js';

class OperatorError extends Error {}

function name(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 100) throw new Error();
  return value.trim();
}

async function provision(db: Database, input: Record<string, unknown>) {
  const displayName = name(input.propertyName);
  const account = accountName(input.account);
  const existingTenant = input.tenantId === undefined ? null : uid(input.tenantId);
  const tenant = existingTenant ?? randomUUID();
  const newTenant = existingTenant ? null : name(input.tenantName);
  const property = randomUUID();
  const existing = (await db.query<{ id: string; enabled: boolean; has_credentials: boolean }>(
    'SELECT u.id,u.enabled,c.user_id IS NOT NULL AS has_credentials FROM pms_app.users u'
      + ' LEFT JOIN pms_identity.credentials c ON c.user_id=u.id WHERE u.account_name=$1', [account],
  )).rows[0];
  if (existing && !existing.has_credentials) throw new OperatorError('PMS_C03_EXISTING_ACCOUNT_WITHOUT_CREDENTIALS');
  if ((existing && (!existing.enabled || input.password !== undefined))
    || (!existing && !validPassword(input.password))) throw new Error();
  const password = existing ? null : await hashPassword(input.password as string);
  const actor = existing?.id ?? randomUUID();
  await identityTransaction(db, async tx => {
    if (newTenant) await tx.query('INSERT INTO pms_app.tenants VALUES($1,$2)', [tenant, newTenant]);
    await tx.query('INSERT INTO pms_app.properties VALUES($1,$2,$3)', [tenant, property, displayName]);
    if (password) {
      await tx.query('INSERT INTO pms_app.users(id,account_name) VALUES($1,$2)', [actor, account]);
      await tx.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES($1,$2)', [actor, password]);
    }
    await tx.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [tenant, actor]);
    await tx.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES($1,$2,$3)', [tenant, property, actor]);
    await tx.query("INSERT INTO pms_app.property_roles(tenant_id,property_id,user_id,role) VALUES($1,$2,$3,'admin')", [tenant, property, actor]);
  });
  return { tenantId: tenant, propertyId: property, userId: actor };
}

// No public registration or promotion path: this command accepts a fresh
// account only. In particular it cannot convert an existing hotel owner.
async function platformProvision(db:Database,input:Record<string,unknown>,support=false){
  const displayName=input.displayName;
  if(support && (typeof displayName!=='string'||! /^[\p{L}][\p{L} ._-]{0,39}$/u.test(displayName)||displayName.trim()!==displayName))throw new Error();
  if(Object.keys(input).some(k=>!(support?['account','password','displayName']:['account','password']).includes(k))||!validPassword(input.password))throw new Error();
  const account=accountName(input.account),hashed=await hashPassword(input.password as string),id=randomUUID();
  return identityTransaction(db,async tx=>{
    await tx.query('INSERT INTO pms_app.users(id,account_name) VALUES($1,$2)',[id,account]);
    await tx.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES($1,$2)',[id,hashed]);
    if(support){
      await tx.query('INSERT INTO pms_support.agents(user_id,display_name) VALUES($1,$2)',[id,displayName]);
      return {userId:id,displayName};
    }
    await tx.query('INSERT INTO pms_service.platform_operators(user_id) VALUES($1)',[id]);
    return {userId:id};
  });
}

async function issueRecovery(db: Database, input: Record<string, unknown>) {
  const account = accountName(input.account);
  const credential = (await db.query<{ user_id: string; credential_version: number }>(
    'SELECT c.user_id,c.credential_version FROM pms_identity.credentials c'
    + ' JOIN pms_app.users u ON u.id=c.user_id WHERE u.account_name=$1 AND u.enabled', [account],
  )).rows[0];
  if (!credential) throw new Error();
  const code = issueToken();
  await db.query(
    'INSERT INTO pms_identity.recoveries(token_digest,user_id,credential_version,expires_at)'
      + " VALUES($1,$2,$3,now()+interval '30 minutes')",
    [tokenDigest(code), credential.user_id, credential.credential_version],
  );
  // Output once to the authorized local operator; no transport or server log.
  return { code };
}

async function main() {
  const action = process.argv[2];
  if (action !== 'provision' && action !== 'recover' && action !== 'platform-provision' && action !== 'support-provision') throw new Error();
  const databaseUrl = process.env.PMS_IDENTITY_OPERATOR_URL;
  if (!databaseUrl) {
    console.error('PMS_IDENTITY_OPERATOR_URL_REQUIRED');
    process.exitCode = 1;
    return;
  }
  const db = openDatabase(databaseUrl);
  try {
    if (!await runtimeRoleEligible(db, 'pms_identity_operator')) throw new Error();
    const input: unknown = JSON.parse(readFileSync(0, 'utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    const values=input as Record<string,unknown>;
    const result = action==='platform-provision'||action==='support-provision' ? await platformProvision(db,values,action==='support-provision') : await (action==='provision'?provision:issueRecovery)(db,values);
    console.log(JSON.stringify(result));
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  const code=typeof error==='object'&&error!==null&&'code' in error?error.code:null;
  console.error(code==='P7527'?'SUBSCRIPTION_QUOTA_REACHED':code==='P7526'?'SUBSCRIPTION_SALES_RESTRICTED':code==='P7528'?'PLATFORM_ACCOUNT_SEPARATE':error instanceof OperatorError ? error.message : 'PMS_C03_OPERATOR_COMMAND_FAILED');
  process.exitCode = 1;
});
