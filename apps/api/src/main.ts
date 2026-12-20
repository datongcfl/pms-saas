import express from 'express';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { HEALTH_PATH, READY_PATH, type Readiness } from '../../../packages/contracts/src/platform-health.js';
import { openDatabase, databaseReady } from '../../../packages/storage/src/postgres.js';
import { allowLocalC01Verification, readConfig, startupMessage } from '../../../packages/runtime/src/config.js';

const webRoot = fileURLToPath(new URL('../../../../web/', import.meta.url));

async function main(): Promise<void> {
  const config = readConfig(process.env);
  await access(new URL('../../../../web/index.html', import.meta.url));
  const database = openDatabase(config.databaseUrl);
  const allowC01 = allowLocalC01Verification(config.databaseUrl, process.env);
  try {
    if (!await databaseReady(database, 'pms_web_runtime', allowC01)) {
      await database.end();
      console.error('PMS_DATABASE_NOT_READY: check PostgreSQL and run npm run db:migrate');
      process.exitCode = 1;
      return;
    }

    const app = express().disable('x-powered-by');
    app.get(HEALTH_PATH, (_req, res) => res.set('Cache-Control', 'no-store').json({ status: 'alive' }));
    app.get(READY_PATH, async (_req, res) => {
      const ready = await databaseReady(database, 'pms_web_runtime', allowC01);
      const body: Readiness = ready
        ? { status: 'ready' }
        : { status: 'not_ready', code: 'DATABASE_NOT_READY' };
      res.status(ready ? 200 : 503).set('Cache-Control', 'no-store').json(body);
    });
    app.use(express.static(webRoot));

    const server = app.listen(config.port, config.host);
    await once(server, 'listening');
    console.log('PMS_API_LISTENING');
    const stop = () => {
      server.close(() => void database.end().catch(() => { process.exitCode = 1; }));
      server.closeIdleConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    await database.end();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(startupMessage(error, 'PMS_API_STARTUP_FAILED: check build and bind settings'));
  process.exitCode = 1;
});
