import express from 'express';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { API_ROOT, HEALTH_PATH, READY_PATH, type Readiness } from '../../../packages/contracts/src/platform-health.js';
import { openDatabase, databaseVersion, type Database } from '../../../packages/storage/src/postgres.js';
import { allowLocalC01Verification, allowLocalC02Verification, identityConfig, readConfig, startupMessage } from '../../../packages/runtime/src/config.js';

import { identityRoutes } from './identity-routes.js';

async function databaseBinding(db: Database): Promise<string | undefined> {
  return (await db.query<{ id: string }>('SELECT id FROM pms_identity.database_binding WHERE singleton')).rows[0]?.id;
}

const webRoot = fileURLToPath(new URL('../../../../web/', import.meta.url));

async function main(): Promise<void> {
  const config = readConfig(process.env);
  await access(new URL('../../../../web/index.html', import.meta.url));
  const database = openDatabase(config.databaseUrl);
  const allowC01 = allowLocalC01Verification(config.databaseUrl, process.env);
  const allowC02 = allowLocalC02Verification(config.databaseUrl, process.env);
  let identity: Database | undefined;
  try {
    const version = await databaseVersion(database, 'pms_web_runtime');
    if (!((version === '0003' || version === '0004' || version === '0005' || version === '0006' || version === '0007' || (version === '0008' || (version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016')))))))) || (version === '0002' && allowC02) || (version === '0001' && allowC01))) {
      await database.end();
      console.error('PMS_DATABASE_NOT_READY: check PostgreSQL and run npm run db:migrate');
      process.exitCode = 1;
      return;
    }

    const app = express().disable('x-powered-by');
    let binding: string | undefined;
    if ((version === '0003' || version === '0004' || version === '0005' || version === '0006' || version === '0007' || (version === '0008' || (version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016'))))))))) {
      const auth = identityConfig(process.env, config.host, config.port);
      identity = openDatabase(auth.databaseUrl);
      if (await databaseVersion(identity, 'pms_identity_runtime') !== version) {
        throw new Error('IDENTITY_DB_NOT_READY');
      }
      binding = await databaseBinding(database);
      if (!binding || binding !== await databaseBinding(identity)) throw new Error('IDENTITY_DB_MISMATCH');
      app.use(API_ROOT, identityRoutes(identity, auth.origin, (version === '0005' || version === '0006' || version === '0007' || (version === '0008' || (version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016')))))))) ? database : undefined, version === '0006' || version === '0007' || (version === '0008' || (version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016'))))))), version === '0007' || (version === '0008' || (version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016'))))))), (version === '0008' || (version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016'))))))), (version === '0009' || (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016')))))), (version === '0010' || version === '0011' || (version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016'))))), (version === '0011'||(version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016'))))),(version === '0012' || (version === '0013' || (version === '0014' || (version === '0015' || version === '0016')))),(version==='0013'||(version === '0014' || (version === '0015' || version === '0016'))),(version === '0014' || (version === '0015' || version === '0016')),(version==='0015'||version==='0016'),version==='0016'));
    }
    app.get(HEALTH_PATH, (_req, res) => res.set('Cache-Control', 'no-store').json({ status: 'alive' }));
    app.get(READY_PATH, async (_req, res) => {
      let ready = await databaseVersion(database, 'pms_web_runtime') === version;
      if (ready && identity) {
        try {
          ready = await databaseVersion(identity, 'pms_identity_runtime') === version
            && binding === await databaseBinding(identity) && binding === await databaseBinding(database);
        } catch { ready = false; }
      }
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
      server.close(() => void Promise.all([database.end(), identity?.end()]).catch(() => { process.exitCode = 1; }));
      server.closeIdleConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    await Promise.all([database.end(), identity?.end()]);
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(startupMessage(error, 'PMS_API_STARTUP_FAILED: check build and bind settings'));
  process.exitCode = 1;
});
