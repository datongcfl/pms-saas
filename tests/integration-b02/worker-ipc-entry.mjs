// Test-only launcher. Production is still the unmodified built worker entry.
// Windows child.kill('SIGTERM') terminates a process rather than dispatching
// its Node signal listener. IPC lets the fixture invoke that *same* listener,
// then remove only the test channel and await real draining/natural exit.
import {pathToFileURL} from 'node:url';
import {isAbsolute} from 'node:path';

const entry=process.argv[2];
if(!entry||!isAbsolute(entry)||typeof process.send!=='function')throw new Error('B02_WORKER_TEST_LAUNCH_INVALID');
let stopping=false;
process.on('message',message=>{
 if(message?.type!=='B02_TEST_GRACEFUL_STOP'||stopping)return;
 stopping=true;
 if(process.listenerCount('SIGTERM')!==1){
  console.error('PMS_B02_TEST_GRACEFUL_HANDLER_MISSING');
  process.exitCode=1;
 }else{
  console.log('PMS_B02_TEST_GRACEFUL_HANDLER_DISPATCHED');
  process.emit('SIGTERM');
 }
 // Do not call process.exit(). The real worker must clear its timer, finish
 // active work and complete database.end(), or the fixture deadline will fail.
 if(process.connected)process.disconnect();
});
process.once('beforeExit',code=>{
 if(stopping)console.log('PMS_B02_TEST_NATURAL_EXIT:'+code);
});
await import(pathToFileURL(entry).href);
