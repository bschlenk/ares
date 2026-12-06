// Harness for personal-windows-live.js: every window of the personal root lives
// in this process. Commands address a window by its instance id.
import {app, Menu} from 'electron';
import {windows} from '../dist/main.js';
const until=async check=>{for(let i=0;i<500;i++){const v=await check();if(v)return v;await new Promise(r=>setTimeout(r,20));}throw Error('window timeout');};
const find=id=>{const instance=id?windows.instances.find(i=>i.context.instanceId===id):windows.instances[0];if(!instance)throw Error('unknown_window');return instance;};
const approved=new Set();
app.whenReady().then(async()=>{
  try {
    // Simulate Allow for this disposable profile's personal windows; production
    // startup has no auto-approval switch or fixture hook.
    setInterval(()=>{for(const instance of windows.instances)if(instance.context.kind==='personal'&&!approved.has(instance)){approved.add(instance);instance.externalAccess.request('personal-windows-fixture');instance.externalAccess.decide(true);}},10);
    const first=find();
    await until(()=>first.window&&first.window.webContents.executeJavaScript("typeof window.ares !== 'undefined'"));
    await until(async()=>{try{return (await first.sessions.request('session.status')).result;}catch{return false;}});
    console.log('PERSONAL_READY '+JSON.stringify(first.context));
    process.on('message',async message=>{
      try {
        if(message.operation==='new') {
          // Deliberately poison process selection/game overrides: New Window is
          // derived from the source window's launch, never from the environment.
          process.env.ARES_SESSION_NAME='parent';process.env.ARES_INSTANCE_NAME='parent';
          process.env.ARES_SAVE_DIR='/not-the-personal-root';process.env.ARES_ROM='/missing-parent-rom';
          const item=Menu.getApplicationMenu().items.find(i=>i.label==='File').submenu.items.find(i=>i.label==='New Window');
          item.click(undefined,find(message.instance).window);process.send?.({id:message.id,ok:true});
        } else if(message.operation==='set') {
          await find(message.instance).preferences.set(message.key,message.value);process.send?.({id:message.id,ok:true});
        } else if(message.operation==='close') {
          const instance=find(message.instance);instance.window.close();await until(()=>instance.released);process.send?.({id:message.id,ok:true});
        } else if(message.operation==='snapshot') {
          const instance=find(message.instance);
          await until(()=>instance.window&&instance.window.webContents.executeJavaScript("typeof window.ares !== 'undefined'"));
          const status=await until(async()=>{try{return (await instance.sessions.request('session.status')).result;}catch{return false;}});
          process.send?.({id:message.id,snapshot:instance.preferences.catalog(),theme:await instance.window.webContents.executeJavaScript('document.body.dataset.theme'),status});
        }
      }catch(error){process.send?.({id:message.id,error:String(error)});}
    });
  }catch(error){console.error(error);app.exit(1);}
});
