// Test-process only. Trace one actual workbench HTTP request by its async
// context. Persist numbers, never SQL text, params, paths, headers or keys.
import pg from 'pg';
import {AsyncLocalStorage} from 'node:async_hooks';
import {Server} from 'node:http';
import {appendFileSync} from 'node:fs';
if(process.env.PMS_S06_COUNTER){
 const ctx=new AsyncLocalStorage(),emit=Server.prototype.emit,query=pg.Client.prototype.query,connect=pg.Pool.prototype.connect;
 const rounded=n=>Math.round(n*100)/100;
 Server.prototype.emit=function(event,...args){
  if(event!=='request')return emit.call(this,event,...args);
  const [req,res]=args;
  const traced=/^\/api\/saas\/v1\/properties\/[^/]+\/workbench\?/.test(req.url)
    ||(process.env.PMS_S06_COUNTER_SHIFTS==='1'&&/^\/api\/saas\/v1\/properties\/[^/]+\/shifts\/orders\?/.test(req.url));
  if(!traced)return emit.call(this,event,...args);
  const start=performance.now(),v={calls:0,sqlMs:0,identitySqlMs:0,inventorySqlMs:0,otherSqlMs:0,poolWaitMs:0,poolCheckouts:0};return ctx.run(v,()=>{
   res.once('finish',()=>appendFileSync(process.env.PMS_S06_COUNTER,JSON.stringify({pid:process.pid,status:res.statusCode,serverMs:rounded(performance.now()-start),
    ...Object.fromEntries(Object.entries(v).map(([k,n])=>[k,rounded(n)]))})+'\n'));
   return emit.call(this,event,...args);
  });
 };
 // Do not replace a Promise or omit a callback's arguments / this binding.
 function observe(original,target,args,finish){
  const start=performance.now();let done=false;const record=()=>{if(!done){done=true;finish(performance.now()-start);}};
  if(typeof args.at(-1)==='function'){const cb=args.at(-1);args[args.length-1]=function(...cbArgs){record();return cb.apply(this,cbArgs);};}
  try{const result=original.apply(target,args);if(typeof result?.then==='function')void result.then(record,record);return result;}
  catch(error){record();throw error;}
 }
 pg.Pool.prototype.connect=function(...args){
  const x=ctx.getStore();if(!x)return connect.apply(this,args);x.poolCheckouts++;
  return observe(connect,this,args,ms=>x.poolWaitMs+=ms);
 };
 pg.Client.prototype.query=function(...args){
  const x=ctx.getStore();if(!x)return query.apply(this,args);x.calls++;
  const first=args[0],sql=typeof first==='string'?first:first?.text??'';
  const key=/pms_identity\.|property_roles|tenant_memberships/i.test(sql)?'identitySqlMs':
    /pms_app\.(reservations|rooms|reservation_|room_type|room_maintenance|folio_|cleaning_)/i.test(sql)?'inventorySqlMs':'otherSqlMs';
  return observe(query,this,args,ms=>{x.sqlMs+=ms;x[key]+=ms;});
 };
}
