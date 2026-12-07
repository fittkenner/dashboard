// Makes the videos you order from the dashboard (Video Hub → "Make me a video").
//   👾 Pixel Pro: GitHub Actions, every few minutes (.github/workflows/render.yml): your computer can be off
//   🧊 3D Pro:    your Mac's GPU, with the helper running:  node scripts/render.mjs --gpu   (see scripts/mac/)
// Steps: 1. takes the next order from the Studio backend
//   2. uses the script you approved; ElevenLabs "Mark" reads each scene
//   3. Blender builds the object part by part from Claude's shot plan and renders it (scripts/blender/scene3d.py)
// The Mac helper is also Alfred's video brain: it runs Claude Code (your Claude subscription, no API key) for the
// scripts, shot plans and publishing kits the app asks for, and sends the answers back to Studio.
// Pixel videos don't need the Mac: with the CLAUDE_CODE_OAUTH_TOKEN secret (`claude setup-token`, same subscription),
// GitHub Actions runs Claude Code itself for them (script, pixelfx program, kit) and then makes the video.
//      Modes: video + voice, video only (captions, optional music), voice only (mp3)
//   4. ffmpeg adds the voice and big word-by-word subtitles, 1440×2560 (1440p: the networks re-compress less and YouTube gives it its better codec)
//   5. uploads the mp4 + thumbnail back to Studio, where the dashboard plays it
// The logs are public (public repo): they only ever show order IDs and steps, never the topic or the script.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir, hostname, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { studioToken, readStudio } from "./lib.mjs";
import { makePixelVideo, testPixelProgram, programOf } from "./pixel/make.mjs";
import { batchesOf, designPrompt, partPrompt, parseDesign, parsePart, joinParts } from "./pixel/split.mjs";
import { takeHash, splitByWords, parseFreezes, parseSilences, qaChecks, sceneStarts, sceneCuts, framesKey, framesToRedo, captionGroups, toSrt, reviewCopyArgs } from "./render-lib.mjs";

const pw = process.env.DASHBOARD_PASSWORD;
const BASE = (process.env.STUDIO_URL || readStudio()?.url || "").replace(/\/$/, "");
if (!(pw || process.env.STUDIO_TOKEN) || !BASE) { console.log("::notice::Studio isn't set up yet (needs DASHBOARD_PASSWORD and studio.json): nothing to render."); process.exit(0); }
const TOKEN = process.env.STUDIO_TOKEN || studioToken(pw);   // the Mac helper keeps only this token, never the password
const MAX_JOBS = +process.env.MAX_JOBS || 3;
const GPU = process.argv.includes("--gpu");   // the helper on your computer: makes the 3D videos
// Claude in the cloud (GitHub Actions): takes Claude's work for Pixel videos only; 3D stays on your Mac
const CLOUD = !GPU && (process.env.CLOUD_CLAUDE === "1" || !!process.env.CLAUDE_CODE_OAUTH_TOKEN);
const DEVICE = CLOUD ? "cloud" : hostname(), WHERE = CLOUD ? "in GitHub" : "on this Mac";
const T0 = Date.now(), BUDGET = 60 * 60e3;   // the workflow stops at 90 minutes: no new work is started after 60
const SCENE3D = path.join(path.dirname(fileURLToPath(import.meta.url)), "blender", "scene3d.py");
const W = 1440, H = 2560, FPS = 30, CHUNK = 1.5 * 1024 * 1024;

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
// The frame strip for "Review draft": a small frame every half second (at most 240), in a grid of 10 columns
function makeStrip(video, dir) {
  const secs = duration(video), every = Math.max(0.5, Math.ceil(secs / 240 * 2) / 2), total = Math.max(1, Math.ceil(secs / every)), rows = Math.ceil(total / 10);
  const file = path.join(dir, "strip.jpg");
  run("ffmpeg", ["-y", "-i", video, "-vf", `fps=1/${every},scale=72:128:flags=area,tile=10x${rows}`, "-frames:v", "1", "-q:v", "6", file]);
  return { file, every, cols: 10, total, w: 72, h: 128 };
}
const LANGS = { english: "en", spanish: "es", español: "es", french: "fr", chinese: "zh", japanese: "ja", korean: "ko" };

function parseJSON(text) {
  const s = String(text || ""), i = [s.indexOf("{"), s.indexOf("[")].filter(x => x >= 0).sort((a, b) => a - b)[0];
  if (i === undefined) throw new Error("the AI didn't return a script");
  const close = s[i] === "{" ? "}" : "]";
  return JSON.parse(s.slice(i, s.lastIndexOf(close) + 1));
}

const wordsFor = job => job.seconds ? Math.round(job.seconds * 2.5) : ({ "15-25 seconds": 60, "30-45 seconds": 110, "50-60 seconds": 150 }[job.length] || 110);
async function writeScript(job) {
  const words = wordsFor(job), scenes = Math.max(3, Math.min(60, Math.round(words / (words > 450 ? 25 : 18))));
  const prompt = `Write a faceless short-form video (YouTube Shorts / TikTok / Reels) about: ${job.topic}
Language of the narration: ${job.language}. Target: about ${words} words of narration in total (hit that word count).${job.style ? `\nStyle: ${job.style}` : ""}${job.tone ? `\nTone: ${job.tone}` : ""}${job.context ? `\nNotes: ${job.context}` : ""}

Rules: the first scene is a scroll-stopping teaser (max 12 words), no greeting or question at the start. Simple words, short spoken sentences, talk to "you". No stage directions, no emojis, no hashtags in the narration. About ${scenes} scenes. The ending answers the title clearly.
It's an animated explainer: the object is built in front of the viewer, part by part, in its real order. Each scene's "image" says what we SEE in that shot: which part appears, moves or gets highlighted.

Reply ONLY with JSON:
{"title":"catchy title under 70 chars","caption":"post caption with max 5 on-topic hashtags","scenes":[{"say":"narration","image":"what we see"}]}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { text } = await api("/ai/chat", { method: "POST", body: { messages: [{ role: "user", content: prompt }], maxTokens: 3000, temperature: 0.85 } });
      const out = parseJSON(text);
      const list = (out.scenes || []).map(s => ({ say: String(s.say || s.text || s.narration || "").replace(/\s+/g, " ").trim(), image: String(s.image || s.image_prompt || s.visual || job.topic).trim() })).filter(s => s.say);
      if (list.length >= 2) return { title: String(out.title || job.topic).slice(0, 100), caption: String(out.caption || ""), scenes: list.slice(0, 80) };
    } catch (e) { if (attempt === 3) throw e; }
  }
  throw new Error("the AI script had no scenes");
}

// Voice: ElevenLabs, the channel's "Mark" voice (the only voice)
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
// Every sentence Mark reads is kept as a "take" (in Studio, and on the Mac's disk): the same words in the same voice are
// never paid for twice, so making a video again (new camera, new thumbnail, one scene rewritten) only pays for what changed.
const TAKES_DIR = GPU ? path.join(homedir(), ".cache", "rat-society", "takes") : null;
function voiceMaker(job, lang) {
  // Only Mark (ElevenLabs): made here with ELEVENLABS_API_KEY, or by the Studio with its own key (Studio keeps its takes itself)
  let useStudio = !XI_KEY;
  const used = new Set(), stats = { reused: 0, made: 0 };
  const local = h => TAKES_DIR && path.join(TAKES_DIR, h + ".mp3");
  return {
    used, stats, async say(text) {
      const h = takeHash(XI_VOICE, text);
      if (!job.freshVoice && local(h) && existsSync(local(h))) { stats.reused++; used.add("ElevenLabs Mark"); return readFileSync(local(h)); }
      let b = null;
      if (useStudio) {
        try { b = await api("/ai/voice", { method: "POST", body: { text, fresh: !!job.freshVoice } }); }
        catch (e) { throw new Error(`Mark (ElevenLabs) isn't available: ${String(e.message).slice(0, 160)}. Check the ELEVENLABS_API_KEY secret and your credits`); }
      } else {
        b = job.freshVoice ? null : await api(`/takes/${h}?chars=${text.length}`).catch(() => null);
        if (b) stats.reused++;
        else {
          try { b = await elevenlabs(text); stats.made++; stats.chars = (stats.chars || 0) + text.length; }
          catch (e) { throw new Error(`Mark (ElevenLabs) failed: ${String(e.message).slice(0, 160)}. Check your ElevenLabs credits`); }
          await api(`/takes/${h}?chars=${text.length}`, { method: "PUT", raw: b }).catch(() => {});
        }
      }
      if (local(h)) { try { mkdirSync(TAKES_DIR, { recursive: true }); writeFileSync(local(h), b); } catch {} }
      used.add("ElevenLabs Mark"); return b;
    }
  };
}

