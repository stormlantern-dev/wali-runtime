// Exercises the bridge from inside the guest: threads, mmap/mremap-sized
// allocations up to about 1 GiB (the guest memory limit), file I/O into high buffers,
// from a thread, a pipe between two children.
//   rustc -O stress.rs && ./stress.wasm
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::thread;

fn main() {
    eprintln!("stress start");
    let hs: Vec<_> = (0..4)
        .map(|t| {
            thread::spawn(move || {
                let mut keep: Vec<Vec<u32>> = Vec::new();
                for r in 0..300u32 {
                    let n = 1usize << (8 + (r % 13));
                    let mut v: Vec<u32> = Vec::new();
                    while v.len() < n { v.push(r ^ v.len() as u32); }
                    for (i, x) in v.iter().enumerate() { assert_eq!(*x, r ^ i as u32, "thread {t}"); }
                    keep.push(v);
                    if keep.len() > 6 { keep.remove(0); }
                }
                keep.len()
            })
        })
        .collect();
    eprintln!("spawned");
    let joined: usize = hs.into_iter().map(|h| h.join().unwrap()).sum();
    println!("threads ok {joined}");

    let mut big = Vec::new();
    for i in 0..12u8 { let mut b = vec![i; 64 << 20]; b[12345] = i ^ 0x5a; big.push(b); }
    let last = big.last().unwrap();
    println!("high {:p} {}", last.as_ptr(), last[12345] == (11 ^ 0x5a));
    let mut buf = Vec::with_capacity(1 << 20);
    std::fs::File::open("/proc/self/status").unwrap().read_to_end(&mut buf).unwrap();
    println!("read into {:p}: {} bytes", buf.as_ptr(), buf.len());
    std::fs::write("/tmp/high.txt", &last[..4096]).unwrap();
    println!("meta {}", std::fs::metadata("/tmp/high.txt").unwrap().len());
    drop(big);

    let o = thread::spawn(|| Command::new("rustc").arg("-V").output().unwrap()).join().unwrap();
    print!("from thread: {}", String::from_utf8_lossy(&o.stdout));

    let mut a = Command::new("rustc").arg("--print").arg("target-list").stdout(Stdio::piped()).spawn().unwrap();
    let mut b = Command::new("wc").arg("-l").stdin(a.stdout.take().unwrap()).stdout(Stdio::piped()).spawn().unwrap();
    let mut s = String::new();
    b.stdout.take().unwrap().read_to_string(&mut s).unwrap();
    a.wait().unwrap();
    b.wait().unwrap();
    println!("pipe lines {}", s.trim());
    std::io::stdout().flush().unwrap();
    println!("stress done");
}
