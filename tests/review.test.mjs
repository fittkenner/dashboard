// Reviewing a draft: the quality check finds what to look at, notes land on the right scene, "fix" sends them to Claude
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFreezes, parseSilences, qaChecks, sceneStarts } from "../scripts/render-lib.mjs";
import { loadStore } from "./worker-stub.mjs";

const FREEZE = `[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 4.25
[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 2.75
[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 7`;
const SILENCE = `[silencedetect @ 0x2] silence_start: 6.1
[silencedetect @ 0x2] silence_end: 7.6 | silence_duration: 1.5
[silencedetect @ 0x2] silence_start: 18.2`;

test("ffmpeg's detectors are read right", () => {
  assert.deepEqual(parseFreezes(FREEZE), [{ at: 4.25, dur: 2.75 }]);
  assert.deepEqual(parseSilences(SILENCE), [{ at: 6.1, dur: 1.5 }, { at: 18.2, dur: null }]);
});
test("the findings: a frozen stretch, a gap, a silent ending and a slow first sentence", () => {
  const qa = qaChecks({ freezes: parseFreezes(FREEZE), silences: parseSilences(SILENCE), total: 20.4, firstVoice: 3.8 });
  assert.deepEqual(qa.map(x => [x.kind, x.at]), [["hook", 0], ["frozen", 4.3], ["gap", 6.1], ["silent-end", 18.2]]);
});
test("short pauses and the last 0.6 s pad are not findings", () => {
  assert.deepEqual(qaChecks({ silences: [{ at: 5, dur: 0.4 }, { at: 19.8, dur: null }], total: 20.4, firstVoice: 2.1 }), []);
});
test("a video with no voice isn't checked for voice gaps", () => {
  assert.deepEqual(qaChecks({ silences: [{ at: 1, dur: 9 }], total: 10, firstVoice: 5, voiced: false }), []);
});
test("scene start times add up the scene lengths", () => assert.deepEqual(sceneStarts([{ dur: 2.5 }, { dur: 3 }, { dur: 4 }]), [0, 2.5, 5.5]));

async function doneVideo() {
  const s = await loadStore();
  await s.storage.put("videos", ["v1"]);
  s.mem.set("video:v1", { id: "v1", status: "working", mode: "video+voice", look: "pixel", topic: "soda can", title: "Soda",
    scenes: [{ say: "a", image: "x" }, { say: "b", image: "y" }, { say: "c", image: "z" }], plan: { objects: [{ id: "can" }], shots: [{}, {}, {}] } });
  await s.call("/jobs/v1/done", "POST", { title: "Soda", parts: 1, duration: 9, qa: [{ kind: "gap", at: 6.1, dur: 1.5, msg: "A 1.5 s gap" }], sceneStarts: [0, 2.5, 5.5] });
  return s;
}
test("a note at a second is tied to its scene and version", async () => {
  const s = await doneVideo();
  const v = (await s.call("/videos/v1/notes", "POST", { at: 4.2, text: "this part hides the valve" })).body.video;
  assert.deepEqual([v.version, v.notes[0].scene, v.notes[0].version, v.notes[0].at], [1, 2, 1, 4.2]);
});
test("a finding marked as meant to be, and the first 3 s approved for this version only", async () => {
  const s = await doneVideo();
  assert.equal((await s.call("/videos/v1/qa/0", "POST", { ok: true })).body.video.qa[0].ok, true);
  assert.deepEqual((await s.call("/videos/v1/hook", "POST", { ok: true })).body.video.hookOk.version, 1);
});
test("fix with my notes: Claude gets the notes and the previous plan, and the next version asks to check them", async () => {
  const s = await doneVideo();
  assert.equal((await s.call("/videos/v1/fix", "POST", {})).status, 400);   // no notes yet
  await s.call("/videos/v1/notes", "POST", { at: 4.2, text: "this part hides the valve" });
  const v = (await s.call("/videos/v1/fix", "POST", {})).body.video;
  assert.equal(v.status, "planning");
  const task = s.mem.get("brain:" + v.brainId);
  assert.match(task.prompt, /THIS IS A FIX of version 1/); assert.match(task.prompt, /at 0:04 \(scene 2\) · Animation: this part hides the valve/); assert.match(task.prompt, /Keep the words exactly as they are/); assert.match(task.prompt, /"can"/);
  s.mem.set("video:v1", { ...s.mem.get("video:v1"), status: "working" });
  const v2 = (await s.call("/jobs/v1/done", "POST", { title: "Soda", parts: 1, sceneStarts: [0, 2.5, 5.5] })).body.video;
  assert.equal(v2.version, 2); assert.equal(v2.notes[0].checkIn, 2);
  assert.notEqual(v2.hookOk?.version, 2);
});

