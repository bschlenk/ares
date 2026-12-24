import {app, BrowserWindow, ipcMain, Menu, type BaseWindow, type MenuItemConstructorOptions} from 'electron';
import {execFile} from 'node:child_process';
import {StorageCoordinator} from '../sessions/storage.js';
import {GamepadHelper, gamepadHelperFor} from './gamepad-helper.js';
import {IpcDispatcher} from './ipc.js';
import {openWindowInstance, type AppAction, type InstanceOptions, type WindowInstance, type WindowRuntime} from './instance.js';
import {newWindowLaunch, validateLaunch, type ForwardedLaunch, type WindowLaunch} from './launch.js';

export interface ProcessConfiguration {
  appRoot: string;
  personalRoot: string;
  hostPath: string;
  resourceDirectory: string;
  pluginDirectories: string[];
  defaultPlugins: string[];
  showWindows: boolean;
  /** `scripts/start.js --watch` replays every window across main-process restarts. */
  development: boolean;
}

/** All windows of one personal data root live in one process, so macOS window
 * cycling, the Window menu and the Dock treat them as one application. Each
 * window keeps its own data context, native host, plugins and services; this
 * manager owns only the process: IPC routing, the menu, focus and quitting. */
export class WindowManager {
  private readonly windows = new Set<WindowInstance>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly opening = new Map<string, Promise<WindowInstance>>();
  private readonly runtime: WindowRuntime;
  /** Most recently focused last. */
  private readonly focusOrder: WindowInstance[] = [];
  /** The one window that plays audio; it keeps it while another app is active. */
  private audioOwner?: WindowInstance;
  private gamepadHelper?: GamepadHelper;
  private ready = false;
  private quitting = false;
  private quitReady = false;

  constructor(private readonly config: ProcessConfiguration, private readonly processLaunch: WindowLaunch) {
    this.runtime = {
      appRoot: config.appRoot, personalRoot: config.personalRoot, hostPath: config.hostPath,
      resourceDirectory: config.resourceDirectory, pluginDirectories: config.pluginDirectories,
      defaultPlugins: config.defaultPlugins, showWindows: config.showWindows,
      storage: new StorageCoordinator(),
      ipc: new IpcDispatcher(ipcMain),
      probe: args => new Promise((resolve, reject) => {
        execFile(config.hostPath, ['--resource-dir', config.resourceDirectory, ...args], {timeout: 30000}, (error, stdout, stderr) => {
          if (error) reject(new Error(stderr.trim() || error.message));
          else resolve(stdout.trim());
        });
      }),
      focused: instance => this.focused(instance),
      developmentChanged: () => this.publishDevelopment(),
      released: instance => this.released(instance),
    };
  }

  /** Open windows in the order they were opened. */
  get instances(): WindowInstance[] { return [...this.windows]; }

  /** Open a window, or focus the window that already shows a named session.
   * Windows opened before app readiness start once the app is ready. */
  open(launch: WindowLaunch, options: InstanceOptions = {}): Promise<WindowInstance> {
    if (this.quitting) return Promise.reject(new Error('app_quitting'));
    const name = launch.sessionName;
    if (name !== undefined) {
      const existing = this.instances.find(instance => instance.context.sessionName === name);
      if (existing) return Promise.resolve(existing);
      const inFlight = this.opening.get(name);
      if (inFlight) return inFlight;
    }
    const opened = this.construct(launch, options);
    const tracked = opened.finally(() => {
      this.pending.delete(tracked);
      if (name !== undefined) this.opening.delete(name);
      this.quitIfIdle();
    });
    this.pending.add(tracked);
    if (name !== undefined) this.opening.set(name, tracked);
    return tracked;
  }

  private async construct(launch: WindowLaunch, options: InstanceOptions): Promise<WindowInstance> {
    const instance = await openWindowInstance(this.runtime, launch, options);
    if (instance.released) throw new Error('window_closed');
    this.windows.add(instance);
    if (this.audioOwner) instance.setAudible(false); else this.giveAudio(instance);
    if (this.quitting) { await instance.close(); throw new Error('app_quitting'); }
    if (this.ready) await this.start(instance);
    return instance;
  }

