# ares Electron frontend

This frontend runs ares as native C++ in a separate process and displays its raw
video output in a WebGL2 canvas. It does not compile emulation code to WebAssembly.

Fresh agents: read [RESUME.md](RESUME.md) first. Tasks 1–13 are implemented;
the approved [promotion and foundation cleanup](TECHNICAL-DEBT.md) is complete.
Task 14 (overlays and custom workspaces) is next.
Profile settings, firmware/native controls, configurable input and plugin settings
are described in [SETTINGS.md](SETTINGS.md).

Use [EXECUTION-ROADMAP.md](EXECUTION-ROADMAP.md) for the implementation
sequence, bounded tasks and completion gates across the plans below.

The design for memory access, agent-authored plugins, hot reload, game matching,
UI customization and bundled settings is in [PLUGIN-PLAN.md](PLUGIN-PLAN.md).
The ares-64 debugging audit and preservation plan for the existing MCP tools are
in [MCP-PORT-PLAN.md](MCP-PORT-PLAN.md).

The native host **uses the extracted `../desktop-ui/emulator/` registry and loaders**.
Every system included in `ARES_CORES` is available, including each core's frontend
variants (for example, Mega Drive/32X/CD and PC Engine/SuperGrafx/CD). There is no
second per-system loading implementation in the Electron code. Firmware and valid
media are still required for systems whose loaders require them.

## Build and run (verified on macOS arm64)

For a self-contained local app on macOS Apple Silicon, run from the repository root:

```sh
./scripts/build-macos-app.sh
open build_macos/ares.app
```

This builds both the native host and UI, installs missing npm dependencies and
safely replaces the prior packaged output after successful signing. Access is
configured live under **Settings → Agent Integration**; see [MCP setup](mcp/README.md).

For development, from the repository root:

```sh
cmake -S . -B build-electron-make -G 'Unix Makefiles' \
  -UARES_CORES -DARES_BUILD_ELECTRON_UI=ON \
  -DARES_BUILD_OPTIONAL_TARGETS=OFF -DENABLE_CCACHE=OFF -DENABLE_IPO=OFF
cmake --build build-electron-make --target ares-electron-host ares-electron-cpu-fixture -j 8
npm ci --prefix electron-ui
npm start --prefix electron-ui
```

`-UARES_CORES` restores the normal full core list if this build directory previously
contained the initial Game Boy-only spike. Optional cores also appear automatically
if added to `ARES_CORES`. Other generators can be used in a different directory;
set `ARES_HOST` to the resulting native executable when running Electron.

`-DENABLE_IPO=OFF` disables LTO for local iteration and avoids optimizing every
core again at each native link. Switching an existing build requires one full
recompile. Release builds can enable IPO independently.

The app starts with a synthetic video test. Use **Open ROM** to detect the system
automatically. The system selector lists the native registry and can override
detection for ambiguous formats, alternate hardware, arcade sets, or disc images.
Multiple matches produce a system-choice dialog. For companion-media setups,
select the primary ROM first and additional media in the same file picker; their
paths are passed to the existing loader queue.

The host reads `<profile>/settings.bml` by default, including firmware locations,
core options and peripheral configuration. **Use ares settings…** can
select another settings file and persist that selection in the profile. The selected settings apply to the next ROM and are
read only: the native host does not rewrite the selected configuration. Firmware
failures are reported in the status bar. No firmware is downloaded by this frontend.

```sh
ARES_ROM='/absolute/path/to/game.z64' npm start --prefix electron-ui
ARES_SETTINGS='/absolute/path/to/settings.bml' npm start --prefix electron-ui
ARES_SYSTEM='PlayStation' ARES_ROM='/absolute/path/to/disc.cue' npm start --prefix electron-ui
```

## Profiles and independent development launches

Run `npm start` from either the repository root or `electron-ui/`. Use
`npm run dev` at the repository root for automatic renderer rebuilds and reloads.
The launcher prefers `build_macos/workbench/bin/ares-electron-host`, respects
`ARES_NATIVE_BUILD_DIR` and `ARES_HOST`, and falls back to `build-electron-make`.
Each launch builds into a fresh ignored `artifacts/runs/launch-*`
snapshot and copies the native host and media databases there. Bundled plugin
sources are linked to the checkout so plugin edits reload automatically.
Snapshot copying and UI watching share automatic source-tree discovery, excluding
dependencies, generated output, tests, native sources and separately watched bundled
plugins. New source folders need no launcher configuration; watch mode discovers
folders created while it is running.
Watch mode publishes successful renderer builds into its own snapshot; failed
builds leave the previous UI running. HTML/CSS changes also reload automatically.
The TypeScript compiler supplies the main/preload dependency graph. Edits anywhere
in that graph—including shared services and artwork code—stage a full build and
automatically restart Electron only on success. The current ROM is reopened, with
normal save persistence; emulator execution state is restarted. UI-only changes
retain the running native session. Plugin edits hot-reload their active generation,
including symlinked sources, and reopen any previously open plugin modal.
C++ edits still need a native rebuild; the latest native binary is copied on the
next application restart. Changes to the dev supervisor itself require relaunching
the dev command once to load the new supervisor.
The running instance keeps its snapshot until shutdown. Subsequent JS/test/package
builds and native host relinks cannot replace its executable or loaded UI files.
Normal shutdown removes the snapshot; a killed launcher may leave a disposable
snapshot behind. Dependencies in `node_modules` are shared; quit development apps
before reinstalling dependencies. Explicit local plugin directories remain watched
for authoring; bundled plugins are watched directly from the checkout.

