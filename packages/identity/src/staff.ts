import { randomUUID } from 'node:crypto';
import type { Database } from '../../storage/src/postgres.js';
import { hashPassword, issueToken, tokenDigest, validPassword } from './secrets.js';
import { accountName, IdentityError, roleName, type Role } from './types.js';
import { identityTransaction } from './transaction.js';
import { properties, requireStoreAdmin, session, type SessionLockMode } from './sessions.js';

export async function staff(db: Database, token: unknown, version: number, mode:SessionLockMode='update') {
  return identityTransaction(db, async tx => {
    const { scope } = await requireStoreAdmin(tx, token, version,mode);
    return (await tx.query(
      'SELECT a.user_id,u.account_name,a.enabled,array_agg(r.role ORDER BY r.role) AS roles FROM pms_identity.property_access a'
      + ' JOIN pms_app.users u ON u.id=a.user_id'
      + ' JOIN pms_app.property_roles r ON (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id)'
      + ' WHERE a.tenant_id=$1 AND a.property_id=$2 GROUP BY a.user_id,u.account_name,a.enabled ORDER BY u.account_name',
      [scope.tenant_id, scope.property_id],
    )).rows;
  });
}

export async function invite(db: Database, token: unknown, version: number, account: unknown, role: unknown): Promise<string> {
  const name = accountName(account);
  const target = roleName(role);
  return identityTransaction(db, async tx => {
    const { s, scope } = await requireStoreAdmin(tx, token, version);
    const invitation = issueToken();
    await tx.query(
      'INSERT INTO pms_identity.invitations (token_digest,tenant_id,property_id,issuer_id,issued_scope_version,account_name,role,expires_at)'
      + " VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '24 hours')",
      [tokenDigest(invitation), scope.tenant_id, scope.property_id, s.user_id, scope.property_version, name, target],
    );
    return invitation;
  });
}

type Invite = {
  tenant_id: string; property_id: string; issuer_id: string; issued_scope_version: number; account_name: string; role: Role;
};

export async function claimInvite(db: Database, raw: unknown, password: unknown, authentication: unknown): Promise<void> {
  const digest = tokenDigest(raw);
  if (!digest) throw new IdentityError(409, 'INVITATION_NOT_USABLE');
  const query = 'SELECT tenant_id,property_id,issuer_id,issued_scope_version,account_name,role FROM pms_identity.invitations'
    + ' WHERE token_digest=$1 AND claimed_at IS NULL AND expires_at>now()';
  // Check candidate before expensive hashing; the locked read below is authoritative.
  const candidate = (await db.query<Invite>(query, [digest])).rows[0];
  if (!candidate) throw new IdentityError(409, 'INVITATION_NOT_USABLE');
  const existing = await db.query('SELECT 1 FROM pms_app.users WHERE account_name=$1', [candidate.account_name]);
  const newDigest = existing.rowCount === 0 && validPassword(password) ? await hashPassword(password) : null;
  await identityTransaction(db, async tx => {
    const i = (await tx.query<Invite>(query + ' FOR UPDATE', [digest])).rows[0];
    if (!i) throw new IdentityError(409, 'INVITATION_NOT_USABLE');
    const issuer = (await properties(tx, i.issuer_id)).find(p => p.tenant_id === i.tenant_id
      && p.property_id === i.property_id && p.property_version === i.issued_scope_version && p.roles.includes('admin'));
    if (!issuer) throw new IdentityError(409, 'INVITATION_NOT_USABLE');
    const issuerLock = await tx.query(
      'SELECT 1 FROM pms_identity.property_access WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3 AND version=$4 AND enabled FOR SHARE',
      [i.tenant_id, i.property_id, i.issuer_id, i.issued_scope_version],
    );
    if (issuerLock.rowCount !== 1) throw new IdentityError(409, 'INVITATION_NOT_USABLE');
    let user = (await tx.query<{ id: string; enabled: boolean }>(
      'SELECT id,enabled FROM pms_app.users WHERE account_name=$1', [i.account_name],
    )).rows[0];
    if (user) {
      if (!user.enabled || (await session(tx, authentication, true)).user_id !== user.id) {
        throw new IdentityError(403, 'INVITATION_ACCOUNT_REQUIRED');
      }
    } else {
      if (!newDigest) throw new IdentityError(422, 'INVALID_PASSWORD_LENGTH');
      user = { id: randomUUID(), enabled: true };
      await tx.query('INSERT INTO pms_app.users(id,account_name) VALUES($1,$2)', [user.id, i.account_name]);
      await tx.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES($1,$2)', [user.id, newDigest]);
    }
    await tx.query('INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [i.tenant_id, user.id]);
    const membership = await tx.query('SELECT 1 FROM pms_app.tenant_memberships WHERE tenant_id=$1 AND user_id=$2 AND enabled',
      [i.tenant_id, user.id]);
    if (membership.rowCount !== 1) throw new IdentityError(409, 'INVITATION_NOT_USABLE');
    await tx.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [i.tenant_id, i.property_id, user.id]);
    const target = await tx.query(
      'SELECT 1 FROM pms_identity.property_access WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3 AND enabled FOR SHARE',
      [i.tenant_id, i.property_id, user.id],
    );
    if (target.rowCount !== 1) throw new IdentityError(409, 'ACTIVATION_REQUIRED');
    const granted = await tx.query('INSERT INTO pms_app.property_roles(tenant_id,property_id,user_id,role) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [i.tenant_id, i.property_id, user.id, i.role]);
    if (granted.rowCount === 1) await tx.query(
      'UPDATE pms_identity.property_access SET version=version+1 WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3',
      [i.tenant_id, i.property_id, user.id],
    );
    await tx.query('UPDATE pms_identity.invitations SET claimed_at=now() WHERE token_digest=$1', [digest]);
  });
}

export async function changeAccess(db: Database, token: unknown, version: number, user: string, enabled: unknown): Promise<void> {
  if (typeof enabled !== 'boolean') throw new IdentityError(422, 'INVALID_ACCESS_STATE');
  await identityTransaction(db, async tx => {
    const { s, scope } = await requireStoreAdmin(tx, token, version);
    if (s.user_id === user) throw new IdentityError(409, 'CANNOT_CHANGE_OWN_ACCESS');
    const result = await tx.query(
      'UPDATE pms_identity.property_access SET enabled=$4,version=version+(enabled<>$4)::int'
      + ' WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3',
      [scope.tenant_id, scope.property_id, user, enabled],
    );
    if (result.rowCount !== 1) throw new IdentityError(404, 'EMPLOYEE_NOT_AVAILABLE');
    if (!enabled) await tx.query(
      'UPDATE pms_identity.invitations i SET claimed_at=now() FROM pms_app.users u'
      + ' WHERE i.account_name=u.account_name AND i.tenant_id=$1 AND i.property_id=$2 AND u.id=$3 AND i.claimed_at IS NULL',
      [scope.tenant_id, scope.property_id, user],
    );
  });
}
