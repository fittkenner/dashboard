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
