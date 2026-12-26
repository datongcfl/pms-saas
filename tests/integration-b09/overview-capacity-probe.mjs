import {createRequire} from 'node:module';
import {appendFileSync,existsSync,unlinkSync,writeFileSync} from 'node:fs';
const base=process.env.PMS_B09_CAPACITY_PROBE;
if(base && /[\\/]apps[\\/]api[\\/]src[\\/]main\.js$/.test(process.argv[1]??'')){
 // Resolve pg from the actual API entrypoint, not from a different checkout.
 const pg=createRequire(process.argv[1])('pg');
 const path=base+'.'+process.pid,claim=path+'.arm',seen=path+'.seen',release=path+'.release';
 const original=pg.Client.prototype.query;
 pg.Client.prototype.query=function(...args){
   const first=args[0],sql=typeof first==='string'?first:first?.text??'';
   const kind=sql.includes('"arrivalsCount"')&&sql.includes('"pendingRefundTotal"')?'count':sql.includes('LIMIT 100')&&sql.includes('"reservationId"')?'candidates':sql.includes('WITH selected AS')&&sql.includes('reservation_nightly_prices')?'batch':sql.includes('SELECT status,id,held_room_id')&&sql.includes('FOR SHARE')?'single-account':'other';
   appendFileSync(path,kind+'\n');
   const result=original.apply(this,args);
   if(sql.includes('"arrivalsCount"')&&sql.includes('"pendingRefundTotal"')&&existsSync(claim)){
     unlinkSync(claim);
     return Promise.resolve(result).then(async rows=>{
       writeFileSync(seen,'count-read');const end=Date.now()+30000;
       while(!existsSync(release)){if(Date.now()>end)throw Error('test read barrier timed out');await new Promise(r=>setTimeout(r,20));}
       return rows;
     });
   }
   return result;
 };
}