Development launches use the `development` profile by default; copied apps use
`default`. On macOS, named profiles live under
`~/Library/Application Support/Ares Workbench/profiles/<name>/`:

| Directory | Contents |
| --- | --- |
| `saves/` | MIA system-specific game saves |
| `systems/` | Writable native system data (beside the selected save root) |
| `plugins/` | Enabled plugins, plugin storage and rebuildable plugin artifacts |
| `artwork/` | Cached box-art PNGs and per-system ROM identity metadata |
| `browser/` | Browser preferences/local storage and rebuildable Chromium cache |
| `logs/` | Application logs |

Presentation preferences live in `<profile>/preferences.json`, independently of
Electron browser storage. Provision the file before launching, or change controls
in the UI; changes persist immediately. See [SETTINGS.md](SETTINGS.md) for the file
format and descriptor lifecycle.

Back up the profile to preserve saves and preferences. Profiles start fresh;
there is no migration of earlier development data. Original ROMs and saves
alongside them remain untouched. Quit normally to flush loaded system saves.

Choose a named profile with `ARES_PROFILE` (letters/digits/underscore/hyphen), or
an exact root with `ARES_PROFILE_DIR`. Explicit Electron `--user-data-dir` and
embedded `app.setPath('userData', ...)` are also respected; `ARES_PROFILE_DIR`
takes precedence. Use disjoint roots for independently running profiles. Each
canonical profile root (including any symlinked alias) is served by one app
process, which owns every personal and named window of that profile. A later
launch for the same root hands its window request to that process and exits with
status 0, printing `ares_launch_forwarded_to_primary`; the running app opens the
window, or focuses the one already showing that named session. Because all of a
profile's windows share one process, macOS cycles them with Cmd+` and lists them
in the Window menu. OS ownership releases after a crash. `ARES_SAVE_DIR`, if supplied to Electron, must resolve to
a subtree of its profile; sharing save directories across profiles is rejected,
including symlink escapes. Raw host test tools still accept independent save paths.

```sh
ARES_PROFILE=play npm start
ARES_PROFILE=experiment npm start
ARES_PROFILE_DIR=/tmp/ares-disposable-profile npm start
```

Tests use disposable profiles, saves and endpoints. `npm run test:profiles` checks
same-profile refusal, concurrent independent profiles and crash recovery;
`npm run test:launch` rebuilds the checkout while a snapshot app retains its live
MCP session. Native build directories remain selectable through `ARES_HOST` and
`ARES_CPU_FIXTURE`; a development launch copies the selected host before starting.

## Controls and customization

Click the canvas to give it keyboard focus; the canvas itself never shows a focus
outline. Fit scales to fill one viewport dimension while preserving aspect ratio;
Integer chooses the largest whole-number scale that fits. Hardware overscan borders
are cropped by default using the core's viewport; **Show hardware overscan borders**
restores them on the next ROM load. Game-authored borders remain part of the image.
Playback controls and the cursor hide after two seconds of mouse inactivity over
the viewport, and reappear on movement. Keyboard-focused playback controls remain
visible. Reset while paused presents the first reset frame and remains paused.
Only configured keyboard controls
suppress browser defaults. Standalone modifier bindings remain usable, while
Command/Ctrl/Alt chords pass through as shortcuts and release held keyboard game
input. Shift can still be held with other game controls. Ordinary unbound keys
continue to reach emulated computer keyboards without suppressing browser defaults.
Standard browser gamepads feed ares's
virtual controller; the existing per-system adapter determines the actual buttons.
Keyboard controls use arrows for D-pad, Z/X/C/V for face buttons, Q/E for shoulders,
Shift/Enter for Select/Start, Space for a trigger, WASD for the left analog stick,
and IJKL for the right analog stick. Number keys feed keypad inputs.

For N64, Z is B, X is A, IJKL are C-buttons, Space is Z, and WASD is the analog stick.
The screen shows the relevant control guide. Keyboard events and relative mouse
motion/buttons also reach the existing keyboard/mouse mappings. Losing focus
releases input. This spike currently exposes player one's virtual controller.

Themes, integer/best-fit scaling, and panel placement are persisted in
local storage. The panel can be resized. Rendering is independent of controls and
UI layout. The UI-stall button deliberately blocks JavaScript for 250 ms to test
backpressure while native audio/emulation continue.

## Architecture and boundaries

- `services/` defines the shared TypeScript session contract, native client and
  Electron main router. [Protocol and module details](services/README.md).
- `native/session-service.hpp` queues versioned control requests and dispatches
  status/pause/resume/reset on the emulation thread, including while paused.
- `native/memory-service.hpp` provides bounded debugger-region access through the
  same dispatcher. The bundled memory explorer uses the shared browser/Node
  `MemoryClient`; offsets are region-relative and byte order is explicit in helpers.
- `host.cpp` supplies an `ares::Platform` adapter, native SDL audio, virtual HID
  input, and the emulator loop. System loading, firmware, peripherals, and saves
  are delegated to the existing `Emulator` implementations.
- `../desktop-ui/` owns loader, imported BML configuration and virtual-input
  mappings at their upstream paths. Electron compiles these headless sources;
  it does not build the desktop GUI or include/link Hiro.
  [Runtime layout](../desktop-ui/README.md) and
  [retirement inventory and deferred features](DESKTOP-RETIREMENT.md).
