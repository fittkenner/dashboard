// ───────── Video Hub in 9 stages (like Atomic Studio's hub) ─────────
// Every video goes Idea → Script → Voice → Scenes → Draft → Final render → Thumbnail → Text → Publish, and waits for your
// OK at each one. Your Mac does the work of each stage (scripts/render.mjs --gpu): Claude writes, ElevenLabs reads, the
// render engine draws a half-size draft first and the 1440×2560 final only when you accept the draft.
// A video of the hub is a normal "video:<id>" with hub: 1, its stage, and status "idle" while it waits for you.
export const HUB_STAGES = ["idea", "script", "voice", "scenes", "draft", "final", "thumb", "text", "publish", "done"];
const TEXT_FIELDS = ["ytTitle", "ytDesc", "meta", "tiktok"];
// A text of the post kit: a caption with its hashtags, or the plain text
export const kitLine = x => x && typeof x === "object" ? [x.caption, x.hashtags].filter(Boolean).join("\n\n") : String(x || "");
const DATE_KEYS = ["record", "youtube", "instagram", "facebook", "tiktok"];
const ymd = x => /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : "";
const cut = (x, n) => String(x ?? "").slice(0, n);

// The prompt for the 3 thumbnail options: a moment of the video and the big words on it
export function thumbsPrompt(v, intro, notes = []) {
  const starts = v.sceneStarts || [], lines = (v.scenes || []).map((s, i) => `${i + 1}. [${(starts[i] ?? 0).toFixed(1)} s] VOICE: ${s.say}\n   PICTURE: ${s.image}`).join("\n");
  const old = (v.thumbs?.options || []).map(o => `${o.id}: at ${o.at} s, "${o.text}"`).join("\n");
  return `${intro}
Propose 3 different thumbnails (options A, B and C) for this vertical short: "${cut(v.title || v.topic, 200)}" (${v.duration || v.seconds || 45} s).
Each one is a frame of the video (the second it's taken from) with 1 to 4 big words on it. Make the 3 really different: a different moment, a different promise.
Scenes:
${lines}
${notes.length ? `\nYour last options:\n${old}\nThe creator's notes on them (change ONLY what they ask, keep the rest):\n${notes.map(n => `${n.opt}: ${n.text}`).join("\n")}\n` : ""}
Reply with ONE JSON object only, in English:
{"options":[{"id":"A","at":2.5,"text":"BIG WORDS","color":"#ffe14d","why":"why it makes people tap, in one sentence"},{"id":"B",...},{"id":"C",...}]}`;
}

// Is the hub card waiting on you? (nothing running, or something failed)
const yourTurn = v => v.status === "idle" || v.status === "failed";

// Starts the work of a stage on your Mac. Returns an error message when it can't.
async function startWork(S, v, what, X, extra = {}) {
  const intro = X.CLAUDE_INTRO;
  if (what === "script") {
    const b = { topic: v.topic, seconds: v.seconds, look: v.look, tone: v.tone || "", context: [v.context, extra.pide].filter(Boolean).join("\n").slice(0, 3000) };
    const task = await S.newTask("script", intro + X.scriptPrompt(b) + X.SCRIPT_REPLY, { seconds: v.seconds, videoId: v.id });
    Object.assign(v, { scriptWait: { task: task.id, t: Date.now() }, error: null });
    return null;
  }
  if (what === "voice") {
    if (!(v.scenes || []).some(s => s.say)) return "write the script first";
    Object.assign(v, { status: "queued", phase: "voice", step: "In line", pct: 0, error: null, claimedAt: null, cancel: false, freshVoice: !!extra.fresh });
    return null;
  }
  if (what === "scenes") {
    if (!(v.scenes || []).some(s => s.say)) return "write the script first";
    await S.planVideo(v);   // Claude plans the shots (no render): back to "idle" when the plan is in
    Object.assign(v, { fixing: [], error: null });
    return null;
  }
  if (what === "draft" || what === "final") {
    if (!v.plan) return "the scenes aren't planned yet";
    if (what === "final" && !v.parts) return "make the draft first";
    Object.assign(v, { status: "queued", phase: what, step: "In line", pct: 0, error: null, claimedAt: null, cancel: false, freshVoice: false });
    return null;
  }
  if (what === "thumbs") {
    const notes = extra.notes || [];
    const task = await S.newTask("thumbs", thumbsPrompt(v, intro, notes), { videoId: v.id });
    v.thumbsWait = { task: task.id, t: Date.now() };
    for (const n of notes) n.sent = Date.now();
    return null;
  }
  if (what === "text") {
    const task = await S.newTask("kit", X.kitPrompt(v), { videoId: v.id });
    v.kitWait = { task: task.id, t: Date.now() };
    return null;
  }
  return "nothing to do";
}

// What has to be there before a stage can be approved
function missing(v) {
  const st = v.stage;
  if (st === "script" && !(v.scenes || []).some(s => s.say)) return "the script has no sentences yet";
  if (st === "voice" && !v.voiceFile?.parts) return "make the voice first";
  if (st === "scenes" && !v.plan) return "the scenes aren't planned yet";
  if (st === "draft" && !v.parts) return "make the draft first";
  if (st === "final" && !v.final?.parts) return "the final render isn't done yet";
  if (st === "thumb" && !v.thumbs?.choice) return "choose a thumbnail first";
  if (st === "text" && !v.kit?.youtube && !(v.text?.ytTitle)) return "the text isn't written yet";
  return null;
}

// The routes of the hub. Returns a Response, or null when the path isn't one of them.
export async function hubRoutes(S, p, m, body, X) {
  const json = X.json;
  if (p === "/hub/videos" && m === "POST") {
    const topic = cut(body.topic || body.title, 500).trim();
    if (!topic) return json({ error: "tell it what the video is about" }, 400);
    const v = { id: X.uid(), hub: 1, stage: "idea", status: "idle", topic, title: cut(body.title || topic, 200), caption: "", language: body.language || "English",
      seconds: X.clampSec(body.seconds), look: X.lookOf(body.look), tone: cut(body.tone, 200), context: cut(body.context, 4000), mode: "video+voice", voice: "mark",
      captions: body.captions !== false, music: !!body.music, ideaId: cut(body.ideaId, 20) || null, filter: body.filter && typeof body.filter === "object" ? { verdict: cut(body.filter.verdict, 20), note: cut(body.filter.note, 300) } : null,
      dates: {}, log: [{ stage: "idea", t: Date.now() }], step: "", pct: 0, t: Date.now(), updated: Date.now() };
    await S.put("video:" + v.id, v);
    await S.put("videos", [v.id, ...(await S.get("videos", []))].slice(0, 100));
    return json({ video: v });
  }
  const mm = p.match(/^\/hub\/videos\/([\w-]+)(?:\/(next|back|redo|cancel|thumbs|published))?$/);
  if (!mm) return null;
  const key = "video:" + mm[1], v = await S.get(key, null);
  if (!v || !v.hub) return json({ error: "not found" }, 404);
  const act = mm[2];
  if (!act && m === "PUT") {
    // What you change on the card: the script, the dates, the texts, how to publish
    if (body.title != null) v.title = cut(body.title, 200).trim() || v.title;
    if (body.caption != null) v.caption = cut(body.caption, 2200);
    // The idea itself can change until the shots are planned
    if (["idea", "script", "voice"].includes(v.stage)) {
      if (body.topic != null) v.topic = cut(body.topic, 500).trim() || v.topic;
      if (body.seconds != null) v.seconds = X.clampSec(body.seconds);
      if (body.look != null) v.look = X.lookOf(body.look);
      if (body.tone != null) v.tone = cut(body.tone, 200);
      if (body.context != null) v.context = cut(body.context, 4000);
    }
    if (Array.isArray(body.scenes)) {
      const list = body.scenes.slice(0, 80).map(X.cleanScene).filter(x => x.say || x.image);
      if (JSON.stringify(list) !== JSON.stringify(v.scenes || [])) { v.scenes = list; v.scriptEdited = Date.now(); }
    }
    if (body.dates && typeof body.dates === "object") for (const k of DATE_KEYS) if (k in body.dates) v.dates = { ...(v.dates || {}), [k]: ymd(body.dates[k]) };
    if (body.text && typeof body.text === "object") {
      v.text = { ...(v.text || {}) };
      for (const k of TEXT_FIELDS) if (k in body.text) v.text[k] = cut(body.text[k], k === "ytTitle" ? 150 : 5000);
      v.textOk = null;
    }
    if (body.publish && typeof body.publish === "object") v.publish = { when: body.publish.when === "schedule" ? "schedule" : "now", t: Date.now() };
    if (body.firstOk != null) v.hookOk = body.firstOk ? { version: v.version || 1, t: Date.now() } : null;
    v.updated = Date.now(); await S.put(key, v); return json({ video: v });
  }
  if (!act && m === "DELETE") { await S.dropFiles(v); await S.ctx.storage.delete(key); await S.put("videos", (await S.get("videos", [])).filter(id => id !== v.id)); return json({ ok: true }); }
  if (!act && m === "GET") return json({ video: v });
  if (m !== "POST") return json({ error: "not found" }, 404);
  const i = HUB_STAGES.indexOf(v.stage);
  if (act === "next") {
    // Your OK on this stage: the card moves on and your Mac starts the next stage's work
    if (!yourTurn(v) && v.status !== "failed") return json({ error: "wait: your Mac is still working on it" }, 409);
    if (v.stage === "idea" && body.own) { v.stage = "script"; v.status = "idle"; }
    else {
      const no = missing(v); if (no) return json({ error: no }, 400);
      if (v.stage === "text") {
        const t = v.text || {}, k = v.kit || {};
        v.text = { ytTitle: t.ytTitle ?? k.youtube?.title ?? v.title ?? "", ytDesc: t.ytDesc ?? k.youtube?.description ?? "", meta: t.meta ?? kitLine(k.instagram || k.facebook), tiktok: t.tiktok ?? kitLine(k.tiktok) };
        v.textOk = { t: Date.now() };
      }
      if (v.stage === "publish") v.published = { t: Date.now() };
      v.stage = HUB_STAGES[Math.min(i + 1, HUB_STAGES.length - 1)]; v.status = "idle"; v.error = null;
      const work = { script: !(v.scenes || []).length && "script", voice: "voice", scenes: "scenes", draft: "draft", final: "final" }[v.stage];
      if (work) { const err = await startWork(S, v, work, X); if (err) return json({ error: err }, 400); }
      if (v.stage === "thumb") {
        if (!v.thumbs?.options?.length && !v.thumbsWait) await startWork(S, v, "thumbs", X);
        if (!v.kit?.youtube && !v.kitWait) await startWork(S, v, "text", X);
      }
    }
    (v.log ||= []).push({ stage: v.stage, t: Date.now() }); v.log = v.log.slice(-40);
  } else if (act === "back") {
    if (i <= 0) return json({ error: "it's already at the first stage" }, 400);
    if (["queued", "planning"].includes(v.status)) Object.assign(v, { status: "idle", phase: null });
    if (v.status === "working") return json({ error: "cancel what your Mac is doing first" }, 409);
    v.stage = HUB_STAGES[i - 1]; v.status = "idle";
    (v.log ||= []).push({ stage: v.stage, t: Date.now(), back: true });
  } else if (act === "redo") {
    // Make it again: a new script (the old one stays as version N-1), another take of the voice, new scenes, a new draft…
    const what = String(body.what || "");
    if (!["script", "voice", "scenes", "draft", "final", "thumbs", "text"].includes(what)) return json({ error: "what should it make again?" }, 400);
    if (["queued", "working", "planning"].includes(v.status) && !["thumbs", "text", "script"].includes(what)) return json({ error: "wait: your Mac is still working on it" }, 409);
    if (what === "script" && (v.scenes || []).length) v.prevScript = { scenes: v.scenes, title: v.title, version: v.scriptVersion || 1 };
    const err = await startWork(S, v, what, X, { fresh: what === "voice", pide: cut(body.ask, 500) });
    if (err) return json({ error: err }, 400);
  } else if (act === "cancel") {
    if (["queued", "planning"].includes(v.status)) Object.assign(v, { status: "idle", phase: null, step: "Cancelled", pct: 0 });
    else if (v.status === "working") v.cancel = true;
    else if (v.scriptWait || v.thumbsWait || v.kitWait) Object.assign(v, { scriptWait: null, thumbsWait: null, kitWait: null });
    else return json({ error: "nothing is running" }, 400);
  } else if (act === "thumbs") {
    const th = v.thumbs || (v.thumbs = { options: [], notes: [] });
    if (body.choose) {
      const o = (th.options || []).find(x => x.id === body.choose); if (!o) return json({ error: "no such option" }, 404);
      th.choice = { id: o.id, t: Date.now() };
    } else if (body.note) {
      const text = cut(body.note, 500).trim(), opt = cut(body.opt, 2);
      if (!text || !(th.options || []).some(x => x.id === opt)) return json({ error: "write the note" }, 400);
      (th.notes ||= []).push({ id: X.uid(), opt, text, t: Date.now() }); th.notes = th.notes.slice(-30);
    } else if (body.dropNote) th.notes = (th.notes || []).filter(n => n.id !== body.dropNote);
    else if (body.send) {
      const open = (th.notes || []).filter(n => !n.sent);
      if (!open.length) return json({ error: "add a note first" }, 400);
      await startWork(S, v, "thumbs", X, { notes: open });
    } else return json({ error: "nothing to do" }, 400);
  } else if (act === "published") {
    Object.assign(v, { stage: "done", status: "idle", published: { t: Date.now(), links: (Array.isArray(body.links) ? body.links : []).slice(0, 4).map(x => cut(x, 300)) } });
  }
  v.updated = Date.now(); await S.put(key, v); return json({ video: v });
}

// Claude's answer for a hub video: the script lands on the card, and the thumbnails options too
export async function hubTaskDone(S, t, j, X) {
  const v = t.videoId ? await S.get("video:" + t.videoId, null) : null;
  if (!v?.hub) return false;
  if (t.kind === "script") {
    const list = (j.scenes || []).map(X.cleanScene).filter(x => x.say);
    if (!list.length) return "the script came back without scenes";
    Object.assign(v, { scenes: list, title: cut(j.title || v.title, 200), caption: cut(j.caption || v.caption, 2200), scriptVersion: (v.scriptVersion || 0) + 1, scriptWait: null, scriptEdited: null, rating: null });
    if (v.stage === "idea") v.stage = "script";
    await S.put("video:" + v.id, v);
    await S.pushAll({ title: cut(v.title, 60) + ": the script is ready", body: "Read it and give it your OK.", url: "./#hub/" + v.id, tag: "hub-" + v.id }).catch(() => 0);
    return true;
  }
  if (t.kind === "thumbs") {
    const opts = (Array.isArray(j.options) ? j.options : []).slice(0, 3).map((o, k) => ({ id: "ABC"[k], at: Math.max(0, +o.at || 0), text: cut(o.text, 40).trim(),
      color: /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : "#ffe14d", why: cut(o.why, 240), version: (v.thumbs?.version || 0) + 1 })).filter(o => o.text);
    if (!opts.length) return "the thumbnails came back empty";
    const th = v.thumbs || { notes: [] };
    for (const n of th.notes || []) if (n.sent && !n.done) n.done = Date.now();
    Object.assign(v, { thumbs: { ...th, options: opts, version: (th.version || 0) + 1, choice: th.choice && opts.some(o => o.id === th.choice.id) && !(th.notes || []).some(n => n.opt === th.choice.id && n.done && n.done > (th.choice.t || 0)) ? th.choice : null, t: Date.now() }, thumbsWait: null });
    await S.put("video:" + v.id, v);
    return true;
  }
  return false;
}

// Your Mac finished a stage's work for a hub video (voice, draft or final render)
export function hubJobDone(v, body, X) {
  const phase = v.phase;
  if (phase === "voice") {
    const durs = (Array.isArray(body.durs) ? body.durs : []).slice(0, 80).map(x => Math.round((+x || 0) * 100) / 100);
    v.voiceFile = { parts: Math.max(0, Math.min(40, +body.parts || 0)), size: +body.size || 0, partSize: +body.partSize || 0, duration: +body.duration || 0, durs,
      chars: +body.chars || 0, made: +body.made || 0, reused: +body.reused || 0, version: (v.voiceFile?.version || 0) + 1, scriptVersion: v.scriptVersion || 1, t: Date.now() };
  } else if (phase === "final") {
    v.final = { parts: +body.parts || 0, size: +body.size || 0, partSize: +body.partSize || 0, duration: +body.duration || 0, thumbParts: +body.thumbParts || 0, t: Date.now(),
      took: v.startedAt ? Math.round((Date.now() - v.startedAt) / 1000) : 0 };
  }
  Object.assign(v, { status: "idle", phase: null, step: { voice: "Voice ready", draft: "Draft ready", final: "Final video ready" }[phase] || "Ready", pct: 100, cancel: false, freshVoice: false });
  if (phase === "draft") v.fixing = [];
  return { title: cut(v.title || v.topic, 60) + ": " + ({ voice: "the voice is ready", draft: "the draft is ready", final: "the final video is ready" }[phase] || "ready"),
    body: { voice: "Listen to it and give it your OK.", draft: "Watch it and leave your notes.", final: "Accept the final video." }[phase] || "", url: "./#hub/" + v.id, tag: "hub-" + v.id };
}