// Big centered subtitles, 2-3 words at a time, timed to the voice
const assTime = t => { const cs = Math.max(0, Math.round(t * 100)); return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, "0")}:${String(Math.floor(cs / 100) % 60).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`; };
const assText = s => s.replace(/[{}\\]/g, "").replace(/\n/g, " ");
function subtitles(scenes) {
  const lines = captionGroups(scenes).map(g => `Dialogue: 0,${assTime(g.start)},${assTime(g.end)},Main,,0,0,0,,${assText(g.text.toUpperCase())}`);
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,DejaVu Sans,92,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,7,3,5,70,70,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join("\n")}
`;
}

// The final file, 1440p: high quality (CRF 18, about what YouTube recommends for 1440p), with a cap on the bitrate
// so a long video still fits in the Studio. Pixel art and flat 3D compress well, so most files are much smaller.
const finalEncode = (script, draft = false) => {
  const secs = script.scenes.reduce((a, s) => a + (s.dur || 3), 0), cap = secs > 180 ? "9M" : "16M";
  // The draft of the Video Hub: half size (720×1280), lighter, quick to upload and to watch on the phone
  if (draft) return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "5M", "-bufsize", "10M", "-pix_fmt", "yuv420p", "-r", String(FPS)];
  return ["-c:v", "libx264", "-preset", "medium", "-profile:v", "high", "-crf", "18", "-maxrate", cap, "-bufsize", secs > 180 ? "18M" : "32M", "-pix_fmt", "yuv420p", "-r", String(FPS)];
};
// Seconds to add the subtitles, encode the final video and upload it, after the frames are drawn
const postSeconds = script => 25 + 0.35 * script.scenes.reduce((a, s) => a + (s.dur || 3), 0);
async function make(job) {
  const dir = mkdtempSync(path.join(tmpdir(), "short-"));
  // Video Hub stages: "voice" makes only the voice, "draft" a half-size video, "final" the 1440×2560 one (no phase: all at once)
  const phase = job.phase || null, draft = phase === "draft";
  // You can cancel from the app: the answer to each progress report says so, and the work stops at the next check
  const step = (s, pct, eta) => { console.log(`  ${job.id}: ${s}${eta ? ` (~${Math.ceil(eta / 60)} min left)` : ""}`); return api(`/jobs/${job.id}/progress`, { method: "POST", body: { step: s, pct, eta } }).then(r => { if (r?.video?.cancel) cancelled = true; }).catch(() => {}); };
  const mode = phase === "voice" ? "voice" : job.mode || "video+voice", wantVoice = mode !== "video", wantVideo = mode !== "voice";
  cancelled = false;
  try {
    let script;
    if (job.scenes?.length) script = { title: job.title || job.topic, caption: job.caption || "", scenes: job.scenes.map(s => ({ say: String(s.say || "").replace(/\s+/g, " ").trim(), image: String(s.image || s.say || job.topic).trim() })).filter(s => s.say || s.image) };
    else { await step("Writing the script", 5); script = await writeScript(job); }
    if (!script.scenes.length) throw new Error("the script is empty");
    const lang = LANGS[String(job.language).toLowerCase()] || "en", n = script.scenes.length, voice = voiceMaker(job, lang);
    const own = wantVoice && job.narration?.parts ? path.join(dir, "own.audio") : null;
    if (own) {
      await step("Using your recording", 4);
      writeFileSync(own, await api(`/videos/${job.id}/narration`));
      const total = duration(own), shares = splitByWords(script.scenes, total);
      script.scenes.forEach((s, i) => { s.voice = shares[i]; s.dur = shares[i] + (i === n - 1 ? 0.6 : 0); });
      voice.used.add("Your recording");
    }

    for (let i = 0; i < n && !own; i++) {
      const s = script.scenes[i];
      if (cancelled) throw new Error("cancelled");
      if (wantVoice) await step(`Voice ${i + 1} of ${n}`, wantVideo ? 3 + Math.round(12 * i / n) : 10 + Math.round(70 * i / n));
      if (wantVoice && s.say) {
        s.audio = path.join(dir, `v${i}.audio`); writeFileSync(s.audio, await voice.say(s.say));
        s.voice = duration(s.audio);
      } else s.voice = Math.max(1.8, s.say.split(/\s+/).filter(Boolean).length / 2.6);   // reading time when there's no voice
      s.dur = s.voice + (i === n - 1 ? 0.6 : wantVoice ? 0.15 : 0.35);
    }

    // Sound track: your recording as it is, or the voice per scene (padded to the scene), or silence
    if (own) run("ffmpeg", ["-y", "-i", own, "-af", `apad=whole_dur=${script.scenes.reduce((a, s) => a + s.dur, 0).toFixed(3)}`, "-ar", "44100", "-ac", "1", path.join(dir, "voice.wav")]);
    for (let i = 0; i < n && !own; i++) {
      const s = script.scenes[i], wav = path.join(dir, `a${i}.wav`);
      if (s.audio) run("ffmpeg", ["-y", "-i", s.audio, "-af", `apad=whole_dur=${s.dur.toFixed(3)}`, "-ar", "44100", "-ac", "1", wav]);
      else run("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", s.dur.toFixed(3), wav]);
    }
    if (!own) {
      writeFileSync(path.join(dir, "voice.txt"), script.scenes.map((_, i) => `file 'a${i}.wav'`).join("\n"));
      run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", path.join(dir, "voice.txt"), path.join(dir, "voice.wav")]);
    }
    if (voice.stats.reused) console.log(`  ${job.id}: ${voice.stats.reused} voice take(s) reused, ${voice.stats.made} new`);
    let sound = path.join(dir, "voice.wav");
    if (job.music) {
      // A quiet, original background pad under the voice (made here, so no licensing issues)
      const total = script.scenes.reduce((a, s) => a + s.dur, 0).toFixed(2), mixed = path.join(dir, "mix.wav");
      run("ffmpeg", ["-y", "-i", sound, "-f", "lavfi", "-i", `sine=f=110:d=${total}`, "-f", "lavfi", "-i", `sine=f=164.8:d=${total}`, "-f", "lavfi", "-i", `sine=f=220:d=${total}`,
        "-filter_complex", `[1][2][3]amix=inputs=3,tremolo=f=0.25:d=0.6,lowpass=f=900,volume=${wantVoice ? 0.10 : 0.22},afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, total - 2)}:d=2[m];[0][m]amix=inputs=2:duration=first:normalize=0`,
        "-ar", "44100", "-ac", "1", mixed]);
      sound = mixed;
    }

    let out, thumb = null, strip = null, fileType = "mp4", qa = [];
    if (phase === "voice") {
      // The voice alone, to listen to in the app before any picture is drawn
      await step("Uploading the voice", 90);
      out = path.join(dir, "voice.mp3");
      run("ffmpeg", ["-y", "-i", path.join(dir, "voice.wav"), "-c:a", "libmp3lame", "-b:a", "160k", out]);
      const buf = readFileSync(out); let parts = 0;
      for (let o = 0; o < buf.length; o += CHUNK) await api(`/jobs/${job.id}/voice/${parts++}`, { method: "PUT", raw: buf.subarray(o, o + CHUNK) });
      await api(`/jobs/${job.id}/done`, { method: "POST", body: { parts, size: buf.length, partSize: CHUNK, duration: Math.round(duration(out) * 100) / 100,
        durs: script.scenes.map(s => s.voice || 0), chars: voice.stats.chars || 0, made: voice.stats.made, reused: voice.stats.reused } });
      console.log(`  ${job.id}: voice ready (${voice.stats.made} new, ${voice.stats.reused} reused)`);
      return;
    }
    if (!wantVideo) {
      await step("Making the mp3", 80);
      out = path.join(dir, "voice.mp3"); fileType = "mp3";
      run("ffmpeg", ["-y", "-i", sound, "-c:a", "libmp3lame", "-b:a", "160k", out]);
    } else {
      await step("Putting the video together", 16);
      const vis = await visuals(job, script, dir, step, draft);
      if (cancelled) throw new Error("cancelled");
      const captions = job.captions !== false && script.scenes.some(s => s.say);
      if (captions) writeFileSync(path.join(dir, "subs.ass"), subtitles(script.scenes));
      await step(captions ? "Adding subtitles" : "Finishing", 90, Math.round(postSeconds(script)));
      out = path.join(dir, "short.mp4");
      run("ffmpeg", ["-y", "-i", vis.video, "-i", sound,
        "-vf", `${vis.native ? `fps=${FPS},scale=${draft ? "720:1280" : `${W}:${H}`}:flags=neighbor,` : ""}tpad=stop_mode=clone:stop_duration=2${draft && !vis.native ? `,scale=720:1280:flags=${job.plan?.kind === "pixelfx" || job.look !== "3d" ? "neighbor" : "lanczos"}` : ""}${captions ? `,ass='${path.join(dir, "subs.ass").replace(/\\/g, "/").replace(/:/g, "\\:")}'` : ""}`, ...finalEncode(script, draft),
        "-c:a", "aac", "-b:a", "160k", "-shortest", "-movflags", "+faststart", out]);
      await step("Checking the video", 94, 30);
      qa = qualityCheck(out, script, wantVoice);
      thumb = path.join(dir, "thumb.jpg");
      run("ffmpeg", ["-y", "-ss", String(Math.min(2.5, script.scenes[0].dur * 0.7)), "-i", vis.video, "-vf", `scale=1080:1920:flags=${vis.native ? "neighbor" : "lanczos"}`, "-q:v", "2", "-frames:v", "1", thumb]);
      if (phase !== "final") try { strip = makeStrip(out, dir); } catch (e) { console.log(`  ${job.id}: no frame strip (${String(e.message).slice(0, 120)})`); }
    }

    await step("Uploading", 96, 20);
    const upload = async (file, kind) => {
      const buf = readFileSync(file); let parts = 0;
      for (let o = 0; o < buf.length; o += CHUNK) await api(`/jobs/${job.id}/${kind}/${parts++}`, { method: "PUT", raw: buf.subarray(o, o + CHUNK) });
      return parts;
    };
    if (phase === "final") {
      // The final video goes next to the draft (the draft and its notes stay)
      const parts = await upload(out, "final"), thumbParts = thumb ? await upload(thumb, "fthumb") : 0;
      await api(`/jobs/${job.id}/done`, { method: "POST", body: { parts, size: statSync(out).size, partSize: CHUNK, duration: Math.round(duration(out)), thumbParts } });
      console.log(`  ${job.id}: final video ready (${(statSync(out).size / 1048576).toFixed(1)} MB)`);
      return;
    }
    const parts = await upload(out, "file"), thumbParts = thumb ? await upload(thumb, "thumb") : 0;
    const stripInfo = strip ? { ...strip, file: undefined, parts: await upload(strip.file, "strip") } : null;
    await api(`/jobs/${job.id}/done`, { method: "POST", body: {
      title: script.title, caption: script.caption, script: script.scenes.map(s => s.say).join("\n\n"), fileType, voiceUsed: [...voice.used].join(" + ") || "No voice",
      duration: Math.round(duration(out)), size: statSync(out).size, parts, partSize: CHUNK, thumbParts, strip: stripInfo, qa, sceneStarts: sceneStarts(script.scenes),
      srt: wantVoice || script.scenes.some(x => x.say) ? toSrt(captionGroups(script.scenes)).slice(0, 120000) : "" } });
    if (qa.length) console.log(`  ${job.id}: ${qa.length} thing(s) to check (${[...new Set(qa.map(x => x.kind))].join(", ")})`);
    console.log(`  ${job.id}: ready (${fileType}, ${(statSync(out).size / 1048576).toFixed(1)} MB, ${Math.round(duration(out))} s)`);
    for (const f of done) if (FRAMES_DIR && f.startsWith(FRAMES_DIR)) rmSync(f, { recursive: true, force: true });
  } finally {
    done = []; rmSync(dir, { recursive: true, force: true }); cleanFrames();
  }
}
let cancelled = false;

