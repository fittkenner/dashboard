// Makes the AI videos you order from the dashboard (Video Hub → "Make me a video").
// Runs on GitHub Actions every few minutes (.github/workflows/render.yml):
//   1. takes the next order from the Studio backend
//   2. AI writes the script as scenes; Workers AI makes a voice for each scene and a picture for each scene
//   3. ffmpeg turns it into a 1080×1920 short with moving pictures and big word-by-word subtitles
//   4. uploads the mp4 + thumbnail back to Studio, where the dashboard plays it
// The logs are public (public repo): they only ever show order IDs and steps, never the topic or the script.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { studioToken, readStudio } from "./lib.mjs";

const pw = process.env.DASHBOARD_PASSWORD;
const BASE = (process.env.STUDIO_URL || readStudio()?.url || "").replace(/\/$/, "");
if (!pw || !BASE) { console.log("::notice::Studio isn't set up yet (needs DASHBOARD_PASSWORD and studio.json): nothing to render."); process.exit(0); }
const TOKEN = process.env.STUDIO_TOKEN || studioToken(pw);
const MAX_JOBS = +process.env.MAX_JOBS || 3;
const W = 1080, H = 1920, FPS = 30, CHUNK = 1.5 * 1024 * 1024;

async function api(p, { method = "GET", body, raw } = {}) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(BASE + p, {
      method, headers: { authorization: `Bearer ${TOKEN}`, ...(raw ? { "content-type": "application/octet-stream" } : body ? { "content-type": "application/json" } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined)
    });
    const type = r.headers.get("content-type") || "";
    if (r.ok) return type.includes("json") ? r.json() : Buffer.from(await r.arrayBuffer());
    const msg = type.includes("json") ? (await r.json().catch(() => ({}))).error : await r.text().catch(() => "");
    if (attempt >= 3 || r.status === 401 || r.status === 404) throw new Error(`${p.split("/").slice(0, 3).join("/")}: ${r.status} ${String(msg || "").slice(0, 200)}`);
    await new Promise(res => setTimeout(res, 2000 * attempt));
  }
}
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "ignore", "pipe"], maxBuffer: 64 << 20 });
const duration = f => +execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString().trim();
const LANGS = { english: "en", spanish: "es", español: "es", french: "fr", chinese: "zh", japanese: "ja", korean: "ko" };

function parseJSON(text) {
  const s = String(text || ""), i = [s.indexOf("{"), s.indexOf("[")].filter(x => x >= 0).sort((a, b) => a - b)[0];
  if (i === undefined) throw new Error("the AI didn't return a script");
  const close = s[i] === "{" ? "}" : "]";
  return JSON.parse(s.slice(i, s.lastIndexOf(close) + 1));
}

