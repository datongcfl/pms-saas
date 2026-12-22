// Test-process-only SQL probe. Only record query counts and the known read-only
// board statement (using synthetic dates/IDs). Never log credentials or ledger data.
import pg from 'pg';
import {appendFileSync} from 'node:fs';

const probe=process.env.PMS_C10_A11_PROBE;
if(probe) {
  const path=probe+'.'+process.pid;
  const old=pg.Client.prototype.query;
  pg.Client.prototype.query=function(...args) {
    const first=args[0],sql=typeof first==='string'?first:first?.text??'';
    const isBoard=sql.includes('FROM pms_app.reservations r LEFT JOIN pms_app.linked_group_members g') &&
      sql.includes('pms_app.reservation_blocks');
    const row=isBoard?{board:sql,params:args[1]??first.values}:null;
    appendFileSync(path,JSON.stringify(row)+'\n');
    return old.apply(this,args);
  };
}
