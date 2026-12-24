import type { WorkspaceBridge } from './workspace/model.js';
import type { PreferencesBridge } from './settings/contracts.js';
import type {PluginBridge} from './plugins/contracts.js';
import type { SessionIdentity, ServiceMethod, ServiceParams, ServiceResult, SessionReply } from './services/contracts.js';

/** Only serializable application data crosses this sandbox bridge. */
export interface VideoFrame {
  geometry?:import('./services/video-geometry.js').VideoGeometry|null;
  frameReference?:import('./services/frame-contracts.js').FrameReference;logicalWidth?:number;logicalHeight?:number;
  width: number; height: number; sequence: number; inputSequence: number;
  nativeMs: number; queueMs: number; aspect: number; pixels: Uint8Array<ArrayBuffer>;
}
export interface FramePacket extends VideoFrame { generation: number; receivedMs: number }
/** `suspended`: main holds video for a window nobody can see (minimized or hidden). */
export type FrameMessage = { reset: true; system: string; identity?:SessionIdentity; reason?:string } | { suspended: boolean; reset?: false } | (FramePacket & { reset?: false; suspended?: undefined });
export interface StartOptions { rom?: string; system?: string; media?: string[]; hd?: boolean; silent?: boolean }
export interface RendererStats {
  system: string; frames: number; receivedFrames: number; maxPending: number; skipped: number;
  width: number; height: number; seconds: number; nativeFPS: number;
  bridgeToSubmitP50Ms: number; bridgeToSubmitP95Ms: number; uploadSubmitP95Ms: number;
  inputToFrameSubmitP95Ms: number; nativeQueueMs: number; glError: number; readback: number[] | null;
}
export type NativeCommand =
  | { type: 'synthetic'; hd?: boolean }
  | { type: 'input'; sequence: number; mask: number; x?: number; y?: number; rx?: number; ry?: number }
  | { type: 'key'; name: string; value: boolean }
  | { type: 'mouse'; x: number; y: number; mask: number }
  | { type: 'fast-forward'; active: boolean }
  | { type: 'clear' }
  | { type: 'report'; report: RendererStats };
export interface AresBridge {
  windowPresentation(): Promise<import('./sessions/presentation.js').WindowPresentation>;
  onWindowPresentation(callback:(snapshot:import('./sessions/presentation.js').WindowPresentation)=>void):()=>void;
  sessionData(request: {operation: 'list' | 'archives' | 'reset' | 'restore'; name?: string; mode?: 'fresh' | 'inherit-personal'; archiveId?: string}): Promise<any>;
  checkpoints(request:{operation:'status'|'list'|'save'|'load'|'rename'|'delete'|'reveal';session?:string;id?:string;name?:string}):Promise<any>;
  onCheckpointsChanged(callback:()=>void):()=>void;
  externalAccess(action?:'allow'|'deny'|'revoke'):Promise<{state:string;implicit:boolean;instance:string;game_title?:string}>;
  onExternalAccess(callback:(state:{state:string;implicit:boolean;instance:string;game_title?:string})=>void):()=>void;
  agentAction(action: 'copy' | 'install' | 'preview'): Promise<string>;
  workspace: WorkspaceBridge;
  onAction(callback: (action: 'settings' | 'open' | 'pause' | 'reset' | 'edit-workspace' | 'reset-workspace') => void): () => void;
  onGamepadButton(callback: (button: 'guide' | 'misc1') => void): () => void;
  plugins: PluginBridge;
  preferences: PreferencesBridge;
  session<M extends ServiceMethod>(method: M, identity?: SessionIdentity, params?: ServiceParams<M>): Promise<SessionReply<ServiceResult<M>>>;
  ready(): void;
  open(options: Pick<StartOptions, 'system'>): Promise<void>;
  systems(): Promise<string[]>;
  settings(): Promise<void>;
  command(data: NativeCommand): void;
  onSessionState(callback: (reply: SessionReply) => void): void;
  onStatus(callback: (text: string) => void): void;
  onNativeDiagnostic(callback: (text: string) => void): void;
}
