import type { PoolClient } from 'pg';
import type { Database } from '../../storage/src/postgres.js';
import { verifyPassword, issueToken, tokenDigest } from './secrets.js';
import { accountName, IdentityError, type Role } from './types.js';
import { identityTransaction } from './transaction.js';

type Client = Database | PoolClient;

export type Session = {
  user_id: string; account_name: string; credential_version: number; selection_version: number;
  tenant_id: string | null; property_id: string | null; membership_version: number | null;
  property_version: number | null;
};

export type Property = {
  tenant_id: string; property_id: string; display_name: string; roles: Role[];
  membership_version: number; property_version: number;
};

type Credential = { user_id: string; password_digest: string; credential_version: number };

async function credential(db: Client, account: string, lock = false): Promise<Credential | undefined> {
  return (await db.query<Credential>(
    'SELECT c.user_id,c.password_digest,c.credential_version FROM pms_identity.credentials c'
      + ' JOIN pms_app.users u ON u.id=c.user_id WHERE u.account_name=$1 AND u.enabled'
      + (lock ? ' FOR UPDATE OF c' : ''), [account],
  )).rows[0];
}

export async function authenticate(db: Database, accountValue: unknown, password: unknown, prior: unknown): Promise<string> {
  const name = accountName(accountValue);
  const before = await credential(db, name);
  if (!await verifyPassword(password, before?.password_digest) || !before) {
    throw new IdentityError(401, 'INVALID_CREDENTIALS');
  }
  return identityTransaction(db, async tx => {
    const current = await credential(tx, name, true);
    if (!current || current.user_id !== before.user_id || current.credential_version !== before.credential_version) {
      throw new IdentityError(401, 'INVALID_CREDENTIALS');
    }
    await logout(tx, prior);
    const token = issueToken();
    await tx.query(
      "INSERT INTO pms_identity.sessions(token_digest,user_id,credential_version,expires_at) VALUES($1,$2,$3,now()+interval '12 hours')",
      [tokenDigest(token), current.user_id, current.credential_version],
    );
    return token;
  });
}

export type SessionLockMode='update'|'share';

export async function session(db: Client, token: unknown, lock: boolean|'share'=false): Promise<Session> {
  const digest = tokenDigest(token);
  if (!digest) throw new IdentityError(401, 'SIGN_IN_REQUIRED');
  const result = await db.query<Session>(
    'SELECT s.user_id,u.account_name,s.credential_version,s.selection_version,s.tenant_id,s.property_id,'
    + 's.membership_version,s.property_version FROM pms_identity.sessions s'
    + ' JOIN pms_identity.credentials c ON c.user_id=s.user_id AND c.credential_version=s.credential_version'
    + ' JOIN pms_app.users u ON u.id=s.user_id AND u.enabled'
    + ' WHERE s.token_digest=$1 AND s.expires_at>now()' + (lock==='share'?' FOR SHARE OF s':lock?' FOR UPDATE OF s':''), [digest],
  );
  if (!result.rows[0]) throw new IdentityError(401, 'SIGN_IN_REQUIRED');
  return result.rows[0];
}

export async function logout(db: Client, token: unknown): Promise<void> {
  const digest = tokenDigest(token);
  if (digest) await db.query('DELETE FROM pms_identity.sessions WHERE token_digest=$1', [digest]);
}

export async function properties(db: Client, userId: string): Promise<Property[]> {
  return (await db.query<Property>(
    'SELECT a.tenant_id,a.property_id,p.display_name,array_agg(r.role ORDER BY r.role) AS roles,'
    + 'm.authorization_version AS membership_version,a.version AS property_version'
    + ' FROM pms_identity.property_access a'
    + ' JOIN pms_app.properties p ON (p.tenant_id,p.id)=(a.tenant_id,a.property_id)'
    + ' JOIN pms_app.tenant_memberships m ON (m.tenant_id,m.user_id)=(a.tenant_id,a.user_id)'
    + ' JOIN pms_app.property_roles r ON (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id)'
    + ' JOIN pms_app.users u ON u.id=a.user_id'
    + ' WHERE a.user_id=$1 AND a.enabled AND m.enabled AND u.enabled'
    + ' GROUP BY a.tenant_id,a.property_id,p.display_name,m.authorization_version,a.version'
    + ' ORDER BY p.display_name,a.tenant_id,a.property_id', [userId],
  )).rows;
}

export function matchingSelection(s: Session, scopes: readonly Property[]): Property | undefined {
  return scopes.find(p => p.tenant_id === s.tenant_id && p.property_id === s.property_id
    && p.membership_version === s.membership_version && p.property_version === s.property_version);
}

export async function sessionView(db: Database, token: unknown,supportReady=false) {
  const s = await session(db, token);
  const scopes = await properties(db, s.user_id);
  const agent=supportReady&&!s.tenant_id&&!s.property_id&&!scopes.length?(await db.query('SELECT user_id AS "operatorId", display_name AS "displayName" FROM pms_support.agents WHERE user_id=$1',[s.user_id])).rows[0]:undefined;
  return {
    ...(agent?{supportOperator:agent}:{}),id: s.user_id, account: s.account_name, selectionVersion: s.selection_version,
    properties: scopes, selected: matchingSelection(s, scopes) ?? null,
  };
}

export async function selectProperty(db: Database, token: unknown, tenant: string, property: string) {
  return identityTransaction(db, async tx => {
    const s = await session(tx, token, true);
    const selected = (await properties(tx, s.user_id)).find(p => p.tenant_id === tenant && p.property_id === property);
    if (!selected) throw new IdentityError(404, 'STORE_NOT_AVAILABLE');
    await tx.query(
      'UPDATE pms_identity.sessions SET tenant_id=$1,property_id=$2,membership_version=$3,'
      + 'property_version=$4,selection_version=selection_version+1 WHERE token_digest=$5',
      [tenant, property, selected.membership_version, selected.property_version, tokenDigest(token)],
    );
    return { selected, selectionVersion: s.selection_version + 1 };
  });
}

export async function requireStoreRoles(db: PoolClient, token: unknown, version: number, roles: readonly Role[], mode:SessionLockMode='update') {
  const s = await session(db, token, mode==='share'?'share':true);
  if (s.selection_version !== version) throw new IdentityError(409, 'STORE_SELECTION_CHANGED');
  const scope = matchingSelection(s, await properties(db, s.user_id));
  if (!scope || !scope.roles.some(role=>roles.includes(role))) throw new IdentityError(403, roles.length===1 && roles[0]==='admin' ? 'STORE_ADMIN_REQUIRED' : 'STORE_ROLE_REQUIRED');
  const held = await db.query(
    'SELECT 1 FROM pms_identity.property_access WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3 AND version=$4 AND enabled FOR SHARE',
    [scope.tenant_id, scope.property_id, s.user_id, scope.property_version],
  );
  if (held.rowCount !== 1) throw new IdentityError(403, roles.length===1 && roles[0]==='admin' ? 'STORE_ADMIN_REQUIRED' : 'STORE_ROLE_REQUIRED');
  return { s, scope };
}

export const requireStoreAdmin=(db:PoolClient,token:unknown,version:number,mode:SessionLockMode='update')=>requireStoreRoles(db,token,version,['admin'],mode);
