import { allowLocalC01Verification, allowLocalC02Verification, readConfig, startupMessage } from '../../../packages/runtime/src/config.js';
import { openDatabase, databaseVersion } from '../../../packages/storage/src/postgres.js';

import { consumeNext } from '../../../packages/storage/src/outbox.js';

function scopes(value = '') {
  return value === '' ? [] : value.split(',').map(pair => {
    const [tenantId, propertyId, extra] = pair.split('/');
    const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
    if (extra !== undefined || !uuid.test(tenantId) || !uuid.test(propertyId ?? '')) {
      throw new Error('PMS_WORKER_INVALID_SCOPE');
    }
    return { tenantId, propertyId };
  });
}

async function main(): Promise<void> {
  const { databaseUrl } = readConfig(process.env);
  const assignments = scopes(process.env.PMS_WORKER_PROPERTY_SCOPES);
  const database = openDatabase(databaseUrl);
  const version = await databaseVersion(database, 'pms_worker_runtime');
  if (!(version === '0005' || version === '0006' || version === '0007' || version === '0008' || version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016'))))) || version === '0004' || version === '0003' || (version === '0002' && allowLocalC02Verification(databaseUrl, process.env))
    || (version === '0001' && allowLocalC01Verification(databaseUrl, process.env)))) {
    await database.end();
    console.error('PMS_WORKER_DATABASE_NOT_READY');
    process.exitCode = 1;
    return;
  }

  // Deployment supplies trusted assignments; callers cannot select a worker scope.
  // Future milestones register transactional handlers here. Unknown events are
  // retried and quarantined, never acknowledged as successful.
  const handlers = new Map();
  console.log('PMS_WORKER_READY');
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> = Promise.resolve();
  const schedule = () => {
    if (!stopped) timer = setTimeout(() => {
      active = (async () => {
        if (version === '0004' || version === '0005' || version === '0006' || version === '0007' || version === '0008' || version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016')))))) for (const scope of assignments) {
          if (stopped) break;
          try { await consumeNext(database, scope, handlers); }
          catch { console.error('PMS_WORKER_QUEUE_UNAVAILABLE'); }
        }
      })().finally(schedule);
    }, 1000);
  };
  schedule();
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    void active.finally(() => database.end()).catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(startupMessage(error, 'PMS_WORKER_STARTUP_FAILED'));
  process.exitCode = 1;
});