  private async start(instance: WindowInstance): Promise<void> {
    try { await instance.start(); }
    catch (error) {
      console.error(error);
      await instance.abort(error);
      throw error;
    }
  }

  /** App readiness: install the shared menu and start windows opened before it. */
  async whenReady(): Promise<void> {
    this.ready = true;
    this.installMenu();
    this.startGamepadHelper();
    await Promise.all(this.instances.map(instance => this.start(instance)));
  }

  private startGamepadHelper(): void {
    if (this.gamepadHelper || process.env.ARES_GAMEPAD_HELPER === '0') return;
    const executable = gamepadHelperFor(this.config.hostPath);
    if (!executable) return;
    this.gamepadHelper = new GamepadHelper({
      executable,
      onButton: button => {
        const focused = BrowserWindow.getFocusedWindow();
        if (!focused) return;
        this.instances.find(instance => instance.window === focused)?.gamepadButton(button);
      },
      onError: error => console.error(`gamepad_helper: ${String(error)}`),
    });
    this.gamepadHelper.start();
  }

  /** A launch from another process for this personal data root. */
  forwarded(data: unknown): void {
    let launch: WindowLaunch;
    try {
      const forwarded = data as Partial<ForwardedLaunch> | null;
      if (forwarded?.version !== 1) throw new Error('invalid_launch');
      launch = validateLaunch(forwarded.launch);
    } catch (error) {
      console.error(`invalid_forwarded_launch: ${String(error)}`);
      this.activate(this.focusTarget());
      return;
    }
    void this.open(launch).then(instance => this.activate(instance), error => this.report(error));
  }

  /** File → New Window: a personal window in this process. */
  newWindow(source = this.focusTarget()): void {
    void this.open(newWindowLaunch(source?.launch ?? this.processLaunch)).then(instance => instance.focus(), error => this.report(error, source));
  }

  /** Report a window that could not open. A named session owned by another
   * process (or an orphaned native writer) is reported as before. */
  report(error: unknown, source?: WindowInstance): void {
    const existing = (error as Error & {existing?: unknown}).existing;
    if (existing !== undefined) console.error(`session_existing: ${JSON.stringify(existing)}`);
    else console.error(error);
    if (source && !source.released) source.status(existing !== undefined ? 'That session is open in another Ares process.' : String(error));
  }

  /** Record a process-level diagnostic in every window's log. */
  diagnose(source: string, error: unknown, fatal: boolean): void {
    if (!this.windows.size) console.error(error);
    for (const instance of this.windows) instance.log(source, fatal ? 'fatal' : 'error', error);
    if (!fatal) return;
    const fallback = setTimeout(() => app.exit(1), 1500);
    void Promise.allSettled(this.instances.map(instance => instance.flushLogs())).finally(() => { clearTimeout(fallback); app.exit(1); });
  }

  /** Quit closes every window; a window that keeps its game open cancels it. */
  beforeQuit(event: Electron.Event): void {
    if (this.quitReady) return;
    event.preventDefault();
    if (this.quitting) return;
    this.quitting = true;
    void (async () => {
      // Windows still opening register first, then close with the rest.
      await Promise.allSettled([...this.pending]);
      const closed = await Promise.all(this.instances.map(instance => instance.close()));
      if (closed.every(Boolean)) {
        this.gamepadHelper?.stop();
        this.gamepadHelper = undefined;
        this.quitReady = true;
        app.quit();
        return;
      }
      this.quitting = false;
      this.publishDevelopment();
    })();
  }

  windowAllClosed(): void { this.quitIfIdle(); }

  /** The app quits once no window is open or opening. */
  private quitIfIdle(): void {
    if (this.ready && !this.quitting && !this.windows.size && !this.pending.size) app.quit();
  }

  developmentMessage(message: unknown): void {
    const type = (message as {type?: string} | null)?.type;
    if (type === 'ares-dev-quit') app.quit();
    else if (type === 'ares-dev-reload') for (const instance of this.windows) instance.reloadIgnoringCache();
  }