- Media databases resolve only through the selected runtime's resource root.
  Electron passes `--resource-dir` to the host; `ARES_RESOURCE_DIR` can select a
  different resource root. Development snapshots copy that root's `Database/`.
  There is no compiled source-tree lookup or automatic desktop-settings import.
  Firmware paths remain explicit BML inputs; writable system data stays beside
  the profile's saves even when imported BML contains another `Paths/Home`.
- Video is copied from the core's callback before its pixel pointer expires.
  Source pitch is respected and ARGB words are explicitly converted to RGBA bytes.
  Aspect ratio is carried separately; rotation is already applied by ares.
- A dedicated native writer has one outstanding frame credit. The producer keeps
  one replaceable latest frame. Renderer acknowledgement after WebGL submission
  releases the next credit. Stalls discard obsolete presentation frames rather
  than growing an unbounded FIFO or stopping audio.
- The host reserves a duplicate of its original stdout for the binary frame
  stream, then redirects ordinary stdout to stderr. This also isolates core
  diagnostics such as GBA EEPROM detection printed during gameplay. Commands use
  stdin. Electron parses fragmented pipe data and forwards frames through a
  dedicated MessagePort. This is an intentionally **copied** baseline, not zero-copy.
- The renderer is sandboxed with context isolation and no Node integration.
  A narrow preload API exposes dialogs, controls, and the frame port.

### AEF2 protocol

Each frame has a 48-byte little-endian header followed by tightly packed RGBA8:

| Offset | Type | Meaning |
| --- | --- | --- |
| 0 | 4 bytes | `AEF2` |
| 4 | uint32 | Payload byte length |
| 8, 12 | uint32 | Pixel width, height |
| 16 | uint32 | Produced frame sequence |
| 20 | uint32 | Last input sequence observed by a core input callback |
| 24 | float64 | Capture time in milliseconds since host start |
| 32 | float64 | Native capture-to-writer queue time in milliseconds |
| 40 | float64 | Intended display aspect ratio |

Input/presentation commands remain newline-delimited on stdin: `ack`,
`input sequence mask x y rx ry`, `key name 0|1`, `mouse dx dy mask`,
`fastforward 0|1`, `clear`, `quit`. Fast-forward is momentary and bypasses normal
frame/audio pacing; `clear` also releases it.
Status/pause/resume/reset use the versioned [session protocol](services/README.md),
with replies on a separate fd 3. EOF requests clean shutdown. Electron closes stdin
on shutdown and kills an unresponsive host after a timeout. Renderer reload keeps
the native host and session; frame-port acknowledgements from an old renderer are
ignored. `ARES_PROFILE_DIR` selects an isolated profile for automated Electron runs.

## Validation

