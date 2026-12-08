import type {IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents} from 'electron';

type Invoke = (event: IpcMainInvokeEvent, ...args: any[]) => unknown;
type Listener = (event: IpcMainEvent, ...args: any[]) => void;

/** One window's IPC handlers. Registration mirrors ipcMain, but a handler only
 * ever receives messages from the webContents its window bound. */
export class WindowChannels {
  readonly invokes = new Map<string, Invoke>();
  readonly listeners = new Map<string, Listener>();
  constructor(private readonly dispatcher: IpcDispatcher) {}
  handle(channel: string, handler: Invoke): void {
    if (this.invokes.has(channel)) throw new Error(`duplicate_ipc_handler: ${channel}`);
    this.invokes.set(channel, handler);
    this.dispatcher.route(channel, 'invoke');
  }
  on(channel: string, listener: Listener): void {
    if (this.listeners.has(channel)) throw new Error(`duplicate_ipc_listener: ${channel}`);
    this.listeners.set(channel, listener);
    this.dispatcher.route(channel, 'event');
  }
}

/** Electron allows one ipcMain handler per channel per process. Every window of
 * the process shares that registration; the sender selects the window. Messages
 * from unbound senders are rejected exactly as a mismatched sender was before. */
export class IpcDispatcher {
  private readonly owners = new Map<WebContents, WindowChannels>();
  private readonly routed = new Set<string>();
  constructor(private readonly ipc: Pick<IpcMain, 'handle' | 'on'>) {}
  channels(): WindowChannels { return new WindowChannels(this); }
  bind(contents: WebContents, channels: WindowChannels): void {
    if (this.owners.has(contents)) throw new Error('webcontents_already_bound');
    this.owners.set(contents, channels);
  }
  unbind(contents: WebContents): void { this.owners.delete(contents); }
  route(channel: string, kind: 'invoke' | 'event'): void {
    const key = `${kind}:${channel}`;
    if (this.routed.has(key)) return;
    this.routed.add(key);
    if (kind === 'invoke') this.ipc.handle(channel, (event, ...args) => {
      const handler = this.owners.get(event.sender)?.invokes.get(channel);
      if (!handler) throw new Error('invalid_sender');
      return handler(event, ...args);
    });
    else this.ipc.on(channel, (event, ...args) => { this.owners.get(event.sender)?.listeners.get(channel)?.(event, ...args); });
  }
}
