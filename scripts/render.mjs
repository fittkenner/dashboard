// Makes the AI videos you order from the dashboard (Video Hub → "Make me a video").
// Runs on GitHub Actions every few minutes (.github/workflows/render.yml):
//   1. takes the next order from the Studio backend
//   2. uses the script you approved (or AI writes one); ElevenLabs "Mark" (or the free voice) reads each scene; Workers AI makes a picture per scene
//      Modes: video + voice, video only (captions, optional music), voice only (mp3)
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

const wordsFor = job => job.seconds ? Math.round(job.seconds * 2.5) : ({ "15-25 seconds": 60, "30-45 seconds": 110, "50-60 seconds": 150 }[job.length] || 110);
async function writeScript(job) {
  const words = wordsFor(job), scenes = Math.max(3, Math.min(14, Math.round(words / 18)));
  const prompt = `Write a faceless short-form video (YouTube Shorts / TikTok / Reels) about: ${job.topic}
Language of the narration: ${job.language}. Target: about ${words} words of narration in total (hit that word count).${job.style ? `\nStyle: ${job.style}` : ""}${job.tone ? `\nTone: ${job.tone}` : ""}${job.context ? `\nNotes: ${job.context}` : ""}

Rules: the first scene is a scroll-stopping teaser (max 12 words), no greeting or question at the start. Simple words, short spoken sentences, talk to "you". No stage directions, no emojis, no hashtags in the narration. About ${scenes} scenes. The ending answers the title clearly.
Each scene gets an image prompt in English describing ONE vivid vertical picture (subject, setting, lighting, style: cinematic, high detail). No text or letters in the pictures.

Reply ONLY with JSON:
{"title":"catchy title under 70 chars","caption":"post caption with 3-5 hashtags","scenes":[{"say":"narration","image":"image prompt"}]}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { text } = await api("/ai/chat", { method: "POST", body: { messages: [{ role: "user", content: prompt }], maxTokens: 3000, temperature: 0.85 } });
      const out = parseJSON(text);
      const list = (out.scenes || []).map(s => ({ say: String(s.say || s.text || s.narration || "").replace(/\s+/g, " ").trim(), image: String(s.image || s.image_prompt || s.visual || job.topic).trim() })).filter(s => s.say);
      if (list.length >= 2) return { title: String(out.title || job.topic).slice(0, 100), caption: String(out.caption || ""), scenes: list.slice(0, 16) };
    } catch (e) { if (attempt === 3) throw e; }
  }
  throw new Error("the AI script had no scenes");
}

// Voice: ElevenLabs (the channel's "Mark" voice) when the key is set, otherwise the free Workers AI voice
const XI_KEY = process.env.ELEVENLABS_API_KEY, XI_VOICE = process.env.ELEVENLABS_VOICE_ID || "WTUK291rZZ9CLPCiFTfh";
// eleven_v4 is what the channel's videos use; eleven_multilingual_v2 is tried if that model isn't available on the plan
const XI_MODELS = [...new Set([process.env.ELEVENLABS_MODEL || "eleven_v4", "eleven_multilingual_v2"])];
async function elevenlabs(text) {
  let err;
  for (const model of XI_MODELS) { try { return await elevenlabsWith(text, model); } catch (e) { err = e; if (!/ 4(00|22) /.test(e.message)) break; } }
  throw err;
}
async function elevenlabsWith(text, XI_MODEL) {
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${XI_VOICE}?output_format=mp3_44100_128`, {
    method: "POST", headers: { "xi-api-key": XI_KEY, "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify({ text, model_id: XI_MODEL, voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.2, use_speaker_boost: true } })
  });
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error(`ElevenLabs ${r.status} ${(t.match(/"(?:message|status)"\s*:\s*"([^"]{0,140})/) || [])[1] || ""}`); }
  return Buffer.from(await r.arrayBuffer());
}
function voiceMaker(job, lang) {
  let useXi = job.voice !== "free" && !!XI_KEY, warned = false;
  if (job.voice !== "free" && !XI_KEY) console.log("::notice::ELEVENLABS_API_KEY isn't set: using the free voice.");
  const used = new Set();
  return {
    used, async say(text) {
      if (useXi) {
        try { const b = await elevenlabs(text); used.add("ElevenLabs Mark"); return b; }
        catch (e) { useXi = false; if (!warned) console.log(`::warning::${String(e.message).slice(0, 200)}: using the free voice instead.`); warned = true; }
      }
      used.add("Free voice (Aura)");
      return api("/ai/tts", { method: "POST", body: { text, lang } });
    }
  };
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
  const mode = job.mode || "video+voice", wantVoice = mode !== "video", wantVideo = mode !== "voice";
  try {
    let script;
    if (job.scenes?.length) script = { title: job.title || job.topic, caption: job.caption || "", scenes: job.scenes.map(s => ({ say: String(s.say || "").replace(/\s+/g, " ").trim(), image: String(s.image || s.say || job.topic).trim() })).filter(s => s.say || s.image) };
    else { await step("Writing the script", 5); script = await writeScript(job); }
    if (!script.scenes.length) throw new Error("the script is empty");
    const lang = LANGS[String(job.language).toLowerCase()] || "en", n = script.scenes.length, voice = voiceMaker(job, lang);

    for (let i = 0; i < n; i++) {
      const s = script.scenes[i];
      await step(wantVideo ? `${wantVoice ? "Voice and picture" : "Picture"} ${i + 1} of ${n}` : `Voice ${i + 1} of ${n}`, 10 + Math.round(55 * i / n));
      if (wantVoice && s.say) {
        s.audio = path.join(dir, `v${i}.audio`); writeFileSync(s.audio, await voice.say(s.say));
        s.voice = duration(s.audio);
      } else s.voice = Math.max(1.8, s.say.split(/\s+/).filter(Boolean).length / 2.6);   // reading time when there's no voice
      s.dur = s.voice + (i === n - 1 ? 0.6 : wantVoice ? 0.15 : 0.35);
      if (!wantVideo) continue;
      let img;
      try { img = await api("/ai/image", { method: "POST", body: { prompt: `${s.image}. ${job.style ? job.style + ". " : ""}Centered subject, cinematic, high detail, no text.` } }); }
      catch (e) {
        if (i > 0) img = readFileSync(script.scenes[i - 1].img);
        else {
          console.log(`::warning::Pictures unavailable (${String(e.message).slice(0, 160)}): using a plain background.`);
          const g = path.join(dir, "bg.png");
          run("ffmpeg", ["-y", "-f", "lavfi", "-i", `gradients=s=1080x1920:c0=0x12041f:c1=0x3b0a5c:x0=0:y0=0:x1=1080:y1=1920:seed=${i}`, "-frames:v", "1", g]);
          img = readFileSync(g);
        }
      }
      s.img = path.join(dir, `p${i}.img`); writeFileSync(s.img, img);
    }

    // Sound track: the voice per scene (padded to the scene), or silence
    for (let i = 0; i < n; i++) {
      const s = script.scenes[i], wav = path.join(dir, `a${i}.wav`);
      if (s.audio) run("ffmpeg", ["-y", "-i", s.audio, "-af", `apad=whole_dur=${s.dur.toFixed(3)}`, "-ar", "44100", "-ac", "1", wav]);
      else run("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", s.dur.toFixed(3), wav]);
    }
    writeFileSync(path.join(dir, "voice.txt"), script.scenes.map((_, i) => `file 'a${i}.wav'`).join("\n"));
    run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", path.join(dir, "voice.txt"), path.join(dir, "voice.wav")]);
    let sound = path.join(dir, "voice.wav");
    if (job.music) {
      // A quiet, original background pad under the voice (made here, so no licensing issues)
      const total = script.scenes.reduce((a, s) => a + s.dur, 0).toFixed(2), mixed = path.join(dir, "mix.wav");
      run("ffmpeg", ["-y", "-i", sound, "-f", "lavfi", "-i", `sine=f=110:d=${total}`, "-f", "lavfi", "-i", `sine=f=164.8:d=${total}`, "-f", "lavfi", "-i", `sine=f=220:d=${total}`,
        "-filter_complex", `[1][2][3]amix=inputs=3,tremolo=f=0.25:d=0.6,lowpass=f=900,volume=${wantVoice ? 0.10 : 0.22},afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, total - 2)}:d=2[m];[0][m]amix=inputs=2:duration=first:normalize=0`,
        "-ar", "44100", "-ac", "1", mixed]);
      sound = mixed;
    }

    let out, thumb = null, fileType = "mp4";
    if (!wantVideo) {
      await step("Making the mp3", 80);
      out = path.join(dir, "voice.mp3"); fileType = "mp3";
      run("ffmpeg", ["-y", "-i", sound, "-c:a", "libmp3lame", "-b:a", "160k", out]);
    } else {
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
      }
      writeFileSync(path.join(dir, "clips.txt"), script.scenes.map((_, i) => `file 'c${i}.mp4'`).join("\n"));
      const captions = job.captions !== false && script.scenes.some(s => s.say);
      if (captions) writeFileSync(path.join(dir, "subs.ass"), subtitles(script.scenes));
      await step(captions ? "Adding subtitles" : "Finishing", 85);
      out = path.join(dir, "short.mp4");
      run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", path.join(dir, "clips.txt"), "-i", sound,
        ...(captions ? ["-vf", `ass=${path.join(dir, "subs.ass")}`] : []), "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-maxrate", "6M", "-bufsize", "12M",
        "-c:a", "aac", "-b:a", "160k", "-shortest", "-movflags", "+faststart", out]);
      thumb = path.join(dir, "thumb.jpg");
      run("ffmpeg", ["-y", "-i", script.scenes[0].img, "-vf", `scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280`, "-q:v", "4", "-frames:v", "1", thumb]);
    }

    await step("Uploading", 92);
    const upload = async (file, kind) => {
      const buf = readFileSync(file); let parts = 0;
      for (let o = 0; o < buf.length; o += CHUNK) await api(`/jobs/${job.id}/${kind}/${parts++}`, { method: "PUT", raw: buf.subarray(o, o + CHUNK) });
      return parts;
    };
    const parts = await upload(out, "file"), thumbParts = thumb ? await upload(thumb, "thumb") : 0;
    await api(`/jobs/${job.id}/done`, { method: "POST", body: {
      title: script.title, caption: script.caption, script: script.scenes.map(s => s.say).join("\n\n"), fileType, voiceUsed: [...voice.used].join(" + ") || "No voice",
      duration: Math.round(duration(out)), size: statSync(out).size, parts, thumbParts } });
    console.log(`  ${job.id}: ready (${fileType}, ${(statSync(out).size / 1048576).toFixed(1)} MB, ${Math.round(duration(out))} s)`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// --order: place a test order (workflow_dispatch input)
if (process.argv.includes("--order")) {
  const { video } = await api("/videos", { method: "POST", body: { topic: process.env.TEST_TOPIC, seconds: 20 } });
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
