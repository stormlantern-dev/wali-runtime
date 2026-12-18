// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// PID 1 of the course guest. The initramfs is the root: this init, the course
// files in /opt/wali and, for the Rust course, the vendored crates. There is
// no other userland (no busybox): init sets the machine up itself, then
// starts nu, and starts it again whenever it exits.
//   /dev/vda   a read-only ext4 the page loads lazily, in chunks: the Rust
//              toolchain at /opt/wali/rust (wali_rustdisk), or another
//              disk with nu on it (wali_disk=DIR, e.g. the Nushell course's)
//   "course"   virtio-fs share from the page (its files are kept in
//              localStorage), mounted at /root/course when the page attached it
// nu is /opt/wali/bin/nu when the initramfs has it, else the disk's bin/nu.
// Kernel arguments (set by the page):
//   lot_tty=ROWSxCOLS  console size     (the clock needs nothing: the kernel has the host's time)
//   lot_gw=ADDR        DNS server (eth0's address and route come from ip=)
//   wali_vendor        cargo uses the vendored crates (WALI_VENDOR=1)
//   wali_rustdisk      the toolchain disk is attached: wait for it, mount it at
//                      /opt/wali/rust, and set cargo's environment
//   wali_disk=DIR      a disk is attached: wait for it and mount it at DIR
//   wali_host=NAME     the host name (default: rust)
//   wali_overlay=LOWER:TARGET  (after the disk is mounted) TARGET becomes a
//                      writable overlay over LOWER (on the disk), its changes
//                      in a tmpfs; up to 4 (the Go course's build and gopls caches)
//   wali_env=NAME=VALUE  an environment variable for nu (up to 16)
//   wali_lsp=PATH      a language server for the page's editor: started once,
//                      as PATH serve in ~/course, its stdin and stdout the
//                      second console (/dev/hvc1, raw), stderr discarded
// The rest of the setup (the course's shell, the cargo config) is
// /opt/wali/setup.nu, which nu runs first when it is there.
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
#include <termios.h>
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

