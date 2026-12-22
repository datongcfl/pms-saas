import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

// This adapter never converts a signal/null exit to success. Its sole positive
// path is the real imported worker's SIGTERM listener plus natural code 0.
export function gracefulWorker(entry,{cwd,env={}}={}){
 const child=fork(fileURLToPath(new URL('./worker-ipc-entry.mjs',import.meta.url)),[entry],{
  cwd,execArgv:[],env:{...process.env,DATABASE_URL:'',PMS_C01_LOCAL_ROLLBACK:'',PMS_HOST:'127.0.0.1',...env},
  stdio:['ignore','pipe','pipe','ipc'],
 });
 let stdout='',stderr='';
 child.stdout.setEncoding('utf8').on('data',part=>{stdout+=part;});
 child.stderr.setEncoding('utf8').on('data',part=>{stderr+=part;});
 const exited=once(child,'close').then(([code,signal])=>({code,signal,stdout,stderr}));
 let stopping;
 return {child,exited,strictNatural:true,
  async waitFor(token){
   const deadline=Date.now()+10000;
   while(Date.now()<deadline&&child.exitCode===null&&child.signalCode===null){
    if(stdout.includes(token))return;
    await new Promise(resolve=>setTimeout(resolve,25));
   }
   assert.ok(stdout.includes(token),'expected worker marker '+token+'; exit='+child.exitCode+'; stderr='+stderr);
  },
  stop(){
   if(!stopping)stopping=(async()=>{
    let forced=false;
    const timer=setTimeout(()=>{
     if(child.exitCode===null&&child.signalCode===null){forced=true;child.kill('SIGKILL');}
    },4000);
    try{
     if(child.exitCode===null&&child.signalCode===null){
      assert.equal(child.connected,true,'worker IPC closed before graceful stop request');
      await new Promise((resolve,reject)=>child.send({type:'B02_TEST_GRACEFUL_STOP'},error=>error?reject(error):resolve()));
     }
     const result=await exited;
     assert.equal(forced,false,'worker needed forced stop');
     assert.equal(result.code,0,'worker did not exit naturally with code 0');
     assert.equal(result.signal,null,'worker was terminated by a signal');
     assert.ok(result.stdout.includes('PMS_B02_TEST_GRACEFUL_HANDLER_DISPATCHED'),'real worker graceful listener was not dispatched');
     assert.ok(result.stdout.includes('PMS_B02_TEST_NATURAL_EXIT:0'),'worker did not report a natural event-loop exit');
     return {...result,graceful:{transport:'test-only Node IPC',handler:'existing SIGTERM listener',forced:false}};
    }catch(error){
     // Failed transport/shutdown must fail the test, but never orphan a child.
     if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
     await exited;throw error;
    }finally{clearTimeout(timer);}
   })();
   return stopping;
  },
 };
}
