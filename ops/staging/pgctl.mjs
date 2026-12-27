// Own only pg_ctl's finite invocation. The detached postmaster must not
// inherit a PowerShell pipeline pipe nor be included in the wait.
import {spawn} from 'node:child_process';
import {openSync,closeSync,appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export async function runPgCtl(executable,args,output,timeout=75000){
  const fd=openSync(output,'a',0o600);
  try{
    return await new Promise(resolve=>{
      let finished=false,timedOut=false,timer,grace;
      const finish=outcome=>{if(finished)return;finished=true;clearTimeout(timer);clearTimeout(grace);resolve(outcome);};
      const child=spawn(executable,args,{stdio:['ignore',fd,fd],windowsHide:true});
      child.once('error',()=>finish('error'));
      child.once('exit',(code)=>finish(timedOut?'timeout':code===0?'success':'exit'));
      timer=setTimeout(()=>{
        timedOut=true;
        try{child.kill();}catch{}
        grace=setTimeout(()=>{child.unref();finish('unconfirmed');},5000);
      },timeout);
    });
  }finally{closeSync(fd);}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [executable,output,operation,...args]=process.argv.slice(2);
  if(!['pg-start','pg-stop'].includes(operation))throw new Error('invalid pg_ctl operation');
  let outcome='error';
  try{outcome=await runPgCtl(executable,args,output);}finally{
    if(process.env.PMS_PREVIEW_STAGE_FILE)appendFileSync(process.env.PMS_PREVIEW_STAGE_FILE,'PREVIEW_STAGE '+operation+'-'+outcome+'\n');
    if(outcome!=='success'){console.error('preview '+operation+' '+outcome);process.exitCode=outcome==='unconfirmed'?2:1;}
  }
}
