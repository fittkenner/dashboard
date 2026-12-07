// The video line: who takes which order (your Mac or the cloud) and when each one should be ready
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadStore } from "./worker-stub.mjs";

async function withVideos(list) {
  const s = await loadStore(), now = Date.now();
  // the studio keeps the newest first
  await s.storage.put("videos", list.map(v => v.id).reverse());
  list.forEach((v, i) => s.mem.set("video:" + v.id, { status: "queued", seconds: 30, t: now - (list.length - i) * 1000, ...v }));
  return s;
}
const MAC = { look: "3d", any: true, device: "Mac" };

test("the Mac takes 3D first, then Pixel, oldest first", async () => {
  const s = await withVideos([{ id: "p1", look: "pixel" }, { id: "d1", look: "3d" }, { id: "p2", look: "pixel" }]);
  const got = [];
  // The helper asks only when it's free: each order is finished before the next one
  for (let i = 0; i < 4; i++) { const id = (await s.call("/jobs/next", "POST", MAC)).body.job?.id ?? null; got.push(id); if (id) await s.call(`/jobs/${id}/done`, "POST", { parts: 1 }); }
  assert.deepEqual(got, ["d1", "p1", "p2", null]);
});
test("the cloud only takes Pixel; an older helper only takes 3D", async () => {
  const s = await withVideos([{ id: "p1", look: "pixel" }, { id: "d1", look: "3d" }]);
  assert.equal((await s.call("/jobs/next", "POST", {})).body.job.id, "p1");
  assert.equal((await s.call("/jobs/next", "POST", {})).body.job, null);
  assert.equal((await s.call("/jobs/next", "POST", { look: "3d", device: "Old Mac" })).body.job.id, "d1");
});
test("an order stuck for too long is taken again", async () => {
  const s = await withVideos([{ id: "p1", look: "pixel", status: "working", claimedAt: Date.now() - 60 * 60e3 }]);
  assert.equal((await s.call("/jobs/next", "POST", {})).body.job.id, "p1");
});
test("with the Mac on, both looks share its line, 3D first", async () => {
  const s = await withVideos([{ id: "p1", look: "pixel" }, { id: "d1", look: "3d" }]);
  await s.storage.put("gpu", { at: Date.now(), device: "Mac", any: true });
  const { body } = await s.call("/videos");
  const by = Object.fromEntries(body.videos.map(v => [v.id, v]));
  assert.ok(by.d1.startsAt < by.p1.startsAt && by.p1.startsAt >= by.d1.readyAt);
  assert.equal(by.p1.onMac, true);
});
test("with the Mac off, Pixel waits for the cloud and 3D has no time", async () => {
  const s = await withVideos([{ id: "p1", look: "pixel" }, { id: "d1", look: "3d" }]);
  const { body } = await s.call("/videos");
  const by = Object.fromEntries(body.videos.map(v => [v.id, v]));
  assert.equal(by.d1.startsAt, null);
  assert.ok(by.p1.startsAt > Date.now() && !by.p1.onMac);
});
test("the wait says why, and Claude's planning time goes down as it runs", async () => {
  const s = await withVideos([{ id: "d1", look: "3d" }, { id: "p1", look: "pixel", status: "planning", planAt: Date.now() - 6 * 60e3 }, { id: "p2", look: "pixel", status: "planning", planAt: Date.now() }]);
  await s.storage.put("gpu", { at: Date.now(), device: "Mac", any: true });
  const { body } = await s.call("/videos");
  const by = Object.fromEntries(body.videos.map(v => [v.id, v]));
  assert.equal(by.d1.waitFor, "pickup");
  assert.ok(by.p1.waitFor.startsWith("plan") && by.p2.waitFor.startsWith("plan"));
  // asked 10 min ago: about 2 min of plan left, not the full 12
  const fresh = await withVideos([{ id: "p3", look: "pixel", status: "planning", planAt: Date.now() - 10 * 60e3 }]);
  await fresh.storage.put("gpu", { at: Date.now(), device: "Mac", any: true });
  const p3 = (await fresh.call("/videos")).body.videos[0];
  assert.ok(p3.startsAt - Date.now() < 3 * 60e3, `starts in ${(p3.startsAt - Date.now()) / 60e3} min`);
  assert.equal(p3.waitFor, "plan");
  // Claude began again 1 min ago (the helper restarted): the wait counts from then, not from when it was asked for
  const again = await withVideos([{ id: "p4", look: "pixel", status: "planning", planAt: Date.now() - 30 * 60e3, planStart: Date.now() - 60e3 }]);
  await again.storage.put("gpu", { at: Date.now(), device: "Mac", any: true });
  const p4 = (await again.call("/videos")).body.videos[0];
  assert.ok(p4.startsAt - Date.now() > 10 * 60e3, `starts in ${(p4.startsAt - Date.now()) / 60e3} min`);
});
test("while Claude thinks on the Mac for many minutes, the Mac still shows as on", async () => {
  const s = await withVideos([{ id: "p1", look: "pixel", status: "planning", planAt: Date.now() - 5 * 60e3, brainId: "b1" }]);
  await s.storage.put("gpu", { at: Date.now() - 12 * 60e3, device: "Mac", any: true, claude: true });
  await s.storage.put("brain", ["b1"]); s.mem.set("brain:b1", { id: "b1", kind: "make", status: "working", claimedAt: Date.now() - 12 * 60e3, tries: 1 });
  assert.equal((await s.call("/gpu")).body.gpu.online, true);
  assert.ok((await s.call("/videos")).body.videos[0].startsAt, "the planning video has a time");
  // the helper's beat keeps it fresh; once nothing is working and it's quiet, it's off
  assert.equal((await s.call("/gpu/beat", "POST", { device: "Mac", task: "b1" })).body.ok, true);
  assert.ok(s.mem.get("brain:b1").beatAt > Date.now() - 5000);
  s.mem.set("brain:b1", { ...s.mem.get("brain:b1"), status: "done" });
  await s.storage.put("gpu", { at: Date.now() - 12 * 60e3, device: "Mac", any: true });
  assert.equal((await s.call("/gpu")).body.gpu.online, false);
});
test("a Claude task cut off by a helper restart is taken back at once", async () => {
  const s = await loadStore();
  await s.storage.put("brain", ["b0", "b1"]);
  s.mem.set("brain:b0", { id: "b0", kind: "script", status: "queued", prompt: "x", tries: 0, t: Date.now() });
  s.mem.set("brain:b1", { id: "b1", kind: "make", status: "working", prompt: "y", claimedAt: Date.now() - 5 * 60e3, tries: 1 });   // old helper: no device
  const first = (await s.call("/brain/next", "POST", { device: "Mac" })).body.task;
  assert.equal(first.id, "b1");
  assert.equal(s.mem.get("brain:b1").device, "Mac");
  // another Mac asking doesn't steal a fresh task from this one
  s.mem.set("brain:b0", { ...s.mem.get("brain:b0"), status: "done" });
  assert.equal((await s.call("/brain/next", "POST", { device: "Other Mac" })).body.task, null);
});
test("restarting the helper doesn't use up Claude's 3 tries", async () => {
  const s = await loadStore();
  await s.storage.put("brain", ["b1"]);
  s.mem.set("brain:b1", { id: "b1", kind: "make", status: "queued", prompt: "y", tries: 0, t: Date.now() });
  for (let i = 0; i < 6; i++) assert.equal((await s.call("/brain/next", "POST", { device: "Mac" })).body.task?.id, "b1");   // taken, then 5 restarts
  assert.deepEqual([s.mem.get("brain:b1").tries, s.mem.get("brain:b1").restarts, s.mem.get("brain:b1").status], [1, 5, "working"]);
  await s.call("/brain/next", "POST", { device: "Mac" }); await s.call("/brain/next", "POST", { device: "Mac" });
  assert.equal(s.mem.get("brain:b1").status, "failed");
  assert.match(s.mem.get("brain:b1").error, /restarted too many times/);
});
test("the helper's upkeep knows when something you asked for is waiting", async () => {
  const s = await withVideos([{ id: "d1", look: "pixel", status: "done" }]);
  assert.equal((await s.call("/work/waiting?device=Mac")).body.waiting, false);
  await s.storage.put("brain", ["b1"]); s.mem.set("brain:b1", { id: "b1", kind: "make", status: "working", claimedAt: Date.now(), tries: 1 });
  assert.equal((await s.call("/work/waiting?device=Mac")).body.waiting, true);   // cut off by a restart: waiting for this Mac
  s.mem.set("brain:b1", { id: "b1", kind: "make", status: "working", claimedAt: Date.now(), device: "Other", tries: 1 });
  assert.equal((await s.call("/work/waiting?device=Mac")).body.waiting, false);
});
test("Fable 5.2 only for 3D scenes and fixes with notes; Opus 5.5 for the rest", async () => {
  const s = await loadStore();
  const hardOf = async v => { await s.store.planVideo(v); return s.mem.get("brain:" + v.brainId).hard; };
  assert.equal(await hardOf({ id: "a", look: "pixel", scenes: [{ say: "x" }] }), false);
  assert.equal(await hardOf({ id: "b", look: "3d", scenes: [{ say: "x" }] }), true);
  assert.equal(await hardOf({ id: "c", look: "pixel", scenes: [{ say: "x" }], fixing: ["n1"] }), true);
});
test("the time left learns your Mac apart from the cloud, and Claude's planning time", async () => {
  const s = await withVideos([{ id: "p1", look: "pixel", seconds: 60 }]);
  await s.storage.put("gpu", { at: Date.now(), device: "Mac", any: true });
  await s.storage.put("rstats", { pixel: { perSec: 30, n: 5 } });   // the slow cloud
  const left = async () => { const v = (await s.call("/videos")).body.videos[0]; return (v.readyAt - v.startsAt) / 60e3; };
  assert.ok(await left() < 10, "on the Mac it doesn't use the cloud's slow numbers");
  await s.store.learnPlan(3 * 60e3);
  assert.equal((await s.storage.get("rstats")).plan.ms, 3 * 60e3);
  await s.store.learnSpeed({ look: "pixel", by: "mac", startedAt: Date.now() - 6 * 60e3, duration: 60 });
  const st = await s.storage.get("rstats");
  assert.ok(st["pixel@mac"] && st.pixel.perSec === 30);
});
