import type { PoolClient } from 'pg';
import {markMaintenanceVersion,type Database} from '../../storage/src/postgres.js';

export async function identityTransaction<T>(pool: Database, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let active = false;
  let destroy = false;
  try {
    await db.query('BEGIN');
    active = true;
    await markMaintenanceVersion(pool,db);
    const result = await run(db);
    const outcome = await db.query('COMMIT');
    active = false;
    if (outcome.command !== 'COMMIT') throw new Error('IDENTITY_TRANSACTION_NOT_COMMITTED');
    return result;
  } catch (error) {
    if (active) {
      try { await db.query('ROLLBACK'); } catch { destroy = true; }
    } else {
      // An acquisition/configuration failure is not reusable.
      destroy = true;
    }
    throw error;
  } finally { db.release(destroy); }
}
