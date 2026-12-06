#pragma once

// Kernel-lock and filesystem probe modes shared by ares-electron-host and the
// small ares-lock-helper. Node has no flock(), so the app launches one of these
// per held lock. The helper links nothing else: holding a lock must not pay for
// the emulator's static data (each host-based holder cost ~51 MB).

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#ifndef _WIN32
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#endif
#ifdef __APPLE__
#include <sys/attr.h>
#include <sys/mount.h>
#endif

namespace ares_lock {

/// Runs a lock/probe mode when argv selects one and returns its exit status;
/// returns -1 when argv is not a lock/probe invocation.
inline auto run(int argc, char** argv) -> int {
  if(argc != 3) return -1;
  const char* mode = argv[1];
#ifdef __APPLE__
  if(!std::strcmp(mode, "--storage-case-sensitive")) {
    struct statfs volume;
    struct attrlist attributes{}; attributes.bitmapcount = ATTR_BIT_MAP_COUNT;
    attributes.volattr = ATTR_VOL_CAPABILITIES;
    struct { uint32_t length; vol_capabilities_attr_t caps; } result{};
    if(statfs(argv[2], &volume) || getattrlist(volume.f_mntonname, &attributes, &result, sizeof(result), 0) ||
      !(result.caps.valid[VOL_CAPABILITIES_FORMAT] & VOL_CAP_FMT_CASE_SENSITIVE)) return 2;
    std::fputs((result.caps.capabilities[VOL_CAPABILITIES_FORMAT] & VOL_CAP_FMT_CASE_SENSITIVE) ? "1\n" : "0\n", stdout);
    std::fflush(stdout);
    return 0;
  }
#endif
#ifndef _WIN32
  // Kernel-owned claim lock: survives stale connection records, releases on death.
  // Keep the inode in place; unlinking advisory locks permits split ownership.
  const bool service = !std::strcmp(mode, "--service-lock");
  const bool inherited = !std::strcmp(mode, "--storage-lock-fd") || !std::strcmp(mode, "--storage-shared-fd");
  if(!service && !inherited && std::strcmp(mode, "--storage-lock")) return -1;
  const bool shared = !std::strcmp(mode, "--storage-shared-fd");
  int fd = inherited ? std::atoi(argv[2]) : open(argv[2], O_CREAT | O_RDWR | O_NOFOLLOW, 0600);
  struct stat st;
  if(fd < 0 || fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 077) || flock(fd, (shared ? LOCK_SH : LOCK_EX) | LOCK_NB)) {
    if(!service) { std::fputs("busy\n", stdout); std::fflush(stdout); }
    if(fd >= 0) close(fd);
    return 3;
  }
  std::fputs("locked\n", stdout); std::fflush(stdout);
  // Hold until the owner closes our stdin (or dies).
  char byte;
  while(read(STDIN_FILENO, &byte, 1) > 0) {}
  close(fd);
  if(!service) { std::fputs("released\n", stdout); std::fflush(stdout); }
  return 0;
#else
  return -1;
#endif
}

}
