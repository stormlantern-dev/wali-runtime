// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// PID 1 of the course guest, from the initramfs. It puts the root together
// and hands over to /opt/wali/rc.sh:
//   /dev/vda  tombl/distro's rootfs (erofs, read-only), under a tmpfs overlay
//   /payload  this initramfs's course files, bind-mounted at /opt/wali
//   /dev/vdb  the Rust toolchain (ext4, read-only, loaded lazily by the page),
//             at /opt/wali/rust, if the page attached it
// then moves the new root over / and runs rc.sh with the rootfs's busybox.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static void say(const char *what) {
  fprintf(stderr, "init: %s: %s\n", what, strerror(errno));
}

static int wait_for(const char *dev, int tenths) {
  struct stat st;
  struct timespec t = {0, 100 * 1000 * 1000};
  for (int i = 0; i < tenths; i++) {
    if (stat(dev, &st) == 0 && S_ISBLK(st.st_mode)) return 0;
    nanosleep(&t, 0);
  }
  return -1;
}

static void mkdirs(const char *path) {
  char p[256];
  snprintf(p, sizeof p, "%s", path);
  for (char *s = p + 1; *s; s++)
    if (*s == '/') { *s = 0; mkdir(p, 0755); *s = '/'; }
  mkdir(p, 0755);
}

static void rescue(void) {
  char *sh[] = {"sh", 0};
  execv("/bin/busybox", sh);
  execv("/bin/sh", sh);
  say("no shell to fall back to");
  for (;;) pause();
}

int main(void) {
  mkdirs("/dev");
  if (mount("devtmpfs", "/dev", "devtmpfs", 0, 0)) say("mount /dev");

  if (wait_for("/dev/vda", 100)) { fprintf(stderr, "init: no /dev/vda (rootfs)\n"); rescue(); }
  mkdirs("/run/lower"); mkdirs("/run/rw"); mkdirs("/newroot");
  if (mount("/dev/vda", "/run/lower", "erofs", MS_RDONLY, 0)) { say("mount rootfs"); rescue(); }
  if (mount("tmpfs", "/run/rw", "tmpfs", 0, "mode=755")) say("mount tmpfs");
  mkdirs("/run/rw/upper"); mkdirs("/run/rw/work");
  if (mount("overlay", "/newroot", "overlay", 0,
            "lowerdir=/run/lower,upperdir=/run/rw/upper,workdir=/run/rw/work")) {
    say("mount overlay"); rescue();
  }

  mkdirs("/payload/rust"); mkdirs("/newroot/opt/wali");
  if (mount("/payload", "/newroot/opt/wali", 0, MS_BIND, 0)) say("bind /opt/wali");
  if (wait_for("/dev/vdb", 30) == 0 &&
      mount("/dev/vdb", "/newroot/opt/wali/rust", "ext4", MS_RDONLY | MS_NOATIME, 0))
    say("mount toolchain");

  mkdirs("/newroot/dev");
  if (mount("/dev", "/newroot/dev", 0, MS_MOVE, 0)) say("move /dev");
  if (chdir("/newroot") || mount(".", "/", 0, MS_MOVE, 0) || chroot(".") || chdir("/")) {
    say("switch root"); rescue();
  }

  char *rc[] = {"sh", "/opt/wali/rc.sh", 0};
  execv("/bin/busybox", rc);
  say("exec /bin/busybox");
  rescue();
}