Run `npm run accept` from `electron-ui/` for the repeatable generated-fixture lane,
including native builds, strict TS, Electron/MCP/plugins, startup recovery,
profile/rebuild isolation and copied-package checks. CI uses the same command.
[Prerequisites, logs, coverage and explicit remaining gates](ACCEPTANCE.md) describe
what a pass establishes. Optional private-media/manual checks remain separate.
For a faulty enabled plugin, see [startup recovery](plugins/README.md#startup-recovery).


The full default macOS arm64 build exposes **39 registry entries**; upstream
consolidated Neo Geo MVS into the Arcade loader. Existing explicit MVS launch
selections resolve to Arcade. All emulator cores remain included.
Verified on 2026-10-17: generated GB and NES programs ran at
59.7 and 60.1 fps; synthetic 640×480 and 1080p transport ran at approximately
60 fps. Kirby 64 reached its file-selection screen with working keyboard input
and native SDL audio enabled. The 41-second N64 UI check averaged 57.1 native fps
including shader startup and a pause, with 8.73 ms bridge p95 and no WebGL errors.
Dev-browser checks passed for pause/resume, themes, scaling, scanlines, panel
placement, and an intentional UI stall. These checks validate the shared path;
they do not establish game compatibility for the other 37 system variants.

GBA follow-up: Minish Cap reached its title screen in Electron at approximately
60 fps with native audio enabled. Its optional 12-second native regression passed
at 59.7 fps, including the EEPROM diagnostic that previously interrupted playback.

```sh
npm test --prefix electron-ui
npm run smoke --prefix electron-ui
npm run test:electron --prefix electron-ui
npm run test:mcp --prefix electron-ui
```

Tasks 1–5 results and remaining checks are recorded in [EXECUTION-LOG.md](EXECUTION-LOG.md).
Memory transfers are limited to 1024 bytes. The synthetic source exposes
deterministic fixture memory for inspector experiments. Raw N64 `DCache` is unavailable
and its mapped `RDRAM` region is read-only. Explicit N64 VA/cache services are
separate; region access does not imply those semantics.

The [68-tool parity ledger](MCP-PARITY-LEDGER.md) records the audited reference
schemas/defaults and dependencies. 68 bounded MCP tools are exposed by
the opt-in stdio adapter; [setup and bundled runtime](mcp/README.md). `npm test` requires
the built native host and CPU fixture, and includes sequential isolated session checks.
`test:electron` uses a disposable profile and verifies stalled-renderer controls,
reload/session identity, frame credit, native pause-button behavior, and inspector
read/write/restore against the same paused bytes as a Node client. It writes an
ignored screenshot to `artifacts/memory-inspector.png`.

Parser tests cover fragmented/coalesced frames and malformed lengths/aspect ratios.
Native smoke tests cover synthetic 640×480 and 1080p frames (with padded source
rows), original generated Game Boy and NES programs, input delivery, pause/resume,
withheld acknowledgements, and clean process shutdown. No commercial ROMs are
included. Set `ARES_TEST_AUDIO=1` to enable native audio for the Game Boy fixture.
Set `ARES_GBA_ROM=/absolute/path/to/game.gba` to additionally run a 12-second GBA
regression past BIOS startup with your configured firmware. Minish Cap exercises
EEPROM diagnostics that previously corrupted the video stream.

Electron can also produce a renderer timing report and WebGL readback:

```sh
ARES_AUTOTEST=1 ARES_REPORT=/tmp/ares-renderer.json npm start --prefix electron-ui
ARES_AUTOTEST=1 ARES_HD=1 ARES_REPORT=/tmp/ares-renderer-hd.json npm start --prefix electron-ui
```

`ARES_TEST_SECONDS` changes the default 12-second duration; `ARES_SILENT=1`
disables native audio and uses the core's refresh-rate hint for pacing.

With several windows open, only one plays audio: the most recently focused Ares
window. Switching to another app keeps it playing; focusing another Ares window
moves audio there, and closing it hands audio to the previously focused window.
Silent windows keep running at full speed, paced on the refresh-rate hint like
`ARES_SILENT=1`. (Several emulators each pacing on their own audio device fell to
8–34 fps and crackled; one audible window keeps every window at 60 fps.)

A minimized window, or every window while the app is hidden (Cmd+H), receives no
video: main withholds its frame credit, so the native host keeps emulating but
sends nothing to relay, upload or draw. A window screenshot still waits for a fresh
frame. Covered windows and other Spaces keep streaming; Electron reports no
occlusion while `backgroundThrottling` is off. Four Super Famicom windows with
three minimized used 31% of a core outside the emulators instead of 74%.

For interactive browser-driven checks:

```sh
npm start --prefix electron-ui -- --remote-debugging-port=9237 --remote-debugging-address=127.0.0.1
dev-browser --connect http://127.0.0.1:9237 run electron-ui/ui-smoke.js
```

`ui-smoke.js` exercises pause/resume, presentation options, input, and a renderer
stall; it saves a screenshot and report through dev-browser.

### What the measurements mean

“Bridge” is measured from Electron main receiving a complete frame to the renderer
submitting its WebGL draw. It excludes native-to-main pipe time, GPU completion,
compositor presentation, and physical display scanout. “Upload” measures CPU-side
texture upload/draw submission. Input echo measures a control update reaching a
core input callback and a subsequent submitted frame; it is **not** proof that the
game visually responded in that frame. Startup samples are excluded from input
echo statistics. Pauses affect the cumulative FPS average.

The spike establishes the transport and integration approach. It is not yet a
release package or a claim that every ROM/peripheral combination was tested.
Remaining evaluation includes a long soak, comparison against the desktop frontend
for end-to-end latency, audio underrun instrumentation, cross-platform packaging,
and unusual multi-screen/peripheral configurations. Runtime disc swapping and the
full desktop menu/debugger feature set are outside this spike. Original loader
support and missing-firmware diagnostics remain available for all compiled systems.

### Controlled VI execution

Task 4 adds `run_frames(n, max_seconds=60)`, `run_until_frame(k,
max_seconds=60)`, `step()`, `operation_status(operation_id)` and
`cancel_operation(operation_id=null)` to MCP. These support N64 and the explicitly
labelled synthetic fixture; other systems return `unavailable`. A VI coordinate
counts active scanout boundaries (interlaced fields count separately), not canvas
frames or inactive-display liveness yields. From a partial frame, one frame means
the next boundary. Zero frames completes immediately without advancing; absolute
targets in the past reject. Each new native process has a new session; reset
increments its epoch and resets the coordinate to zero.

The shared service methods are `execution.runFrames({count, timeoutMs})`,
`execution.runUntilFrame({frame, timeoutMs})`,
`execution.status({operationId})` and `execution.cancel({operationId})`.
Starts return a running operation or an immediate final result. Poll with the
original session/epoch. Completed snapshots are immutable and the latest 16 are
retained. Deadlines are 1–600000 ms; relative runs cap at 1000000 frames.
MCP polls internally while accepting concurrent status/cancel requests.

Each authenticated local connection owns its operations by connection generation.
A competing start, resume, write or cancel returns `busy`; reads and polling stay
available. Disconnect stops that connection's operation, and reconnect never
replays it. UI pause may interrupt any owner and UI reset revokes the old epoch.
Renderer reload leaves external ownership intact. Completion leaves ordinary play
paused. Controlled runs drain/discard audio and bypass normal frame pacing;
ordinary play keeps its configured executor and pacing. The native CPU loop has
a bounded iteration slice, not an instruction-stepping promise. GDB attachment
prevents starting controlled execution. Register snapshots, break/watch stops,
input leases/neutralization, captures and state-loading hooks remain later tasks;
requests for unimplemented MCP snapshot/capture options fail explicitly.


### TypeScript and module layout (task 4.5)

`npm run build` cleans and compiles only the Electron side. It does not invoke
CMake or relink the native emulator. Tests and packaging build these outputs;
`npm start` builds an independent runtime snapshot instead; `build:services` remains an alias for compatibility.

| Source | Output / runtime |
| --- | --- |
| `main.ts`, `protocol.ts`, `services/`, `mcp/server.ts` | Native Node ESM in `dist/` |
| `renderer.ts`, `plugins/runtime.ts`, `plugins/scope.ts` | Browser ESM in `dist/browser/` |
| `preload.ts` | Single `dist/preload.js` for Electron’s sandboxed preload |
| `bridge.ts`, `renderer-globals.d.ts` | Shared IPC, frame data and window types |

The package declares `type: module` and starts `dist/main.js`. The main process
resolves assets relative to its compiled location in both checkout and copied
bundle. The preload is authored as a TypeScript module and bundled to plain JavaScript
with a restricted Electron `require` call for the sandbox. Build, development and packaging helpers are `.js` ES modules;
Electron integration entry points use `.js`, inheriting the package’s `type: module`. Development uses Node 24 LTS, pinned by the repository `mise.toml` and
`electron-ui/.node-version`, with synchronous `require(ESM)` support; the distributed app supplies Node 24.

### N64 CPU debugging

The shared services expose N64 instruction steps, register inspection,
breakpoints, data watchpoints and immutable stop snapshots. MCP provides
`cpu_registers`, `step_instructions`, `run_until_hit`, `break_add/remove/list`,
`watch_add/remove/list` and `last_stop`. Branch delay slots count separately;
breakpoints stop before fetch and watchpoints after the accessing instruction.
Instrumentation temporarily selects the interpreter and preserves the configured
recompiler setting. UI state is observed by main even when no new video arrives.

`read_memory_va` and `write_memory_va` accept lossless 64-bit address strings and
strict physical/KSEG0/KSEG1 ranges within installed RDRAM. Transfers are limited
to 1024 bytes. CPU view uses resident D-cache, with no allocation on misses;
KSEG1 bypasses it. Writes report cache hazards, invalidate JIT and preserve resident
I-cache. They reject before RDRAM initialization completes. Raw debugger regions
remain a separate API. FPR inspection currently returns raw bits; stack unwinding
remains pending. Delayed write verification is implemented (see below).

Build both native targets from the recipe above before `npm test`. The
`ares-electron-cpu-fixture` target executes original hand-assembled MIPS in an
isolated core; it uses no game, user state or saves. `ARES_CPU_FIXTURE` can select
a fixture executable from another build directory.


### Task 6 input ownership (partial)

N64 controller tools provide four independent port owners and pending/latched
states. Holds take effect at the next VI or controlled-operation start. Optional
frame and wall-time leases release them; wall leases also expire while paused.
Disconnect revokes only that connection's holds. `resume(keep_overrides=true)`
preserves N64 holds; default external resume releases its own holds, while UI
resume releases all holds.

New keyboard presses, gamepad button presses/stick movement and mouse button
presses request human takeover on the native thread. Takeover finishes an active
operation with `host_input`, releases overrides and resumes ordinary play. Ports
without overrides receive neutral input during controlled operations by default.
The automated tests exercise real controller nodes and emulated keyboard events;
physical keyboard/gamepad acceptance remains pending. Controller taps and profiling are implemented; milestone 2 still awaits physical-device acceptance.


PC/call trace tools now run through the same owned coordinator. PC histograms are
sorted by frame and PC; linked calls capture the target and optional arguments
before execution. Filters and future VI intervals are supported. Captures report
truncation, overflow, observed/counted instructions and their actual storage cap
(262144 PC records or 65536 calls). Histogram buffers are released on completion.
`trace_page` reads the most recent capture by operation ID. MCP responses contain
at most 1024 entries, with an explicit next offset; optional atomic JSON file exports are implemented in the first task 7 slice.


`overlay_log` exposes a bounded PI cartridge-to-RDRAM transfer history (4096
records, up to 64 ranges each). Services-enabled apps record from boot; otherwise
the first query enables recording and marks missing history. Confirmed writes are
clipped to installed RAM; unknown chip mapping reports attempted ranges and null
bytes_written. The log reports overwrites and range truncation. Code candidates
are hints, not proof of overlays. Ordinary apps leave recording disabled unless
requested. MCP pages return at most 128 records with a continuation ID.

### Task 6 CPU cost profiling and controller taps

`profiler_control`, `profiler_clear` and `cpu_profiler_top` share emulation-thread
state. Profiling is off by default and retains JIT execution. Capture is owned by
the connection: disconnect disables it while retaining results; epoch reset
revokes it and clears data. Top results use the reference call/return and synthetic
exception accounting, with explicit master-clock units (187.5 MHz). Frame means
last observed VI-origin swap, not every VI tick. Open calls commit on return,
swap or disable. Function maps, call stacks and parked thread stacks are bounded;
continuous totals freeze at 1000 swaps, with explicit drop/freeze metadata.
Symbol loading, name-based wait classification and UI timeline/cache rings are
pending. Function names therefore use addresses (or synthetic exception labels).

`controller_tap` uses one owned native operation for 1..100000 VI boundaries,
with the same deadline/cancel/stop coordinator. It holds one button from operation
start; all finish paths release it. `keep_override` keeps a neutral port except
when ownership is revoked by disconnect, reset, shutdown or human takeover.
The tapped port cannot be overwritten/released during the operation. Its result
freezes `held_frames`, release status and resulting ownership.

### Task 7 artifact publishing (in progress)

Trace `path`/`overwrite` now export version-1 JSON with the complete retained
capture, summary, session/epoch, named call arguments and raw f12 data. Electron
main owns artifact I/O. The MCP adapter requests it through the authenticated
shared service and never opens destination files. Files publish from exclusive
private temporary siblings: no-overwrite uses an atomic hard link, explicit
overwrite uses rename. Failed or cancelled work preserves existing output.

Exports stream four bounded native pages per batch, cap output at 64 MiB and
25 seconds, and report byte count/SHA-256. Two jobs may run globally, one per
connection; disconnect, host replacement and stale epochs abort work. Relative
paths resolve against the app process working directory. `file_error` reports
export failure after capture; completed emulation is retained. Native screenshots are implemented below; audio taps and recording remain task 7 work.
The MCP registry now exposes 68 tools.

### Native screenshots (task 7, partial)

`screenshot` supports N64 `source=framebuffer` (default), reading VI-selected
RDRAM as RGBA5551/RGBA8888 before VI filtering, and `source=presented`, using
native post-screen output across cores (post-VI on N64). Presented capture is
independent of canvas credits and renderer lifetime. A disabled-by-default frame
submission observer tags each queued refresh on the emulation thread. A delayed
pre-reset worker refresh retains its old epoch and is discarded. Reset clears
captured frames; a paused capture with no fresh frame returns no_frame. Services-
enabled Electron sessions record presented output from startup; raw hosts may
use --debug-capture or enable future capture with the first video.begin query.

Native immutable snapshots use bounded 16 KiB pages and connection-owned pins.
Main fetches four pages per batch; crop/nearest-neighbor scale and PNG encoding
run in a worker. Up to 4194304 source/output pixels, scale 0.125..8 and an 8 MiB
PNG are allowed. Two native pins and two inline PNGs have 30-second leases;
capture jobs have a 25-second deadline checked between work. Files use the
shared atomic publisher; inline requests return actual MCP image content plus
metadata. File and inline output can be requested together. With neither inline
nor path, a unique PNG is saved under the host temporary directory. Generic core
frame coordinates are explicitly unavailable; N64 and synthetic VI kinds are
reported separately. Bounded presented-frame AVI recording is implemented. Physical keyboard/gamepad acceptance is still not run.

Audio tools (`audio_capture`, `audio_status`, `audio_save`) use a connection-owned
48000 Hz stereo tap before host muting, bounded to four seconds. The capture
freezes at its cap; reset and disconnect revoke it. WAV exports run in main,
atomically replace existing destinations (matching the reference audio API), and
consume capture only after successful publication. Partial and empty exports
work; failed exports retain samples for retry. See [MCP audio details](mcp/README.md#audio-capture).

Task 8 now includes N64 `state_save` and offline `state_info`, `state_list` and
`state_peek`. Native state files and metadata use bounded atomic publishing;
offline inspection never loads/restores the active machine. Header support is
reported separately from configuration compatibility. See the
[MCP state contract](mcp/README.md#native-states-task-8). Safe loading now passes the default-configuration cross-binary gate; multiwrite/delayed verification are implemented; bounded batch experiments pass the disposable baseline-load/write/active-VI-run/crop sweep.

Task 8 `batch` sequences state_load/write/run/screenshot/read under a native
reservation that survives file-I/O gaps. It follows epochs only for its own
successful loads, excludes competing mutations and reports actual run stops,
attempted/successful steps and retained effects. UI/parent pause, active-child
cancellation, human takeover, deadline and disconnect interrupt subsequent work.
Bounds: 32 steps, 1M frames, 16 KiB memory, 8 file screenshots, 20 seconds and
48 KiB results. These are explicit reductions from reference limits; no rollback,
nesting or parallel steps. See [batch details](mcp/README.md#bounded-batch-experiments).

Task 9's first slice adds `cpu_set_registers`, `disassemble`, `rsp_registers`,
`rdp_state` and `peripheral_registers`. Register sets validate completely before
mutation and require an operation-free pause. PC edits canonicalize 32-bit KSEG
addresses, reset delay-slot/pipeline and stale stop state, and drop JIT translations.
Non-PC edits preserve immutable stops. Read-only snapshots copy direct fields
without invoking MMIO side effects. Disassembly observes CPU D-cache or physical
RDRAM (1–128 instructions); it does not claim I-cache fetch coherence. RSP debugger control now uses an owned cooperative instruction gate; exact RDP interval and task capture are implemented; bounded F3DEX2/viewer streams are implemented, with RSPQ/config/custom descriptor and semantic decoding support. See
[task 9 machine services](mcp/README.md#machine-services-task-9-in-progress).


Task 9 also exposes `rsp_debug`, `rsp_break`, `rsp_step`, `rsp_run` and `rsp_stop`.
Enabling freezes at a safe point; grants execute actual RSP instructions with
single issue while CPU/devices advance through the normal scheduler. It preserves
hardware HALT and configured JIT flags. Debug DMA drains both bounded queue slots.
Step/run return operation handles with RSP-specific counts; each has a five-second
deadline. The owner has a renewable 30-second lease; disconnect, UI pause/resume,
reset or human takeover releases the gate. See the parity ledger for limits.


`rdp_capture` now captures exactly the next VI interval from an observed boundary.
It copies full 64-bit words before RDP backend dispatch and task memory at the
RSP HALT-clear write. Optional atomic JSON output includes all retained words,
batches and task descriptors; inline output returns at most 1024 words. Storage
caps are 65536 words, 512 batches and 64 tasks, with explicit drops/truncation.
An early stop returns `complete:false`. Legacy `next_frame=false` now reads the immutable origin-swap viewer buffer. See [exact capture](mcp/README.md#exact-rdp-interval-capture).


Task 9 also adds `stack`, `render_probe`, `dump_rdram` and `dump_range`.
Stack output is bounded heuristic prologue analysis with explicit confidence and
stop reason. Render probes compare VI/origin/DPC coordinates per connection;
legacy presented-frame/VPS counters remain null. Dumps copy immutable guest-order
bytes at one native safe point and stream them to the atomic main-process writer,
with SHA-256 and capture coordinates. They preserve pause state and never execute
guest code. Full dumps cover installed RAM up to 8 MiB; ranges cap at 1 MiB.
See [inspection and dumps](mcp/README.md#inspection-and-memory-dumps).


`call_function` and `call_recover` now provide experimental bounded CPU calls with
a private before-fetch return gate. Successful calls restore the documented CPU
caller context and return v0/v1; interruptions preserve the actual stop until
explicit recovery/discard. Memory, device, other COP0 and time effects remain.
See [bounded calls](mcp/README.md#experimental-bounded-calls) for preconditions,
limits and recovery ownership. Bounded RSPQ/F3DEX2/custom display-list viewer capture, ELF/DWARF/config discovery and semantic decoding are implemented.


All 68 MCP tool names have successful actual stdio runtime evidence. Generated
FastMCP comparison verifies all names, parameter signatures, defaults and
nullability. RSPQ/F3DEX2/custom descriptor dispatch hooks preserve immutable
command words and semantic metadata; software/Vulkan RDP hooks cover exact and
origin-swap viewer captures. Compact/verbose CPU groups, immutable completion
registers and request-scoped cancellation are verified. See
[MCP-PARITY-LEDGER.md](MCP-PARITY-LEDGER.md) and the final task 9 execution-log entry
for bounds, intentional adapter result/validation differences and acceptance.
Separate task 6 physical-input/audible manual checks remain recorded.

### Local plugin loader

Task 10 adds the sidebar **Plugins** manager, explicitly enabled local directories,
namespaced panels/commands and a configurable [workspace](WORKSPACE.md). Bundled generic memory and
Kirby powers examples use the shared SDK. Fresh profiles enable the bundled tools;
existing enable/disable preferences are preserved. Plain JS needs no build; a TS/TSX
template is included. See [plugin authoring and lifecycle](plugins/README.md).
Plugins are trusted renderer code. Main pins SDK capabilities to a revocable
generation/session/epoch; game profiles match normalized content hashes.

Task 11 adds watched immutable JS/TS/TSX builds, per-plugin Reload, compatible UI
state handoff and rollback to the previous working artifact. Mutations stay blocked
during activation/restoration; patches run through explicit commands.
`npm run test:reload` exercises failure recovery, repeated effect cleanup and real
MCP ownership across replacement. The copied app includes the compiler.

### Task 12: bundled tools and Kirby powers

The memory inspector now lives in the generic `ares.examples.memory` plugin.
N64's `ares.tools.debugger` shows the same frozen stop/register snapshot as MCP.
`ares.examples.kirby` provides the verified US revision's 36 power choices with
existing HUD icons and cache-aware, readback-verified batches. Selecting a power
preserves run/pause/input state; the documented route does not update hat/body
palette. All original save/ROM data stays outside committed artifacts.

The [agent CLI](plugins/README.md#bundled-tools-and-agent-commands) scaffolds, builds,
enables, opens, invokes and hot-reloads tools through the private local endpoint,
without UI scraping. Copied apps include an `ares-plugin` launcher and templates.
The preserved MCP tool count remains 68.

The default workspace is video only. **Cmd+,** opens Settings; **Cmd+Shift+L**
reveals region controls for splitting and choosing panels. Settings → Workspace
configures overlays, draggable popup panels and their hotkeys. See [Workspace](WORKSPACE.md).

### Automatic MCP startup and recording timelines

The default MCP configuration now attaches to the running app without a session
name and launches Ares when it is closed. MCP access defaults to enabled; explicit
instance targeting remains available for scripts. A launched app outlives the
adapter. `load_rom` and `close_rom` manage the game and invalidate old handles.
`batch` additionally supports complete `input` states and named
`memory_record_start` / `memory_record_stop` steps, so a baseline load and recorded
input timeline can execute in one call. See [the MCP guide](mcp/README.md) for the
configuration and timeline example.

## Full local tests with no skips

The normal Node suite has one optional private-media test: verified Kirby game
identity across renamed and byte-swapped ROM copies, including denial for another
game identity. It skips only when `ARES_PLUGIN_TEST_ROM` is absent. The fixture-only
`accept` lane explicitly excludes private media and enforces zero skips separately.

To rebuild the native host/fixtures and TypeScript, select **all** Node tests and
fail on any skip, supply your own verified US-revision-0 Kirby ROM:

```sh
cd electron-ui
npm run test:all -- --rom '/path/to/Kirby 64 - The Crystal Shards.z64'
```

`ARES_PLUGIN_TEST_ROM` can supply the same path instead. Missing media fails this
lane before tests run. `ARES_NATIVE_BUILD` selects an already configured CMake
build directory; the default is `../build-electron-make`. Tests work on disposable
ROM copies and verify that the original bytes remain unchanged. No private ROM is
included in the repository.

Actual graphics-microcode matrix-consumption acceptance also needs your saved
state:

```sh
ARES_PLUGIN_TEST_ROM='/path/to/Kirby.z64' \
ARES_PLUGIN_TEST_STATE='/path/to/Kirby.bs1' npm run test:matrix
```

This checks interpreter and JIT capture, late IMEM microcode loads, frozen consumed
bytes after source rewrites, reset invalidation and cycle accounting. It reports
bounded-capture truncation explicitly and checks verified F3DEX2 FIFO 2.04H
state references under both executors. The generated, ROM-free matrix fixture
also runs in `test:all`: actual microcode executes nested lists, segmented
addresses, stack/load/multiply/pop and viewport changes, with fixed-point
rounding, cached-vertex and rendered-pixel assertions. `matrix_capture` exposes
these immutable native states; unsupported microcode remains unavailable.

With agent services enabled, an independent Node watchdog receives main-process
heartbeats every 250 ms. `app_health` uses the live main response when available
and a private bounded snapshot when main IPC cannot answer. After two seconds
without heartbeat progress it reports `watchdog.main: unresponsive`; this does
not identify the cause or imply a modal dialog. A stale watchdog reports main
state unknown, and IPC parent disconnection is recorded separately. Cached
native observations are explicitly cached. Monotonic clocks determine age.
One worker observes the shared main process for every window with services;
per window it retains only the latest snapshot (64 KiB), one pending heartbeat and
a two-file, 64-KiB-per-file `logs/watchdog.jsonl` transition journal. A window's
normal service shutdown removes its sidecar, and the worker exits with the last
window; abrupt parent death leaves a diagnostic snapshot for each window. Fresh CLI/MCP clients can read it without a main-process handshake.

### Rebuilds and installed MCP helpers

`./scripts/build-macos-app.sh` rebuilds the TypeScript/MCP files and packages the
new `dist` inside `build_macos/ares.app`. Installed CLI/MCP helpers delegate to that
bundle; rebuilding at the same path does not require reinstalling them. Reinstall
helpers after moving the app or changing which app copy they target. Restart Ares
and the client's MCP connection after rebuilding: already running processes retain
loaded code. `build_info(app: true)` compares their frozen build provenance.

### Save states

The video toolbar has adjacent **Save State** and **Load State** controls. Every
Save creates a new checkpoint. Load opens a screenshot grid without pausing;
double-click a screenshot (or press Enter on it) to resume that position. States
can be named, revealed in Finder/the platform file manager, or moved to Trash.
Naming an autosave permanently keeps it; clearing the name does not undo that.

An orderly ROM switch or app/window closure creates an autosave after ten seconds
of accumulated unpaused play, or immediately after successfully loading a state.
The newest ten autosaves are retained separately from unlimited permanent saves.
A failed exit save offers Retry, Stay in game, or Leave without saving. The latest
autosave is offered for ten seconds when a game opens; ignoring it leaves normal
play running. There are no periodic saves, pre-load backups, or force-quit recovery.

Settings → General → Save States controls the storage folder and date labels.
The default is the owned profile's `states` directory. Changing folders does not
move or delete files; switching back restores that collection. ROM paths/names do
not determine identity. See [SAVE-STATES-PLAN.md](SAVE-STATES-PLAN.md#technical-audit-and-implementation-decisions-october-28-2026)
for the system audit, content/media identity and publication schema. Saturn and
ZX Spectrum currently report save states unavailable because their core payloads
are incomplete.

## Managed states and session recovery

See [managed-library tools and reset/restore recipes](sessions/RECOVERY.md). Named states
include explicit Personal/Session origin and read-only inherited references.
Whole-session reset/restore requires a closed target; previous data is retained.

### Personal external access

Personal CLI/MCP gameplay access requires window-wide Allow/Deny approval.
`ares call emu_status --wait-access` waits locally before issuing the command;
`access_request`, `access_status`, `access_wait` and `access_cancel` expose the
same flow explicitly. Revoke in the playback controls invalidates every client
and lease, cancels external work and pauses at an acknowledged native barrier.
Grants survive renderer reload but never app restart. Named sessions remain
implicitly authorized even if their initial copy of personal settings disabled
integration. External renderer plugin mutations/delegation remain restricted to
named sessions so they cannot acquire the human plugin's ownership in a personal
window. See [service access semantics](services/README.md) and
[CLI/MCP examples](mcp/README.md#personal-approval-and-cancellation).


Session identity is shown in both the native window title and the custom header.
Named sessions keep a `Session: <name>` indicator whenever playback controls are
revealed, including empty views; it has no dismiss or Revoke action. Authorized
personal windows show that external clients can access real settings and saves,
with keyboard-reachable **Revoke** in the same toolbar. Pointer inactivity hides
these with the controls; keyboard focus reveals them. Reloading the interface
reconstructs identity and access from main-process state.

Game captures exclude this app chrome. Presented UI captures hold a common scope
for the entire capture, including panel rectangles and nested captures; game and
plugin overlays remain. Native screenshots, recordings and checkpoint previews
use native pixels. A renderer reload during UI capture fails that capture without
publishing it. All windows of a profile share one process, so the application
name is always `ares`; window titles (and the Window menu) identify each session
and game. Packaged Dock behavior has not been measured. See
[acceptance evidence](ACCEPTANCE.md) for verification and remaining limits.
