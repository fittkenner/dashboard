// Pure helpers of the video maker (scripts/render.mjs), kept apart so the tests can check them without rendering.
import { createHash } from "node:crypto";

// The same sentence in the same voice is the same take (Studio computes the same fingerprint)
export const takeHash = (voice, text) => createHash("sha256").update(`mark:${voice}|${String(text).replace(/\s+/g, " ").trim()}`).digest("hex");

// Your own recording: the whole narration in one file. Each scene gets a share of it by how many words it says,
// so the pictures and subtitles follow your pace instead of the script's guess.
export function splitByWords(scenes, total) {
  const w = scenes.map(s => (String(s.say || "").match(/\S+/g) || []).length + 1), sum = w.reduce((a, b) => a + b, 0);
  return w.map(x => total * x / sum);
}

// ───────── Quality check of the finished video (Atomic-style): frozen stretches, gaps in the voice, an ending with no
// narration, a first sentence too long to hook. Each finding has a time, so the app can jump to it; a pause that is
// meant to be there (a comic beat) can be marked OK in the app.
const num = x => Math.round(x * 10) / 10;
export function parseFreezes(log) {
  const out = [];
  for (const m of String(log).matchAll(/freeze_start: ([\d.]+)[\s\S]*?freeze_duration: ([\d.]+)/g)) out.push({ at: +m[1], dur: +m[2] });
  return out;
}
export function parseSilences(log) {
  const out = [], starts = [...String(log).matchAll(/silence_start: (-?[\d.]+)/g)].map(m => Math.max(0, +m[1]));
  const ends = [...String(log).matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)].map(m => ({ end: +m[1], dur: +m[2] }));
  starts.forEach((at, i) => out.push(ends[i] ? { at, dur: ends[i].dur } : { at, dur: null }));   // no end: silent until the end of the file
  return out;
}
export function qaChecks({ freezes = [], silences = [], total = 0, firstVoice = null, voiced = true }) {
  const qa = [];
  for (const f of freezes) if (f.dur >= 2 && f.at < total - 1) qa.push({ kind: "frozen", at: num(f.at), dur: num(f.dur), msg: `The picture doesn't move for ${num(f.dur)} s` });
  if (voiced) {
    for (const s of silences) {
      const dur = s.dur ?? Math.max(0, total - s.at), end = s.at + dur >= total - 0.3;
      if (end && dur >= 1.5 && s.at > 0.5) qa.push({ kind: "silent-end", at: num(s.at), dur: num(dur), msg: `The last ${num(dur)} s have no narration` });
      else if (!end && dur >= 1.2 && s.at > 0.3) qa.push({ kind: "gap", at: num(s.at), dur: num(dur), msg: `A ${num(dur)} s gap in the voice` });
    }
    if (firstVoice != null && firstVoice > 3) qa.push({ kind: "hook", at: 0, dur: num(firstVoice), msg: `The first sentence takes ${num(firstVoice)} s: hooks work best when it lands within 3 s` });
  }
  return qa.sort((a, b) => a.at - b.at).slice(0, 20);
}
// Where each scene starts in the final video, so a note at 0:04 knows it's about scene 2
export const sceneStarts = scenes => scenes.reduce((a, s, i) => (a.push(i ? a[i - 1] + scenes[i - 1].dur : 0), a), []).map(num);

// Resuming: a render stopped halfway (the Mac slept, restarted, lost power) keeps the frames it drew. They live in a folder
// named after the order and its exact plan, so a changed plan never mixes old frames in. The newest frame may be half
// written when it stopped, so it is drawn again, and empty files too.
export const framesKey = (jobId, plan) => `${String(jobId).replace(/[^\w-]/g, "")}-${createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 12)}`;
export function framesToRedo(names, sizeOf) {
  const frames = names.filter(n => /^f_\d+\.jpg$/.test(n)).sort();
  const drop = frames.filter(n => !sizeOf(n));
  const good = frames.filter(n => sizeOf(n));
  if (good.length) drop.push(good.at(-1));
  return { keep: good.length - (good.length ? 1 : 0), drop };
}

