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
