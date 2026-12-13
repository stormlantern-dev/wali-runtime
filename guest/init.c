// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// PID 1 of the course guest. The initramfs is the root: this init, the course
// files in /opt/wali and the vendored crates. There is no other userland (no
// busybox): init sets the machine up itself, then becomes nu.
//   /dev/vda   the Rust toolchain (ext4, read-only, loaded lazily by the page),
//              mounted at /opt/wali/rust
//   "course"   virtio-fs share from the page (its files are kept in
//              localStorage), mounted at /root/course
// Kernel arguments (set by the page):
//   lot_tty=ROWSxCOLS  console size     (the clock needs nothing: the kernel has the host's time)
//   lot_gw=ADDR        DNS server (eth0's address and route come from ip=)
//   wali_vendor        cargo uses the vendored crates (WALI_VENDOR=1)
// The rest of the setup (cargo config, the demo project) is
// /opt/wali/setup.nu, which nu runs first.
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <spawn.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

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

static void write_file(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) { say(path); return; }
  if (write(fd, text, strlen(text)) < 0) say(path);
  close(fd);
}

static void mnt(const char *src, const char *dst, const char *type, unsigned long fl, const char *opt) {
  mkdirs(dst);
  if (mount(src, dst, type, fl, opt)) say(dst);
}

// The loopback interface up (eth0 is configured by the kernel's ip=).
static void lo_up(void) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  if (s < 0) { say("socket"); return; }
  struct ifreq r;
  memset(&r, 0, sizeof r);
  strcpy(r.ifr_name, "lo");
  if (ioctl(s, SIOCGIFFLAGS, &r) == 0) {
    r.ifr_flags |= IFF_UP;
    if (ioctl(s, SIOCSIFFLAGS, &r)) say("lo up");
  } else say("lo flags");
  close(s);
}

int main(void) {
  mnt("devtmpfs", "/dev", "devtmpfs", 0, 0);
  mnt("proc", "/proc", "proc", 0, 0);
  mnt("sysfs", "/sys", "sysfs", 0, 0);
  mnt("devpts", "/dev/pts", "devpts", 0, 0);
  mnt("tmpfs", "/dev/shm", "tmpfs", 0, 0);
  mkdirs("/tmp"); chmod("/tmp", 01777);
  mkdirs("/etc"); mkdirs("/root/.cargo"); mkdirs("/root/.config/nushell");

  char cmdline[4096] = "";
  int fd = open("/proc/cmdline", O_RDONLY);
  if (fd >= 0) { ssize_t n = read(fd, cmdline, sizeof cmdline - 1); if (n > 0) cmdline[n] = 0; close(fd); }
  long rows = 0, cols = 0;
  for (char *w = strtok(cmdline, " \n"); w; w = strtok(0, " \n")) {
    if (!strncmp(w, "lot_gw=", 7)) {
      char t[64];
      snprintf(t, sizeof t, "nameserver %s\n", w + 7);
      write_file("/etc/resolv.conf", t);
    } else if (!strncmp(w, "lot_tty=", 8)) {
      rows = atol(w + 8);
      char *x = strchr(w, 'x');
      if (x) cols = atol(x + 1);
    } else if (!strcmp(w, "wali_vendor")) {
      setenv("WALI_VENDOR", "1", 1);
    }
  }
  write_file("/proc/sys/kernel/hostname", "rust\n");
  write_file("/etc/hostname", "rust\n");
  write_file("/etc/passwd", "root:x:0:0:root:/root:/opt/wali/rust/bin/nu\n");
  write_file("/etc/group", "root:x:0:\n");
  lo_up();

  if (wait_for("/dev/vda", 30) == 0)
    mnt("/dev/vda", "/opt/wali/rust", "ext4", MS_RDONLY | MS_NOATIME, 0);
  else
    fprintf(stderr, "init: no /dev/vda: no toolchain\n");

  // ~/course: the learner's files, a virtio-fs share kept by the page (in
  // localStorage). Build output stays off it, on the tmpfs.
  mkdirs("/root/course");
  if (mount("course", "/root/course", "virtiofs", 0, 0) && errno != ENODEV && errno != ENOENT)
    say("mount ~/course");
  setenv("CARGO_TARGET_DIR", "/root/.cache/target", 1);

  // A session with the console as its controlling terminal, so ^C reaches nu.
  setsid();
  fd = open("/dev/console", O_RDWR);
  if (fd >= 0) {
    if (ioctl(fd, TIOCSCTTY, 0)) say("controlling tty");
    if (rows && cols) {
      struct winsize ws = {.ws_row = rows, .ws_col = cols};
      if (ioctl(fd, TIOCSWINSZ, &ws)) say("console size");
    }
    dup2(fd, 0); dup2(fd, 1); dup2(fd, 2);
    if (fd > 2) close(fd);
  } else say("/dev/console");

  setenv("PATH", "/opt/wali/rust/bin", 1);
  setenv("HOME", "/root", 1);
  setenv("SSL_CERT_FILE", "/opt/wali/etc/ca-certificates.crt", 1);
  setenv("CARGO_HTTP_CAINFO", "/opt/wali/etc/ca-certificates.crt", 1);
  if (chdir("/root")) say("/root");

  char *nu[] = {"nu", "--execute", "source /opt/wali/setup.nu", 0};
  for (;;) {
    // posix_spawn, not fork: a WALI process has no fork (it is vfork-style
    // clone underneath, as nu itself uses to start programs).
    pid_t p;
    int e = posix_spawn(&p, "/opt/wali/rust/bin/nu", 0, 0, nu, environ);
    if (e) { errno = e; say("spawn nu"); pause(); }
    // PID 1 must not exit: when nu ends, start it again.
    int st;
    while (wait(&st) != p) {}
    fprintf(stderr, "init: nu exited, starting it again\n");
    sleep(1);
  }
}
