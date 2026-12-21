// Test-process-only counter. Never capture query text, variables, or credentials.
import pg from 'pg';
import { appendFileSync } from 'node:fs';
const path = process.env.PMS_2B2_SQL_COUNT_FILE;
if (path) {
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (...args) {
    if (this.connectionParameters?.database?.startsWith('pms_2a_')) appendFileSync(path, '1\n');
    return original.apply(this,args);
  };
}