// Subtitles as an SRT file for the networks (YouTube, TikTok, Facebook take it), with the same groups and times as the video
const srtTime = t => { const ms = Math.max(0, Math.round(t * 1000)); return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`; };
export function captionGroups(scenes) {
  const out = []; let t0 = 0;
  for (const s of scenes) {
    const words = String(s.say || "").split(" ").filter(Boolean), groups = [];
    for (let i = 0; i < words.length;) { const n = words.length - i === 4 ? 2 : Math.min(3, words.length - i); groups.push(words.slice(i, i + n).join(" ")); i += n; }
    const weight = g => g.replace(/[^\p{L}\p{N}]/gu, "").length + 3, total = groups.reduce((a, g) => a + weight(g), 0);
    let t = t0;
    for (const g of groups) { const d = s.voice * weight(g) / total; out.push({ start: t, end: t + d, text: g }); t += d; }
    t0 += s.dur;
  }
  return out;
}
export const toSrt = groups => groups.map((g, i) => `${i + 1}\n${srtTime(g.start)} --> ${srtTime(g.end)}\n${g.text}\n`).join("\n");

// An old video's voice, cut back into one take per scene. The scenes were joined one after another, so each border is
// in a silence: of the silences found, pick the ones that make every scene's length closest to its share of the words.
// says: each scene's words; gaps: [[start, end]] silences in seconds; total: where the last scene's voice ends.
// Returns the n-1 cut times, or null when no choice fits well (then nothing is cut: a wrong take is worse than none).
export function sceneCuts(says, gaps, total) {
  const n = says.length, words = says.map(s => (String(s).match(/\S+/g) || []).length);
  if (n === 1) return [];
  if (words.some(w => !w)) return null;
  const W = words.reduce((a, b) => a + b, 0), exp = words.map(w => total * w / W);
  const use = gaps.filter(([a, b]) => a > 0.2 && b < total - 0.2), cuts = use.map(([, b]) => Math.max(0, b - 0.04));
  // a border holds the end of one take, a 0.15 s pad and the start of the next: short pauses (commas) are less likely
  const short = use.map(([a, b]) => 0.3 * Math.max(0, 0.45 - (b - a)) / 0.45);
  const G = cuts.length; if (G < n - 1) return null;
  const err = (a, b, k) => { const r = (b - a - exp[k]) / exp[k]; return r * r; };
  // f[k][j]: best cost with the k-th cut (1-based) at cut j
  let f = cuts.map((c, j) => err(0, c, 0) + short[j]), from = [];
  for (let k = 1; k < n - 1; k++) {
    const g = new Array(G).fill(Infinity), back = new Array(G).fill(-1);
    for (let j = k; j < G; j++) for (let i = k - 1; i < j; i++) { const c = f[i] + err(cuts[i], cuts[j], k) + short[j]; if (c < g[j]) { g[j] = c; back[j] = i; } }
    from.push(back); f = g;
  }
  let best = -1, cost = Infinity;
  for (let j = n - 2; j < G; j++) { const c = f[j] + err(cuts[j], total, n - 1); if (c < cost) { cost = c; best = j; } }
  if (best < 0) return null;
  const pick = [best]; for (let k = from.length - 1; k >= 0; k--) pick.unshift(from[k][pick[0]]);
  const out = pick.map(j => cuts[j]), edges = [0, ...out, total];
  // every scene within 55% of its share of the words, or it's not trusted
  for (let k = 0; k < n; k++) if (Math.abs(edges[k + 1] - edges[k] - exp[k]) > exp[k] * 0.55) return null;
  return out;
}

// A light copy for Gemini (it's sent inside the request, so it has to stay small): 540 px wide, 15 fps, mono voice
export function reviewCopyArgs(input, output, secs) {
  const total = 11 * 8 * 1024 / Math.max(1, secs), audio = total < 500 ? 48 : 64, video = Math.max(90, Math.min(1400, Math.floor(total - audio - 8)));
  const small = video < 200;
  return ["-y", "-i", input, "-vf", `scale=${small ? 360 : 540}:-2,fps=${small ? 10 : 15}`, "-c:v", "libx264", "-preset", "veryfast", "-b:v", video + "k", "-maxrate", Math.round(video * 1.3) + "k",
    "-bufsize", video * 2 + "k", "-c:a", "aac", "-b:a", audio + "k", "-ac", "1", "-movflags", "+faststart", output];
}
