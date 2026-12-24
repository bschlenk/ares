import fs from 'node:fs';
import path from 'node:path';
import {spawn, type ChildProcessByStdio} from 'node:child_process';
import type {Readable, Writable} from 'node:stream';

export type NativeGamepadButton = 'guide' | 'misc1';

export interface GamepadHelperOptions {
  /** Absolute path to the `ares-gamepad-helper` executable. */
  executable: string;
  onButton(button: NativeGamepadButton): void;
  onError?(error: unknown): void;
  maxRestarts?: number;
}

const HELPER_NAME = process.platform === 'win32' ? 'ares-gamepad-helper.exe' : 'ares-gamepad-helper';

/** Return the gamepad helper built beside `hostPath`, when present. */
export function gamepadHelperFor(hostPath: string): string | undefined {
  const candidate = path.join(path.dirname(hostPath), HELPER_NAME);
  return fs.existsSync(candidate) ? candidate : undefined;
}

/** Runs the out-of-process SDL3 gamepad helper and forwards Guide/Home and
 * Misc1/Capture button presses until stopped. Closing stdin exits the helper. */
export class GamepadHelper {
  private child?: ChildProcessByStdio<Writable, Readable, Readable>;
  private buffer = '';
  private stopped = false;
  private restarts = 0;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private readonly maxRestarts: number;

  constructor(private readonly options: GamepadHelperOptions) {
    this.maxRestarts = options.maxRestarts ?? 5;
  }

  start(): void {
    if (this.stopped || this.child) return;
    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = spawn(this.options.executable, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.options.onError?.(error);
      return;
    }
    this.child = child;
    this.buffer = '';
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.handleOutput(chunk));
    child.stderr.setEncoding('utf8');
    let stderr = '';
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 2048) stderr += chunk;
    });
    child.on('error', error => {
      if (this.child === child) this.child = undefined;
      this.options.onError?.(error);
      this.scheduleRestart();
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined;
      if (this.stopped) return;
      if (code !== 0 && stderr.trim()) {
        this.options.onError?.(new Error(stderr.trim()));
      } else if (code !== 0 || signal) {
        this.options.onError?.(new Error(`gamepad_helper_exited:${code ?? signal}`));
      }
      this.scheduleRestart();
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      const kill = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
      }, 250);
      kill.unref();
      child.once('exit', () => clearTimeout(kill));
    }
  }

  private handleOutput(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: {type?: unknown; button?: unknown};
      try { message = JSON.parse(line) as {type?: unknown; button?: unknown}; }
      catch { continue; }
      if (message.type === 'ready') {
        this.restarts = 0;
      } else if (message.type === 'button' && (message.button === 'guide' || message.button === 'misc1')) {
        this.options.onButton(message.button);
      }
    }
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restarts >= this.maxRestarts) return;
    const delay = Math.min(5000, 250 * 2 ** this.restarts++);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.start();
    }, delay);
    this.restartTimer.unref();
  }
}
