// Boots the page headless and runs shell lines, printing the console output.
//   node tools/drive.mjs [--url U] [--query Q] [--wait REGEX] [--settle MS] [--timeout S] -- 'line' ...
// Each line is sent, then we wait until the output stops changing for --settle ms
// (or matches --until REGEX). Browser console errors/warnings are printed too.
import { chromium } from "/home/dirk/Documents/projects/tech-course/node_modules/playwright-core/index.mjs";
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const lines = argv.includes("--") ? argv.slice(argv.indexOf("--") + 1) : [];
const base = opt("--url", "http://localhost:8092/");
const query = opt("--query", "?shell=sh&net=0");
const ready = new RegExp(opt("--wait", "[#$] $"));
const settle = +opt("--settle", "3000");
const tmo = +opt("--timeout", "300") * 1000;
const verbose = argv.includes("--verbose");
const b = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
const p = await (await b.newContext()).newPage();
p.on("console", (m) => { const t = m.type(); const s = m.text(); if (verbose || t === "error" || t === "warning" || s.startsWith("[wali]")) console.log(`[console.${t}] ${s.slice(0, 2000)}`); });
p.on("pageerror", (e) => console.log("[pageerror]", e.message));
const strip = (t) => t.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]|\x1b[78=>]/g, "").replace(/\r/g, "");
const raw = async () => strip(await p.evaluate(() => window.__out || ""));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
await p.goto(base + query, { waitUntil: "commit" });
let e = Date.now() + tmo;
while (Date.now() < e && !(ready.test(await raw()) || /\x1b\]133;A/.test(await p.evaluate(() => window.__out || "")))) await sleep(250);
let out = await raw();
console.log(`--- boot ${((Date.now() - t0) / 1000).toFixed(1)} s ---\n${out.slice(-3000)}`);
let seen = out.length;
for (const l of lines) {
  const t = Date.now();
  const line = argv.includes("--nu") && !l.endsWith("\\x03")
    ? `try { ${l} } catch {|e| print $"ERR ($e.msg)" }; print ("X" + "DONE")`
    : l;
  await p.evaluate((s) => window.guestSend(s), line.replace(/\\x03/g, "\x03") + (line.endsWith("\\x03") ? "" : "\r"));
  let last = "", stable = Date.now(); e = Date.now() + tmo;
  const until = opt("--until", argv.includes("--nu") ? "XDONE" : null);
  while (Date.now() < e) {
    await sleep(250);
    const cur = await raw();
    if (until && new RegExp(until).test(cur.slice(seen))) break;
    if (cur !== last) { last = cur; stable = Date.now(); }
    else if (!until && Date.now() - stable > settle) break;
  }
  out = await raw();
  console.log(`--- [${((Date.now() - t) / 1000).toFixed(1)} s] ${l} ---\n${out.slice(seen)}`);
  seen = out.length;
}
await b.close();