  private released(instance: WindowInstance): void {
    if (!this.windows.delete(instance)) return;
    const index = this.focusOrder.indexOf(instance);
    if (index >= 0) this.focusOrder.splice(index, 1);
    if (this.audioOwner === instance) this.giveAudio(this.focusOrder.at(-1) ?? this.instances.at(-1));
    if (this.quitting) return;
    this.publishDevelopment();
    this.quitIfIdle();
  }

  private publishDevelopment(): void {
    if (!this.config.development || this.quitting || !process.send) return;
    process.send({type: 'ares-dev-windows', windows: this.instances.map(instance => instance.developmentLaunch())});
  }

  private focusTarget(window?: BaseWindow | null): WindowInstance | undefined {
    const instances = this.instances;
    const owner = (candidate?: BaseWindow | null) => candidate ? instances.find(instance => instance.window === candidate) : undefined;
    return owner(window) ?? owner(BrowserWindow.getFocusedWindow()) ?? this.focusOrder.at(-1) ?? instances.at(-1);
  }

  /** Focus roves audio between windows; leaving Ares changes nothing. */
  private focused(instance: WindowInstance): void {
    const index = this.focusOrder.indexOf(instance);
    if (index >= 0) this.focusOrder.splice(index, 1);
    this.focusOrder.push(instance);
    if (this.audioOwner !== instance) this.giveAudio(instance);
  }

  /** The audio window, if any. */
  get audible(): WindowInstance | undefined { return this.audioOwner; }

  private giveAudio(owner: WindowInstance | undefined): void {
    this.audioOwner = owner;
    for (const instance of this.windows) instance.setAudible(instance === owner);
  }

  /** Bring a window to the front for a launch that came from another process. */
  private activate(instance?: WindowInstance): void {
    if (!instance) return;
    instance.focus();
    if (process.platform === 'darwin' && this.config.showWindows) app.focus({steal: true});
  }

  private installMenu(): void {
    const target = (window?: BaseWindow) => this.focusTarget(window);
    const action = (name: AppAction) => (_item: unknown, window?: BaseWindow) => target(window)?.action(name);
    const settings: MenuItemConstructorOptions = {label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: action('settings')};
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{label: app.getName(), submenu: [
        settings, {type: 'separator'}, {role: 'hide'}, {role: 'hideOthers'}, {role: 'unhide'}, {type: 'separator'}, {role: 'quit'},
      ]} satisfies MenuItemConstructorOptions] : []),
      {label: 'File', submenu: [
        {label: 'New Window', accelerator: 'CmdOrCtrl+N', click: (_item, window) => this.newWindow(target(window))},
        {label: 'Open ROM…', accelerator: 'CmdOrCtrl+O', click: action('open')},
        ...(process.platform !== 'darwin' ? [settings] : []),
        {role: 'close'},
      ]},
      {role: 'editMenu'},
      {label: 'Emulation', submenu: [
        {label: 'Pause / Resume', accelerator: 'CmdOrCtrl+P', click: action('pause')},
        {label: 'Reset', accelerator: 'CmdOrCtrl+Shift+R', click: action('reset')},
      ]},
      {label: 'View', submenu: [
        {id: 'reload-interface', label: 'Reload Interface', accelerator: 'CmdOrCtrl+R', click: (_item, window) => target(window)?.reloadInterface()},
        {id: 'show-developer-tools', label: 'Show Developer Tools', accelerator: process.platform === 'darwin' ? 'Alt+Command+I' : 'Ctrl+Shift+I', click: (_item, window) => target(window)?.showDeveloperTools()},
        {type: 'separator'},
        {label: 'Customize Workspace', accelerator: 'CmdOrCtrl+Shift+L', click: action('edit-workspace')},
        {label: 'Video Only', click: action('reset-workspace')},
        {type: 'separator'}, {role: 'togglefullscreen'},
      ]},
      // The standard Window menu lists every window; with one process, macOS
      // window cycling (Cmd+`) reaches all of them.
      {role: 'windowMenu'},
    ]));
  }
}
