import { readFile } from 'node:fs/promises';
import { readConfig, startupMessage } from '../packages/runtime/src/config.js';
import { openDatabase, type Database } from '../packages/storage/src/postgres.js';

const sqlDir = new URL('../../../db/migrations/', import.meta.url);

export async function migrate(database: Database, direction: 'up' | 'down'): Promise<void> {
  const source = await readFile(new URL(`0001-bootstrap.${direction}.sql`, sqlDir), 'utf8');
  const connection = await database.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT pg_advisory_xact_lock(166417233, 1)');
    await connection.query(source);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

async function main(): Promise<void> {
  const direction = process.argv[2];
  if (direction !== 'up' && direction !== 'down') throw new Error();
  // C01 rollback is a local verification step only; it is not an upgrade plan
  // for a database that has hosted later C02+ schemas.
  const { databaseUrl } = readConfig(process.env);
  if (direction === 'down') {
    const target = new URL(databaseUrl);
    if (process.env.PMS_C01_LOCAL_ROLLBACK !== '1'
      || !['localhost', '127.0.0.1'].includes(target.hostname)
      || !/^\/pms_c01_[a-z0-9_]+$/.test(target.pathname)
      || target.search) {
      throw new Error();
    }
  }
  const database = openDatabase(databaseUrl);
  try {
    await migrate(database, direction);
    console.log(`PMS_DB_MIGRATION_${direction.toUpperCase()}_OK`);
  } finally {
    await database.end();
  }
}

main().catch((error: unknown) => {
  console.error(startupMessage(error, 'PMS_DB_MIGRATION_FAILED'));
  process.exitCode = 1;
});
