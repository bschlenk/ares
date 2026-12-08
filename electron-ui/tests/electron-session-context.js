// Harness for session-context-live.js. Every window of the personal root opens
// in this process (later launches are forwarded here), so it reports each
// window's context as it becomes ready and serves commands for any of them.
import {app} from 'electron';
import assert from 'node:assert/strict';
import path from 'node:path';
import {windows} from '../dist/main.js';
import {LocalServiceClient} from '../dist/services/local-endpoint.js';
import {managementRoot} from '../dist/sessions/context.js';

const until = async check => { for (let attempt = 0; attempt < 500; attempt++) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('window timeout'); };
const find = id => { const instance = windows.instances.find(candidate => candidate.context.instanceId === id); if (!instance) throw new Error('unknown_window'); return instance; };
async function report(instance) {
  await until(() => instance.window && instance.serviceHost.info);
  assert.equal(instance.serviceHost.instance, instance.context.instanceId);
  if (instance.context.kind === 'named') {
    const client = LocalServiceClient.named(instance.launch.serviceDirectory, instance.context.sessionName);
    try { const status = await client.manage({operation: 'app_status'}); assert.equal(status.ready, true); assert.equal(status.instance, instance.context.instanceId); }
    finally { client.close(); }
  }
  const theme = instance.preferences.catalog().entries.find(entry => entry.descriptor.id === 'presentation.theme');
  console.log('CONTEXT_READY ' + JSON.stringify({context: instance.context, initialTheme: theme.value, serviceDirectory: instance.launch.serviceDirectory,
    storagePath: instance.window.webContents.session.storagePath, pid: process.pid}));
}
app.whenReady().then(() => {
  try {
    assert.equal(app.getPath('userData'), path.join(managementRoot(windows.instances[0].context.personalRoot), 'process'), 'process state is keyed by the personal root');
    const reported = new Set();
    setInterval(() => { for (const instance of windows.instances) if (!reported.has(instance)) { reported.add(instance); report(instance).catch(error => { console.error(error); app.exit(1); }); } }, 20);
    process.on('message', async ({id, operation, instance, theme}) => {
      try {
        if (operation === 'theme') await find(instance).preferences.set('presentation.theme', theme);
        else if (operation === 'close') { const window = find(instance); window.window.close(); await until(() => window.released); }
        else if (operation !== 'windows') throw new Error('unknown_operation');
        process.send({id, windows: windows.instances.map(window => ({instance: window.context.instanceId, sessionName: window.context.sessionName}))});
      } catch (error) { process.send({id, error: String(error)}); }
    });
  } catch (error) { console.error(error); app.exit(1); }
});
