import type { Database } from '../../storage/src/postgres.js';
import { hashPassword, tokenDigest, validPassword } from './secrets.js';
import { IdentityError } from './types.js';
import { identityTransaction } from './transaction.js';

export async function recover(db: Database, code: unknown, password: unknown): Promise<void> {
  const digest = tokenDigest(code);
  if (!digest) throw new IdentityError(409, 'RECOVERY_NOT_USABLE');
  if (!validPassword(password)) throw new IdentityError(422, 'INVALID_PASSWORD_LENGTH');
  const query = 'SELECT r.user_id,r.credential_version FROM pms_identity.recoveries r'
    + ' JOIN pms_app.users u ON u.id=r.user_id AND u.enabled'
    + ' WHERE r.token_digest=$1 AND r.claimed_at IS NULL AND r.expires_at>now()';
  if ((await db.query(query, [digest])).rowCount !== 1) throw new IdentityError(409, 'RECOVERY_NOT_USABLE');
  const hash = await hashPassword(password);
  await identityTransaction(db, async tx => {
    const item = (await tx.query<{ user_id: string; credential_version: number }>(query + ' FOR UPDATE OF r', [digest])).rows[0];
    if (!item) throw new IdentityError(409, 'RECOVERY_NOT_USABLE');
    const updated = await tx.query('UPDATE pms_identity.credentials SET password_digest=$1,credential_version=credential_version+1'
      + ' WHERE user_id=$2 AND credential_version=$3', [hash, item.user_id, item.credential_version]);
    if (updated.rowCount !== 1) throw new IdentityError(409, 'RECOVERY_NOT_USABLE');
    await tx.query('UPDATE pms_identity.recoveries SET claimed_at=now() WHERE token_digest=$1', [digest]);
    await tx.query('DELETE FROM pms_identity.sessions WHERE user_id=$1', [item.user_id]);
  });
}
