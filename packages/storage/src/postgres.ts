import pg, {type PoolClient} from 'pg';
import { runtimeRoleEligible, type RuntimeGroup } from './scope-role.js';

const { Pool } = pg;
export type Database = InstanceType<typeof Pool>;
// Capability is fixed at process startup. A readiness poll after a migration
// must never silently upgrade an already-running old writer.
const maintenancePools=new WeakSet<Database>();
export function enableMaintenanceWrites(database:Database){maintenancePools.add(database);}
export function maintenanceReady(database:Database){return maintenancePools.has(database);}
export async function markMaintenanceVersion(database:Database,tx:PoolClient){
 if(maintenanceReady(database))await tx.query("SELECT set_config('pms.maintenance_write_version','0031',true)");
}

export function openDatabase(databaseUrl: string): Database {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 5,
    connectionTimeoutMillis: 1500,
    statement_timeout: 1500,
    query_timeout: 2000,
  });
  // An idle connection can disappear after database restart. Readiness makes that
  // observable without emitting the connection string, SQL, or driver details.
  pool.on('error', () => console.error('PMS_DATABASE_IDLE_CONNECTION_LOST'));
  return pool;
}

export async function databaseVersion(database: Database, group: RuntimeGroup = 'pms_web_runtime'): Promise<'0001' | '0002' | '0003' | '0004' | '0005' | '0006' | '0007' | '0008' | '0009' | '0010' | '0011' | '0012' | '0013' | '0014' | '0015' | '0016' | '0017' | '0018' | '0019' | '0020' | '0021' | '0022' | '0023' | '0024' | '0025' | '0026' | '0027' | '0028' | '0029' | '0030' | '0031' | null> {
  try {
    const result = await database.query<{ version: string }>(
      'SELECT version FROM pms_meta.schema_migrations ORDER BY version',
    );
    if (result.rows[0]?.version !== '0001') return null;
    if (result.rowCount === 1) return '0001'; // Archive verification only.
    if (result.rows[1]?.version !== '0002' || !await runtimeRoleEligible(database, group)) return null;
    if (result.rowCount === 2) return '0002';
    if (result.rows[2]?.version !== '0003') return null;
    if (result.rowCount === 3) return '0003';
    if (result.rows[3]?.version !== '0004') return null;
    if (result.rowCount === 4) return '0004';
    if (result.rows[4]?.version !== '0005') return null;
    if (result.rowCount === 5) return '0005';
    if (result.rows[5]?.version !== '0006') return null;
    if (result.rowCount === 6) return '0006';
    if (result.rows[6]?.version !== '0007') return null;
    if (result.rowCount === 7) return '0007';
    if (result.rows[7]?.version !== '0008') return null;
    if (result.rowCount === 8) return '0008';
    if (result.rows[8]?.version !== '0009') return null;
    if (result.rowCount === 9) return '0009';
    if(result.rows[9]?.version!=='0010')return null;
    if(result.rowCount===10)return '0010';
    if(result.rows[10]?.version!=='0011')return null;
    if(result.rowCount===11)return '0011';
    if(result.rows[11]?.version!=='0012')return null;
    if(result.rowCount===12)return '0012';
    if(result.rows[12]?.version!=='0013')return null;
    if(result.rowCount===13)return '0013';
    if(result.rows[13]?.version!=='0014')return null;
    if(result.rowCount===14)return '0014';
    if(result.rows[14]?.version!=='0015')return null;
    if(result.rowCount===15)return '0015';
    if(result.rows[15]?.version!=='0016')return null;
    if(result.rowCount===16)return '0016';
    if(result.rows[16]?.version!=='0017')return null;
    if(result.rowCount===17)return '0017';
    if(result.rows[17]?.version!=='0018')return null;
    if(result.rowCount===18)return '0018';
    if(result.rows[18]?.version!=='0019')return null;
    if(result.rowCount===19)return '0019';
    if(result.rows[19]?.version!=='0020')return null;
    if(result.rowCount===20)return '0020';
    if(result.rows[20]?.version!=='0021')return null;
    if(result.rowCount===21)return '0021';
    if(result.rows[21]?.version!=='0022')return null;
    if(result.rowCount===22)return '0022';
    if(result.rows[22]?.version!=='0023')return null;
    if(result.rowCount===23)return '0023';
    if(result.rows[23]?.version!=='0024')return null;
    if(result.rowCount===24)return '0024';
    if(result.rows[24]?.version!=='0025') return null;
    if(result.rowCount===25) return '0025';
    if(result.rows[25]?.version!=='0026')return null;
    if(result.rowCount===26)return '0026';
    if(result.rows[26]?.version!=='0027')return null;
    if(result.rowCount===27)return '0027';
    if(result.rows[27]?.version!=='0028')return null;
    if(result.rowCount===28)return '0028';
    if(result.rows[28]?.version!=='0029')return null;
    if(result.rowCount===29)return '0029';
    if(result.rows[29]?.version!=='0030')return null;
    if(result.rowCount===30)return '0030';
    return result.rowCount===31 && result.rows[30]?.version==='0031'?'0031':null;
  } catch {
    return null;
  }
}

export async function databaseReady(database: Database, group: RuntimeGroup = 'pms_web_runtime', allowC01 = false): Promise<boolean> {
  const version = await databaseVersion(database, group);
  return version !== null && (version >= '0002' || allowC01);
}
