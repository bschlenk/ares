// Cross-platform SDL3 helper that watches controller Guide/Home and Share/Capture
// (Misc1) buttons in passive mode and writes newline-delimited JSON events to
// stdout. Runs outside the emulator host so Home works with no game loaded and
// across host restarts, and stays off HIDAPI by default so it never alters
// controller reporting modes or interferes with Chromium's Gamepad API.

#include <SDL3/SDL.h>

#include <atomic>
#include <csignal>
#include <cstdio>
#include <thread>
#include <unordered_map>

#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#endif

namespace {

std::atomic<bool> g_running{true};

void pushQuit() {
  SDL_Event event{};
  event.type = SDL_EVENT_QUIT;
  SDL_PushEvent(&event);
}

void onSignal(int) {
  g_running.store(false, std::memory_order_relaxed);
  pushQuit();
}

void emitReady() {
  std::fputs("{\"type\":\"ready\"}\n", stdout);
  std::fflush(stdout);
}

void emitButton(const char* name) {
  std::fprintf(stdout, "{\"type\":\"button\",\"button\":\"%s\"}\n", name);
  std::fflush(stdout);
}

}  // namespace

int main() {
  std::signal(SIGINT, onSignal);
  std::signal(SIGTERM, onSignal);

  // Stay passive: receive events without a window, never switch controllers into
  // enhanced report modes, and use OS-native drivers rather than HIDAPI so we
  // do not disturb Chromium's Gamepad API. SDL_SetHint (normal priority) still
  // lets environment variables override these for diagnostics.
  SDL_SetHint(SDL_HINT_JOYSTICK_ALLOW_BACKGROUND_EVENTS, "1");
  SDL_SetHint(SDL_HINT_JOYSTICK_ENHANCED_REPORTS, "0");
  SDL_SetHint(SDL_HINT_JOYSTICK_HIDAPI, "0");

  if (!SDL_Init(SDL_INIT_GAMEPAD)) {
    std::fprintf(stderr, "ares-gamepad-helper: SDL_Init failed: %s\n", SDL_GetError());
    return 1;
  }

  // Exit promptly when the parent closes stdin so no orphan helper survives.
  std::thread stdinWatcher([] {
    char buffer[64];
    while (std::fread(buffer, 1, sizeof(buffer), stdin) > 0) {}
    g_running.store(false, std::memory_order_relaxed);
    pushQuit();
  });

  std::unordered_map<SDL_JoystickID, SDL_Gamepad*> pads;
  auto openPad = [&](SDL_JoystickID id) {
    if (pads.count(id)) return;
    if (SDL_Gamepad* pad = SDL_OpenGamepad(id)) pads.emplace(id, pad);
  };
  auto closePad = [&](SDL_JoystickID id) {
    if (auto it = pads.find(id); it != pads.end()) {
      SDL_CloseGamepad(it->second);
      pads.erase(it);
    }
  };

  int count = 0;
  if (SDL_JoystickID* ids = SDL_GetGamepads(&count)) {
    for (int i = 0; i < count; ++i) openPad(ids[i]);
    SDL_free(ids);
  }

  emitReady();

  while (g_running.load(std::memory_order_relaxed)) {
#ifdef __APPLE__
    // Without SDL_INIT_VIDEO, pump the main CFRunLoop briefly so Apple's
    // GameController framework delivers connect/disconnect and button callbacks.
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.005, true);
#endif
    SDL_Event event;
    if (!SDL_WaitEventTimeout(&event, 50)) continue;
    do {
      switch (event.type) {
        case SDL_EVENT_QUIT:
          g_running.store(false, std::memory_order_relaxed);
          break;
        case SDL_EVENT_GAMEPAD_ADDED:
          openPad(event.gdevice.which);
          break;
        case SDL_EVENT_GAMEPAD_REMOVED:
          closePad(event.gdevice.which);
          break;
        case SDL_EVENT_GAMEPAD_BUTTON_DOWN:
          if (event.gbutton.button == SDL_GAMEPAD_BUTTON_GUIDE) emitButton("guide");
          else if (event.gbutton.button == SDL_GAMEPAD_BUTTON_MISC1) emitButton("misc1");
          break;
        default:
          break;
      }
    } while (g_running.load(std::memory_order_relaxed) && SDL_PollEvent(&event));
  }

  for (auto& [id, pad] : pads) SDL_CloseGamepad(pad);
  pads.clear();
  SDL_Quit();

  // stdinWatcher may still be blocked in fread() if we exited via signal.
  stdinWatcher.detach();
  return 0;
}
