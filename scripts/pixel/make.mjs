// Makes the picture of a Pixel video with the pixelfx skill (vendor/pixelfx). Claude wrote a program that draws every
// frame with pixelfx (see run.mjs); it runs in its own Node process with an empty environment (no secrets) and with
// Node's permission model on: it may only read pixelfx and its own folder, so no writing files and no starting programs.
// The frames go straight to ffmpeg and are blown up without smoothing, so every pixel stays a sharp square.
import { spawn } from "node:child_process";
import { writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN = path.join(HERE, "run.mjs"), PFX = path.join(HERE, "..", "..", "vendor", "pixelfx");

export function sandboxArgs(dir, flags = process.allowedNodeEnvironmentFlags) {
  const flag = flags.has("--permission") ? "--permission" : flags.has("--experimental-permission") ? "--experimental-permission" : null;
  if (!flag) throw new Error("this Node.js has no permission model: update Node.js (20 or newer) to make Pixel videos");
  // Node 20-22 want "dir/*", newer ones take the folder itself: give both
  return [flag, ...[HERE, PFX, dir].map(d => realpathSync(d)).flatMap(d => [`--allow-fs-read=${d}`, `--allow-fs-read=${path.join(d, "*")}`])];
}
// The useful lines of a crash: the error and where in Claude's program it happened
export function errorOf(text) {
  const lines = String(text).split("\n").map(l => l.trim()).filter(Boolean);
  const hit = lines.filter(l => /Error|error:|program\.mjs:\d+/.test(l) && !/^at (node:|.*run\.mjs)/.test(l)).slice(0, 3);
  return (hit.length ? hit : lines.slice(-2)).join(" · ").slice(0, 300);
}
const run = (dir, args) => spawn(process.execPath, [...sandboxArgs(dir), RUN, ...args],
  { cwd: dir, env: { PATH: process.env.PATH || "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });

export async function pixelInfo(dir, prog) {
  return new Promise((resolve, reject) => {
    const p = run(dir, [prog, "--info"]);
    let out = "", err = "";
    p.stdout.on("data", d => out += d); p.stderr.on("data", d => err = (err + d).slice(-4000));
    const kill = setTimeout(() => p.kill("SIGKILL"), 60e3);
    p.on("error", e => { clearTimeout(kill); reject(e); });
    p.on("close", code => {
      clearTimeout(kill);
      let info = null; try { info = code === 0 ? JSON.parse(out) : null; } catch {}
      info ? resolve(info) : reject(new Error(`Claude's pixelfx program didn't start: ${errorOf(err) || "it stopped (" + code + ")"}`));
    });
  });
}

// program: the JavaScript Claude wrote · durations: seconds of each scene · dir: an empty work folder
// native: keep the program's own size and frame rate, lossless (FFV1 in RGB): fast, and the final pass enlarges it once
// to the size it needs (720p for a draft, 1440p for the final) instead of encoding 1440p twice
export async function makePixelVideo({ program, durations, dir, width = 1440, height = 2560, fps = 30, crf = 14, native = false, progress = () => {}, timeout = 30 * 60e3 }) {
  const prog = path.join(dir, "program.mjs"), durs = path.join(dir, "durations.json"), video = path.join(dir, native ? "visual.mkv" : "visual.mp4");
  writeFileSync(prog, String(program || ""));
  writeFileSync(durs, JSON.stringify(durations));
  const info = await pixelInfo(dir, prog);
  const total = Math.ceil(durations.reduce((a, d) => a + Math.max(0.3, +d || 3), 0) * info.fps), frameBytes = info.w * info.h * 4;
  let warnings = "";
  await new Promise((resolve, reject) => {
    const p = run(dir, [prog, durs]);
    const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${info.w}x${info.h}`, "-r", String(info.fps), "-i", "-",
      ...(native ? ["-c:v", "ffv1", "-pix_fmt", "bgr0"] : ["-vf", `scale=${width}:${height}:flags=neighbor,fps=${fps},format=yuv420p`, "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf)]), video],
      { stdio: ["pipe", "ignore", "pipe"] });
    p.stdout.pipe(ff.stdin);
    ff.stdin.on("error", () => {});
    let err = "", fferr = "", bytes = 0;
    p.stderr.on("data", d => err = (err + d).slice(-4000)); ff.stderr.on("data", d => fferr = (fferr + d).slice(-2000));
    p.stdout.on("data", d => bytes += d.length);
    const t0 = Date.now();
    const tick = setInterval(() => {
      const n = Math.floor(bytes / frameBytes), spent = (Date.now() - t0) / 1000;
      progress(n, total, n > 10 ? (total - n) * spent / n : null);
    }, 10e3);
    const kill = setTimeout(() => { p.kill("SIGKILL"); ff.kill("SIGKILL"); }, timeout);
    let left = 2, failed = null;
    const end = e => { if (e && !failed) failed = e; if (--left) return; clearInterval(tick); clearTimeout(kill); failed ? reject(failed) : resolve(); };
    p.on("error", e => end(e));
    ff.on("error", e => end(new Error(`ffmpeg didn't start (${e.message})`)));
    p.on("close", code => {
      warnings = err.split("\n").filter(l => /no effect called/.test(l)).join(" ");
      end(code ? new Error(`Claude's pixelfx program stopped at frame ${Math.floor(bytes / frameBytes)}: ${errorOf(err)}`) : null);
    });
    ff.on("close", code => end(code ? new Error(`ffmpeg stopped (${code}): ${fferr.trim().slice(-300)}`) : null));
  });
  if (warnings) console.log(`  ${warnings.slice(0, 300)}`);
  return video;
}

// A dry run of the whole program (no video): the helper checks Claude's program this way before handing it in,
// so a crash goes back to Claude with the error instead of failing the render later. Returns null when it's fine.
export const programOf = text => {
  const b = [...String(text || "").matchAll(/```(?:js|javascript|mjs)\s*\n([\s\S]*?)```/g)].reverse().find(m => /export\s+default/.test(m[1]));
  return b ? b[1].trim() : null;
};
export async function testPixelProgram({ program, scenes, seconds = 3, dir, timeout = 5 * 60e3 }) {
  const prog = path.join(dir, "program.mjs"), durs = path.join(dir, "durations.json");
  writeFileSync(prog, String(program || ""));
  let info;
  try { info = await pixelInfo(dir, prog); } catch (e) { return e.message; }
  if (scenes && info.scenes !== scenes) return `the program has ${info.scenes} scenes but the script has ${scenes}`;
  writeFileSync(durs, JSON.stringify(Array(info.scenes).fill(seconds)));
  return new Promise(resolve => {
    const p = run(dir, [prog, durs]), t0 = Date.now();
    let err = "", frames = 0;
    const fb = info.w * info.h * 4;
    p.stdout.on("data", d => frames += d.length / fb); p.stderr.on("data", d => err = (err + d).slice(-4000));
    const kill = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.on("close", (code, sig) => {
      clearTimeout(kill);
      if (sig) return resolve(`the program took more than ${Math.round(timeout / 60e3)} minutes to draw (too slow)`);
      if (code) return resolve(`the program stopped at frame ${Math.floor(frames)}: ${errorOf(err)}`);
      const slow = err.match(/slowest frame ([\d.]+) ms/), missing = err.match(/no effect called ([^\n]+?) in the library/);
      if (slow && +slow[1] > 250) return resolve(`a frame took ${slow[1]} ms to draw: keep every frame under 30 ms`);
      if (missing) return resolve(`these effects aren't in the pixelfx library: ${missing[1]}`);
      resolve(null);
    });
  });
}
