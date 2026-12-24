import {formatWindowTitle, type WindowPresentation} from '../sessions/presentation.js';
import {ExternalAccessController, externalWork, guardExternalWork} from '../services/external-access.js';
import {publishArtifact} from '../services/artifact-writer.js';
import {nextOpenSequence} from '../sessions/discovery.js';
import {prepareManagementRoot} from '../sessions/context.js';
import {RendererRecovery} from '../services/renderer-recovery.js';
import {romDisplayTitle} from '../library/title.js';
import {zipEntries} from '../library/zip.js';
import {systems as librarySystems} from '../library/systems.js';
import {ScopedCheckpointLibrary} from '../services/scoped-checkpoint-library.js';
import {readJson, publishJson} from '../sessions/files.js';
import type {GenerationData} from '../sessions/repository.js';
import {CheckpointLibrary} from '../services/checkpoint-library.js';
import {Checkpoints} from '../services/checkpoints.js';
import {DEFAULT_CHECKPOINT_FORMAT,validateCheckpointFormat} from '../services/checkpoint-format.js';
import { RomLibrary } from '../library/service.js'
import {MainWatchdog} from '../services/watchdog.js';
import {ServiceError} from '../services/contracts.js'
import {PluginExports} from '../services/plugin-exports.js'
import { ObserverDeliveries } from '../services/observer-delivery.js'
import { buildInfo } from '../services/build-info.js'
import { AppLogs } from '../services/app-logs.js'
import { pluginBridgeResult } from '../plugins/admission.js'
import { WorkspaceStore } from '../workspace/store.js'
import { PluginSettingsService } from '../settings/plugins.js'
import { inputDescriptors } from '../settings/input.js'
import { validRuntimeSettings, type RuntimeSettings } from '../services/runtime-contracts.js'
import { coreDescriptors, firmwareDescriptors, importedValues, nativeSettingsBml, parseNativeSettingsInfo } from '../settings/native.js'
import { SettingsStore } from '../settings/store.js'
import { presentationSettings, nativeRuntimeSettings, agentSettings } from '../settings/builtins.js'
import { profileSaves } from '../profile.js'
import {personalContext, type AppContext} from '../sessions/context.js'
import {lockHelperFor, type KernelLock} from '../sessions/locks.js'
import {personalStorageDirectory, type StorageCoordinator, type StorageReservation, type StorageInventory} from '../sessions/storage.js'
import {SessionRepository} from '../sessions/repository.js'
import { PluginRegistry } from '../plugins/registry.js'
import {
  app,
  BrowserWindow,
  dialog,
  MessageChannelMain,
  Menu,
  session as electronSession,
  clipboard,
  shell,
  type MessagePortMain,
  type Session,
} from 'electron'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import path from 'node:path'
import fs from 'node:fs'
import { performance } from 'node:perf_hooks'
import { FrameParser, type NativeFrame } from '../protocol.js'
import { createHash, randomUUID } from 'node:crypto'
import { NativeSessionClient } from '../services/native-client.js'
import { LocalServiceHost } from '../services/local-endpoint.js'
import { installCliHelpers, mcpConfiguration, isBundledCliRuntime } from '../agent-integration.js'
import { SessionRouter } from '../services/session-router.js'
import type { NativeCommand, StartOptions } from '../bridge.js'
import type {
  SessionIdentity,
  ServiceMethod,
  ServiceParams,
} from '../services/contracts.js'
import type { IpcDispatcher } from './ipc.js'
import { serviceOverride, type WindowLaunch } from './launch.js'

/** Process-wide resources shared by every window, owned by the window manager. */
export interface WindowRuntime {
  readonly appRoot: string
  readonly personalRoot: string
  readonly hostPath: string
  readonly resourceDirectory: string
  readonly storage: StorageCoordinator
  readonly ipc: IpcDispatcher
  readonly pluginDirectories: string[]
  readonly defaultPlugins: string[]
  readonly showWindows: boolean
  probe(args: string[]): Promise<string>
  /** The window gained focus; menu actions without a window target it. */
  focused(instance: WindowInstance): void
  /** A game started; development replay records every window's startup. */
  developmentChanged(): void
  /** Called once, after the window released all of its ownership. */
  released(instance: WindowInstance): void
}

export type AppAction = 'settings' | 'open' | 'pause' | 'reset' | 'edit-workspace' | 'reset-workspace'

/** One window: a personal or named data context, its native game, plugins,
 * services and renderer. Several instances share one Electron process. */
export interface WindowInstance {
  readonly context: AppContext
  readonly launch: WindowLaunch
  readonly sessions: SessionRouter
  readonly plugins: PluginRegistry
  readonly pairedRecovery: ReturnType<PluginRegistry['connectRecovery']>
  readonly externalAccess: ExternalAccessController
  readonly serviceHost: LocalServiceHost
  readonly workspace: WorkspaceStore
  readonly preferences: SettingsStore
  /** Undefined until started and after release. */
  readonly window: BrowserWindow | undefined
  readonly released: boolean
  revokeExternalAccess(): Promise<void>
  stopNative(): Promise<void>
  /** Create the window. Requires app readiness. */
  start(): Promise<void>
  /** Orderly close: autosave, stop the game and release ownership. Resolves
   * false when the user keeps the game open or the native host cannot stop. */
  close(): Promise<boolean>
  /** Release immediately without autosave, e.g. after ownership was lost. */
  abort(reason: unknown): Promise<void>
  focus(): void
  /** Whether this window plays audio. Inaudible windows pace on the video clock. */
  readonly audible: boolean
  setAudible(audible: boolean): void
  action(name: AppAction): void
  gamepadButton(button: 'guide' | 'misc1'): void
  reloadInterface(): void
  reloadIgnoringCache(): void
  showDeveloperTools(): void
  /** The launch that restores this window and its current game. */
  developmentLaunch(): WindowLaunch
  status(text: string): void
  log(source: string, severity: string, value: unknown): void
  flushLogs(): Promise<void>
}

interface NativeSession {
  child: ChildProcessByStdio<Writable, Readable, Readable>
  system: string
  romHash?: string
  generation: number
  outstanding: boolean
  lastSequence: number
  diagnostic: string
  checkpoints?: Checkpoints
  checkpointReason?: string
  checkpointLoadedAt?: number
  recoveryFailure?: string
  checkpointHash?: string
  failure?: string
  lastPresentation?:import('../services/frame-contracts.js').FrameReference
  lastFrame?: NativeFrame
  closed: Promise<void>
}

export interface InstanceOptions {
  /** Renderer smoke-test parameters, only for a process's first window. */
  autotest?: {mode: string; seconds: string}
}

/** Durable ownership of one window's data: the named lifecycle lock or the
 * shared personal lease. Losing either means another writer may now own the
 * data, so only that window stops (before, the whole process exited). */
class Ownership {
  lock?: KernelLock
  private lost?: unknown
  private onLost?: (error: unknown) => void
  readonly lose = () => {
    const error = new Error('storage_lock_lost')
    if (this.onLost) this.onLost(error); else this.lost ??= error
  }
  watch(onLost: (error: unknown) => void) {
    this.onLost = onLost
    if (this.lost !== undefined) onLost(this.lost)
  }
  async release() { const lock = this.lock; this.lock = undefined; await lock?.release() }
}

/** Open a window's durable data context and construct its services. Ownership
 * is acquired asynchronously, so opening a window never stalls the games running
 * in other windows. A named session that is already owned rejects with
 * `storage_busy` and an `existing` owner hint. */
export async function openWindowInstance(runtime: WindowRuntime, launch: WindowLaunch, options: InstanceOptions = {}): Promise<WindowInstance> {
  const ownership = new Ownership()
  let context: AppContext
  if (launch.sessionName) {
    const opened = await new SessionRepository(runtime.personalRoot).open(launch.sessionName, ownership.lose)
    context = opened.context
    ownership.lock = opened.lock
  } else context = personalContext(runtime.personalRoot)
  try { return await constructWindow(runtime, launch, options, context, ownership) }
  catch (error) { await ownership.release().catch(() => {}); throw error }
}

