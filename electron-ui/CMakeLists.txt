# Holds one kernel lock per process for the app (Node has no flock). It links
# nothing from ares, so an idle holder costs a few MB instead of the host's ~51 MB.
add_executable(ares-lock-helper native/lock-helper.cpp)
set_target_properties(ares-lock-helper PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")

# Cross-platform helper that watches controller Guide/Home and Share/Capture
# buttons without depending on Chromium's Gamepad API or the emulator host.
# macOS uses Apple's GameController framework directly because SDL3's MFI
# backend omits buttonHome on macOS; Windows and Linux use SDL3.
if(APPLE)
  add_executable(ares-gamepad-helper native/gamepad-helper-macos.mm)
  target_compile_options(ares-gamepad-helper PRIVATE -fobjc-arc)
  target_link_libraries(ares-gamepad-helper PRIVATE "-framework Foundation" "-framework GameController")
else()
  find_package(SDL REQUIRED)
  add_executable(ares-gamepad-helper native/gamepad-helper.cpp)
  target_link_libraries(ares-gamepad-helper PRIVATE SDL::SDL)
endif()
set_target_properties(ares-gamepad-helper PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")

# Frontend-native loaders and mapping/configuration support, without a GUI toolkit.
add_executable(ares-electron-host host.cpp
  native/runtime/runtime.cpp
  ../desktop-ui/input/input.cpp
  ../desktop-ui/emulator/emulator.cpp
  ../desktop-ui/settings/settings.cpp)
target_include_directories(ares-electron-host PRIVATE ${CMAKE_SOURCE_DIR})
target_link_libraries(ares-electron-host PRIVATE ares::ares ares::mia ares::ruby ares::nall)
if(ARES_ENABLE_CHD)
  target_link_libraries(ares-electron-host PRIVATE chdr-static)
endif()
set_target_properties(ares-electron-host PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
# Every host build also provides the helpers the app expects beside it.
add_dependencies(ares-electron-host ares-lock-helper ares-gamepad-helper)
if(APPLE)
  # nall's shared startup object also contains its optional main wrapper. This
  # host supplies a plain main; discard the unused wrapper even without LTO.
  target_link_options(ares-electron-host PRIVATE "LINKER:-dead_strip")
  # The native host is an unbundled executable, with explicit runtime libraries.
  # The repository's macOS defaults disable CMake RPATH generation globally.
  get_filename_component(sdl_framework_directory "${SDL_LIBRARY}" DIRECTORY)
  target_link_options(ares-electron-host PRIVATE "LINKER:-rpath,${sdl_framework_directory}")
endif()
add_custom_command(TARGET ares-electron-host POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E copy_directory "${CMAKE_SOURCE_DIR}/mia/Database" "$<TARGET_FILE_DIR:ares-electron-host>/Database"
  COMMENT "Copying media databases for the native host")
if(APPLE)
  # For an unbundled command-line executable, nall's CFBundle-based
  # Path::program() resolves to the parent of its bin directory.
  add_custom_command(TARGET ares-electron-host POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${CMAKE_SOURCE_DIR}/mia/Database" "$<TARGET_FILE_DIR:ares-electron-host>/../Database")
endif()

# Explicit target: a real N64 CPU fixture, without desktop adapters or a ROM.
add_executable(ares-electron-cpu-fixture EXCLUDE_FROM_ALL tests/cpu-debug-fixture.cpp)
target_include_directories(ares-electron-cpu-fixture PRIVATE ${CMAKE_SOURCE_DIR})
target_link_libraries(ares-electron-cpu-fixture PRIVATE ares::ares ares::nall)
set_target_properties(ares-electron-cpu-fixture PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
if(APPLE)
  target_link_options(ares-electron-cpu-fixture PRIVATE "LINKER:-dead_strip")
endif()

# Pinned embedded engine; never link the QuickJS filesystem/process standard library.
add_library(ares-quickjs STATIC
  ../thirdparty/quickjs/quickjs.c ../thirdparty/quickjs/dtoa.c
  ../thirdparty/quickjs/libregexp.c ../thirdparty/quickjs/libunicode.c
  ../thirdparty/quickjs/cutils.c)
target_compile_definitions(ares-quickjs PRIVATE _GNU_SOURCE CONFIG_VERSION="2026-06-04")
target_include_directories(ares-quickjs PUBLIC ../thirdparty/quickjs)
set_target_properties(ares-quickjs PROPERTIES C_STANDARD 11 C_EXTENSIONS ON)
target_link_libraries(ares-electron-host PRIVATE ares-quickjs)

# Generated SP dispatch/IMEM DMA/RDP consumption provenance fixture.
add_executable(ares-electron-task-fixture EXCLUDE_FROM_ALL tests/task-provenance-fixture.cpp)
target_include_directories(ares-electron-task-fixture PRIVATE ${CMAKE_SOURCE_DIR})
target_link_libraries(ares-electron-task-fixture PRIVATE ares::ares ares::nall)
set_target_properties(ares-electron-task-fixture PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
if(APPLE)
  target_link_options(ares-electron-task-fixture PRIVATE "LINKER:-dead_strip")
endif()

add_executable(ares-electron-matrix-fixture EXCLUDE_FROM_ALL tests/matrix-stack-fixture.cpp)
target_include_directories(ares-electron-matrix-fixture PRIVATE ${CMAKE_SOURCE_DIR})
target_link_libraries(ares-electron-matrix-fixture PRIVATE ares::ares ares::nall)
set_target_properties(ares-electron-matrix-fixture PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
if(APPLE)
  target_link_options(ares-electron-matrix-fixture PRIVATE "LINKER:-dead_strip" "LINKER:-rpath,${sdl_framework_directory}")
endif()