// The editor's language server on the second console: bytes both ways,
// so the tty is raw (no echo, no line editing, no CR/LF changes). Non-
// blocking: a Go program on wasip1 polls such a descriptor, but a read that
// blocks would stop all of its goroutines (it has one thread).
static void start_lsp(const char *path) {
  int fd = -1;
  struct timespec t = {0, 100 * 1000 * 1000};
  for (int i = 0; i < 30 && (fd = open("/dev/hvc1", O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC)) < 0; i++) nanosleep(&t, 0);
  if (fd < 0) { say("/dev/hvc1"); return; }
  struct termios tio;
  if (tcgetattr(fd, &tio) == 0) {
    cfmakeraw(&tio);
    if (tcsetattr(fd, TCSANOW, &tio)) say("hvc1 raw");
  }
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, fd, 0);
  posix_spawn_file_actions_adddup2(&fa, fd, 1);
  posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
  posix_spawn_file_actions_addchdir_np(&fa, "/root/course");
  char *argv[] = {(char *)path, "serve", 0};
  pid_t p;
  int e = posix_spawn(&p, path, &fa, 0, argv, environ);
  if (e) { errno = e; say("spawn the language server"); }
  posix_spawn_file_actions_destroy(&fa);
  close(fd);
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
  mkdirs("/etc"); mkdirs("/root/.config/nushell");

  char cmdline[4096] = "";
  int fd = open("/proc/cmdline", O_RDONLY);
  if (fd >= 0) { ssize_t n = read(fd, cmdline, sizeof cmdline - 1); if (n > 0) cmdline[n] = 0; close(fd); }
  long rows = 0, cols = 0;
  int rustdisk = 0;
  char disk[128] = "";
  char host[64] = "rust";
  char lsp[128] = "";
  char overlays[4][160];
  int noverlays = 0;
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
    } else if (!strcmp(w, "wali_rustdisk")) {
      rustdisk = 1;
      snprintf(disk, sizeof disk, "/opt/wali/rust");
    } else if (!strncmp(w, "wali_disk=/", 11)) {
      snprintf(disk, sizeof disk, "%s", w + 10);
    } else if (!strncmp(w, "wali_host=", 10) && w[10]) {
      snprintf(host, sizeof host, "%s", w + 10);
    } else if (!strncmp(w, "wali_overlay=/", 14) && strchr(w + 13, ':') && noverlays < 4) {
      snprintf(overlays[noverlays++], sizeof overlays[0], "%s", w + 13);
    } else if (!strncmp(w, "wali_lsp=/", 10)) {
      snprintf(lsp, sizeof lsp, "%s", w + 9);
    } else if (!strncmp(w, "wali_env=", 9) && strchr(w + 9, '=')) {
      char *eq = strchr(w + 9, '=');
      *eq = 0;
      setenv(w + 9, eq + 1, 1);
      *eq = '=';
    }
  }
  char t[160];
  snprintf(t, sizeof t, "%s\n", host);
  write_file("/proc/sys/kernel/hostname", t);
  write_file("/etc/hostname", t);
  write_file("/etc/group", "root:x:0:\n");
  lo_up();

  if (disk[0]) {
    if (wait_for("/dev/vda", 30) == 0)
      mnt("/dev/vda", disk, "ext4", MS_RDONLY | MS_NOATIME, 0);
    else
      fprintf(stderr, "init: no /dev/vda: nothing mounted at %s\n", disk);
  }
  for (int i = 0; i < noverlays; i++) {
    char *lower = overlays[i], *target = strchr(lower, ':');
    *target++ = 0;
    char base[64], up[96], work[96], opt[512];
    snprintf(base, sizeof base, "/run/overlay/%d", i);
    mnt("tmpfs", base, "tmpfs", 0, "mode=0755");
    snprintf(up, sizeof up, "%s/upper", base);
    snprintf(work, sizeof work, "%s/work", base);
    mkdirs(up);
    mkdirs(work);
    snprintf(opt, sizeof opt, "lowerdir=%s,upperdir=%s,workdir=%s", lower, up, work);
    mnt("overlay", target, "overlay", 0, opt);
  }
  // nu: the initramfs's own, or the disk's.
  struct stat st;
  char nu_path[160], bin[160];
  snprintf(bin, sizeof bin, "%s/bin", disk[0] ? disk : "/opt/wali");
  if (stat("/opt/wali/bin/nu", &st) == 0) snprintf(nu_path, sizeof nu_path, "/opt/wali/bin/nu");
  else snprintf(nu_path, sizeof nu_path, "%s/nu", bin);
  snprintf(t, sizeof t, "root:x:0:0:root:/root:%s\n", nu_path);
  write_file("/etc/passwd", t);

  if (rustdisk) {
    mkdirs("/root/.cargo");
    // Build output stays off ~/course, on the tmpfs.
    setenv("CARGO_TARGET_DIR", "/root/.cache/target", 1);
    setenv("SSL_CERT_FILE", "/opt/wali/etc/ca-certificates.crt", 1);
    setenv("CARGO_HTTP_CAINFO", "/opt/wali/etc/ca-certificates.crt", 1);
  }

  // ~/course: the learner's files, a virtio-fs share kept by the page (in
  // localStorage). Without the share, no empty directory is left behind.
  mkdirs("/root/course");
  if (mount("course", "/root/course", "virtiofs", 0, 0)) {
    // No share attached (the Nushell course): ENODEV, ENOENT or EINVAL.
    if (errno != ENODEV && errno != ENOENT && errno != EINVAL) say("mount ~/course");
    rmdir("/root/course");
  }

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

  setenv("PATH", bin, 1);
  setenv("HOME", "/root", 1);
  // The kernel starts init with TERM=linux; the page's terminal is
  // ghostty-web, which speaks xterm with 24-bit colour.
  setenv("TERM", "xterm-256color", 1);
  setenv("COLORTERM", "truecolor", 1);
  setenv("LANG", "C.UTF-8", 1);
  if (chdir("/root")) say("/root");

  if (lsp[0]) start_lsp(lsp);

  char *nu[] = {"nu", "--execute", "source /opt/wali/setup.nu", 0};
  if (stat("/opt/wali/setup.nu", &st)) nu[1] = 0;
  for (;;) {
    // posix_spawn, not fork: a WALI process has no fork (it is vfork-style
    // clone underneath, as nu itself uses to start programs).
    pid_t p;
    int e = posix_spawn(&p, nu_path, 0, 0, nu, environ);
    if (e) { errno = e; say("spawn nu"); pause(); }
    // PID 1 must not exit: when nu ends, start it again.
    int st;
    while (wait(&st) != p) {}
    fprintf(stderr, "init: nu exited, starting it again\n");
    sleep(1);
  }
}
