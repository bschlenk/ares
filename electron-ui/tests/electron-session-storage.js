// Harness for session-storage-live.js. Later launches for this personal root
// are forwarded here, so every window loads and plays the battery cartridge.
import {app} from 'electron';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {windows} from '../dist/main.js';
import {LocalServiceClient} from '../dist/services/local-endpoint.js';

const until=async check=>{for(let attempt=0;attempt<500;attempt++){const value=await check();if(value)return value;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('window timeout');};
async function play(instance){
  const {context,sessions,serviceHost,preferences,externalAccess}=instance;
  try{
    await until(()=>serviceHost.metadataFile&&fs.existsSync(serviceHost.metadataFile)&&instance.window);
    if(context.kind==='personal'){externalAccess.request('storage-fixture');externalAccess.decide(true);}
    const client=new LocalServiceClient(serviceHost.metadataFile,serviceHost.instance);
    await preferences.set('emulation.pauseOnFocusLoss',false);
    await client.manage({operation:'load_rom',path:process.env.ARES_STORAGE_ROM,system:'Game Boy'});client.close();
    const resume=await sessions.request('session.resume');assert(resume.ok,JSON.stringify(resume));
    const wait=await sessions.request('clock.waitStart',undefined,{frames:400,timeoutMs:15000});assert(wait.ok,JSON.stringify(wait));let state=wait.result;
    while(state.state==='waiting'){await new Promise(resolve=>setTimeout(resolve,20));const next=await sessions.request('clock.waitRead',undefined,{waitId:state.wait_id});assert(next.ok,JSON.stringify(next));state=next.result;}
    assert.equal(state.reason,'frames_elapsed');
    console.log('STORAGE_READY '+JSON.stringify(context));
  }catch(error){console.error(error);for(const name of fs.readdirSync(context.runtimeRoot+'/logs')){const file=context.runtimeRoot+'/logs/'+name;if(fs.statSync(file).isFile())console.error(name,fs.readFileSync(file,'utf8').slice(-12000));}app.exit(1);}
}
app.whenReady().then(()=>{
  const started=new Set();
  setInterval(()=>{for(const instance of windows.instances)if(!started.has(instance)){started.add(instance);void play(instance);}},20);
  process.on('message',async({id,instance})=>{
    try{const window=windows.instances.find(candidate=>candidate.context.instanceId===instance);if(!window)throw new Error('unknown_window');window.window.close();await until(()=>window.released);process.send({id});}
    catch(error){process.send({id,error:String(error)});}
  });
});
