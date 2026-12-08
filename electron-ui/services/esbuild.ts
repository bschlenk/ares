import * as esbuild from 'esbuild';

/** esbuild keeps its service process (~15 MB) resident after the first call.
 * Builds come in bursts (plugin loads at startup, hot reloads, script runs), so
 * stop the service once idle; the next call restarts it automatically. */
let idleMs = 15000, active = 0, idle: ReturnType<typeof setTimeout> | undefined;
async function tracked<T>(run: () => Promise<T>): Promise<T> {
  clearTimeout(idle); idle = undefined; ++active;
  try { return await run(); }
  finally {
    if (--active === 0) {
      idle = setTimeout(() => { idle = undefined; if (active === 0) void esbuild.stop(); }, idleMs);
      idle.unref();
    }
  }
}
export const build = ((options: esbuild.BuildOptions) => tracked(() => esbuild.build(options))) as typeof esbuild.build;
export const transform = ((input: string | Uint8Array, options?: esbuild.TransformOptions) => tracked(() => esbuild.transform(input, options))) as typeof esbuild.transform;
/** Tests shorten the idle period; production keeps the default. */
export function setEsbuildIdleMs(ms: number): void { idleMs = ms; }