async function writeScript(job) {
  const prompt = `Write a faceless short-form video (YouTube Shorts / TikTok / Reels) about: ${job.topic}
Language of the narration: ${job.language}. Target length: ${job.length} of narration, which is about ${{ "15-25 seconds": 60, "30-45 seconds": 110, "50-60 seconds": 150 }[job.length] || 110} words in total: hit that word count.${job.style ? `\nStyle: ${job.style}` : ""}${job.context ? `\nAbout the channel: ${job.context}` : ""}

Rules: the first scene is a scroll-stopping hook (max 12 words). Short spoken sentences, no stage directions, no emojis, no hashtags in the narration. 5 to 8 scenes. End with a quick payoff or call to follow.
Each scene gets an image prompt in English describing ONE vivid vertical picture (subject, setting, lighting, style: cinematic, high detail). No text or letters in the pictures.

Reply ONLY with JSON:
{"title":"catchy title under 70 chars","caption":"post caption with 3-5 hashtags","scenes":[{"say":"narration","image":"image prompt"}]}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { text } = await api("/ai/chat", { method: "POST", body: { messages: [{ role: "user", content: prompt }], maxTokens: 2000, temperature: 0.85 } });
      const out = parseJSON(text);
      const scenes = (out.scenes || []).map(s => ({ say: String(s.say || s.text || s.narration || "").replace(/\s+/g, " ").trim(), image: String(s.image || s.image_prompt || s.visual || job.topic).trim() })).filter(s => s.say);
      if (scenes.length >= 2) return { title: String(out.title || job.topic).slice(0, 100), caption: String(out.caption || ""), scenes: scenes.slice(0, 10) };
    } catch (e) { if (attempt === 3) throw e; }
  }
  throw new Error("the AI script had no scenes");
}

// Big centered subtitles, 2-3 words at a time, timed to the voice
const assTime = t => { const cs = Math.max(0, Math.round(t * 100)); return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, "0")}:${String(Math.floor(cs / 100) % 60).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`; };
const assText = s => s.replace(/[{}\\]/g, "").replace(/\n/g, " ");
function subtitles(scenes) {
  const lines = [];
  let t0 = 0;
  for (const s of scenes) {
    const words = s.say.split(" ").filter(Boolean), groups = [];
    for (let i = 0; i < words.length;) { const n = words.length - i === 4 ? 2 : Math.min(3, words.length - i); groups.push(words.slice(i, i + n).join(" ")); i += n; }
    const weight = g => g.replace(/[^\p{L}\p{N}]/gu, "").length + 3, total = groups.reduce((a, g) => a + weight(g), 0);
    let t = t0;
    for (const g of groups) { const d = s.voice * weight(g) / total; lines.push(`Dialogue: 0,${assTime(t)},${assTime(t + d)},Main,,0,0,0,,${assText(g.toUpperCase())}`); t += d; }
    t0 += s.dur;
  }
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,DejaVu Sans,92,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,7,3,5,70,70,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join("\n")}
`;
}

async function make(job) {
  const dir = mkdtempSync(path.join(tmpdir(), "short-"));
  const step = (s, pct) => { console.log(`  ${job.id}: ${s}`); return api(`/jobs/${job.id}/progress`, { method: "POST", body: { step: s, pct } }).catch(() => {}); };
  try {
    await step("Writing the script", 5);
    const script = await writeScript(job);
    const lang = LANGS[String(job.language).toLowerCase()] || "en", n = script.scenes.length;

    for (let i = 0; i < n; i++) {
      const s = script.scenes[i];
      await step(`Voice and picture ${i + 1} of ${n}`, 10 + Math.round(55 * i / n));
      const audio = await api("/ai/tts", { method: "POST", body: { text: s.say, lang } });
      s.audio = path.join(dir, `v${i}.audio`); writeFileSync(s.audio, audio);
      s.voice = duration(s.audio); s.dur = s.voice + (i === n - 1 ? 0.6 : 0.15);
      let img;
      try { img = await api("/ai/image", { method: "POST", body: { prompt: `${s.image}. Centered subject, cinematic, high detail, no text.` } }); }
      catch (e) {
        if (i > 0) img = readFileSync(script.scenes[i - 1].img);
        else {
          console.log(`::warning::Pictures unavailable (${String(e.message).slice(0, 160)}): using a plain background.`);
          const g = path.join(dir, "bg.png");
          run("ffmpeg", ["-y", "-f", "lavfi", "-i", `gradients=s=1080x1920:c0=0x0f2027:c1=0x2c5364:x0=0:y0=0:x1=1080:y1=1920:seed=${i}`, "-frames:v", "1", g]);
          img = readFileSync(g);
        }
      }
      s.img = path.join(dir, `p${i}.img`); writeFileSync(s.img, img);
    }

    await step("Putting the video together", 70);
    // Each scene: picture fills the frame and slowly zooms in or out
    for (let i = 0; i < n; i++) {
      const s = script.scenes[i], frames = Math.ceil(s.dur * FPS), zin = i % 2 === 0;
      const z = zin ? `min(1+0.10*on/${frames},1.10)` : `max(1.10-0.10*on/${frames},1.0)`;
      // Square pictures: sharp in the middle on a blurred copy of itself; tall pictures fill the screen
      const [iw, ih] = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", s.img]).toString().trim().split(",").map(Number);
      const frame = iw / ih > 0.75
        ? `split[a][b];[a]scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},boxblur=40:4,eq=brightness=-0.12[bg];[b]scale=${W * 2}:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`
        : `scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2}`;
      run("ffmpeg", ["-y", "-loop", "1", "-i", s.img, "-filter_complex",
        `${frame},zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=${FPS},format=yuv420p`,
        "-frames:v", String(frames), "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", path.join(dir, `c${i}.mp4`)]);
      run("ffmpeg", ["-y", "-i", s.audio, "-af", `apad=whole_dur=${s.dur.toFixed(3)}`, "-ar", "44100", "-ac", "1", path.join(dir, `a${i}.wav`)]);
    }
    writeFileSync(path.join(dir, "clips.txt"), script.scenes.map((_, i) => `file 'c${i}.mp4'`).join("\n"));
    writeFileSync(path.join(dir, "voice.txt"), script.scenes.map((_, i) => `file 'a${i}.wav'`).join("\n"));
    writeFileSync(path.join(dir, "subs.ass"), subtitles(script.scenes));
    run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", path.join(dir, "voice.txt"), path.join(dir, "voice.wav")]);
    await step("Adding subtitles", 85);
    const out = path.join(dir, "short.mp4");
    run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", path.join(dir, "clips.txt"), "-i", path.join(dir, "voice.wav"),
      "-vf", `ass=${path.join(dir, "subs.ass")}`, "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-maxrate", "6M", "-bufsize", "12M",
      "-c:a", "aac", "-b:a", "160k", "-shortest", "-movflags", "+faststart", out]);
    const thumb = path.join(dir, "thumb.jpg");
    run("ffmpeg", ["-y", "-i", script.scenes[0].img, "-vf", `scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280`, "-q:v", "4", "-frames:v", "1", thumb]);

    await step("Uploading", 92);
    const upload = async (file, kind) => {
      const buf = readFileSync(file); let parts = 0;
      for (let o = 0; o < buf.length; o += CHUNK) await api(`/jobs/${job.id}/${kind}/${parts++}`, { method: "PUT", raw: buf.subarray(o, o + CHUNK) });
      return parts;
    };
    const parts = await upload(out, "file"), thumbParts = await upload(thumb, "thumb");
    await api(`/jobs/${job.id}/done`, { method: "POST", body: {
      title: script.title, caption: script.caption, script: script.scenes.map(s => s.say).join("\n\n"),
      duration: Math.round(duration(out)), size: statSync(out).size, parts, thumbParts } });
    console.log(`  ${job.id}: ready (${(statSync(out).size / 1048576).toFixed(1)} MB, ${Math.round(duration(out))} s)`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// --order: place a test order (workflow_dispatch input)
if (process.argv.includes("--order")) {
  const { video } = await api("/videos", { method: "POST", body: { topic: process.env.TEST_TOPIC, length: "15-25 seconds" } });
  console.log(`Test order ${video.id} placed.`);
  process.exit(0);
}
// --check: only say whether anything is waiting (so the workflow installs ffmpeg only when needed)
if (process.argv.includes("--check")) {
  const { videos } = await api("/videos");
  const waiting = videos.filter(v => v.status === "queued" || (v.status === "working" && Date.now() - (v.claimedAt || 0) > 40 * 60e3)).length;
  console.log(waiting ? `${waiting} video(s) waiting.` : "No videos waiting.");
  if (process.env.GITHUB_OUTPUT) (await import("node:fs")).appendFileSync(process.env.GITHUB_OUTPUT, `waiting=${waiting}\n`);
  process.exit(0);
}

let made = 0;
for (let i = 0; i < MAX_JOBS; i++) {
  const { job } = await api("/jobs/next", { method: "POST", body: {} });
  if (!job) break;
  console.log(`Order ${job.id}`);
  try { await make(job); made++; }
  catch (e) {
    const msg = String(e?.stderr ? e.stderr.toString().split("\n").filter(Boolean).slice(-2).join(" ") : e?.message || e).slice(0, 400);
    console.log(`::warning::Video ${job.id} failed: ${msg.replace(/\n/g, " ")}`);
    await api(`/jobs/${job.id}/fail`, { method: "POST", body: { error: msg } }).catch(() => {});
  }
}
console.log(made ? `Made ${made} video(s).` : "No videos waiting.");
