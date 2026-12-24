// macOS gamepad helper using Apple's GameController framework directly.
// SDL3's MFI backend on macOS omits buttonHome (hasGuide=0 for Joy-Cons), while
// GameController exposes it passively without disturbing Chromium's Gamepad API.
// Windows and Linux use the SDL3 implementation in gamepad-helper.cpp.

#import <CoreFoundation/CoreFoundation.h>
#import <Foundation/Foundation.h>
#import <GameController/GameController.h>

#include <atomic>
#include <csignal>
#include <cstdio>
#include <thread>

namespace {

std::atomic<bool> g_running{true};
CFRunLoopRef g_mainLoop = nullptr;

void stopLoop() {
  g_running.store(false, std::memory_order_relaxed);
  if (g_mainLoop) CFRunLoopStop(g_mainLoop);
}

void onSignal(int) {
  stopLoop();
}

void emitReady() {
  std::fputs("{\"type\":\"ready\"}\n", stdout);
  std::fflush(stdout);
}

void emitButton(const char* name) {
  std::fprintf(stdout, "{\"type\":\"button\",\"button\":\"%s\"}\n", name);
  std::fflush(stdout);
}

void attachController(GCController* controller) {
  GCControllerButtonInput* home = controller.extendedGamepad.buttonHome;
  if (!home) home = controller.physicalInputProfile.buttons[@"Button Home"];
  if (home) {
    home.pressedChangedHandler = ^(GCControllerButtonInput*, float, BOOL pressed) {
      if (pressed) emitButton("guide");
    };
  }
  GCControllerButtonInput* share = controller.physicalInputProfile.buttons[@"Button Share"];
  if (share && share != home) {
    share.pressedChangedHandler = ^(GCControllerButtonInput*, float, BOOL pressed) {
      if (pressed) emitButton("misc1");
    };
  }
}

}  // namespace

int main() {
  @autoreleasepool {
    g_mainLoop = CFRunLoopGetCurrent();
    std::signal(SIGINT, onSignal);
    std::signal(SIGTERM, onSignal);

    if (@available(macOS 11.3, *)) {
      GCController.shouldMonitorBackgroundEvents = YES;
    }

    // Exit promptly when the parent closes stdin so no orphan helper survives.
    std::thread stdinWatcher([] {
      char buffer[64];
      while (std::fread(buffer, 1, sizeof(buffer), stdin) > 0) {}
      stopLoop();
    });

    NSNotificationCenter* center = [NSNotificationCenter defaultCenter];
    id connectObserver = [center addObserverForName:GCControllerDidConnectNotification
                                             object:nil
                                              queue:[NSOperationQueue mainQueue]
                                         usingBlock:^(NSNotification* note) {
      GCController* controller = note.object;
      if (controller) attachController(controller);
    }];

    for (GCController* controller in [GCController controllers]) {
      attachController(controller);
    }

    emitReady();

    while (g_running.load(std::memory_order_relaxed)) {
      @autoreleasepool {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.25, false);
      }
    }

    [center removeObserver:connectObserver];
    stdinWatcher.detach();
  }
  return 0;
}
