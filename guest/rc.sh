#!/bin/busybox sh
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Dirk Louwers
#
# Runs once, as PID 1, on the assembled root (see init.c). Kernel arguments:
#   lot_epoch=SECONDS  set the clock          lot_tty=ROWSxCOLS  console size
#   lot_ip=ADDR        eth0's address (/24)   wali_autorun       open in nu
#   lot_gw=ADDR        gateway and DNS (default 192.168.86.1; ?net=clean: 192.0.2.1)
[ -e /bin/sh ] || /bin/busybox --install -s
export PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root
mkdir -p /proc /sys /dev/pts /dev/shm /tmp /root
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /dev/shm
chmod 1777 /tmp

ip= gw=192.168.86.1 tty= autorun=
read -r cmdline < /proc/cmdline
for w in $cmdline; do
  case $w in
    lot_epoch=*) date -s "@${w#*=}" >/dev/null 2>&1 ;;
    lot_ip=*) ip=${w#*=} ;;
    lot_gw=*) gw=${w#*=} ;;
    lot_tty=*) tty=${w#*=} ;;
    wali_autorun) autorun=1 ;;
  esac
done

hostname rust
ip link set lo up
if [ -n "$ip" ]; then
  # The kernel's ip= argument may already have configured eth0.
  ip addr show dev eth0 | grep -q "inet $ip/" || ip addr add "$ip/24" dev eth0
  ip link set eth0 up
  ip route | grep -q '^default' || ip route add default via "$gw"
  # The LinuxOnTab-side network has a fixed gateway MAC; busybox ip has no
  # "neigh replace", so arp -s sets the static entry. tombl's stack (?net=clean)
  # answers ARP itself.
  [ "$gw" = 192.168.86.1 ] && arp -s "$gw" 52:54:00:01:02:03 -i eth0 2>/dev/null
  echo "nameserver $gw" > /etc/resolv.conf
fi
[ -n "$tty" ] && stty -F /dev/console rows "${tty%x*}" cols "${tty#*x}" 2>/dev/null

cd /root
if [ -n "$autorun" ]; then
  exec setsid cttyhack sh -c '. /opt/wali/rust-env.sh >/dev/null; cd /root; exec nu'
fi
exec setsid cttyhack sh -l
