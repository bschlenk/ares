// Minimal holder for the app's kernel locks; see lock-modes.hpp.
#include "lock-modes.hpp"

int main(int argc, char** argv) {
  int status = ares_lock::run(argc, argv);
  if(status >= 0) return status;
  std::fputs("usage: ares-lock-helper (--storage-lock-fd FD | --storage-shared-fd FD | --storage-lock FILE | --service-lock FILE | --storage-case-sensitive PATH)\n", stderr);
  return 64;
}
