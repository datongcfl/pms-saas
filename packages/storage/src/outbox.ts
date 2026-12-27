import type { PoolClient } from 'pg';
import {maintenanceReady,type Database} from './postgres.js';
import { withWorkerScope } from './scope.js';

type Scope = Parameters<typeof withWorkerScope>[1];
type Job = { id: string; topic: string; subject_id: string; attempts: number };
// Handlers can only do transactional database work; external delivery needs
// its own idempotent protocol. No model, payment or messaging handler in C04.
type Handler = (tx: PoolClient, job: Readonly<Job>) => Promise<void>;
export function consumeNext(database: Database, scope: Scope, handlers: ReadonlyMap<string, Handler>) {
  return withWorkerScope(database, scope, async tx => {
    if(maintenanceReady(database)&&(await tx.query('SELECT pms_maintenance.worker_permitted($1,$2) permitted',[scope.tenantId,scope.propertyId])).rows[0]?.permitted!==true)return 'idle';
    const { rows: [job] } = await tx.query<Job>(`SELECT id,topic,subject_id,attempts FROM pms_app.outbox
      WHERE status='pending' AND available_at <= clock_timestamp()
      ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!job) return 'idle';
    const key = [scope.tenantId, scope.propertyId, job.id];
    const handler = handlers.get(job.topic);
    await tx.query('SAVEPOINT c04_handler');
    let failure: string | undefined;
    try {
      const claim = await tx.query(`INSERT INTO pms_app.job_receipts(tenant_id,property_id,event_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, key);
      if (claim.rowCount) {
        if (!handler) {
          failure = 'HANDLER_UNAVAILABLE';
          throw new Error(failure);
        }
        await handler(tx, job);
      }
      // Detect a handler that swallowed a database error before marking done.
      await tx.query('SELECT 1');
    } catch {
      await tx.query('ROLLBACK TO SAVEPOINT c04_handler');
      failure ??= 'HANDLER_FAILED';
    }
    await tx.query('RELEASE SAVEPOINT c04_handler');
    if (!failure) {
      await tx.query(`UPDATE pms_app.outbox SET status='done',last_error=NULL
        WHERE (tenant_id,property_id,id)=($1,$2,$3)`, key);
      return 'done';
    }
    await tx.query(`UPDATE pms_app.outbox SET attempts=attempts+1,
      status=CASE WHEN attempts+1>=5 THEN 'failed' ELSE 'pending' END,
      available_at=clock_timestamp()+(power(2,attempts)::integer * interval '1 second'),last_error=$4
      WHERE (tenant_id,property_id,id)=($1,$2,$3)`, [...key,failure]);
    await tx.query(`INSERT INTO pms_app.job_failures(tenant_id,property_id,event_id,attempt,reason)
      VALUES($1,$2,$3,$4,$5)`, [...key,job.attempts+1,failure]);
    return job.attempts + 1 >= 5 ? 'failed' : 'retry';
  });
}

