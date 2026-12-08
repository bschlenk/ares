// No Electron/main imports: health observations keep advancing during a main stall.
// One worker observes every window of its main process: a stall of that shared
// event loop is reported to each window's own health file and journal.
import fs from 'node:fs/promises';
import path from 'node:path';
import {constants} from 'node:fs';
type Watched={state:any;lastJournal:string;ioErrors:number;writing:boolean};
const watched=new Map<string,Watched>();
let parent:'listening'|'disconnected'='listening',stopping=false;
async function journal(entry:Watched,status:string){
 if(status===entry.lastJournal)return;entry.lastJournal=status;
 const directory=entry.state.health.logs_directory;if(typeof directory!=='string'||!path.isAbsolute(directory))return;
 const file=path.join(directory,'watchdog.jsonl');let handle;
 try{
  const st=await fs.lstat(file).catch(()=>undefined);if(st&&(!st.isFile()||(st.mode&0o077)))throw Error('invalid_watchdog_log');
  if(st&&st.size>=65536){await fs.rm(file+'.1',{force:true});await fs.rename(file,file+'.1');}
  handle=await fs.open(file,constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);const current=await handle.stat();if(!current.isFile()||(current.mode&0o077))throw Error('invalid_watchdog_log');
  await handle.writeFile(JSON.stringify({timestamp:new Date().toISOString(),source:'watchdog',severity:status==='unresponsive'?'error':'info',event:status,instance:entry.state.instance,app_pid:entry.state.app_pid})+'\n');
 }catch{++entry.ioErrors;}finally{await handle?.close();}
}
async function publish(entry:Watched){
 if(entry.writing||stopping)return;entry.writing=true;
 const state=entry.state,temporary=state.file+'.'+process.pid+'.tmp';
 try{
  await journal(entry,parent==='disconnected'?'disconnected':Number(process.hrtime.bigint()/1000000n)-state.heartbeat_tick_ms>2000?'unresponsive':'responsive');
  const value={io_errors:entry.ioErrors,protocol:1,connection_instance:state.instance,app_pid:state.app_pid,watchdog_pid:process.pid,sampled_ms:Date.now(),sampled_tick_ms:Number(process.hrtime.bigint()/1000000n),heartbeat_ms:state.heartbeat_ms,heartbeat_tick_ms:state.heartbeat_tick_ms,parent,health:state.health};
  const json=JSON.stringify(value);if(Buffer.byteLength(json)>65536)return;
  await fs.writeFile(temporary,json,{mode:0o600,flag:'wx'});await fs.rename(temporary,state.file);
 }catch{}finally{await fs.rm(temporary,{force:true}).catch(()=>{});entry.writing=false;}
}
const settled=async(entry:Watched)=>{while(entry.writing)await new Promise(r=>setTimeout(r,5));};
async function finish(){
 stopping=true;clearInterval(timer);setTimeout(()=>process.exit(0),1000);
 await Promise.all([...watched.values()].map(settled));process.exit(0);
}
process.on('message',async(message:any)=>{
 if(message?.type==='exit'){await finish();return;}
 if(message?.type==='stop'){
  const entry=typeof message.instance==='string'?watched.get(message.instance):undefined;
  if(entry){watched.delete(message.instance);await settled(entry);await fs.rm(entry.state.file,{force:true}).catch(()=>{});}
  if(process.connected)process.send?.({stopped:message.instance});
  return;
 }
 if(message?.type!=='heartbeat'||typeof message.instance!=='string'||!/^[a-f0-9-]{36}$/.test(message.instance)||typeof message.file!=='string'||!path.isAbsolute(message.file)||path.basename(message.file)!==message.instance+'.sock.health.json'||!Number.isSafeInteger(message.heartbeat_tick_ms)||!Number.isSafeInteger(message.heartbeat_ms)||!Number.isSafeInteger(message.app_pid)||message.app_pid!==process.ppid||!message.health||Buffer.byteLength(JSON.stringify(message))>49152)return;
 let entry=watched.get(message.instance);
 if(entry&&entry.state.file!==message.file)return;
 const first=!entry;
 if(!entry){entry={state:message,lastJournal:'',ioErrors:0,writing:false};watched.set(message.instance,entry);}else entry.state=message;
 await publish(entry);if(first&&process.connected)process.send?.({ready:message.instance});
});
process.on('disconnect',async()=>{
 parent='disconnected';clearInterval(timer);setTimeout(()=>process.exit(0),1000);
 await Promise.all([...watched.values()].map(async entry=>{await settled(entry);await publish(entry);}));process.exit(0);
});
const timer=setInterval(()=>{for(const entry of watched.values())void publish(entry);},250);
// Parent must initialize promptly; an abandoned worker is never left resident.
setTimeout(()=>{if(!watched.size)process.exit(1);},3000).unref();
