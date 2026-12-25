import type {PoolClient} from 'pg';
import type {Request,RequestHandler,Response,Router} from 'express';
import {setTimeout as delay} from 'node:timers/promises';
import type {Database} from '../../../packages/storage/src/postgres.js';
import {consumeRealtimeTicket,cursor,issueRealtimeTicket,readRealtimeBatch,type Binding,type LiveScope} from '../../../packages/storage/src/b07-events.js';
import {choiceVersion,IdentityError,ROLES,roleName,uid,type Role} from '../../../packages/identity/src/types.js';

type Access=<T>(req:Request,version:number,run:(s:LiveScope,identity:PoolClient)=>Promise<T>,roles:readonly Role[],propertyId?:string,wrong?:403|409)=>Promise<T>;
type Wrap=(fn:(req:Request,res:Response)=>Promise<void>)=>RequestHandler;
const active=new Set<()=>void>();
let draining=false, opening=0;
export const closeB07Streams=()=>{draining=true;for(const end of active)end();};
function frame(res:Response,name:'ready'|'change'|'revoked',data:Record<string,unknown>){
  return res.write('event: '+name+'\n'+'data: '+JSON.stringify(data)+'\n\n');
}
export function registerB07Realtime(router:Router,db:Database,wrap:Wrap,body:(req:Request)=>Record<string,unknown>,
  access:Access,cookie:(req:Request)=>string|undefined){
  const path='/properties/:p/realtime';
  function binding(req:Request,v:Record<string,unknown>):Binding{
    const sessionSecret=cookie(req);
    if(!sessionSecret)throw new IdentityError(401,'SIGN_IN_REQUIRED');
    return {sessionSecret,version:choiceVersion(v.selectionVersion),role:roleName(v.role)};
  }
  router.post(path+'/tickets',wrap(async(req,res)=>{
    const v=body(req),b=binding(req,v);
    res.json(await access(req,b.version,s=>issueRealtimeTicket(db,s,b,v.after),ROLES,uid(req.params.p),403));
  }));
  router.post(path+'/stream',wrap(async(req,res)=>{
    const v=body(req),b=binding(req,v),p=uid(req.params.p);
    if(draining||active.size+opening>=256)throw new IdentityError(503,'REALTIME_BUSY');
    ++opening;
    let opened:{s:LiveScope;seq:string};
    try{
      opened=await access(req,b.version,async s=>({s,seq:await consumeRealtimeTicket(db,s,b,v.ticket)}),ROLES,p,403);
    }finally{--opening;}
    if(draining||res.destroyed){res.end();return;}
    let next=opened.seq;
    const stopped=new AbortController();
    const end=()=>{stopped.abort();active.delete(end);if(!res.writableEnded&&!res.destroyed)res.end();};
    active.add(end);res.once('close',end);
    try{
      res.status(200).set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});res.flushHeaders();
      frame(res,'ready',{cursor:cursor(opened.s,b,next)});
      let heartbeat=Date.now();
      while(!stopped.signal.aborted){
        // Keep no SQL or authorization locks while waiting for a new event.
        // Hold current session/property authorization through synchronous writes,
        // including empty poll batches: logout, switch and revocation close idle streams.
        const caughtUp=await access(req,b.version,async s=>{
          if(s.actorId!==opened.s.actorId||s.tenantId!==opened.s.tenantId||s.authorizationVersion!==opened.s.authorizationVersion||
              s.propertyVersion!==opened.s.propertyVersion||s.activeRole!==opened.s.activeRole)throw new IdentityError(403,'SCOPE_DENIED');
          const rows=await readRealtimeBatch(db,s,b,next);
          for(const row of rows){
            if(stopped.signal.aborted)break;
            next=row.seq;
            const ok=frame(res,'change',row.approval_id?{cursor:cursor(s,b,next),kind:'approval',eventId:row.event_id,approvalId:row.approval_id}:
              {cursor:cursor(s,b,next),kind:'workbench',eventId:row.event_id});
            if(!ok){end();break;} // No unbounded buffer; client resumes after last applied frame.
          }
          if(!stopped.signal.aborted&&Date.now()-heartbeat>15000){if(!res.write(': heartbeat\n\n'))end();heartbeat=Date.now();}
          return rows.length<64;
        },ROLES,p,403);
        if(caughtUp&&!stopped.signal.aborted)await delay(600,undefined,{signal:stopped.signal});
      }
    }catch(error){
      const status=error instanceof Error&&'status' in error?error.status:undefined;
      if(!stopped.signal.aborted&&!res.destroyed&&[401,403,409].includes(Number(status)))frame(res,'revoked',{});
      // Transient DB/transport failure is an EOF, not proof of lost permissions.
    }finally{res.off('close',end);end();}
  }));
}