test("a draft note keeps what it's for, the area of the frame (in the 360×640 Pixel canvas) and a small photo", async () => {
  const s = await doneVideo();
  const photo = "data:image/jpeg;base64," + "A".repeat(200);
  let v = (await s.call("/videos/v1/notes", "POST", { at: 1, text: "bigger bubbles", para: "Effect", zone: { x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, photo })).body.video;
  assert.deepEqual([v.notes[0].para, v.notes[0].zone, v.notes[0].photo], ["Effect", { x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, photo]);
  // anything else is dropped: an unknown "for", an area outside the frame, a photo that isn't a small JPEG
  v = (await s.call("/videos/v1/notes", "POST", { at: 2, text: "x", para: "Nope", zone: { x: 0.5, y: 0, w: 2, h: 1 }, photo: "data:image/png;base64,AAAA" })).body.video;
  assert.deepEqual([v.notes[1].para, v.notes[1].zone, v.notes[1].photo], ["Animation", null, null]);
  await s.call("/videos/v1/fix", "POST", {});
  const task = s.mem.get("brain:" + s.mem.get("video:v1").brainId);
  assert.match(task.prompt, /at 0:01 \(scene 1\) · Effect \[area x 90-270, y 320-480 of the 360×640 canvas\]: bigger bubbles/);
});
test("Script notes let Claude change the words of their scenes, and the new words replace the script", async () => {
  const s = await doneVideo();
  s.mem.set("video:v1", { ...s.mem.get("video:v1"), look: "3d" });
  await s.call("/videos/v1/notes", "POST", { at: 3, text: "say it simpler", para: "Script" });
  const v = (await s.call("/videos/v1/fix", "POST", {})).body.video, task = s.mem.get("brain:" + v.brainId);
  assert.match(task.prompt, /Change the words only where a Script note below asks/); assert.match(task.prompt, /include "scenes" with ALL the scenes/);
  const text = JSON.stringify({ scenes: [{ say: "a", image: "x" }, { say: "B simpler", image: "y" }, { say: "c", image: "z" }], plan: { objects: [{ id: "can", shape: "cube" }], shots: [{}, {}, {}] } });
  assert.equal((await s.call(`/brain/${v.brainId}/done`, "POST", { text })).status, 200);
  assert.equal(s.mem.get("video:v1").scenes[1].say, "B simpler"); assert.match(s.mem.get("video:v1").script, /B simpler/);
});
test("reopen a done note: it's pending again and can be sent again", async () => {
  const s = await doneVideo();
  const id = (await s.call("/videos/v1/notes", "POST", { at: 4, text: "the valve" })).body.video.notes[0].id;
  await s.call("/videos/v1/notes/" + id, "PUT", { resolved: true });
  const n = (await s.call("/videos/v1/notes/" + id, "PUT", { reopen: true })).body.video.notes[0];
  assert.deepEqual([n.resolved, n.sent, n.checkIn], [false, null, null]);
});
test("the frame strip is kept with the draft and served as a JPEG", async () => {
  const s = await loadStore();
  await s.storage.put("videos", ["v1"]);
  s.mem.set("video:v1", { id: "v1", status: "working", mode: "video", look: "pixel", topic: "t", scenes: [{ say: "a", image: "x" }] });
  const v = (await s.call("/jobs/v1/done", "POST", { parts: 1, strip: { parts: 1, every: 0.5, cols: 10, total: 12, w: 72, h: 128 } })).body.video;
  assert.deepEqual(v.strip, { parts: 1, every: 0.5, cols: 10, total: 12, w: 72, h: 128 });
  assert.equal((await s.call("/jobs/v1/done", "POST", { parts: 1 })).body.video.strip, null);
});
test("Review script: «fix with my notes» needs notes and sends the whole script to Claude", async () => {
  const s = await loadStore();
  const scenes = [{ say: "A soda can is a tiny tank.", image: "can" }, { say: "Open it.", image: "tab" }];
  assert.equal((await s.call("/videos/script/fix", "POST", { title: "Soda", scenes, notes: [] })).status, 400);
  assert.equal((await s.call("/videos/script/fix", "POST", { title: "Soda", scenes: [], notes: [{ scene: 1, text: "x" }] })).status, 400);
  const r = await s.call("/videos/script/fix", "POST", { title: "Soda", scenes, notes: [{ scene: 2, text: "sentence 2: name the tab" }], seconds: 30, version: 3 });
  const task = s.mem.get("brain:" + r.body.task.id);
  assert.equal(task.kind, "script");
  assert.match(task.prompt, /This is version 3 of the script/); assert.match(task.prompt, /- scene 2: sentence 2: name the tab/); assert.match(task.prompt, /1\. VOICE: A soda can is a tiny tank\./);
});
test("videos made before the frame strip get one later: listed until the Mac sends it, and only tried twice", async () => {
  const s = await loadStore();
  await s.storage.put("videos", ["a", "b", "c"]);
  s.mem.set("video:a", { id: "a", status: "done", parts: 2, fileType: "mp4", done: 2 });
  s.mem.set("video:b", { id: "b", status: "done", parts: 1, fileType: "mp3", done: 3 });
  s.mem.set("video:c", { id: "c", status: "done", parts: 1, fileType: "mp4", done: 1, strip: { parts: 1 } });
  assert.deepEqual((await s.call("/strips/missing")).body.videos.map(v => v.id), ["a"]);
  await s.call("/videos/a/strip", "POST", { failed: true }); await s.call("/videos/a/strip", "POST", { failed: true });
  assert.deepEqual((await s.call("/strips/missing")).body.videos, []);
  s.mem.set("video:a", { ...s.mem.get("video:a"), stripTried: 0 });
  const v = (await s.call("/videos/a/strip", "POST", { parts: 1, every: 0.5, cols: 10, total: 12, w: 72, h: 128 })).body.video;
  assert.deepEqual(v.strip, { parts: 1, every: 0.5, cols: 10, total: 12, w: 72, h: 128 });
  assert.deepEqual((await s.call("/strips/missing")).body.videos, []);
});
test("old voices: offered once per video, kept only when Whisper hears the scene's words, never counted as paid", async () => {
  let heard = "a soda can is a tiny pressure tank";
  const s = await loadStore({ AI: { run: async () => ({ text: heard }) } });
  await s.storage.put("videos", ["o1", "o2", "o3"]);
  const old = { status: "done", parts: 1, mode: "video+voice", voiceUsed: "ElevenLabs Mark", done: 5, scenes: [{ say: "A soda can is a tiny pressure tank." }, { say: "Open it." }] };
  s.mem.set("video:o1", { id: "o1", ...old });
  s.mem.set("video:o2", { id: "o2", ...old, music: true });                                   // music under the voice: can't be cut out
  s.mem.set("video:o3", { id: "o3", ...old, voiceUsed: "Your recording" });
  const list = (await s.call("/takes/old")).body.videos;
  assert.deepEqual(list.map(v => [v.id, v.says.length, v.starts]), [["o1", 2, null]]);
  const { createHash } = await import("node:crypto");
  const h = t => createHash("sha256").update(`mark:WTUK291rZZ9CLPCiFTfh|${t}`).digest("hex");
  assert.deepEqual((await s.call("/takes/have", "POST", { hashes: [h("A soda can is a tiny pressure tank."), "x"] })).body.missing, [h("A soda can is a tiny pressure tank.")]);
  const mp3 = new Uint8Array(4000).fill(7);
  assert.equal((await s.call(`/takes/${h("Open it.")}/old?video=o1&scene=0`, "PUT", null, mp3)).status, 400);    // not this scene's words
  heard = "open the window";
  assert.equal((await s.call(`/takes/${h("A soda can is a tiny pressure tank.")}/old?video=o1&scene=0`, "PUT", null, mp3)).body.saved, false);
  heard = "A soda can is a tiny pressure tank.";
  assert.equal((await s.call(`/takes/${h("A soda can is a tiny pressure tank.")}/old?video=o1&scene=0`, "PUT", null, mp3)).body.saved, true);
  assert.ok(s.mem.get("take:" + h("A soda can is a tiny pressure tank.")));
  assert.equal((await s.call("/takes")).body.stats.made, 0);
  await s.call("/videos/o1/takes", "POST", { saved: 1 });
  assert.deepEqual((await s.call("/takes/old")).body.videos, []);
});

// 👁 Gemini watches it: a task only a helper with Gemini CLI takes; its notes are suggestions until you keep them
test("Gemini watches the draft: only a helper with Gemini takes it, and its notes wait for your OK", async () => {
  const s = await doneVideo();
  // Gemini isn't set up on the Mac yet: the page says how
  assert.match((await s.call("/videos/v1/watch", "POST", {})).body.error, /gemini-cli/);
  await s.call("/brain/next", "POST", { device: "Mac", can: ["watch"] });   // a helper that has Gemini
  const v = (await s.call("/videos/v1/watch", "POST", {})).body.video;
  assert.equal(v.watch.status, "queued");
  assert.match(s.mem.get("brain:" + v.watch.task).prompt, /LISTEN to its audio[\s\S]*\[2\.5 s\] VOICE: b/);
  // asking twice doesn't make a second task
  assert.equal((await s.call("/videos/v1/watch", "POST", {})).body.video.watch.task, v.watch.task);
  // a helper without Gemini doesn't take it (and isn't kept from its upkeep by it)
  assert.equal((await s.call("/brain/next", "POST", { device: "Mac" })).body.task, null);
  assert.equal((await s.call("/work/waiting?device=Mac")).body.waiting, false);
  const task = (await s.call("/brain/next", "POST", { device: "Mac", can: ["watch"] })).body.task;
  assert.deepEqual([task.kind, task.videoId, task.version], ["watch", "v1", 1]);
  assert.equal(s.mem.get("video:v1").watch.status, "working");
  const text = "Here:\n" + JSON.stringify({ summary: "Good build.", hook: "Strong.", notes: [
    { at: 6.4, para: "Audio", text: "The voice cuts off on 'valve'." }, { at: 1.2, para: "Weird", text: "The lid pops in." }, { at: 99, para: "Script", text: "" }] });
  assert.equal((await s.call(`/brain/${task.id}/done`, "POST", { text })).body.ok, true);
  let w = s.mem.get("video:v1").watch;
  assert.deepEqual([w.status, w.summary, w.notes.map(n => [n.at, n.para, n.scene])], ["done", "Good build.", [[1.2, "Animation", 1], [6.4, "Audio", 3]]]);
  assert.equal((s.mem.get("video:v1").notes || []).length, 0);   // nothing goes to Claude until you keep it
  // Keep one, dismiss the other
  let r = (await s.call(`/videos/v1/watch/${w.notes[1].id}`, "POST", { keep: true })).body.video;
  assert.deepEqual([r.notes.length, r.notes[0].by, r.notes[0].at, r.notes[0].scene, r.watch.notes.length], [1, "gemini", 6.4, 3, 1]);
  r = (await s.call(`/videos/v1/watch/${r.watch.notes[0].id}`, "POST", { keep: false })).body.video;
  assert.deepEqual([r.notes.length, r.watch.notes.length], [1, 0]);
});
test("Gemini failing shows why on the draft", async () => {
  const s = await doneVideo();
  await s.call("/brain/next", "POST", { device: "Mac", can: ["watch"] });
  await s.call("/videos/v1/watch", "POST", {});
  const task = (await s.call("/brain/next", "POST", { device: "Mac", can: ["watch"] })).body.task;
  await s.call(`/brain/${task.id}/fail`, "POST", { error: "Gemini CLI isn't signed in on this Mac" });
  assert.match(s.mem.get("video:v1").watch.error, /Gemini on your Mac: Gemini CLI isn't signed in/);
});
test("the copy for Gemini stays small, even for a long video", async () => {
  const { reviewCopyArgs } = await import("../scripts/render-lib.mjs");
  for (const secs of [20, 60, 180, 600]) {
    const a = reviewCopyArgs("in.mp4", "out.mp4", secs), kb = parseInt(a[a.indexOf("-b:v") + 1]) + parseInt(a[a.indexOf("-b:a") + 1]);
    assert.ok(kb * secs / 8 / 1024 <= 12.5, `${secs} s → ${(kb * secs / 8 / 1024).toFixed(1)} MB`);
  }
});