async function constructWindow(runtime: WindowRuntime, launch: WindowLaunch, options: InstanceOptions, appContext: AppContext, ownership: Ownership): Promise<WindowInstance> {
  const {appRoot, hostPath, resourceDirectory, probe} = runtime
  const sessionRepository = appContext.kind === 'named' ? new SessionRepository(appContext.personalRoot) : undefined
  sessionRepository?.advertise(appContext, ownership.lock!, false, launch.serviceDirectory)
  fs.writeFileSync(path.join(appContext.runtimeRoot, 'lock-holder.json'), JSON.stringify({pid:process.pid,instance:appContext.instanceId,kind:appContext.kind,session:appContext.sessionId,started_at:new Date().toISOString(),executable:process.execPath,service_directory:launch.serviceDirectory}),{mode:0o600})
  const openedOrder = await nextOpenSequence(prepareManagementRoot(appContext.personalRoot))
  let discoveryState: {title?: string; running?: boolean; paused?: boolean} = {}
  let presentationRevision = 0
  let presentationGame: {title?: string; system: string} = {system: ''}
  function windowPresentation(): WindowPresentation {
    return {revision:presentationRevision,instance:appContext.instanceId,kind:appContext.kind,
      sessionName:appContext.sessionName,title:formatWindowTitle(appContext.sessionName,presentationGame.title),
      gameTitle:presentationGame.title,system:presentationGame.system,access:externalAccess.snapshot()}
  }
  function publishPresentation() {
    ++presentationRevision
    if(window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      const snapshot=windowPresentation()
      window.setTitle(snapshot.title)
      window.webContents.send('window-presentation',snapshot)
    }
  }
  function setPresentationGame(title?: string, system = '') {
    if(presentationGame.title===title && presentationGame.system===system)return
    presentationGame={title,system};publishPresentation()
  }
  const storageCoordinator = runtime.storage
  const requestedSaveDirectory = launch.saveDirectory && appContext.kind === 'personal' ? profileSaves(appContext.dataRoot, launch.saveDirectory) : undefined
  const personalSaveDirectory = await personalStorageDirectory(appContext, requestedSaveDirectory, {accept: lock => {ownership.lock = lock}, onLost: ownership.lose})
  const saveDirectory = appContext.kind === 'personal' ? personalSaveDirectory : profileSaves(appContext.dataRoot)

  const appLogs = new AppLogs(path.join(appContext.runtimeRoot, 'logs'), undefined, appContext.instanceId)
  const channels = runtime.ipc.channels()
  let browserSession: Session | undefined
  // `retiring`: the game stopped for close/abort; `releasing`: release began;
  // `released`: every resource is gone and the manager has dropped the window.
  let closing: Promise<boolean> | undefined, releasing: Promise<void> | undefined, retiring = false, released = false
  /** Window startup stops at the next boundary once the window is closing. */
  const guardOpen = () => { if (retiring || releasing) throw new Error('window_closed') }
  let developmentStartup: StartOptions | undefined
  let audible = true
  // Video credit for a window nobody can see (minimized, or the app hidden): the
  // renderer's acknowledgement is held, so the native host sends no frames while
  // it keeps emulating. A capture resumes the stream until a fresh frame is drawn.
  let suspended = false, captureDemand = 0, heldCredit = false
  const streaming = () => !suspended || captureDemand > 0
  function grantCredit() { if (streaming()) { heldCredit = false; command('ack') } else heldCredit = true }
  function setSuspended(value: boolean) {
    if (suspended === value) return
    suspended = value
    port?.postMessage({ suspended: value })
    if (streaming() && heldCredit) grantCredit()
  }
  /** Stream frames to a suspended window until its renderer draws a new one. */
  async function freshFrameForCapture<T>(capture: () => Promise<T>): Promise<T> {
    ++captureDemand
    try {
      if (suspended && window && !window.isDestroyed()) {
        port?.postMessage({ suspended: false })
        const before = await window.webContents.executeJavaScript('stats().frames') as number
        if (heldCredit) grantCredit()
        const deadline = Date.now() + 1000
        while (Date.now() < deadline && active && !active.failure && await window.webContents.executeJavaScript('stats().frames') as number === before)
          await new Promise(resolve => setTimeout(resolve, 16))
      }
      return await capture()
    } finally {
      if (--captureDemand === 0 && suspended) port?.postMessage({ suspended: true })
    }
  }
  let recoveryStarting=false,recoveryTransition=false
  const sessions = new SessionRouter((reply) => {
    if(reply.ok && reply.result) { const state=reply.result as any; discoveryState={title:state.title, running:state.paused === false, paused:state.paused}; setPresentationGame(state.title,state.system); }
    if(recoveryStarting)return
    if(!active?.recoveryFailure)plugins.observe(reply)
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send('session-state', reply)
  }, (source,error)=>appLogs.write(source,'error',error))
  const plugins = new PluginRegistry(
    path.join(appRoot, 'bundled-plugins'),
    path.join(appContext.dataRoot, 'plugins'),
    sessions,
    () => sessions.identity,
    (catalog) => {
      if (window && !window.isDestroyed())
        window.webContents.send('plugin-catalog', catalog)
    },
    path.join(appContext.runtimeRoot, 'plugin-artifacts'),
  )
  const pairedRecovery=plugins.connectRecovery(path.join(appContext.dataRoot,'paired-recovery'),()=>{
    if(!active||active.recoveryFailure||!sessions.identity||recoveryTransition)throw new ServiceError('recovery_session_changed');
    const current=active,identity={...sessions.identity};
    return {client:sessions,identity,guard:()=>{if(active!==current||recoveryTransition||sessions.identity?.session!==identity.session||sessions.identity.epoch!==identity.epoch)throw new ServiceError('recovery_session_changed');}};
  })
  const observerDeliveries=new ObserverDeliveries(owner=>{
    if(!owner.startsWith('plugin-'))return false;
    try{plugins.authorize(owner.slice(7));return true;}catch{return false;}
  },sample=>{if(window&&!window.isDestroyed())window.webContents.send('plugin-frame',sample.owner.slice(7),sample)});
  channels.on('plugin.frameAck',(event,token:unknown,id:unknown,delivery:unknown)=>{
    if(!window||event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||typeof token!=='string'||!Number.isSafeInteger(id)||!Number.isSafeInteger(delivery))return;
    observerDeliveries.ack('plugin-'+token,id as number,delivery as number);
  });
  const pluginExports=new PluginExports({
    authorize(token,capability){const info=plugins.authorize(token);if(!info.manifest?.capabilities.includes(capability)||!info.lease)throw new ServiceError('plugin_capability_denied');return {pluginId:info.manifest.id,identity:info.lease.identity};},
    async choose(name){if(!window||window.isDestroyed())throw new Error('window_closed');const result=await dialog.showSaveDialog(window,{title:'Export plugin data',defaultPath:name,properties:['showOverwriteConfirmation','createDirectory']});return result.canceled?undefined:result.filePath;},
    clipboard(text){clipboard.writeText(text);},
    async start(owner,identity,params){const reply=await sessions.request('scripts.observe',identity,params,owner);if(!reply.ok||!reply.result)throw new ServiceError(reply.error??'observer_start_failed');return reply.result.observer_id;},
    stop(owner){return sessions.request('execution.release',undefined,undefined,owner);},
  });
  sessions.onObserverSample=sample=>{const value={...sample,frame_reference:{...sample.frame_reference,app_instance:serviceHost.instance}};pluginExports.observe(value);observerDeliveries.publish(value);};
  channels.handle('plugin.demonstration',(event,token:unknown,params:unknown,gesture:unknown)=>pluginBridgeResult(async()=>{
   if(!window||event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||typeof token!=='string'||gesture!==true)throw new ServiceError('user_gesture_required');
   const authorize=()=>{const info=plugins.authorize(token);if(!['session.control','memory.write','files.export'].every(c=>info.manifest?.capabilities.includes(c as any)))throw new ServiceError('plugin_capability_denied');return info;};
   authorize();
   const p=params as import('../plugins/contracts.js').DemonstrationOptions;
   // Only data crosses the bridge; the host chooses both file capabilities.
   if(!p||Object.keys(p).some(k=>!['prompt','setup','video','maxFrames','maxSeconds'].includes(k)))throw new ServiceError('invalid_request');
   const picked=await dialog.showOpenDialog(window,{title:'Choose the demonstration starting state',properties:['openFile'],filters:[{name:'Save state',extensions:['state']} ]});
   if(picked.canceled)throw new ServiceError('cancelled');authorize();
   const output=await dialog.showSaveDialog(window,{title:'Save demonstration recording directory',defaultPath:'demonstration',properties:['createDirectory']});
   if(output.canceled||!output.filePath)throw new ServiceError('cancelled');const info=authorize();
   const r=await sessions.request('artifact.inputRequest',info.lease!.identity,{initialStatePath:picked.filePaths[0],outputDirectory:output.filePath,prompt:p.prompt,setup:p.setup??[],video:p.video??false,maxFrames:p.maxFrames??3600,timeoutMs:Math.ceil((p.maxSeconds??300)*1000),port:1,source:'human'},'plugin-'+token);
   if(!r.ok||!r.result)throw new ServiceError(r.error??'demonstration_failed');return r.result;
  }));
  for(const operation of ['clipboard','exportText','recordFrames','finishExport'] as const)channels.handle('plugin.'+operation,(event,token:unknown,params:unknown,extra:unknown)=>pluginBridgeResult(async()=>{
    if(!window||event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||typeof token!=='string')throw new Error('invalid_sender');
    if(operation==='clipboard'){if(typeof params!=='string')throw new Error('invalid_export_request');return pluginExports.clipboard(token,params,extra===true);}
    if(operation==='exportText')return pluginExports.save(token,params as import('../services/export-contracts.js').TextExport,extra===true);
    if(operation==='recordFrames')return pluginExports.record(token,params as import('../services/export-contracts.js').FrameExport,extra===true);
    if(typeof params!=='string'||typeof extra!=='boolean')throw new Error('invalid_export_request');return pluginExports.finish(token,params,extra);
  }));
  const pluginCatalog = (offset = 0, limit = 4) => {
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 128 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 4
    )
      throw new Error('invalid_plugin_page')
    const all = plugins.catalog()
    return {
      ...all,
      plugins: all.plugins
        .slice(offset, offset + limit)
        .map((p) => ({ ...p, logs: [] })),
      total: all.plugins.length,
      nextOffset: offset + limit < all.plugins.length ? offset + limit : null,
    }
  }
  const pluginActions = new Map<
    string,
    {
      token: string
      resolve: () => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  async function pluginAction(
    token: string,
    kind: 'open' | 'command',
    name: string,
  ) {
    plugins.authorize(token)
    if (!window || window.isDestroyed()) throw new Error('renderer_unavailable')
    const id = randomUUID()
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pluginActions.delete(id)
        reject(new Error('plugin_action_timeout; request was not replayed'))
      }, 3000)
      pluginActions.set(id, { token, resolve, reject, timer })
      window.webContents.send('plugin-action', { id, token, kind, name })
    })
    return { completed: true }
  }
  const externalAccess=new ExternalAccessController(appContext.instanceId,appContext.kind==='named',()=>{
    if(window&&!window.isDestroyed())window.webContents.send('external-access',externalAccess.snapshot());
    publishPresentation();
  },()=>discoveryState.title);
  function revokeExternalAccess(){return externalAccess.revoke(async()=>{
    serviceHost.invalidateExternal();
    // First stop execution promptly; then drain any main lifecycle transition and
    // confirm the current host has acknowledged cleanup too.
    await sessions.revokeExternal();
    await queueOperation(()=>sessions.revokeExternal());
  });}
  const serviceHost = new LocalServiceHost(sessions, async (params, guard, owner) => {
    if (
      !params ||
      typeof params !== 'object' ||
      Object.keys(params).some(
        (key) =>
          ![
            'operation',
            'action',
            'session',
            'epoch',
            'handle',
            'release',
            'operation_id',
            'job_id',
            'length',
            'id',
            'source',
            'enabled',
            'token',
            'name',
            'offset',
            'limit',
            'cursor',
            'generation',
            'path',
            'panel',
            'system',
          ].includes(key),
      )
    )
      throw new Error('invalid_plugin_request')
    // Renderer plugin commands share their human plugin's SDK closure and cannot
    // carry per-invocation external ownership. Keep that delegation closed in
    // personal windows; named sessions provide the complete plugin interface.
    if(appContext.kind==='personal' && ['open','command','add','enable','reload','resetStartup'].includes(params.operation))throw new ServiceError('plugin_management_requires_named_session');
    switch (params.operation) {
      case 'managed_states': return queueOperation(async()=>{
        guard();
        const controller=active?.checkpoints;
        if(!controller)throw new Error(active?.checkpointReason || 'checkpoint_unavailable');
        if(params.session!==sessions.identity?.session || params.epoch!==sessions.identity?.epoch)throw new Error('checkpoint_session_changed');
        const library=checkpointLibrary();
        if(params.action==='list'){
          const offset=params.offset??0,limit=params.limit??20;
          if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>20)throw new Error('invalid_checkpoint_page');
          const entries=await library.list(controller.game);
          return {entries:entries.slice(offset,offset+limit),total:entries.length,nextOffset:offset+limit<entries.length?offset+limit:null};
        }
        if(params.action==='save')return saveCheckpoint(true,controller.forOwner(owner,guard));
        if(typeof params.id!=='string')throw new Error('invalid_checkpoint_reference');
        if(params.action==='load'){await controller.forOwner(owner,guard).load(library,params.id);return {loaded:true};}
        if(params.action==='rename'&&typeof params.name==='string'){await library.rename(controller.game,params.id,params.name);return {renamed:true};}
        if(params.action==='delete'){await library.delete(controller.game,params.id);return {deleted:true};}
        throw new Error('invalid_request');
      });
      case 'plugin_exports': return pluginExports.page(params)
      case 'script_result': return sessions.readScriptResult(params)
      case 'build_info': return {...buildInfo(),runtime:{electron:process.versions.electron,chromium:process.versions.chrome,node:process.versions.node},local_models:{local_ai_handler_supported:typeof electronSession.defaultSession.registerLocalAIHandler==='function',provider:'none',usable:false,reason:'provider_not_configured'},native_sha256:await hashRom(hostPath),app_instance:appLogs.instance,app_root:appRoot,executable:process.execPath}
      case 'app_logs': return appLogs.read(params)
      case 'video_surfaces':
        if(Object.keys(params).some(key=>key!=='operation'))throw new Error('invalid_request');
        if(rendererRecovery.status().state!=='ready')return {supported:true,available:false,reason:'renderer_'+rendererRecovery.status().state,surfaces:[]};
        if(active?.failure||!sessions.health().connected)return {supported:true,available:false,reason:'native_disconnected',surfaces:[]};
        return {supported:true,available:true,source:'native-presented',surfaces:await window.webContents.executeJavaScript('window.videoSnapshot?.()??[]')};
      case 'renderer_status':
        if(Object.keys(params).some(key=>key!=='operation'))throw new Error('invalid_request');
        return rendererRecovery.status();
      case 'recover_renderer':
        if(Object.keys(params).some(key=>key!=='operation'))throw new Error('invalid_request');
        return await rendererRecovery.recover();
      case 'app_health': return appHealth()
      case 'app_status': return { ready: !!window && !window.isDestroyed(), pid: process.pid, instance: appContext.instanceId, kind: appContext.kind, session_id: appContext.sessionId, session_name: appContext.sessionName, opened_order: openedOrder, loaded: !!active?.romHash, game_title: discoveryState.title, system: active?.system, running: discoveryState.running === true, paused: discoveryState.paused === true, approval: appContext.kind === 'named' ? 'implicit' : externalAccess.snapshot().state==='authorized'?'authorized':'required' }
      case 'load_rom': {
        if (Object.keys(params).some(key => !['operation', 'path', 'system'].includes(key)) || typeof params.path !== 'string' || !path.isAbsolute(params.path) || params.path.includes('\0') || (params.system !== undefined && typeof params.system !== 'string')) throw new Error('invalid_rom_request')
        return queueOperation(async () => {
          const stat = await fs.promises.stat(params.path)
          guard();
          if (!stat.isFile()) throw new Error('rom_requires_file')
          const romHash = await hashRom(params.path)
          guard();
          const alreadyLoaded = !!active?.romHash && active.romHash === romHash
          if (!alreadyLoaded) await start({ rom: params.path, system: params.system, agent: true, romHash })
          const reply = await sessions.request('session.status')
          if (!reply.ok) throw new Error(reply.error)
          return { ...reply.result, session: reply.session, epoch: reply.epoch, already_loaded: alreadyLoaded }
        })
      }
      case 'close_rom': {
        if (Object.keys(params).join(',') !== 'operation') throw new Error('invalid_rom_request')
        await queueOperation(() => {guard();return start({ agent: true });})
        return { loaded: false, session: sessions.identity?.session, epoch: sessions.identity?.epoch }
      }

      case 'provenance': {
        if (Object.keys(params).sort().join(',') !== 'operation' && Object.keys(params).sort().join(',') !== 'enabled,operation') throw new Error('invalid_provenance_request')
        if (params.enabled !== undefined && typeof params.enabled !== 'boolean') throw new Error('invalid_provenance_request')
        const snapshot = params.enabled === undefined ? preferences.catalog() : await setPreference('debug.provenance', params.enabled, false, guard)
        const entry = snapshot.entries.find(entry => entry.descriptor.id === 'debug.provenance')!
        return { enabled: entry.applied, requested: entry.value, pending: entry.pending, error: snapshot.error ?? null }
      }
      case 'logs':
        return plugins.logs(params.id, params.cursor, params.limit, params.generation)
      case 'screenshot': {
        if (!window || window.isDestroyed()) throw new Error('window_closed')
        if (typeof params.path !== 'string' || !path.isAbsolute(params.path)) throw new Error('absolute_path_required')
        let rect: Electron.Rectangle | undefined
        if (params.panel !== undefined) {
          if (typeof params.panel !== 'string' || params.panel.length > 256) throw new Error('invalid_panel')
          const selector = JSON.stringify(params.panel)
          rect = await window.webContents.executeJavaScript(`(() => {const all=[...document.querySelectorAll('[data-plugin-panel]')];const e=all.find(e=>e.dataset.pluginPanel===${selector} && e.getBoundingClientRect().width>0 && e.getBoundingClientRect().height>0);if(!e)return;const r=e.getBoundingClientRect();return {x:Math.floor(r.x),y:Math.floor(r.y),width:Math.ceil(r.width),height:Math.ceil(r.height)}})()`)
          if (!rect) throw new Error('panel_not_open')
        }
        return freshFrameForCapture(async () => {
          const captureLease = await window.webContents.executeJavaScript('window.beginVideoCaptureReady()') as string
          try {
            const before=await window.webContents.executeJavaScript('({overlay:window.overlaySnapshot?.()??null,surfaces:window.videoSnapshot?.()??[]})')
            const image = await window.webContents.capturePage(rect)
            const after=await window.webContents.executeJavaScript('({overlay:window.overlaySnapshot?.()??null,surfaces:window.videoSnapshot?.()??[]})')
            if(!await window.webContents.executeJavaScript(`window.hasVideoCapture?.(${JSON.stringify(captureLease)})===true`))throw new Error('capture_renderer_changed')
            const frame_reference=before.overlay?.frame&&after.overlay?.frame&&JSON.stringify(before.overlay)===JSON.stringify(after.overlay)?after.overlay.frame:null
            const overlay_geometry=frame_reference?{coordinate_space:'overlay_css',rect_coordinate_space:'window_css',...after.overlay.size,rect:after.overlay.rect,capture_rect:rect??null}:null
            const video_surfaces=after.surfaces.filter((surface:any)=>surface.visible&&(!rect||surface.rect.x<rect.x+rect.width&&surface.rect.x+surface.rect.width>rect.x&&surface.rect.y<rect.y+rect.height&&surface.rect.y+surface.rect.height>rect.y)).map((surface:any)=>{
              const previous=before.surfaces.find((s:any)=>s.id===surface.id)
              const stable=surface.frame&&JSON.stringify(previous)===JSON.stringify(surface)
              return {...surface,frame:stable?surface.frame:null,frame_match:stable?'renderer_submit':'unavailable_or_changed',rect_coordinate_space:'window_css',capture_rect:rect??null}
            })
            await publishArtifact(params.path,false,async write=>{await write(image.toPNG());},guard)
            return { frame_reference,overlay_geometry,video_surfaces,frame_match:frame_reference?'renderer_submit':'unavailable_or_changed',path: params.path, source: params.panel === undefined ? 'window' : 'panel', panel: params.panel ?? null, ...image.getSize() }
          } finally {
            if(!window.webContents.isDestroyed())await window.webContents.executeJavaScript(`window.endVideoCapture(${JSON.stringify(captureLease)})`).catch(()=>{})
          }
        })
      }
      case 'list':
        return pluginCatalog(params.offset ?? 0, params.limit ?? 4)
      case 'add':
        if (typeof params.source !== 'string' || !path.isAbsolute(params.source))
          throw new Error('source_requires_absolute_directory')
        await plugins.add(params.source)
        return pluginCatalog()
      case 'enable':
        await plugins.enable(params.id, params.enabled)
        return pluginCatalog()
      case 'resetStartup':
        await plugins.resetStartup()
        return pluginCatalog()
      case 'reload':
        await plugins.reload(params.id)
        return pluginCatalog()
      case 'open':
      case 'command':
        if (typeof params.token !== 'string' || typeof params.name !== 'string')
          throw new Error('plugin_token_and_name_required')
        if (plugins.authorize(params.token).manifest?.id !== params.id)
          throw new Error('plugin_id_mismatch')
        return pluginAction(params.token, params.operation, params.name)
      default:
        throw new Error('unknown_plugin_operation')
    }
  }, appContext.instanceId, undefined, externalAccess)
  let generation = 0
  let window: BrowserWindow
  const rendererRecovery=new RendererRecovery(()=>sessions.identity,()=>{if(!window||window.isDestroyed()||window.webContents.isDestroyed())throw new Error('renderer_window_unavailable');window.webContents.reloadIgnoringCache();});
  const workspace = new WorkspaceStore(path.join(appContext.dataRoot, 'workspace.json'))
  const preferences = new SettingsStore(
    path.join(appContext.dataRoot, 'preferences.json'), [
      ...presentationSettings,
      {id:'states.root',title:'Save-state storage folder (existing files are not moved or deleted)',section:'Save States',type:'string',default:path.join(appContext.dataRoot,'states'),apply:'live',file:{extensions:[],directory:true}},
      {id:'states.dateFormat',title:'Capture date format',section:'Save States',type:'string',default:DEFAULT_CHECKPOINT_FORMAT,maxLength:256,apply:'live'},
      { id: 'emulation.pauseOnFocusLoss', title: 'Pause when the window loses focus', section: 'Emulation', type: 'boolean', default: false, apply: 'live' },
      { id: 'library.directory', title: 'ROM directory', section: 'ROM Library', type: 'string', default: '', apply: 'live', file: { extensions: [], directory: true } },
      { id: 'library.browser', title: 'Open ROM browser command (native or plugin-id:command)', section: 'ROM Library', type: 'string', default: 'ares.library:open', apply: 'live' },
      { id: 'library.downloadArtwork', title: 'Download matching box art from Libretro', section: 'ROM Library', type: 'boolean', default: true, apply: 'live' },
      { id: 'emulation.fastForwardKey', title: 'Hold to fast-forward', section: 'Emulation', type: 'string', default: 'Space', control: 'key', apply: 'live' },
      ...agentSettings,
      ...nativeRuntimeSettings,
      ...inputDescriptors,
      { id: 'paths.importBml', title: 'Imported ares settings', section: 'Paths', type: 'string', file: { extensions: ['bml'] },
        default: path.join(appContext.dataRoot, 'settings.bml'), apply: 'next-rom' },
    ],
    snapshot => {
      if (window && !window.isDestroyed()) window.webContents.send('preferences-changed', snapshot)
    },
    async (id, value) => {
      if (id === 'library.directory') { void romLibrary.scan().catch(error => appLogs.write('library', 'error', error)); return }
      if (id === 'emulation.pauseOnFocusLoss') { await sessions.configureFocusPause(value === true, window?.isFocused() ?? false); return }
      if (id === 'agent.enabled') { await configureServices(value === true); return }
      if (id === 'debug.provenance') {
        if (sessions.identity) {
          const reply = await sessions.request('runtime.provenance', sessions.identity, { enabled: value === true })
          if (!reply.ok) throw new Error(reply.error)
        }
        return
      }
      if (!nativeRuntimeSettings.some(descriptor => descriptor.id === id)) return
      const session = active, identity = sessions.identity
      if (!session || !identity) throw new Error('no_session; applies on next ROM load')
      // Apply only this edit; other saved-but-pending controls must not be replayed.
      const entries = preferences.catalog().entries
      const get = (key: string) => key === id ? value : entries.find(entry => entry.descriptor.id === key)!.applied
      const configuration = {
        volume: get('audio.volume'), mute: get('audio.mute'), luminance: get('video.luminance'),
        saturation: get('video.saturation'), gamma: get('video.gamma'),
      }
      if (!validRuntimeSettings(configuration)) throw new Error('invalid_runtime_settings')
      const reply = await sessions.request('runtime.configure', identity, configuration)
      if (!reply.ok) throw new Error(reply.error)
      if (active !== session || sessions.identity?.session !== identity.session || sessions.identity?.epoch !== identity.epoch) throw new Error('stale_session')
      if (Object.keys(configuration).some(key => reply.result?.[key as keyof RuntimeSettings] !== configuration[key as keyof RuntimeSettings])) throw new Error('runtime_settings_not_applied')
    },
    {
      ...(launch.importSettings && appContext.kind === 'personal' ? { 'paths.importBml': launch.importSettings } : {}),
      ...(serviceOverride(launch) === undefined ? {} : { 'agent.enabled': serviceOverride(launch) }),
    },
  )
  function appHealth(){return { kind:appContext.kind, opened_order:openedOrder, instance: appLogs.instance, observed_at: new Date().toISOString(), renderer:rendererRecovery.status(), native: { pid: active?.child.pid, recovery_failure: active?.recoveryFailure, generation: active?.generation, failure: active?.failure, last_video_sequence: active?.lastSequence, ...sessions.health() }, last_error: appLogs.lastError, logs_directory: appLogs.directory,user_interaction_waits:pluginExports.waits() };}
  const mainWatchdog=new MainWatchdog(()=>appContext.kind==='named'?appHealth():{instance:appContext.instanceId,kind:'personal',opened_order:openedOrder,approval:'required'},error=>appLogs.write('watchdog','error',error));
  async function configureServices(enabled: boolean) {
    if(appContext.kind==='named')enabled=true;
    if (!enabled) { await mainWatchdog.close(); await serviceHost.close(); return }
    if (serviceHost.info) return
    const file = await serviceHost.listen(launch.serviceDirectory, launch.instanceName ?? appContext.sessionName, lockHelperFor(hostPath))
    try{await mainWatchdog.start(serviceHost.info!);}catch(error){await mainWatchdog.close();await serviceHost.close();throw error;}
    console.error(`ares service instance ${serviceHost.instance}: ${file}`)
  }
  let nativeSettingsRegistered = false
  async function refreshNativeSettings() {
    const importedFile = String(preferences.catalog().entries.find(entry => entry.descriptor.id === 'paths.importBml')!.value)
    const info = parseNativeSettingsInfo(await probe(['--settings-info', '--settings', importedFile]))
    // A newer file choice can arrive while the metadata probe is running.
    if (preferences.catalog().entries.find(entry => entry.descriptor.id === 'paths.importBml')!.value !== importedFile) return
    if (!nativeSettingsRegistered) {
      preferences.register([...firmwareDescriptors(info), ...coreDescriptors(info)])
      nativeSettingsRegistered = true
    }
    preferences.inherit(importedValues(info, preferences.catalog().entries.map(entry => entry.descriptor)))
  }
  async function setPreference(id: string, value: unknown, reset = false, guard: () => void = () => {}) {
    if(id==='states.dateFormat' && !reset) {const error=validateCheckpointFormat(String(value));if(error)throw new Error(error)}
    if(id==='states.root' && !reset) {
      if(typeof value!=='string'||!path.isAbsolute(value))throw new Error('Choose an absolute storage folder')
      if(appContext.kind==='named') { guard(); profileSaves(appContext.dataRoot, value) }
    }
    if (reset) await preferences.reset(id, guard); else await preferences.set(id, value, guard)
    if (id === 'paths.importBml') await refreshNativeSettings()
    return preferences.catalog()
  }
  async function choosePreferenceFile(id: string, guard: () => void = () => {}) {
    guard()
    const descriptor = preferences.catalog().entries.find(entry => entry.descriptor.id === id)?.descriptor
    if (!descriptor?.file) throw new Error('not_a_file_setting')
    const result = await dialog.showOpenDialog(window, {
      title: descriptor.title, properties: [descriptor.file.directory ? 'openDirectory' : 'openFile'],
      filters: descriptor.file.extensions.length ? [{ name: descriptor.title, extensions: descriptor.file.extensions }] : [],
    })
    return result.canceled ? preferences.catalog() : setPreference(id, result.filePaths[0], false, guard)
  }
  plugins.connectSettings(new PluginSettingsService(preferences, setPreference, choosePreferenceFile))
  function preferenceValue(id: string) { return preferences.catalog().entries.find(entry => entry.descriptor.id === id)!.value }
  const romLibrary = new RomLibrary(() => String(preferenceValue('library.directory')),
    path.join(appContext.runtimeRoot, 'artwork'), () => preferenceValue('library.downloadArtwork') === true)

  async function openRomFile(system = '', guard: () => void = () => {}) {
    guard()
    const result = await dialog.showOpenDialog(window, {
      title: 'Open ROM (additional selections supply companion media)',
      defaultPath: String(preferenceValue('library.directory')) || undefined,
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'All ROMs and media', extensions: ['*'] }],
    })
    guard()
    if (!result.canceled) await enqueue(() => { guard(); return start({ rom: result.filePaths[0], media: result.filePaths.slice(1), system }) })
  }
  let libraryRequests = 0
  channels.handle('plugin.library', (event, token: unknown, request: import('../library/contracts.js').LibraryRequest) => pluginBridgeResult(async () => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || typeof token !== 'string') throw new Error('invalid_sender')
    const guard = (capability: 'library.read' | 'library.launch') => {
      const plugin = plugins.authorize(token)
      if (!plugin.manifest?.capabilities.includes(capability)) throw new Error('plugin_capability_denied')
    }
    if (!request || typeof request !== 'object') throw new Error('invalid_library_request')
    const mutating = ['launch', 'openFile', 'chooseDirectory'].includes(request.operation)
    const capability = mutating ? 'library.launch' : 'library.read'
    guard(capability)
    if (libraryRequests >= 8) throw new Error('request_overload')
    ++libraryRequests
    try {
      switch (request.operation) {
        case 'cached': { const result = romLibrary.cached(); guard(capability); return result }
        case 'scan': { const result = await romLibrary.scan(); guard(capability); return result }
        case 'artwork': {
          if (typeof request.id !== 'string') throw new Error('invalid_library_request')
          const result = await romLibrary.artwork(request.id, request.kind); guard(capability); return result
        }
        case 'launch': {
          if (typeof request.id !== 'string') throw new Error('invalid_library_request')
          const options = await romLibrary.launchInfo(request.id)
          guard(capability)
          await enqueue(() => { guard(capability); return start({...options,title:romLibrary.cached()?.games.find(game=>game.id===request.id)?.title}) })
          return
        }
        case 'contextMenu': {
          if (typeof request.id !== 'string') throw new Error('invalid_library_request')
          const {rom} = await romLibrary.launchInfo(request.id)
          guard('library.read')
          const act = (run: () => void) => () => {
            try { guard('library.read'); run() } catch (error) { status(String(error)) }
          }
          const menu = Menu.buildFromTemplate([
            {label: process.platform === 'darwin' ? 'Reveal in Finder' : 'Reveal in folder', click: act(() => shell.showItemInFolder(rom))},
            {label: 'Copy absolute path', click: act(() => {
              if (!plugins.authorize(token).manifest?.capabilities.includes('clipboard.write')) throw new Error('plugin_capability_denied')
              clipboard.writeText(rom)
            })},
          ])
          await new Promise<void>(resolve => menu.popup({window, callback: resolve}))
          return
        }
        case 'openFile': return openRomFile('', () => guard(capability))
        case 'chooseDirectory': {
          // Folder selection remains host-owned and requires settings.write as well.
          if (!plugins.authorize(token).manifest?.capabilities.includes('settings.write')) throw new Error('plugin_capability_denied')
          await choosePreferenceFile('library.directory', () => guard(capability)); return
        }
        default: throw new Error('invalid_library_request')
      }
    } finally { --libraryRequests }
  }))
  let nativeStartupRequested = false
  let active: NativeSession | null = null,
    port: MessagePortMain | null = null
  let operation: Promise<void> = Promise.resolve()
  const status = (text: string) => {
    if (window && !window.isDestroyed()) window.webContents.send('status', text)
  }
  function command(text: string) {
    if (active && !active.child.stdin.destroyed && active.child.stdin.writable)
      active.child.stdin.write(text + '\n')
  }
  let checkpointBusy=false
  function checkpointLibrary() {
    const local = new CheckpointLibrary(String(preferenceValue('states.root')),file=>shell.trashItem(file),message=>appLogs.write('checkpoint-retention','warn',message));
    const inherited = appContext.kind === 'named' ? readJson<GenerationData>(path.join(appContext.dataRoot,'data.json'),1024*1024,true).personalStates : undefined;
    return new ScopedCheckpointLibrary(local, inherited ? new CheckpointLibrary(inherited, async()=>{throw new Error('inherited_checkpoint_read_only')}) : undefined);
  }
  async function saveCheckpoint(permanent:boolean, controller=active?.checkpoints) {
    if(checkpointBusy)throw new Error('checkpoint_busy')
    const session=active;if(!session?.checkpoints)throw new Error(session?.checkpointReason||'Save states unavailable')
    checkpointBusy=true
    try{return await controller!.save(checkpointLibrary(),permanent)}finally{checkpointBusy=false}
  }
  async function autosaveBeforeStop(old:NativeSession) {
    if(!old.checkpoints)return
    for(;;) {
      try{
        const state=await sessions.request('session.status',sessions.identity)
        if(!state.ok)throw new Error(state.error)
        if(!state.result?.checkpoint_eligible)return
        await saveCheckpoint(false);return
      }catch(error) {
        guardExternalWork();
        const choice=await dialog.showMessageBox(window,{type:'error',title:'Could not save your game',message:'The game is still open.',detail:String(error),buttons:['Retry','Stay in game','Leave without saving'],defaultId:0,cancelId:1,noLink:true})
        if(choice.response===1)throw new Error('checkpoint_stay_in_game')
        if(choice.response===2)return
      }
    }
  }
  async function stop() {
    const old = active
    if (!old) return
    recoveryTransition=true
    try{await pairedRecovery.idle();await autosaveBeforeStop(old);if(old.checkpointHash)await pairedRecovery.disarmGame(old.checkpointHash)}finally{recoveryTransition=false}
    guardExternalWork();
    active = null
    discoveryState={};setPresentationGame()
    plugins.disconnect()
    sessions.detach()
    // EOF also releases the native command reader. Escalate only for a stuck host.
    old.child.stdin.end('quit\n')
    const timer = setTimeout(() => old.child.kill('SIGKILL'), 2000)
    await old.closed
    clearTimeout(timer)
  }
  async function hashRom(file: string) {
    const hash = createHash('sha256')
    for await (const bytes of fs.createReadStream(file)) hash.update(bytes)
    return hash.digest('hex')
  }
  async function start(options: StartOptions & { agent?: boolean; romHash?: string; title?: string }) {
    guardExternalWork();
    nativeStartupRequested = true
    const romHash = options.rom ? options.romHash ?? await hashRom(options.rom) : undefined
    let system = 'Synthetic'
    await refreshNativeSettings()
    guardExternalWork();
    const startupSettings = preferences.catalog()
    const selectedSettingsFile = String(startupSettings.entries.find(entry => entry.descriptor.id === 'paths.importBml')!.value)
    const identity = { session: randomUUID(), epoch: 1 }
    const configurationDirectory = path.join(appContext.runtimeRoot, 'runtime-settings')
    fs.mkdirSync(configurationDirectory, { recursive: true, mode: 0o700 })
    const configurationFile = path.join(configurationDirectory, `${identity.session}.bml`)
    fs.writeFileSync(configurationFile, nativeSettingsBml(startupSettings), { flag: 'wx', mode: 0o600 })
    const importedFile = path.join(configurationDirectory, `${identity.session}.import.bml`)
    // Freeze imported configuration as well as the generated overlay. Preparation
    // and the actual loader must see the same peripheral/firmware choices.
    let settingsFile = ''
    if (selectedSettingsFile) {
      try { fs.writeFileSync(importedFile, fs.readFileSync(selectedSettingsFile), {flag: 'wx', mode: 0o600}); settingsFile = importedFile }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { fs.rmSync(configurationFile, {force: true}); throw error } }
    }
    const transactionFile = path.join(configurationDirectory, `${identity.session}.storage.json`)
    const removeConfiguration = () => { fs.rmSync(configurationFile, { force: true }); fs.rmSync(transactionFile, {force: true}); fs.rmSync(importedFile, {force: true}) }
    let reservation: StorageReservation | undefined, barrierFd: number | undefined, launched = false
    try {
    // Probe before stopping the running game, so an unsupported file leaves it intact.
    if (options.rom) {
      const identifyArgs = [
        '--identify',
        options.rom,
        '--save-dir',
        appContext.kind === 'named' ? personalSaveDirectory : saveDirectory,
        '--settings-overlay', configurationFile,
      ]
      if (options.system) identifyArgs.push('--system', options.system)
      if (settingsFile) identifyArgs.push('--settings', settingsFile)
      const matches = (await probe(identifyArgs)).split('\n').filter(Boolean)
      system = matches[0]
      if (!matches.length) throw new Error('unsupported_rom')
      if (matches.length > 1) {
        if (options.agent) throw new Error('ambiguous_system: supply system; choices: ' + matches.join(', '))
        const choice = await dialog.showMessageBox(window, {
          type: 'question',
          title: 'Choose system',
          message: 'This file can be loaded by more than one system.',
          buttons: [...matches, 'Cancel'],
          cancelId: matches.length,
        })
        if (choice.response === matches.length) return
        system = matches[choice.response]
      }
    }
    let gameTitle=options.rom?options.title||romDisplayTitle(path.basename(options.rom,path.extname(options.rom))):undefined
    if(options.rom&&!options.title&&path.extname(options.rom).toLowerCase()==='.zip'){
      const members=await zipEntries(options.rom)
      const member=members.find(entry=>librarySystems[path.posix.extname(entry.name).slice(1).toLowerCase()]?.name===system)??members.find(entry=>librarySystems[path.posix.extname(entry.name).slice(1).toLowerCase()])
      if(member)gameTitle=romDisplayTitle(path.posix.basename(member.name,path.posix.extname(member.name)))
    }
    // Prepare and reserve before stopping the current game. Reservations belonging
    // to this coordinator remain held across overlap, with no unlock/relock gap.
    const persistenceRoot = appContext.kind === 'named' ? personalSaveDirectory : saveDirectory
    if (options.rom) {
      const prepareArgs = ['--prepare-storage', '--rom', options.rom, '--system', system, '--save-dir', persistenceRoot, '--settings-overlay', configurationFile, '--silent']
      if (settingsFile) prepareArgs.push('--settings', settingsFile)
      for (const media of options.media || []) prepareArgs.push('--media', media)
      const inventory = JSON.parse(await probe(prepareArgs)) as StorageInventory
      guardExternalWork();
      reservation = await storageCoordinator.reserve(inventory, appContext, gameTitle || system)
      guardExternalWork();
      await storageCoordinator.initialize(reservation, appContext)
    }
    guardExternalWork();
    await stop()
    guardExternalWork();
    const args = options.rom ? ['--rom', options.rom] : ['--synthetic']
    if (options.rom) args.push('--system', system)
    if (options.rom||options.agent) args.push('--paused')
    if (startupSettings.entries.find(entry => entry.descriptor.id === 'debug.provenance')!.value) args.push('--debug-provenance')
    for (const media of options.media || []) args.push('--media', media)
    if (settingsFile) args.push('--settings', settingsFile)
    if (options.hd) args.push('--1080p')
    if (options.silent || process.env.ARES_SILENT === '1') args.push('--silent')
    args.push('--save-dir', persistenceRoot, '--resource-dir', resourceDirectory)
    args.push('--control-session', identity.session, '--settings-overlay', configurationFile)
    const inherited: number[] = [ownership.lock!.fd]
    if (reservation) {
      inherited.push(reservation.fd)
      barrierFd = fs.openSync(storageCoordinator.barrierFile(), fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600)
      const barrierIndex = 4 + inherited.length
      inherited.push(barrierFd)
      publishJson(transactionFile, {version: 1, personal: appContext.kind === 'personal', barrier: barrierIndex, resources: reservation.nativeResources()})
      args.push('--storage-transaction', transactionFile)
    }
    const child = spawn(hostPath, args, {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', ...inherited],
    }) as ChildProcessByStdio<Writable, Readable, Readable>
    launched = true
    const session: NativeSession = {
      child,
      system,
      romHash,
      generation: ++generation,
      outstanding: false,
      lastSequence: 0,
      diagnostic: '',
      closed: Promise.resolve(),
    }
    session.closed = new Promise((resolve) =>
      child.once('close', async (code, signal) => {
        removeConfiguration()
        await reservation?.release()
        if (active === session) {
          port?.postMessage({reset:true,system:session.system,reason:'native_disconnected'});
          if(window&&!window.isDestroyed()&&!window.webContents.isDestroyed())window.webContents.send('session-state',{protocol:1,id:'native-disconnected',...(sessions.identity??identity),ok:false,error:'native_host_disconnected'});
          active = null
          discoveryState={};setPresentationGame()
          plugins.disconnect()
          sessions.detach()
          status(
            session.failure ||
              (code !== 0 || signal
                ? `Host stopped (${signal || code}). ${session.diagnostic}`
                : 'Host stopped. Open a ROM or restart a test.'),
          )
        }
        resolve()
      }),
    )
    active = session
    const client = new NativeSessionClient(
      child.stdin,
      child.stdio[3] as Readable,
      identity,
      (error) => {
        if (active === session) {
          appLogs.write('native','error',error,session.generation)
          session.failure = String(error)
          status(session.failure)
          child.kill()
        }
      },
    )

    session.checkpointLoadedAt=Date.now()
    recoveryStarting=true
    const startup=(async()=>{
      let restored:{restored:boolean;paused?:boolean}={restored:false};let startupError:unknown;
      try{
        const reply=await client.request('checkpoint.info');
        if(active!==session||!reply.ok||!reply.result)throw new Error(reply.error||'checkpoint_unavailable');
        session.checkpointHash=reply.result.hash;session.checkpointReason=reply.result.reason||'Save states unavailable';
        if(reply.result.available){
          const namespaces=plugins.recoveryNamespaces();
          if(namespaces.length)restored=await pairedRecovery.restoreStartup(namespaces,client,{...client.identity});
          else await pairedRecovery.disarmGame(reply.result.hash);
        }
      }catch(error){startupError=error;session.recoveryFailure=String(error);appLogs.write('paired-recovery','error',error,session.generation);status(String(error));}
      finally{recoveryStarting=false;}
      if(active!==session)return;
      sessions.attach(client,gameTitle);
      const reply=await client.request('checkpoint.info');
      if(reply.ok&&reply.result?.available){const info=reply.result;session.checkpoints=new Checkpoints(sessions,{hash:info.hash,system,title:gameTitle||system},()=>sessions.identity,()=>active===session,()=>({configuration_sha256:info.configuration}));}
      window?.webContents.send('checkpoint-changed');
      if(!startupError&&!options.agent&&(!restored.restored||!restored.paused))await sessions.request('session.resume',client.identity);
      void sessions.configureFocusPause(preferenceValue('emulation.pauseOnFocusLoss')===true,window?.isFocused()??false).catch(error=>appLogs.write('focus-pause','error',error));
      await sessions.request('session.status');
      if(startupError)throw startupError;
    })();
    setPresentationGame(gameTitle,system)
    void sessions.configureFocusPause(preferenceValue('emulation.pauseOnFocusLoss') === true, window?.isFocused() ?? false).catch(error => appLogs.write('focus-pause', 'error', error))
    void startup.then(()=>client.request('session.status')).then(reply => {
      removeConfiguration()
      if (reply.ok && active === session) {
        developmentStartup = {rom:options.rom, system:options.rom ? system : undefined, media:options.media, hd:options.hd, silent:options.silent}
        runtime.developmentChanged()
        preferences.markApplied(startupSettings, 'next-rom')
        preferences.markApplied(startupSettings, 'live', [...nativeRuntimeSettings.map(descriptor => descriptor.id), 'debug.provenance'])
      }
    }).catch(error => status(String(error)))
    child.on('error', (error) => { appLogs.write('native', 'error', error, session.generation); status(`Cannot start native host: ${error.message}`) })
    child.on('close', (code, signal) => { appLogs.endNative(session.generation); appLogs.write('native', code ? 'error' : 'info', JSON.stringify({event:'exit',code,signal}), session.generation) })
    child.stdin.on('error', () => {}) // exit races are reported by close/error
    child.stderr.on('data', (data) => {
      appLogs.native(data, session.generation)
      session.diagnostic = data.toString().trim().slice(0,8192)
      // stderr is a diagnostic stream (including successful shader compiles),
      // not a user notification. Host and command failures are reported separately.
      if (active === session && window && !window.isDestroyed())
        window.webContents.send('native-diagnostic', session.diagnostic)
    })
    const parser = new FrameParser((frame) => {
      if (active !== session) return
      session.outstanding = true
      session.lastSequence = frame.sequence
      if(frame.frameReference)frame.frameReference={...frame.frameReference,native_session:identity.session,app_instance:serviceHost.instance}
      session.lastFrame = frame
      // This is intentionally a copied baseline. MessagePortMain does not transfer ArrayBuffers.
      port?.postMessage({
        ...frame,
        generation: session.generation,
        receivedMs: performance.timeOrigin + performance.now(),
      })
    })
    child.stdout.on('data', (data) => {
      try {
        parser.push(data)
      } catch (error) {
        session.failure = String(error)
        status(session.failure)
        child.kill()
      }
    })
    port?.postMessage({ reset: true, system, identity })
    command(`audio ${audible ? 1 : 0}`)
    command('ack')
    await startup
    if (options.agent) {
      const reply = await sessions.request('session.pause', client.identity, undefined, 'agent-launch');
      if (!reply.ok) throw new Error(reply.error)
    }
    } finally {
      if (barrierFd !== undefined) fs.closeSync(barrierFd)
      if (!launched) { removeConfiguration(); await reservation?.release() }
    }
  }
  function queueOperation<T>(task: () => Promise<T>) {
    const scope=externalWork.getStore();
    const result = operation.then(()=>{scope?.guard();return task();})
    operation = result.then(() => {}, () => {})
    return result
  }
  function enqueue(task: () => Promise<void>) {
    return queueOperation(task).catch((error) => {
      if(error.message==='checkpoint_stay_in_game')return
      // A closing or aborted window interrupts its own work; that is not a failure to report.
      if(retiring || releasing)return
      status(error.message)
      console.error(error)
    })
  }
  async function startWindow() {
    guardOpen()
    if (appContext.kind === 'named') profileSaves(appContext.dataRoot, String(preferenceValue('states.root')))
    void romLibrary.scan().catch(error => appLogs.write('library', 'error', error))
    await refreshNativeSettings()
    await plugins.initialize(runtime.pluginDirectories, runtime.defaultPlugins, launch.disablePlugins)
    guardOpen()
    // Each window keeps private browser storage, as its process did before, and
    // resolves plugin resources only through its own registry.
    browserSession = electronSession.fromPath(path.join(appContext.runtimeRoot, 'browser'))
    browserSession.protocol.handle('ares-plugin', async (request) => {
      try {
        const { bytes, type } = await plugins.resource(request.url)
        return new Response(new Uint8Array(bytes), {
          headers: { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' },
        })
      } catch {
        return new Response('Plugin resource unavailable or scope expired', {
          status: 404,
        })
      }
    })
    await configureServices(preferences.catalog().entries.find(entry => entry.descriptor.id === 'agent.enabled')!.value === true)
    // A close during service startup already released this window; do not
    // leave an endpoint behind that no window owns.
    if (retiring || releasing) { await mainWatchdog.close(); await serviceHost.close(); throw new Error('window_closed') }
    window = new BrowserWindow({
      show: runtime.showWindows,
      width: 1100,
      height: 800,
      minWidth: 650,
      minHeight: 480,
      backgroundColor: '#000000',
      title: formatWindowTitle(appContext.sessionName),
      ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const } : {}),
      webPreferences: {
        preload: path.join(appRoot, 'dist/preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        session: browserSession,
      },
    })
    const contents = window.webContents
    runtime.ipc.bind(contents, channels)
    // Closing asks this window to release its game and ownership; only an
    // orderly release (or an abort) destroys it. Other windows are unaffected.
    window.on('close',event=>{if(!releasing){event.preventDefault();void close()}})
    window.on('closed',()=>{runtime.ipc.unbind(contents);if(!releasing)void abort(new Error('window_destroyed'))})
    window.on('page-title-updated', event => event.preventDefault());
    const focusChanged = () => { void sessions.configureFocusPause(preferenceValue('emulation.pauseOnFocusLoss') === true, window.isFocused()).catch(error => appLogs.write('focus-pause', 'error', error)); };
    window.on('focus', () => { runtime.focused(instance); focusChanged(); void preferences.resync(); }); window.on('blur', () => { command('fastforward 0'); focusChanged(); });
    window.webContents.on('did-start-loading', () => command('fastforward 0'));
    window.webContents.on('render-process-gone', () => command('fastforward 0'));
    window.on('enter-full-screen', () => window.webContents.send('window-fullscreen', true));
    for (const [event, value] of [['minimize', true], ['restore', false], ['hide', true], ['show', false]] as const) window.on(event as 'minimize', () => setSuspended(value));
    window.on('leave-full-screen', () => window.webContents.send('window-fullscreen', false));
    channels.handle('window.presentation', event => {
      if(event.sender!==window.webContents || event.senderFrame!==window.webContents.mainFrame)throw new Error('invalid_sender');
      return windowPresentation();
    });
    channels.handle('window.fullscreen', event => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('invalid_sender');
      return window.isFullScreen();
    });
    for (const operation of ['load', 'save'] as const) channels.handle('workspace.' + operation, (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('invalid_sender')
      if (operation === 'load' && args.length === 0) return workspace.load()
      if (operation === 'save' && args.length === 1) return workspace.save(args[0] as import('../workspace/model.js').WorkspaceLayout)
      throw new Error('invalid_request')
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    window.webContents.on('render-process-gone', (_event, details) => {
      rendererRecovery.crashed(JSON.stringify(details));
      appLogs.write('renderer', 'error', JSON.stringify(details))
      observerDeliveries.clear()
      plugins.detach('renderer_crashed')
      port?.close()
      port = null
    })
    window.webContents.on('did-start-loading', () => {
      rendererRecovery.loading();
      observerDeliveries.clear()
      plugins.detach('renderer_loading')
      port?.close()
      port = null
    })
    channels.handle('plugin.importDiagnostic', (event, value) => {
      if(event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||!value||
        typeof value.id!=='string'||value.id.length>96||!plugins.catalog().plugins.some(p=>p.manifest?.id===value.id)||
        !['started','complete','failed'].includes(value.phase)||!Number.isFinite(value.elapsedMs)||value.elapsedMs<0||
        value.heapBytes!==null&&(!Number.isSafeInteger(value.heapBytes)||value.heapBytes<0))throw new Error('invalid_import_diagnostic');
      const metric=app.getAppMetrics().find(p=>p.pid===window.webContents.getOSProcessId());
      appLogs.write('plugin-import', value.phase==='failed'?'warn':'info', JSON.stringify({id:value.id,phase:value.phase,elapsed_ms:value.elapsedMs,js_heap_bytes:value.heapBytes,renderer_memory:metric?.memory??null}));
    })
    channels.on('ready', (event) => {
      if (event.sender !== window.webContents) return
      rendererRecovery.ready();
      port?.close()
      const channel = new MessageChannelMain()
      port = channel.port1
      port.on('message', ({ data }) => {
        if (port !== channel.port1) return
        if (
          active &&
          data?.generation === active.generation &&
          data?.ack === active.lastSequence &&
          active.outstanding
        ) {
          if(data.submitted&&active.lastFrame?.frameReference)active.lastPresentation={...active.lastFrame.frameReference,presentation:{window:'main',sequence:data.ack,stage:'renderer_submit'},provenance:'matched'}
          active.outstanding = false
          grantCredit()
        }
      })
      port.start()
      window.webContents.postMessage('frames', null, [channel.port2])
      if (!streaming()) port.postMessage({ suspended: true })
      if (active) {
        port.postMessage({ reset: true, system: active.system, identity:sessions.identity, ...(active.failure?{reason:'native_disconnected'}:{}) })
        if (active.outstanding && active.lastFrame && !active.failure)
          port.postMessage({
            ...active.lastFrame,
            generation: active.generation,
            receivedMs: performance.timeOrigin + performance.now(),
          })
      } else if (!nativeStartupRequested)
        enqueue(() => nativeStartupRequested ? Promise.resolve() : start(launch.startup ?? {}))
    })
    channels.handle(
      'plugin.actionResult',
      (event, id: string, token: string, error?: string) => {
        if (
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame
        )
          throw new Error('invalid_sender')
        const action = pluginActions.get(id)
        if (!action || action.token !== token) return
        pluginActions.delete(id)
        clearTimeout(action.timer)
        try {
          plugins.authorize(token)
          if (error) throw new Error(String(error).slice(0, 2048))
          action.resolve()
        } catch (error) {
          action.reject(
            error instanceof Error ? error : new Error(String(error)),
          )
        }
      },
    )
    for (const name of [
      'catalog',
      'enable',
      'add',
      'refresh',
      'request',
      'storage',
      'settings',
      'network',
      'log',
      'fail',
      'reload',
      'begin',
      'finish',
      'reject',
      'rollback',
    ] as const) {
      channels.handle('plugin.' + name, async (event, ...args) => {
        if (
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame
        )
          throw new Error('invalid_sender')
        switch (name) {
          case 'catalog':
            return plugins.attach()
          case 'reload':
            return plugins.reload(args[0])
          case 'begin':
            return plugins.begin(args[0])
          case 'finish':
            return plugins.finish(args[0])
          case 'reject':
            return plugins.reject(args[0], args[1])
          case 'rollback':
            return plugins.rollback(args[0], args[1])
          case 'enable':
            return plugins.enable(args[0], args[1])
          case 'refresh':
            return plugins.refresh()
          case 'request':
            return pluginBridgeResult(async() => {const result=await plugins.request(args[0],args[1],args[2]);if(args[1]==='script.observerStop'&&args[2]?.observerId)observerDeliveries.stop('plugin-'+args[0],args[2].observerId);return result;})
          case 'network':
            return pluginBridgeResult(() => plugins.network(args[0], args[1]))
          case 'settings':
            return pluginBridgeResult(() => plugins.settings(args[0], args[1]))
          case 'storage':
            return plugins.storage(args[0], args[1], args[2], args[3])
          case 'fail':
            return plugins.fail(args[0], args[1])
          case 'log':
            return plugins.log(args[0], args[1], args[2])
          case 'add': {
            const result = await dialog.showOpenDialog(window, {
              title: 'Add trusted local plugin directory',
              properties: ['openDirectory'],
            })
            return result.canceled
              ? plugins.catalog()
              : plugins.add(result.filePaths[0])
          }
        }
      })
    }
    channels.handle(
      'session',
      async (
        event,
        method: ServiceMethod,
        identity?: SessionIdentity,
        params?: ServiceParams<ServiceMethod>,
      ) => {
        if (
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame
        )
          throw new Error('invalid_sender')
        if (!['session.status', 'memory.regions'].includes(method) && !identity)
          throw new Error('invalid_request')
        const requestedIdentity=identity??sessions.identity;
        try{return await sessions.request(method, identity, params)}catch(error){
          // A known session can disappear while a background read is in flight.
          // Preserve its real identity and service error without an IPC rejection.
          // Native failures remain in health/logs; no request is replayed.
          if(error instanceof ServiceError&&error.code==='native_host_disconnected'&&requestedIdentity)
            return {protocol:1,id:'native-disconnected',...requestedIdentity,ok:false,error:error.code};
          throw error;
        }
      },
    )
    channels.handle('external-access', (event,action) => {
      if(event.sender!==window.webContents || event.senderFrame!==window.webContents.mainFrame)throw new Error('invalid_sender');
      if(action==='allow')externalAccess.decide(true);
      else if(action==='deny')externalAccess.decide(false);
      else if(action==='revoke')return revokeExternalAccess().then(()=>externalAccess.snapshot());
      else if(action!==undefined)throw new Error('invalid_request');
      return externalAccess.snapshot();
    });
    channels.handle('agent.action', async (event, action: unknown) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('invalid_sender')
      const bundled = isBundledCliRuntime(appRoot, process.execPath)
      if (action === 'install') return installCliHelpers(appRoot, bundled, process.execPath)
      if (action === 'copy' || action === 'preview') {
        if (action === 'copy' && (!serviceHost.info || !serviceHost.metadataFile)) throw new Error('Enable MCP and CLI access first')
        const configuration = await mcpConfiguration(appRoot, bundled, process.execPath)
        const json = JSON.stringify(configuration, null, 2)
        if (action === 'preview') return json
        await clipboard.writeText(json)
        return 'MCP configuration copied'
      }
      throw new Error('invalid_request')
    })
    for (const operation of ['catalog', 'set', 'reset', 'chooseFile'] as const) {
      channels.handle('preferences.' + operation, (event, ...args: unknown[]) => {
        if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
          throw new Error('invalid_sender')
        if (operation === 'catalog' && args.length === 0) return preferences.catalog()
        if (operation === 'set' && args.length === 2 && typeof args[0] === 'string')
          return setPreference(args[0], args[1])
        if (operation === 'reset' && args.length === 1 && typeof args[0] === 'string')
          return setPreference(args[0], undefined, true)
        if (operation === 'chooseFile' && args.length === 1 && typeof args[0] === 'string')
          return choosePreferenceFile(args[0])
        throw new Error('invalid_request')
      })
    }
    channels.handle('session-data',async(event,request:unknown)=>{
      if(event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||!request||typeof request!=='object')throw new Error('invalid_request');
      const p=request as {operation:string;name?:string;mode?:string;archiveId?:string};
      const repository=new SessionRepository(appContext.personalRoot);
      if(p.operation==='list')return repository.list();
      if(typeof p.name!=='string')throw new Error('invalid_request');
      if(p.operation==='archives')return repository.archives(p.name);
      if(p.operation==='reset'&&(p.mode==='fresh'||p.mode==='inherit-personal'))return repository.replace(p.name,p.mode);
      if(p.operation==='restore')return repository.replace(p.name,'restore',p.archiveId);
      throw new Error('invalid_request');
    });
    channels.handle('checkpoints',async(event,request:unknown)=>{
      if(event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||!request||typeof request!=='object')throw new Error('invalid_request')
      const p=request as {operation:string;id?:string;name?:string;session?:string}
      if(p.operation==='status')return {session:sessions.identity?.session,available:!!active?.checkpoints,reason:active?.checkpointReason||'No game loaded',loadedAt:active?.checkpointLoadedAt}
      return queueOperation(async()=>{
        const controller=active?.checkpoints
        if(!controller||!p.session||p.session!==sessions.identity?.session)throw new Error('checkpoint_session_changed')
        const library=checkpointLibrary()
        if(p.operation==='list')return library.list(controller.game,true)
        if(p.operation==='save')return saveCheckpoint(true)
        if(typeof p.id!=='string')throw new Error('invalid_request')
        if(p.operation==='load'){await controller.load(library,p.id);return}
        if(p.operation==='rename'&&typeof p.name==='string')return library.rename(controller.game,p.id,p.name)
        if(p.operation==='delete')return library.delete(controller.game,p.id)
        if(p.operation==='reveal'){shell.showItemInFolder(await library.revealPath(controller.game,p.id));return}
        throw new Error('invalid_request')
      })
    })
    channels.handle('systems', async (event) => {
      if (event.sender !== window.webContents) return []
      return (await probe(['--systems'])).split('\n').filter(Boolean)
    })
    channels.handle('settings', async (event) => {
      if (event.sender !== window.webContents) return
      const result = await dialog.showOpenDialog(window, {
        title: 'Use ares firmware and core settings',
        properties: ['openFile'],
        filters: [{ name: 'ares settings', extensions: ['bml'] }],
      })
      if (!result.canceled) {
        await setPreference('paths.importBml', result.filePaths[0])
        status('Selected ares settings; they will apply to the next ROM.')
      }
    })
    channels.handle('open', async (event, options) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('invalid_sender')
      const selected = String(preferenceValue('library.browser'))
      const split = selected.lastIndexOf(':')
      const browser = plugins.catalog().plugins.find(p => p.manifest?.id === selected.slice(0, split) && p.state === 'active' && p.phase === 'active')
      if (split > 0 && browser?.lease && browser.manifest?.contributes.commands?.some(c => c.id === selected.slice(split + 1))) {
        await pluginAction(browser.lease.token, 'command', selected.slice(split + 1))
        return
      }
      await openRomFile(typeof options?.system === 'string' ? options.system : '')
    })
    channels.on('command', (event, data: NativeCommand) => {
      if (event.sender !== window.webContents || !data) return
      if (data.type === 'synthetic')
        enqueue(() => start({ hd: data.hd === true }))

      if (
        data.type === 'input' &&
        Number.isInteger(data.sequence) &&
        Number.isInteger(data.mask)
      ) {
        const axis = (value: number | undefined) =>
          typeof value === 'number' && Number.isFinite(value)
            ? Math.max(-32767, Math.min(32767, Math.round(value)))
            : 0
        command(
          `input ${data.sequence >>> 0} ${data.mask >>> 0} ${axis(data.x)} ${axis(data.y)} ${axis(data.rx)} ${axis(data.ry)}`,
        )
      }
      if (
        data.type === 'key' &&
        typeof data.name === 'string' &&
        /^[A-Za-z0-9]{1,32}$/.test(data.name)
      ) {
        command(`key ${data.name} ${data.value ? 1 : 0}`)
      }
      if (data.type === 'fast-forward' && typeof data.active === 'boolean') command(`fastforward ${data.active && window.isFocused() ? 1 : 0}`)
      if (data.type === 'clear') command('clear')
      if (data.type === 'mouse') {
        const limit = (value: number | undefined) =>
          typeof value === 'number' && Number.isFinite(value)
            ? Math.max(-32767, Math.min(32767, Math.round(value)))
            : 0
        command(`mouse ${limit(data.x)} ${limit(data.y)} ${data.mask & 15}`)
      }
      if (data.type === 'report') {
        // Opt-in automated renderer smoke test; no general filesystem API is exposed.
        if (process.env.ARES_REPORT)
          fs.writeFileSync(
            process.env.ARES_REPORT,
            JSON.stringify(data.report, null, 2),
          )
        if (process.env.ARES_AUTOTEST === '1') app.quit()
      }
    })
    preferences.watch()
    sessionRepository?.advertise(appContext, ownership.lock!, true, launch.serviceDirectory)
    void window.loadFile(path.join(appRoot, 'index.html'), {
      query: {
        autotest: options.autotest?.mode ?? '',
        duration: options.autotest?.seconds ?? '12',
      },
    }).catch((error: NodeJS.ErrnoException) => {
      // Closing the window during startup aborts its pending navigation.
      if ((closing || releasing) && error.code === 'ERR_ABORTED') return
      void abort(error)
    })
  }
  /** Everything after the native game stopped: services, settings watchers,
   * renderer, browser storage handler and finally the durable lease. */
  function release(): Promise<void> {
    releasing ??= (async () => {
      for (const [id, pending] of pluginActions) { clearTimeout(pending.timer); pending.reject(new Error('window_closed')); pluginActions.delete(id) }
      observerDeliveries.clear()
      port?.close()
      port = null
      for(const close of [()=>plugins.close(),()=>mainWatchdog.close(),()=>serviceHost.close()]){
        try{await close()}catch(error){appLogs.write('main','error',error)}
      }
      preferences.close()
      externalAccess.close()
      if (window && !window.isDestroyed()) { runtime.ipc.unbind(window.webContents); window.destroy() }
      if (browserSession) {
        if (browserSession.protocol.isProtocolHandled('ares-plugin')) browserSession.protocol.unhandle('ares-plugin')
        browserSession.flushStorageData()
      }
      try { await ownership.release() } catch (error) { appLogs.write('main', 'error', error) }
      await appLogs.flush()
      released = true
      runtime.released(instance)
    })()
    return releasing
  }
  function close(): Promise<boolean> {
    if (releasing) return releasing.then(() => true)
    // Window closure, Quit or a signal can request again while these await.
    closing ??= (async () => {
      try {
        await queueOperation(async () => { await stop(); retiring = true })
      } catch (error) {
        if ((error as Error).message !== 'checkpoint_stay_in_game') status(String(error))
        return false
      }
      await release()
      return true
    })().finally(() => { closing = undefined })
    return closing
  }
  async function abort(reason: unknown) {
    if (releasing || retiring) return releasing
    retiring = true
    appLogs.write('main', 'fatal', reason)
    const old = active
    active = null
    if (old) {
      // No autosave: this window may no longer own its data.
      discoveryState = {}; plugins.disconnect(); sessions.detach()
      old.child.kill('SIGKILL')
      await old.closed
    }
    await release()
    if (runtime.showWindows && (reason as Error | undefined)?.message === 'storage_lock_lost')
      void dialog.showMessageBox({type: 'error', title: 'Window closed', message: `Ares closed ${appContext.sessionName ? `the “${appContext.sessionName}” session` : 'a window'} because it lost ownership of its saved data.`, detail: 'Other windows are unaffected. Reopen the session to continue.'})
  }
  const instance: WindowInstance = {
    context: appContext, launch, sessions, plugins, pairedRecovery, externalAccess, serviceHost, workspace, preferences,
    get window() { return releasing ? undefined : window },
    get released() { return released },
    revokeExternalAccess, stopNative: stop,
    start: startWindow, close, abort,
    focus() { if (!window || window.isDestroyed()) return; if (window.isMinimized()) window.restore(); window.show(); window.focus() },
    get audible() { return audible },
    setAudible(value) { if (audible === value) return; audible = value; command(`audio ${value ? 1 : 0}`) },
    action(name) { if (window && !window.isDestroyed()) window.webContents.send('app-action', name) },
    gamepadButton(button) { if (window && !window.isDestroyed()) window.webContents.send('gamepad-button', button) },
    reloadInterface() { if (window && !window.isDestroyed()) window.webContents.reload() },
    reloadIgnoringCache() { if (window && !window.isDestroyed()) window.webContents.reloadIgnoringCache() },
    showDeveloperTools() { if (window && !window.isDestroyed()) window.webContents.openDevTools({ mode: 'bottom' }) },
    developmentLaunch() {
      const {startup: _, ...rest} = launch
      const startup = developmentStartup ?? launch.startup
      return startup ? {...rest, startup: JSON.parse(JSON.stringify(startup)) as StartOptions} : rest
    },
    status,
    log: (source, severity, value) => appLogs.write(source, severity, value),
    flushLogs: () => appLogs.flush(),
  }
  ownership.watch(error => { void abort(error) })
  return instance
}
