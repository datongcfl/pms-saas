import pg from 'pg';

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

export async function databaseReady(database: Database): Promise<boolean> {
  try {
    const result = await database.query<{ version: string }>(
      'SELECT version FROM pms_meta.schema_migrations ORDER BY version',
    );
    return result.rowCount === 1 && result.rows[0]?.version === '0001';
  } catch {
    return false;
  }
}
