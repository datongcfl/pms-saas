import pg from 'pg';
import { runtimeRoleEligible, type RuntimeGroup } from './scope-role.js';

const { Pool } = pg;
export type Database = InstanceType<typeof Pool>;

export function openDatabase(databaseUrl: string): Database {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 5,
    connectionTimeoutMillis: 1500,
    statement_timeout: 1500,
    query_timeout: 2000,
  });
  // An idle connection can disappear after database restart. Readiness makes that
  // observable without emitting the connection string, SQL, or driver details.
  pool.on('error', () => console.error('PMS_DATABASE_IDLE_CONNECTION_LOST'));
  return pool;
}

export async function databaseReady(database: Database, group: RuntimeGroup = 'pms_web_runtime', allowC01 = false): Promise<boolean> {
  try {
    const result = await database.query<{ version: string }>(
      'SELECT version FROM pms_meta.schema_migrations ORDER BY version',
    );
    if (result.rows[0]?.version !== '0001') return false;
    if (result.rowCount === 1) return allowC01; // Synthetic C01 regression only.
    return result.rowCount === 2 && result.rows[1]?.version === '0002'
      && await runtimeRoleEligible(database, group);
  } catch {
    return false;
  }
}
