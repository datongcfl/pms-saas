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
   const kind=sql.includes('"arrivalsCount"')&&sql.includes('"pendingRefundTotal"')?'count':sql.includes('LIMIT 100')&&sql.includes('"reservationId"')?'candidates':sql.includes('/* b09-account-batch:')?'batch':sql.includes('SELECT status,id,held_room_id')&&sql.includes('FOR SHARE')?'single-account':'other';
   const phase=kind==='batch'?(sql.match(/\/\* b09-account-batch:(reservations|frozen|posted|misc|folio|applied|fees|baseline|delta) \*\//)?.[1]??'batch-unknown'):
     kind!=='other'?kind:/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(sql)?sql.trim().split(/\s+/)[0].toLowerCase():
     sql.includes('AS clean')?'scope-clean':sql.includes('AS eligible')?'runtime-role':sql.includes('set_config(')?'scope-config':'other';
   const start=performance.now();
   let recorded=false;
   // Exactly one append per completed pg call (as before); neither SQL text,
   // parameter values, account data nor driver messages enter test evidence.
   const record=error=>{
     if(recorded)return;recorded=true;
     appendFileSync(path,JSON.stringify({kind,phase,elapsedMs:Math.round((performance.now()-start)*10)/10,
       outcome:error?'error':'ok',...(error?{sqlState:typeof error.code==='string'&&/^[0-9A-Z]{5}$/.test(error.code)?error.code:'client_error'}:{})})+'\n');
   };
   // Pool.query uses the callback form; direct PoolClient.query uses promises.
   // Retain the original result/exception and count either form only once.
   const callbackIndex=args.findIndex(v=>typeof v==='function');
   if(callbackIndex>=0){const callback=args[callbackIndex];args[callbackIndex]=function(error,...values){record(error);return callback.call(this,error,...values);};}
   let result;
   try{result=original.apply(this,args);}catch(error){record(error);throw error;}
   if(result&&typeof result.then==='function')result=result.then(rows=>{record();return rows;},error=>{record(error);throw error;});
   if(kind==='count'&&existsSync(claim)){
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
