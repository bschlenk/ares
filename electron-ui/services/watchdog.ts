import {spawn,type ChildProcess} from 'node:child_process';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {fileURLToPath} from 'node:url';
import type {ConnectionInfo} from './local-endpoint.js';

export const WATCHDOG_STALE_MS=2000;
export const healthPath=(info:ConnectionInfo)=>info.endpoint+'.health.json';
/** A private, bounded observation written by an independent process. */
export async function readWatchdog(info:ConnectionInfo):Promise<any|undefined>{
 let handle;
 try{
  handle=await fs.open(healthPath(info),constants.O_RDONLY|constants.O_NOFOLLOW);
  const stat=await handle.stat();if(!stat.isFile()||stat.size>65536||stat.uid!==process.getuid?.()||(stat.mode&0o077))return;
  const value=JSON.parse(await handle.readFile('utf8'));
  if(value?.protocol!==1||value.connection_instance!==info.instance||!Number.isSafeInteger(value.sampled_ms)||!Number.isSafeInteger(value.sampled_tick_ms)||!Number.isSafeInteger(value.heartbeat_tick_ms)||!Number.isSafeInteger(value.heartbeat_ms)||!value.health||typeof value.health!=='object'||!['listening','disconnected'].includes(value.parent))return;
  const now=Number(process.hrtime.bigint()/1000000n),observerAge=Math.max(0,now-value.sampled_tick_ms),mainAge=Math.max(0,now-value.heartbeat_tick_ms);
  const observer=observerAge>WATCHDOG_STALE_MS?'stale':'responsive';
  const main=value.parent==='disconnected'?'disconnected':observer==='stale'?'unknown':mainAge>WATCHDOG_STALE_MS?'unresponsive':'responsive';
  return {...value.health,observation:'cached',watchdog:{observation:'independent_process',observer,main,observed_at:new Date(value.sampled_ms).toISOString(),heartbeat_at:new Date(value.heartbeat_ms).toISOString(),heartbeat_age_ms:mainAge,observer_age_ms:observerAge,app_pid:value.app_pid,watchdog_pid:value.watchdog_pid,io_errors:Number.isSafeInteger(value.io_errors)?value.io_errors:0}};
 }catch{return undefined;}finally{await handle?.close();}
}
/** One observer process per main process, shared by every window's watchdog.
 * Windows register and stop independently; the worker exits with the last. */
class WatchdogProcess {
 private child?:ChildProcess;
 private readonly windows=new Map<string,(error:unknown)=>void>();
 private waiters=new Map<string,()=>void>();
 private spawn():ChildProcess{
  const env={...process.env,ELECTRON_RUN_AS_NODE:'1',NODE_OPTIONS:'',NODE_PATH:''};
  const child=spawn(process.execPath,[fileURLToPath(new URL('./watchdog-worker.js',import.meta.url))],{env,stdio:['ignore','ignore','ignore','ipc']});
  child.on('error',error=>{if(this.child===child)this.lost(error);});
  child.on('exit',(code,signal)=>{if(this.child===child)this.lost(new Error(`watchdog_exit:${code??signal}`));});
  child.on('message',(message:any)=>{const key=typeof message?.ready==='string'?'ready:'+message.ready:typeof message?.stopped==='string'?'stopped:'+message.stopped:undefined;if(key){const resolve=this.waiters.get(key);this.waiters.delete(key);resolve?.();}});
  return this.child=child;
 }
 private lost(error:unknown){
  this.child=undefined;
  for(const resolve of this.waiters.values())resolve();this.waiters.clear();
  const failures=[...this.windows.values()];this.windows.clear();
  for(const failure of failures)failure(error);
 }
 register(instance:string,failure:(error:unknown)=>void):ChildProcess{this.windows.set(instance,failure);return this.child??this.spawn();}
 /** Resolves once the worker published this window's first observation. */
 ready(instance:string,child:ChildProcess,timeoutMs=3000):Promise<void>{
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{this.waiters.delete('ready:'+instance);reject(new Error('watchdog_start_timeout'));},timeoutMs);
   this.waiters.set('ready:'+instance,()=>{clearTimeout(timer);this.child===child&&this.windows.has(instance)?resolve():reject(new Error('watchdog_start_failed'));});
  });
 }
 async release(instance:string):Promise<number|undefined>{
  if(!this.windows.delete(instance))return;
  const child=this.child;if(!child)return;
  if(child.connected){await new Promise<void>(resolve=>{const timer=setTimeout(resolve,1000);this.waiters.set('stopped:'+instance,()=>{clearTimeout(timer);resolve();});child.send({type:'stop',instance});});}
  if(this.windows.size)return child.pid;
  // The last window: retire this worker; a later window spawns a fresh one.
  this.child=undefined;
  await new Promise<void>(resolve=>{const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},1000);child.once('exit',()=>{clearTimeout(timer);resolve();});if(child.exitCode!==null||child.signalCode!==null){clearTimeout(timer);resolve();}else if(child.connected)child.send({type:'exit'});});
  return child.pid;
 }
}
const observer=new WatchdogProcess();

export class MainWatchdog {
 private timer?:ReturnType<typeof setInterval>;private sending=false;private file?:string;private instance?:string;
 constructor(private snapshot:()=>unknown,private failure:(error:unknown)=>void){}
 async start(info:ConnectionInfo){
  await this.close();this.file=healthPath(info);this.instance=info.instance;
  const instance=info.instance,child=observer.register(instance,error=>{if(this.instance===instance){clearInterval(this.timer);this.failure(error);}});
  const beat=()=>{
   if(this.instance!==instance||!child.connected||this.sending)return;
   try{
    let health:any;try{health=this.snapshot();}catch(error){this.failure(error);health={snapshot_error:'health_snapshot_failed'};}
    const message={type:'heartbeat',instance,file:healthPath(info),app_pid:process.pid,heartbeat_ms:Date.now(),heartbeat_tick_ms:Number(process.hrtime.bigint()/1000000n),health};
    let oversized=false;try{oversized=Buffer.byteLength(JSON.stringify(message))>49152;}catch{oversized=true;}
    if(oversized){this.failure(new Error('watchdog_snapshot_limit'));message.health={instance:typeof health?.instance==='string'?health.instance.slice(0,64):instance,observed_at:new Date().toISOString(),logs_directory:typeof health?.logs_directory==='string'?health.logs_directory.slice(0,4096):undefined,native:{observation:'unavailable'},snapshot_truncated:true};}
    this.sending=true;child.send(message,()=>{this.sending=false;});
   }catch(error){this.failure(error);}
  };
  const ready=observer.ready(instance,child);
  beat();this.timer=setInterval(beat,250);this.timer.unref();
  await ready;
 }
 async close(){
  clearInterval(this.timer);this.timer=undefined;this.sending=false;const instance=this.instance;this.instance=undefined;if(!instance)return;
  const pid=await observer.release(instance);
  if(this.file){await fs.rm(this.file,{force:true});if(pid)await fs.rm(this.file+'.'+pid+'.tmp',{force:true});this.file=undefined;}
 }
}
