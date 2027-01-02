import { allowLocalC01Verification, allowLocalC02Verification, readConfig, startupMessage } from '../../../packages/runtime/src/config.js';
import { openDatabase, databaseVersion, enableMaintenanceWrites } from '../../../packages/storage/src/postgres.js';

import { consumeNext } from '../../../packages/storage/src/outbox.js';
import { processAttachmentDeletion } from '../../../packages/storage/src/b08-feedback.js';

function scopes(value = '') {
  return value === '' ? [] : value.split(',').map(pair => {
    const [tenantId, propertyId, extra] = pair.split('/');
    const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
    if (extra !== undefined || !uuid.test(tenantId) || !uuid.test(propertyId ?? '')) {
      throw new Error('PMS_WORKER_INVALID_SCOPE');
    }
    return { tenantId: tenantId.toLowerCase(), propertyId: propertyId.toLowerCase() };
  });
}

async function main(): Promise<void> {
  const { databaseUrl } = readConfig(process.env);
  // Deduplicate the deployment's assignments; one store never consumes two slots.
  const configured = scopes(process.env.PMS_WORKER_PROPERTY_SCOPES);
  const assignments = [...new Map(configured.map(s => [s.tenantId + '/' + s.propertyId, s])).entries()];
  const database = openDatabase(databaseUrl);
  const version = await databaseVersion(database, 'pms_worker_runtime');
  if (!version || (version === '0002' && !allowLocalC02Verification(databaseUrl, process.env))
    || (version === '0001' && !allowLocalC01Verification(databaseUrl, process.env))) {
    await database.end();
    console.error('PMS_WORKER_DATABASE_NOT_READY');
    process.exitCode = 1;
    return;
  }

  if(version==='0031')enableMaintenanceWrites(database);
  // Deployment supplies trusted assignments; callers cannot select a worker scope.
  // Future milestones register transactional handlers here. Unknown events are
  // retried and quarantined, never acknowledged as successful.
  const handlers = new Map();
  console.log('PMS_WORKER_READY');
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  // Below the storage pool's five connections. A waiting store can hold at most
  // one slot, and the cursor gives queued stores a turn without global drain waits.
  const concurrentStores = 3;
  const active = new Map<string, Promise<void>>();
  let cursor = 0;
  let lastQuarantineSignal = -Infinity;
  async function consume(scope: {tenantId: string; propertyId: string}) {
    try {
      if (await consumeNext(database, scope, handlers) === 'failed') {
        const now = performance.now();
        if (now - lastQuarantineSignal >= 1000) {
          lastQuarantineSignal = now;
          console.error('PMS_WORKER_OUTBOX_QUARANTINED');
        }
      }
    } catch { console.error('PMS_WORKER_QUEUE_UNAVAILABLE'); }
    if (version! >= '0023') {
      try { await processAttachmentDeletion(database, scope); }
      catch { console.error('PMS_WORKER_B08_DELETE_RETRY'); }
    }
  }
  const schedule = () => {
    if (!stopped) timer = setTimeout(() => {
      if (version >= '0004') for (let visited = 0; visited < assignments.length && active.size < concurrentStores; visited++) {
        const [key, scope] = assignments[cursor];
        cursor = (cursor + 1) % assignments.length;
        if (active.has(key)) continue;
        const task = consume(scope).finally(() => { active.delete(key); });
        active.set(key, task);
      }
      schedule();
    }, 1000);
  };
  schedule();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    // Stop assigning work and drain the real transactions before closing the pool.
    void Promise.allSettled(active.values()).then(() => database.end()).catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(startupMessage(error, 'PMS_WORKER_STARTUP_FAILED'));
  process.exitCode = 1;
});
