import { readFile } from 'node:fs/promises';
import { readConfig, startupMessage } from '../packages/runtime/src/config.js';
import { openDatabase, type Database } from '../packages/storage/src/postgres.js';

const sqlDir = new URL('../../../db/migrations/', import.meta.url);
const upgrades = ['0001-bootstrap', '0002-scoped-catalog', '0003-identity', '0004-command-outbox', '0005-room-catalog', '0006-inventory-reservations', '0007-inventory-write-fence', '0008-reservation-occupancy', '0009-public-calendar-rates', '0010-single-room-folio','0011-single-room-settlement','0012-linked-room-folio','0013-business-settlement','0014-c09-read-projection','0015-pricing-hourly','0016-stay-changes-cancellation','0017-housekeeping-maintenance','0018-manual-misc-ledger','0019-shift-handover','0020-operating-reports','0021-realtime-approvals','0022-shift-preview-projection','0023-feedback-attachments-export','0024-payment-channels','0025-order-invoice-notes','0026-service-subscriptions','0027-support-access','0028-application-access','0029-model-governance','0030-recovery-preparation','0031-store-maintenance'] as const;

export async function migrate(database: Database, direction: 'up' | 'down', target: '0001' | '0002' | '0003' | '0004' | '0005' | '0006' | '0007' | '0008' | '0009' | '0010' | '0011' | '0012' | '0013' | '0014' | '0015' | '0016' | '0017' | '0018' | '0019' | '0020' | '0021' | '0022' | '0023' | '0024' | '0025' | '0026' | '0027' | '0028' | '0029' | '0030' | '0031'): Promise<void> {
  const source = (name: string) => readFile(new URL(`${name}.sql`, sqlDir), 'utf8');
  const connection = await database.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT pg_advisory_xact_lock(166417233, 1)');
    if (direction === 'down') {
      await connection.query(await source('0001-bootstrap.down'));
    } else {
      const ledger = await connection.query<{ exists: boolean }>(
        "SELECT to_regclass('pms_meta.schema_migrations') IS NOT NULL AS exists",
      );
      const applied = ledger.rows[0]?.exists
        ? (await connection.query<{ version: string }>(
          'SELECT version FROM pms_meta.schema_migrations ORDER BY version',
        )).rows.map(row => row.version)
        : [];
      const targetCount = Number(target);
      if (applied.length > targetCount
        || applied.some((version, i) => version !== upgrades[i]?.slice(0, 4))) throw new Error();
      for (const name of upgrades.slice(applied.length, targetCount)) {
        await connection.query(await source(`${name}.up`));
      }
    }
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
  const target = process.argv[3] ?? (direction === 'up' ? '0031' : '0001');
  if (target !== '0001' && target !== '0002' && target !== '0003' && target !== '0004' && target !== '0005' && target !== '0006' && target !== '0007' && target !== '0008' && target !== '0009' && target !== '0010' && target !== '0011' && target !== '0012' && target !== '0013' && target !== '0014' && target !== '0015' && target !== '0016' && target !== '0017' && target !== '0018' && target !== '0019' && target !== '0020' && target !== '0021' && target !== '0022' && target !== '0023' && target !== '0024' && target !== '0025' && target !== '0026' && target !== '0027' && target !== '0028' && target !== '0029' && target !== '0030' && target !== '0031') throw new Error();
  const { databaseUrl } = readConfig(process.env);
  if (direction === 'down') {
    const local = new URL(databaseUrl);
    if (target !== '0001' || process.env.PMS_C01_LOCAL_ROLLBACK !== '1'
      || !['localhost', '127.0.0.1'].includes(local.hostname)
      || !/^\/pms_c01_[a-z0-9_]+$/.test(local.pathname)
      || local.search) throw new Error();
  }
  const database = openDatabase(databaseUrl);
  try {
    await migrate(database, direction, target);
    console.log(`PMS_DB_MIGRATION_${direction.toUpperCase()}_OK`);
  } finally {
    await database.end();
  }
}

main().catch((error: unknown) => {
  console.error(startupMessage(error, 'PMS_DB_MIGRATION_FAILED'));
  process.exitCode = 1;
});
