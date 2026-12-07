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
  assert.match(task.prompt, /THIS IS A FIX of version 1/); assert.match(task.prompt, /at 0:04 \(scene 2\): this part hides the valve/); assert.match(task.prompt, /"can"/);
  s.mem.set("video:v1", { ...s.mem.get("video:v1"), status: "working" });
  const v2 = (await s.call("/jobs/v1/done", "POST", { title: "Soda", parts: 1, sceneStarts: [0, 2.5, 5.5] })).body.video;
  assert.equal(v2.version, 2); assert.equal(v2.notes[0].checkIn, 2);
  assert.notEqual(v2.hookOk?.version, 2);
});