// The quality check runs ffmpeg's own detectors on the finished file (a few seconds even for a long video)
function qualityCheck(file, script, voiced) {
  // ffmpeg writes what its detectors find on stderr
  const log = args => spawnSync("ffmpeg", ["-hide_banner", "-nostats", ...args, "-f", "null", "-"], { encoding: "utf8", maxBuffer: 64 << 20 }).stderr || "";
  try {
    const freezes = parseFreezes(log(["-i", file, "-map", "0:v", "-vf", "freezedetect=n=-60dB:d=2"]));
    const silences = voiced ? parseSilences(log(["-i", file, "-map", "0:a", "-af", "silencedetect=n=-42dB:d=1.2"])) : [];
    return qaChecks({ freezes, silences, total: duration(file), firstVoice: script.scenes[0]?.voice ?? null, voiced });
  } catch { return []; }
}

// The look: Claude plans the shots, Blender builds the object part by part and renders the frames
function blenderCmd() {
  if (!GPU) return [process.env.BPY_PYTHON || "python3", [SCENE3D]];          // Blender as a Python module (pip install bpy)
  const mac = "/Applications/Blender.app/Contents/MacOS/Blender";
  const bin = process.env.BLENDER || (existsSync(mac) ? mac : "blender");
  return [bin, ["-b", "--factory-startup", "-P", SCENE3D, "--"]];
}
const FRAMES_DIR = GPU ? path.join(homedir(), ".cache", "rat-society", "frames") : null;
// Every 3D frame drawn on the Mac, under its fingerprint: a new version reuses the frames that didn't change
const FRAME_CACHE = GPU ? path.join(homedir(), ".cache", "rat-society", "frame-cache") : null;
const CACHE_DAYS = 21, CACHE_GB = +process.env.FRAME_CACHE_GB || 8;
let cacheTrim = 0;
function trimFrameCache() {
  if (!FRAME_CACHE || !existsSync(FRAME_CACHE) || Date.now() - cacheTrim < 3600e3) return;
  cacheTrim = Date.now();
  try {
    const files = [];
    for (const d of readdirSync(FRAME_CACHE)) for (const n of readdirSync(path.join(FRAME_CACHE, d))) { const f = path.join(FRAME_CACHE, d, n), st = statSync(f); files.push({ f, t: st.mtimeMs, size: st.size }); }
    files.sort((a, b) => a.t - b.t);
    let total = files.reduce((a, x) => a + x.size, 0), gone = 0;
    for (const x of files) {
      if (Date.now() - x.t < CACHE_DAYS * 864e5 && total < CACHE_GB * 1073741824) break;
      rmSync(x.f, { force: true }); total -= x.size; gone++;
    }
    if (gone) console.log(`  frame cache: ${gone} old frames removed (${(total / 1073741824).toFixed(1)} GB kept)`);
  } catch {}
}
let done = [];   // frame folders of the video being made: deleted once it's uploaded
function cleanFrames() {
  if (!FRAMES_DIR || !existsSync(FRAMES_DIR)) return;
  for (const n of readdirSync(FRAMES_DIR)) { const f = path.join(FRAMES_DIR, n); try { if (Date.now() - statSync(f).mtimeMs > 3 * 864e5) rmSync(f, { recursive: true, force: true }); } catch {} }
}
async function pixelVideo(job, script, dir, step) {
  await step("Drawing with pixelfx", 18);
  const durations = script.scenes.map(s => s.dur);
  const video = await makePixelVideo({ program: job.plan.program, durations, dir, native: true,
    progress: (n, total, eta) => step(`Drawing frame ${n} of ${total}`, 18 + Math.round(70 * n / total), eta == null ? undefined : Math.round(eta + postSeconds(script))) });
  return { video, native: true };
}
async function visuals(job, script, dir, step, draft = false) {
  if (job.plan?.kind === "pixelfx") return pixelVideo(job, script, dir, step);
  const pixel = job.look !== "3d";
  await step("Planning the shots", 17);
  // Claude already planned the shots on the Mac (job.plan); older orders fall back to the studio's planner
  const plan = job.plan && (job.plan.shots || []).length === script.scenes.length ? JSON.parse(JSON.stringify(job.plan))
    : (await api("/ai/scene3d", { method: "POST", body: { title: script.title, scenes: script.scenes.map(s => ({ say: s.say, image: s.image })) } })).plan;
  Object.assign(plan, { durations: script.scenes.map(s => s.dur) },
    pixel ? { width: 180, height: 320, fps: 12, samples: 10, cpu: true }
      : draft ? { width: 720, height: 1280, fps: 30, samples: 16 } : { width: W, height: H, fps: 30 });
  const planFile = path.join(dir, "plan.json"), frames = FRAMES_DIR ? path.join(FRAMES_DIR, framesKey(job.id, plan)) : path.join(dir, "frames");
  writeFileSync(planFile, JSON.stringify(plan));
  let had = 0;
  if (existsSync(frames)) {
    const { keep, drop } = framesToRedo(readdirSync(frames), n => statSync(path.join(frames, n)).size);
    for (const n of drop) rmSync(path.join(frames, n), { force: true });
    had = keep;
    if (had) console.log(`  ${job.id}: going on from frame ${had + 1} (the frames drawn before were kept)`);
  }
  const total = plan.durations.reduce((a, d) => a + Math.max(2, Math.round(Math.max(0.8, d) * plan.fps)), 0);
  const [bin, pre] = blenderCmd();
  let gpuName = "";
  await new Promise((resolve, reject) => {
    const p = spawn(bin, [...pre, planFile, frames, ...(FRAME_CACHE ? [`--cache=${FRAME_CACHE}`] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = d => {
      tail = (tail + d).slice(-3000); const m = String(d).match(/GPU: (.+)/); if (m) gpuName = m[1].trim();
      const r = String(d).match(/REUSED: (\d+) of (\d+)/);
      if (r && +r[1]) { had += +r[1]; console.log(`  ${job.id}: ${r[1]} of ${r[2]} frames reused from earlier renders (not drawn again)`); }
    };
    p.stdout.on("data", keep); p.stderr.on("data", keep);
    // Time left = the frames still to draw at the speed measured so far, plus putting it together and uploading
    const t0 = Date.now();
    const tick = setInterval(() => {
      const n = existsSync(frames) ? readdirSync(frames).length : 0, spent = (Date.now() - t0) / 1000, fresh = n - had;
      const eta = fresh >= 3 ? Math.round((total - n) * spent / fresh + postSeconds(script)) : undefined;
      step(`${pixel ? "Drawing" : "Rendering"} frame ${n} of ${total}`, 18 + Math.round(70 * n / total), eta);
      if (cancelled) p.kill();
    }, 15000);
    p.on("error", e => { clearInterval(tick); reject(new Error(`Blender didn't start (${e.message})`)); });
    p.on("close", code => { clearInterval(tick); code === 0 ? resolve() : reject(new Error(`Blender stopped (${code}): ${tail.split("\n").filter(l => /error|Error|Traceback/.test(l)).slice(-2).join(" ").slice(0, 300)}`)); });
  });
  if (gpuName) console.log(`  ${job.id}: rendered on ${gpuName}`);
  done.push(frames);
  const video = path.join(dir, "visual.mp4"), input = ["-framerate", String(plan.fps), "-i", path.join(frames, "f_%04d.jpg")];
  if (pixel) {
    // Pixel art: few colors, hard edges, blown up 6× without smoothing
    const pal = path.join(dir, "pal.png");
    run("ffmpeg", ["-y", ...input, "-vf", "palettegen=max_colors=24:stats_mode=full", pal]);
    run("ffmpeg", ["-y", ...input, "-i", pal, "-filter_complex", `[0][1]paletteuse=dither=none,scale=${W}:${H}:flags=neighbor,fps=${FPS},format=yuv420p`,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", video]);
  } else run("ffmpeg", ["-y", ...input, "-vf", `fps=${FPS},format=yuv420p`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", video]);
  return { video };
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
  const list = videos.filter(v => v.look !== "3d").filter(v => v.status === "queued" || (v.status === "working" && Date.now() - (v.claimedAt || 0) > 40 * 60e3));
  const waiting = list.length, blender = list.some(v => v.planKind !== "pixelfx" && v.mode !== "voice") ? 1 : 0;   // pixelfx videos need only Node and ffmpeg
  // Claude's work for Pixel videos (script, pixelfx program, kit), done here when the CLAUDE_CODE_OAUTH_TOKEN secret is set
  const thinking = CLOUD ? +(await api("/brain/cloud").catch(() => null))?.waiting || 0 : 0;
  console.log(waiting || thinking ? `${waiting} video(s) waiting${thinking ? `, ${thinking} task(s) for Claude` : ""}.` : "Nothing waiting.");
  if (process.env.GITHUB_OUTPUT) (await import("node:fs")).appendFileSync(process.env.GITHUB_OUTPUT,
    `waiting=${waiting}\nblender=${blender}\nclaude=${thinking ? 1 : 0}\nwork=${waiting || thinking ? 1 : 0}\n`);
  process.exit(0);
}

// ───────── Claude Code on the Mac: Alfred's video brain ─────────
// Runs with the Claude subscription you signed in with (`claude` in Terminal), never an API key. It starts in your
// alfreds-brain folder when it's there, so CLAUDE.md and the channel skills are loaded.
const BRAIN_DIR = process.env.BRAIN_DIR || [path.join(homedir(), "alfreds-brain")].find(d => existsSync(d)) || process.cwd();
// Same models and effort as Atomic Studio's hub: Opus 5.5 on high for everything, Fable 5.2 on high for the hardest part
// (building the 3D scene and the shot plan), and if Fable isn't available on your plan, Claude carries on with Opus.
const MODEL = process.env.CLAUDE_CODE_MODEL || "claude-opus-5-5", HARD_MODEL = process.env.CLAUDE_CODE_HARD_MODEL || "claude-fable-5-2";
const EFFORT = process.env.CLAUDE_CODE_EFFORT || "high";
// If the helper was started from inside another Claude app, don't inherit its session (Claude Code would fail)
function cleanEnv() {
  const env = { ...process.env }; delete env.ANTHROPIC_API_KEY;
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) { for (const k of Object.keys(env)) if (/^CLAUDE/.test(k)) delete env[k]; delete env.ANTHROPIC_BASE_URL; }
  // In the cloud, the sign-in is the CLAUDE_CODE_OAUTH_TOKEN secret (your subscription): Claude Code needs it
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
}
// The hard model may not be on your plan (or need extra usage credits): then the task goes on with MODEL right away,
// and the next 6 hours skip the hard model so no task waits on it
const NO_MODEL = /usage credits|requires? (a )?(paid|higher|max|pro)|switch to another model|not available|isn't available|no access|model.*(not found|unavailable|not supported)|limit (reached|exceeded)|rate.?limit/i;
let hardOffUntil = 0;
const hardOn = () => Date.now() > hardOffUntil;
// A whole video plan (every scene's shots or the pixelfx program, on high effort) can take Claude 20+ minutes: it gets 35
async function claudeCode(prompt, { hard = false, long = hard } = {}) {
  const useHard = hard && hardOn();
  try { return await claudeOnce(prompt, { hard: useHard, long }); }
  catch (e) {
    if (!useHard || !NO_MODEL.test(e.message)) throw e;
    hardOffUntil = Date.now() + 6 * 3600e3;
    console.log(`  ${HARD_MODEL} can't be used now (${String(e.message).slice(0, 120)}): doing it with ${MODEL} (and for the next 6 hours)`);
    return claudeOnce(prompt, { hard: false, long: true });
  }
}
// What Claude is doing right now (sent to the app every 20 s while it works); several at once when a video is written in parts
const claudeRuns = new Set();
function claudeNowAll() {
  const list = [...claudeRuns]; if (!list.length) return undefined;
  const lines = list.reduce((a, x) => a + x.lines, 0), chars = list.reduce((a, x) => a + x.chars, 0);
  const doing = list.some(x => x.doing === "writing") ? "writing" : list.some(x => x.doing === "reading the channel skills") ? "reading the channel skills" : list[0].doing;
  return { doing, lines, chars, parts: list.length };
}
function claudeOnce(prompt, { hard = false, long = hard } = {}) {
  return new Promise((resolve, reject) => {
    const env = cleanEnv(), minutes = long ? 35 : 15;
    // stream-json: the answer comes in as Claude writes it, so the app can show what it's doing (thinking, reading the
    // channel skills, how many lines it has written) instead of a bar that doesn't move for 15 minutes
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", hard ? HARD_MODEL : MODEL, ...(hard ? ["--fallback-model", MODEL] : []), "--effort", EFFORT,
      "--allowedTools", "Skill,Read,Glob,Grep", "--no-session-persistence", "--strict-mcp-config"];
    const p = spawn(process.env.CLAUDE_BIN || "claude", args, { cwd: BRAIN_DIR, env, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "", tail = "", err = "", j = null;
    const claudeNow = { doing: "thinking", lines: 0, chars: 0, since: Date.now() }; claudeRuns.add(claudeNow);
    const timer = setTimeout(() => { p.kill("SIGTERM"); reject(new Error(`Claude took more than ${minutes} minutes`)); }, minutes * 60e3);
    const event = line => {
      let e; try { e = JSON.parse(line); } catch { tail = (tail + line).slice(-4000); return; }
      if (e.type === "result") { j = e; return; }
      const ev = e.type === "stream_event" ? e.event : null;
      if (ev?.type === "content_block_start" && ev.content_block?.type === "tool_use") claudeNow.doing = ev.content_block.name === "Skill" ? "reading the channel skills" : "reading files";
      else if (ev?.type === "content_block_delta" && ev.delta?.type === "thinking_delta") claudeNow.doing = "thinking";
      else if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") {
        const t = ev.delta.text || ""; claudeNow.doing = "writing"; claudeNow.chars += t.length; claudeNow.lines += (t.match(/\n/g) || []).length;
      }
    };
    p.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) event(line); } });
    p.stderr.on("data", d => { err = (err + d).slice(-4000); });
    p.on("error", e => { clearTimeout(timer); reject(new Error(e.code === "ENOENT" ? (CLOUD ? "Claude Code didn't install in GitHub Actions" : "Claude Code isn't installed on this Mac: run scripts/mac/install.sh again") : e.message)); });
    p.on("close", code => {
      clearTimeout(timer); claudeRuns.delete(claudeNow);
      if (buf.trim()) event(buf.trim());
      if (j && !j.is_error && j.result) return resolve(String(j.result));
      const msg = String(j?.result || err || tail || `exit ${code}`).trim().split("\n").slice(-2).join(" ");
      reject(new Error(/unknown option|unrecognized|--effort|--fallback-model/i.test(msg) ? `Claude Code ${WHERE} is too old for these models${CLOUD ? "" : ": run `claude update` in Terminal"}`
        : /log ?in|api key|auth|credential|token/i.test(msg) ? (CLOUD ? "Claude Code isn't signed in in GitHub: run `claude setup-token` on your computer and save the token as the CLAUDE_CODE_OAUTH_TOKEN secret again" : "Claude Code isn't signed in on this Mac: open Terminal, type claude and sign in with your Claude account")
        : "Claude Code: " + msg.slice(0, 300)));
    });
    p.stdin.end(prompt);
  });
}
// ───────── Gemini on the Mac: watches a draft (picture and sound) and leaves notes at the second ─────────
// Gemini CLI with the Google account you signed in with (`gemini` in Terminal, your Gemini plan), never an API key.
// The helper looks for it every 10 minutes, so installing it later needs no restart.
const GEMINI_BIN = process.env.GEMINI_BIN || "gemini";
let geminiOk = null, geminiCheck = 0;   // null: not looked yet, so the first look always says what it found
function geminiReady() {
  if (Date.now() - geminiCheck > 10 * 60e3) {
    geminiCheck = Date.now();
    const was = geminiOk, r = spawnSync(GEMINI_BIN, ["--version"], { timeout: 20e3, env: cleanEnv(), encoding: "utf8" });
    geminiOk = r.status === 0 && /\d+\.\d+/.test(r.stdout || "");
    if (!geminiOk && was === null && r.error) console.log(`  (looked for "${GEMINI_BIN}" in ${process.env.PATH}: ${r.error.code || r.error.message})`);
    if (geminiOk !== was) console.log(geminiOk ? `Gemini CLI ${String(r.stdout).trim()} found: Gemini can watch your drafts` : "Gemini CLI isn't on this Mac (npm i -g @google/gemini-cli to add it)");
  }
  return geminiOk;
}
function geminiOnce(prompt, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(GEMINI_BIN, ["-p", prompt, "-o", "json", "--skip-trust", "--approval-mode", "plan", ...(process.env.GEMINI_MODEL ? ["-m", process.env.GEMINI_MODEL] : [])],
      { cwd, env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill("SIGTERM"); reject(new Error("Gemini took more than 12 minutes")); }, 12 * 60e3);
    p.stdout.on("data", d => { out += d; }); p.stderr.on("data", d => { err = (err + d).slice(-4000); });
    p.on("error", e => { clearTimeout(timer); geminiCheck = 0; reject(new Error(e.code === "ENOENT" ? "Gemini CLI isn't installed on this Mac: npm i -g @google/gemini-cli" : e.message)); });
    p.on("close", code => {
      clearTimeout(timer);
      let j = null; try { j = JSON.parse(out.slice(out.indexOf("{"))); } catch {}
      if (j?.response && !j.error) return resolve(String(j.response));
      const msg = String(j?.error?.message || err || out || `exit ${code}`).trim().split("\n").slice(-2).join(" ");
      reject(new Error(/log ?in|auth|credential|sign in|oauth|GEMINI_API_KEY/i.test(msg) ? "Gemini CLI isn't signed in on this Mac: open Terminal, type gemini and sign in with your Google account" : "Gemini: " + msg.slice(0, 300)));
    });
  });
}
async function watchTurn(task) {
  const dir = mkdtempSync(path.join(tmpdir(), "watch-"));
  try {
    const file = path.join(dir, "draft.mp4"), copy = path.join(dir, "review.mp4");
    writeFileSync(file, await api(`/videos/${task.videoId}/file`));
    execFileSync("ffmpeg", reviewCopyArgs(file, copy, duration(file)), { stdio: ["ignore", "ignore", "pipe"], maxBuffer: 64 << 20 });
    rmSync(file, { force: true });
    console.log(`  review copy for Gemini: ${(statSync(copy).size / 1048576).toFixed(1)} MB`);
    return await geminiOnce(`${task.prompt}\n\nThe video: @review.mp4`, dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// A long Pixel video in parts (scripts/pixel/split.mjs): the lead designs, 3-4 writers do the scenes at the same time,
// each part is test-run here and only a part that breaks is asked again. Anything off: the usual single answer.
async function testPart(program, scenes) {
  const dir = mkdtempSync(path.join(tmpdir(), "pixeltest-"));
  try { return await testPixelProgram({ program, scenes, dir }); } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function splitPlan(task, opts) {
  const n = task.scenes, t0 = Date.now(), mins = () => ((Date.now() - t0) / 60e3).toFixed(1);
  try {
    const design = parseDesign(await claudeCode(designPrompt(task.prompt, n), opts));
    if (!design) { console.log("  the lead's design came back incomplete: writing it in one go instead"); return null; }
    const ranges = batchesOf(n);
    console.log(`  design ready in ${mins()} min: ${ranges.length} writers on scenes ${ranges.map(([a, b]) => a + "-" + b).join(", ")}`);
    const write = async ([from, to], previous, problem) => {
      const part = parsePart(await claudeCode(partPrompt(task.prompt, { shared: design.shared, brief: design.brief, from, to, n, previous, problem }), opts));
      if (!part) throw new Error(`the writer of scenes ${from}-${to} sent no scenes() block`);
      return part;
    };
    let parts = await Promise.all(ranges.map(r => write(r)));
    // Each part on its own with the shared design: a part that breaks is sent back to its writer with the error (once)
    const problems = await Promise.all(parts.map((p, i) => testPart(joinParts(design.shared, [p]), ranges[i][1] - ranges[i][0] + 1)));
    if (problems.some(Boolean)) {
      console.log(`  ${problems.filter(Boolean).length} part(s) had a problem: asking their writers to fix them`);
      parts = await Promise.all(parts.map((p, i) => problems[i] ? write(ranges[i], p, problems[i]) : p));
    }
    const program = joinParts(design.shared, parts);
    console.log(`  written in parts in ${mins()} min (${program.length.toLocaleString("en-US")} characters)`);
    return `${design.json}\n\n\`\`\`js\n${program}\n\`\`\`\n`;
  } catch (e) {
    if (/isn't signed in|isn't installed|too old/.test(e.message)) throw e;
    console.log(`  writing in parts didn't work (${String(e.message).slice(0, 160)}): writing it in one go instead`);
    return null;
  }
}
async function brainTurn() {
  let task = null;
  try { ({ task } = await api("/brain/next", { method: "POST", body: CLOUD ? { device: DEVICE, cloud: true, can: [] } : { device: DEVICE, can: geminiReady() ? ["watch"] : [] } })); } catch { return false; }
  if (!task) return false;
  busyTask = task.id;
  if (task.kind === "watch") {
    console.log(`Gemini task ${task.id}: watching draft ${task.videoId} (version ${task.version})`);
    try {
      const r = await api(`/brain/${task.id}/done`, { method: "POST", body: { text: await watchTurn(task) } });
      console.log(r.ok ? `Gemini task ${task.id} done` : `Gemini task ${task.id}: ${r.error} (trying again)`);
    } catch (e) {
      console.log(`Gemini task ${task.id} failed: ${e.message}`);
      await api(`/brain/${task.id}/fail`, { method: "POST", body: { error: String(e.message).slice(0, 400) } }).catch(() => {});
    } finally { busyTask = null; }
    return true;
  }
  console.log(`Claude task ${task.id} (${task.kind}${task.split ? `, ${task.scenes} scenes written in parts at the same time` : ""}) on ${task.hard && hardOn() ? HARD_MODEL + " (falls back to " + MODEL + ")" : MODEL}, ${EFFORT} effort`);
  try {
    const opts = { hard: !!task.hard, long: !!task.hard || task.kind === "make" };
    let text = (task.pixel && task.split && await splitPlan(task, opts)) || await claudeCode(task.prompt, opts);
    // Pixel: run Claude's pixelfx program once here before handing it in; if it crashes, Claude gets the error and fixes it
    if (task.pixel) {
      for (let round = 1; round <= 2; round++) {
        const dir = mkdtempSync(path.join(tmpdir(), "pixeltest-"));
        let problem;
        try { problem = programOf(text) ? await testPixelProgram({ program: programOf(text), scenes: task.scenes, dir }) : "there was no ```js block with the program"; }
        finally { rmSync(dir, { recursive: true, force: true }); }
        if (!problem) { console.log(`  the pixelfx program runs clean`); break; }
        console.log(`  the pixelfx program has a problem (${problem.slice(0, 160)}): ${round < 2 ? "asking Claude to fix it" : "handing it in anyway"}`);
        if (round === 2) break;
        text = await claudeCode(`${task.prompt}\n\nYOUR PREVIOUS ANSWER:\n${text.slice(0, 70000)}\n\nWhen it was run, ${problem}.\nFix that and send the WHOLE answer again (the JSON, then the whole program in one \`\`\`js block).`, opts);
      }
    }
    const r = await api(`/brain/${task.id}/done`, { method: "POST", body: { text } });
    console.log(r.ok ? `Claude task ${task.id} done` : `Claude task ${task.id}: ${r.error} (trying again)`);
  } catch (e) {
    console.log(`Claude task ${task.id} failed: ${e.message}`);
    await api(`/brain/${task.id}/fail`, { method: "POST", body: { error: String(e.message).slice(0, 400) } }).catch(() => {});
  } finally { busyTask = null; }
  return true;
}

// Upkeep (old frame strips and voices) steps aside as soon as something you asked for is waiting
async function workWaiting() {
  try { return !!(await api("/work/waiting?device=" + encodeURIComponent(hostname()))).waiting; } catch { return false; }
}
// Videos made before the frame strip existed get theirs while the Mac is idle (a few at a time, every 10 minutes)
let stripCheck = 0;
async function backfillStrips() {
  if (Date.now() - stripCheck < 10 * 60e3) return;
  stripCheck = Date.now();
  let list = [];
  try { ({ videos: list } = await api("/strips/missing")); } catch { return; }   // an older Studio without this route
  for (const v of list || []) {
    if (await workWaiting()) { stripCheck = 0; return; }
    const dir = mkdtempSync(path.join(tmpdir(), "strip-"));
    try {
      const file = path.join(dir, "video.mp4");
      writeFileSync(file, await api(`/videos/${v.id}/file`));
      const strip = makeStrip(file, dir), buf = readFileSync(strip.file); let parts = 0;
      for (let o = 0; o < buf.length; o += CHUNK) await api(`/jobs/${v.id}/strip/${parts++}`, { method: "PUT", raw: buf.subarray(o, o + CHUNK) });
      await api(`/videos/${v.id}/strip`, { method: "POST", body: { ...strip, file: undefined, parts } });
      console.log(`  ${v.id}: frame strip made for Review draft`);
    } catch (e) {
      console.log(`  ${v.id}: no frame strip (${String(e.message).slice(0, 120)})`);
      await api(`/videos/${v.id}/strip`, { method: "POST", body: { failed: true } }).catch(() => {});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
// The voices of videos made before takes were kept: each scene's voice is cut out of the old video and sent to Studio,
// which keeps it only if Whisper hears that scene's exact words. Then making those sentences again costs no credits.
let takesCheck = 0;
async function backfillTakes() {
  if (Date.now() - takesCheck < 10 * 60e3) return;
  takesCheck = Date.now();
  let list = [];
  try { ({ videos: list } = await api("/takes/old")); } catch { return; }   // an older Studio without this route
  for (const v of list || []) {
    if (await workWaiting()) { takesCheck = 0; return; }
    const dir = mkdtempSync(path.join(tmpdir(), "takes-"));
    let stopped = false;
    try {
      const hashes = v.says.map(t => t ? takeHash(XI_VOICE, t) : null);
      const { missing } = await api("/takes/have", { method: "POST", body: { hashes: hashes.filter(Boolean) } });
      let saved = 0;
      if (missing.length) {
        const file = path.join(dir, "video.mp4");
        writeFileSync(file, await api(v.audio ? `/videos/${v.id}/oldvoice` : `/videos/${v.id}/file`));   // the mp3 you gave, or the video itself
        const total = duration(file), n = v.says.length;
        let edges;
        if (v.starts) edges = [...v.starts, total];
        else {
          const log = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-map", "0:a", "-af", "silencedetect=n=-40dB:d=0.15", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 64 << 20 }).stderr || "";
          const gaps = parseSilences(log).map(g => [g.at, g.dur == null ? total : g.at + g.dur]);
          const end = gaps.length && gaps.at(-1)[1] >= total - 0.05 ? gaps.at(-1)[0] + 0.1 : total;   // where the voice really ends
          const cuts = sceneCuts(v.says, gaps, end);
          if (!cuts) throw new Error("couldn't find where each scene starts");
          edges = [0, ...cuts, total];
        }
        for (let i = 0; i < n; i++) {
          if (!hashes[i] || !missing.includes(hashes[i])) continue;
          if (i % 4 === 3 && await workWaiting()) { stopped = true; break; }   // the takes kept so far stay; the rest next time
          const take = path.join(dir, `t${i}.mp3`);
          run("ffmpeg", ["-y", "-ss", edges[i].toFixed(3), "-t", Math.max(0.3, edges[i + 1] - edges[i]).toFixed(3), "-i", file, "-vn",
            "-af", "areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.12,areverse", "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k", take]);
          const r = await api(`/takes/${hashes[i]}/old?video=${encodeURIComponent(v.id)}&scene=${i}`, { method: "PUT", raw: readFileSync(take) }).catch(() => null);
          if (r?.saved) {
            saved++;
            if (TAKES_DIR && !existsSync(path.join(TAKES_DIR, hashes[i] + ".mp3"))) { try { mkdirSync(TAKES_DIR, { recursive: true }); writeFileSync(path.join(TAKES_DIR, hashes[i] + ".mp3"), readFileSync(take)); } catch {} }
          }
        }
      }
      if (stopped) { takesCheck = 0; console.log(`  ${v.id}: old voices paused (${saved} kept so far): you asked for something`); return; }
      await api(`/videos/${v.id}/takes`, { method: "POST", body: { saved } });
      console.log(`  ${v.id}: ${saved} old voice take${saved === 1 ? "" : "s"} kept (${missing.length} were missing)`);
    } catch (e) {
      console.log(`  ${v.id}: old voice takes not kept (${String(e.message).slice(0, 120)})`);
      await api(`/videos/${v.id}/takes`, { method: "POST", body: { failed: true } }).catch(() => {});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
// When the helper's own code changes on GitHub, it restarts while idle (launchd starts it again and run.sh pulls the new code)
let codeCheck = Date.now();
function helperOutdated() {
  if (Date.now() - codeCheck < 10 * 60e3) return false;
  codeCheck = Date.now();
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  try {
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: repo, timeout: 60e3, stdio: "ignore" });
    execFileSync("git", ["diff", "--quiet", "HEAD", "@{u}", "--", "scripts"], { cwd: repo, timeout: 20e3, stdio: "ignore" });
    return false;
  } catch (e) { return e.status === 1; }   // 1 = scripts/ differs; anything else (no git, offline) = keep going
}
// Alfred's brain (CLAUDE.md and the skills, with estudio-definitivo and pixelfx synced from GitHub every 6 hours) is
// pulled every 10 minutes, so Claude always works with the latest version of every skill
let brainPull = 0;
function pullBrain() {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  if (Date.now() - brainPull < 10 * 60e3 || path.resolve(BRAIN_DIR) === repo || !existsSync(path.join(BRAIN_DIR, ".git"))) return;
  brainPull = Date.now();
  try {
    const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: BRAIN_DIR, timeout: 10e3, encoding: "utf8" }).trim();
    execFileSync("git", ["pull", "-q", "--ff-only"], { cwd: BRAIN_DIR, timeout: 120e3, stdio: "ignore" });
    const after = execFileSync("git", ["rev-parse", "HEAD"], { cwd: BRAIN_DIR, timeout: 10e3, encoding: "utf8" }).trim();
    if (before !== after) console.log(`Alfred's brain updated (skills and rules from GitHub, ${after.slice(0, 7)})`);
  } catch { /* offline or local changes there: keep the version it has */ }
}
// --gpu: keep running on your computer: Claude tasks first, then 3D orders (checks every 20 s; the app shows it as online)
if (GPU) console.log(`Helper on (${hostname()}): Claude Code for scripts and shot plans (in ${BRAIN_DIR}), Blender for 3D and Pixel. Keep this Mac awake and plugged in.`);
// Every minute: "this Mac is on" to Studio, also while Claude thinks for 10+ minutes (otherwise the app shows it as off);
// every 20 s while Claude works, with what it's doing
// In the cloud only while Claude works (so its task isn't taken as stuck), and without saying "the Mac is on"
let busyTask = null, beats = 0;
if (GPU || CLOUD) setInterval(() => {
  if (CLOUD && !busyTask) return;
  if (!busyTask && ++beats % 3) return;
  const now = busyTask ? claudeNowAll() : undefined;
  api("/gpu/beat", { method: "POST", body: { device: DEVICE, task: busyTask, now, ...(CLOUD ? { cloud: true } : {}) } }).catch(() => {});
}, 20e3).unref();
let made = 0;
for (let i = 0; GPU || i < MAX_JOBS; i++) {
  let job;
  if (GPU) pullBrain();
  if (GPU && await brainTurn()) { i--; continue; }
  if (!GPU && Date.now() - T0 > BUDGET) { console.log("Time's almost up for this run: the next run goes on."); break; }
  // In the cloud: Claude's work first (a Pixel video whose program is ready is then made in this same run)
  if (CLOUD && await brainTurn()) { i--; continue; }
  try { ({ job } = await api("/jobs/next", { method: "POST", body: GPU ? { look: "3d", any: true, device: hostname(), phases: true } : { phases: true } })); }
  catch (e) { if (!GPU) throw e; console.log(`Studio unreachable (${String(e.message).slice(0, 80)}), retrying…`); }
  if (!job) { if (GPU) { trimFrameCache(); await backfillStrips(); await backfillTakes(); if (helperOutdated()) { console.log("New helper code on GitHub: restarting to load it."); process.exit(0); } await new Promise(r => setTimeout(r, 20000)); continue; } break; }
  console.log(`Order ${job.id}`);
  try { await make(job); made++; }
  catch (e) {
    const msg = String(e?.stderr ? e.stderr.toString().split("\n").filter(Boolean).slice(-2).join(" ") : e?.message || e).slice(0, 400);
    console.log(`::warning::Video ${job.id} failed: ${msg.replace(/\n/g, " ")}`);
    await api(`/jobs/${job.id}/fail`, { method: "POST", body: { error: msg } }).catch(() => {});
  }
}
console.log(made ? `Made ${made} video(s).` : "No videos waiting.");
