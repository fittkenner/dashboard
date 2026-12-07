// Pixel videos made with pixelfx (vendor/pixelfx, MIT, github.com/patch-gg/pixelfx).
// Claude writes one program per video: a JavaScript module whose default export gets the pixelfx core and returns
// the scenes (what to draw at each moment, and which library effects to play where). This file runs it frame by
// frame and writes raw RGBA pixels to stdout, which render.mjs hands to ffmpeg (scaled up without smoothing).
//
//   node run.mjs <program.mjs> --info                 → {"w":360,"h":640,"fps":24,"scenes":6} on stdout
//   node run.mjs <program.mjs> <durations.json>       → w*h*4 bytes per frame on stdout
//
// render.mjs starts it in its own process with no secrets in its environment, and with Node's permission model on
// where available (no files written, no other programs started), because the program is code from Claude.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PFX = path.join(here, "..", "..", "vendor", "pixelfx", "src");
const px = await import(pathToFileURL(path.join(PFX, "core", "index.js")).href);
const [file, arg] = process.argv.slice(2);
const mod = await import(pathToFileURL(path.resolve(file)).href);
const make = mod.default || mod.video;
if (typeof make !== "function") throw new Error("the program has no default export function video(px, lib)");

const SIZES = { 180: [180, 320], 360: [360, 640], 480: [480, 853] };
// Library effects by id ("fire/campfire"); an id that isn't in the library is skipped with a warning
const cache = new Map(), missing = new Set();
async function load(id) {
  if (cache.has(id)) return cache.get(id);
  let m = null;
  if (/^[a-z]+\/[a-z0-9-]+$/.test(id)) { try { m = await import(pathToFileURL(path.join(PFX, "fx", id + ".js")).href); } catch {} }
  if (!m) missing.add(id);
  cache.set(id, m); return m;
}
const lib = { PAL: px.PAL, RAMP: px.RAMP };
const spec = await make(px, lib);
if (!spec || !Array.isArray(spec.scenes) || !spec.scenes.length) throw new Error("the program returned no scenes");
const [W, H] = SIZES[spec.size] || SIZES[360];
const FPS = [12, 15, 24, 30].includes(spec.fps) ? spec.fps : 24;
if (arg === "--info") { process.stdout.write(JSON.stringify({ w: W, h: H, fps: FPS, scenes: spec.scenes.length })); process.exit(0); }

const durs = JSON.parse(readFileSync(arg, "utf8")).map(d => Math.max(0.3, +d || 3));
const starts = durs.map((_, i) => durs.slice(0, i).reduce((a, b) => a + b, 0)), total = durs.reduce((a, b) => a + b, 0);
for (const s of spec.scenes) for (const f of s.fx || []) await load(f.id);
if (missing.size) process.stderr.write(`pixelfx: no effect called ${[...missing].join(", ")} in the library (skipped)\n`);

const frame = px.createFrame(W, H), out = Buffer.alloc(W * H * 4), dt = 1 / FPS;
const bgs = new Map();
const bgOf = b => { const k = String(b); if (!bgs.has(k)) bgs.set(k, typeof b === "string" && /^#[0-9a-f]{3,8}$/i.test(b) ? px.hex(b) : px.backdrop(px.BACKDROPS.includes(b) ? b : "dark", W, H, Math.round(H * 0.8))); return bgs.get(k); };
const live = [];      // effects playing: { inst, layer, until }
let started = new Set(), slowest = 0;
const n = Math.ceil(total * FPS);
for (let f = 0; f < n; f++) {
  const T = f * dt, i = Math.min(durs.length - 1, starts.findLastIndex(s => T >= s - 1e-9)), sc = spec.scenes[Math.min(i, spec.scenes.length - 1)];
  const t = T - starts[i], s = { i, dur: durs[i], k: Math.min(1, t / durs[i]), T, total, w: W, h: H };
  const t0 = performance.now();
  // effects of this scene start at their time; they play to their end (loops stop at the scene's end)
  (sc.fx || []).forEach((e, j) => {
    const key = i + ":" + j, m = cache.get(e.id);
    if (!m || started.has(key) || t < (+e.at || 0)) return;
    started.add(key);
    const inst = px.createFx(m, { x: Math.round(+e.x || W / 2), y: Math.round(+e.y || H / 2), seed: j + 1, ...(e.o || {}) });
    live.push({ inst, layer: e.layer === "back" ? "back" : "front", end: e.until != null ? starts[i] + +e.until : starts[i] + durs[i] });
  });
  px.clearFrame(frame);
  const p = px.painterFor(frame);
  if (typeof sc.draw === "function") sc.draw(p, t, s);
  for (const L of live) { if (L.layer === "back") L.inst.draw(frame, null); }
  if (typeof sc.front === "function") sc.front(px.painterFor(frame), t, s);
  for (const L of live) { if (L.layer !== "back") L.inst.draw(frame, null); }
  if (typeof sc.top === "function") sc.top(px.painterFor(frame), t, s);
  px.composite(frame, out, bgOf(sc.bg ?? spec.bg), spec.light ?? 1);
  for (const L of live) { L.inst.update(dt); if (T + dt >= L.end) L.inst.stop(); }
  for (let k = live.length - 1; k >= 0; k--) if (live[k].inst.done()) live.splice(k, 1);
  slowest = Math.max(slowest, performance.now() - t0);
  if (!process.stdout.write(out)) await new Promise(r => process.stdout.once("drain", r));
}
process.stderr.write(`pixelfx: ${n} frames at ${W}x${H}, ${FPS} fps, slowest frame ${slowest.toFixed(1)} ms\n`);
