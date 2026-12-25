import { API_ROOT } from '../../../packages/contracts/src/platform-health.js';
import { boundary } from './session-boundary.js';
import { ClientIdentityError, identityRequest } from './identity-client.js';

type Options = {
  path: string; selectionVersion: number; role: string; signal: AbortSignal; position:{current:string|undefined};
  status: (state:'connecting'|'live'|'retrying')=>void;
  invalidate: (kind:'workbench'|'approval'|'both')=>void; revoked:()=>void;
};

function pause(ms:number, signal:AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};
    const timer=setTimeout(done,ms);signal.addEventListener('abort',done,{once:true});
  });
}

// One ticket per connection. Only the last opaque cursor stays in memory for
// this workspace; a different store, role, account or selection starts fresh.
export async function followProperty(options:Options) {
  const {signal,role,selectionVersion,path}=options, stamp=boundary().stamp;
  const active=()=>!signal.aborted&&stamp===boundary().stamp;
  const position=options.position;
  let failures=0;
  while(active()) {
    const connection=new AbortController();
    const lifetime=AbortSignal.any([signal,connection.signal]);
    let watchdog:ReturnType<typeof setTimeout>|undefined;
    try {
      const grant=await identityRequest<{ticket:string;cursor:string}>(path+'/tickets',
        {selectionVersion,role,...(position.current===undefined?{}:{after:position.current})},AbortSignal.any([lifetime,AbortSignal.timeout(8000)]));
      if(!active())return;
      if(typeof grant.ticket!=='string'||!grant.ticket||typeof grant.cursor!=='string')throw Error('Invalid ticket response');
      const touch=()=>{clearTimeout(watchdog);watchdog=setTimeout(()=>connection.abort(),30000);};
      touch();
      const response=await fetch(API_ROOT+path+'/stream',{method:'POST',credentials:'same-origin',cache:'no-store',signal:lifetime,
        headers:{'Content-Type':'application/json',Accept:'text/event-stream'},body:JSON.stringify({selectionVersion,role,ticket:grant.ticket})});
      if(!active())return;
      if(!response.ok) {
        const error=await response.json().catch(()=>null);
        throw new ClientIdentityError(response.status,typeof error?.code==='string'?error.code:'STREAM_FAILED');
      }
      if(!response.body||!response.headers.get('content-type')?.includes('text/event-stream'))throw Error('Invalid stream');
      const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer='';
      try {
        while(active()){
          const chunk=await reader.read();
          if(!active())return;
          if(chunk.done)break;
          touch();buffer+=chunk.value;
          // CRLF or LF, including CRLF split across transport chunks.
          let split:RegExpExecArray|null;
          while((split=/\r?\n\r?\n/.exec(buffer))){
            const lines=buffer.slice(0,split.index).split(/\r?\n/);buffer=buffer.slice(split.index+split[0].length);
            const type=lines.find(v=>v.startsWith('event:'))?.slice(6).trim();
            if(type==='revoked'){options.revoked();return;}
            if(type!=='ready'&&type!=='change')continue;
            const raw=lines.filter(v=>v.startsWith('data:')).map(v=>v.slice(5).trimStart()).join('\n');
            const notice=JSON.parse(raw);
            if(typeof notice.cursor!=='string')throw Error('Invalid live cursor');
            if(type==='ready'){
              // Refresh current projections after subscription is established, closing
              // the gap between initial page read and stream (also on reconnect).
              failures=0;options.status('live');options.invalidate('both');
            }else{
              if(notice.kind!=='workbench'&&notice.kind!=='approval')throw Error('Unknown event');
              if(notice.cursor!==position.current)options.invalidate(notice.kind);
            }
            position.current=notice.cursor;
          }
          if(buffer.length>32768)throw Error('Oversized event');
        }
      }finally{reader.releaseLock();}
    }catch(error){
      if(!active())return;
      if(error instanceof ClientIdentityError && (error.status===401||(error.status===403&&error.code!=='REALTIME_TICKET_INVALID')||error.code==='STORE_SELECTION_CHANGED'||error.code==='REALTIME_CURSOR_SCOPE_CHANGED')){
        options.revoked();return;
      }
    }finally{clearTimeout(watchdog);connection.abort();}
    if(!active())return;
    options.status('retrying');
    await pause(Math.min(5000,350*2**Math.min(failures++,4)),signal);
  }
}
