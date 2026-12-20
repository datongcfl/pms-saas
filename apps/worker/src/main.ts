import { allowLocalC01Verification, allowLocalC02Verification, readConfig, startupMessage } from '../../../packages/runtime/src/config.js';
import { openDatabase, databaseVersion } from '../../../packages/storage/src/postgres.js';

async function main(): Promise<void> {
  const { databaseUrl } = readConfig(process.env);
  const database = openDatabase(databaseUrl);
  const version = await databaseVersion(database, 'pms_worker_runtime');
  if (!(version === '0003' || (version === '0002' && allowLocalC02Verification(databaseUrl, process.env))
    || (version === '0001' && allowLocalC01Verification(databaseUrl, process.env)))) {
    await database.end();
    console.error('PMS_WORKER_DATABASE_NOT_READY');
    process.exitCode = 1;
    return;
  }

  // Separate process slot only. C04 adds the first transaction-event consumer.
  console.log('PMS_WORKER_READY: queue processing is not implemented');
  const keepAlive = setInterval(() => {}, 60_000);
  const stop = () => {
    clearInterval(keepAlive);
    void database.end().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(startupMessage(error, 'PMS_WORKER_STARTUP_FAILED'));
  process.exitCode = 1;
});
