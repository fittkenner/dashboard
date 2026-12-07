// Pixel videos without the Mac: GitHub Actions runs Claude Code for their tasks ("cloud"), and Studio starts that
// workflow as soon as there's Pixel work. 3D, Gemini's reviews and the rest stay on the Mac.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { loadStore } from "./worker-stub.mjs";

async function twoOrders(env) {
  const s = await loadStore(env);
  await s.storage.put("videos", ["p1", "d1"]);
  const scenes = [{ say: "a", image: "x" }, { say: "b", image: "y" }];
  s.mem.set("video:p1", { id: "p1", look: "pixel", seconds: 10, t: Date.now(), scenes });
  s.mem.set("video:d1", { id: "d1", look: "3d", seconds: 10, t: Date.now(), scenes });
  await s.store.planVideo(s.mem.get("video:d1")); s.mem.set("video:d1", { ...s.mem.get("video:d1"), status: "planning" });
  return s;
}

test("the cloud takes only the Pixel video's task and leaves 3D for the Mac", async () => {
  const s = await twoOrders();
  const pv = s.mem.get("video:p1"); await s.store.planVideo(pv); s.mem.set("video:p1", pv);
  assert.equal((await s.call("/brain/cloud")).body.waiting, 1);
  const { task } = (await s.call("/brain/next", "POST", { device: "anything", cloud: true })).body;
  assert.equal(s.mem.get("brain:" + task.id).videoId, "p1");
  assert.equal(task.pixel, true);
  assert.equal(s.mem.get("brain:" + task.id).device, "cloud");
  assert.match(s.mem.get("video:p1").step, /Claude is writing/);
  s.mem.set("brain:" + task.id, { ...s.mem.get("brain:" + task.id), status: "done" });
  assert.equal((await s.call("/brain/next", "POST", { cloud: true })).body.task, null);   // the 3D one isn't for the cloud
  const mac = (await s.call("/brain/next", "POST", { device: "Mac" })).body.task;
  assert.equal(s.mem.get("brain:" + mac.id).videoId, "d1");
});

test("the cloud working doesn't make the app think the Mac is on", async () => {
  const s = await twoOrders();
  const pv = s.mem.get("video:p1"); await s.store.planVideo(pv); s.mem.set("video:p1", pv);
  const { task } = (await s.call("/brain/next", "POST", { cloud: true })).body;
  await s.call("/gpu/beat", "POST", { device: "cloud", task: task.id, cloud: true, now: { doing: "writing", lines: 40 } });
  assert.equal(s.mem.get("gpu"), undefined);
  assert.equal(await s.store.macOnline(), false);
  assert.equal(s.mem.get("video:p1").planNow.lines, 40);
  assert.ok(s.mem.get("brain:" + task.id).beatAt);
  // A Pixel video waiting for Claude has a time even with the Mac off
  assert.equal(s.mem.get("video:p1").step, "Claude is writing the pixel animation");
});

test("a cloud run that stopped mid-task is taken back by the next run", async () => {
  const s = await twoOrders();
  const pv = s.mem.get("video:p1"); await s.store.planVideo(pv); s.mem.set("video:p1", pv);
  const first = (await s.call("/brain/next", "POST", { cloud: true })).body.task;
  const t = s.mem.get("brain:" + first.id); t.claimedAt = Date.now() - 5 * 60e3; s.mem.set("brain:" + first.id, t);
  assert.equal((await s.call("/brain/cloud")).body.waiting, 1);   // no sign of life for 5 minutes
  assert.equal((await s.call("/brain/next", "POST", { cloud: true })).body.task.id, first.id);
});

test("Studio starts the render on GitHub when you order a Pixel video (at most every 3 minutes)", async () => {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, o) => { calls.push({ url: String(url), o }); return new Response(null, { status: 204 }); };
  try {
    const s = await twoOrders({ GH_DISPATCH_TOKEN: "t0k", RENDER_REPO: "me/dashboard" });
    const pv = s.mem.get("video:p1"); await s.store.planVideo(pv); s.mem.set("video:p1", pv);
    await s.call("/chat", "DELETE");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.github.com/repos/me/dashboard/actions/workflows/render.yml/dispatches");
    assert.equal(calls[0].o.headers.authorization, "Bearer t0k");
    await s.call("/chat", "DELETE");
    assert.equal(calls.length, 1);
    // The runners' own calls never start another run
    s.mem.set("kick", 0);
    await s.call("/brain/next", "POST", { cloud: true });
    assert.equal(calls.length, 1);
  } finally { globalThis.fetch = real; }
});

test("no Pixel work, or no token: GitHub isn't called", async () => {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async url => { calls.push(url); return new Response(null, { status: 204 }); };
  try {
    const s = await twoOrders({ GH_DISPATCH_TOKEN: "t0k", RENDER_REPO: "me/dashboard" });
    await s.call("/chat", "DELETE");   // only the 3D order is waiting
    const t = await twoOrders();
    const pv = t.mem.get("video:p1"); await t.store.planVideo(pv); t.mem.set("video:p1", pv);
    await t.call("/chat", "DELETE");
    assert.equal(calls.length, 0);
  } finally { globalThis.fetch = real; }
});

// GitHub drops a workflow whose YAML doesn't parse, without saying so anywhere but the Actions tab: on Dec 7, 2026 a step
// name with ": " in it stopped every Pixel render. Plain names in the workflows may not have ": " inside.
test("the workflows' step names parse as YAML", () => {
  const dir = new URL("../.github/workflows/", import.meta.url);
  for (const f of readdirSync(dir).filter(x => /\.ya?ml$/.test(x))) {
    readFileSync(new URL(f, dir), "utf8").split("\n").forEach((line, i) => {
      const m = line.match(/^\s*-?\s*(name|description):\s+(.*)$/);
      if (!m || /^["'|>]/.test(m[2])) return;
      assert.doesNotMatch(m[2], /: /, `${f}:${i + 1} needs quotes around its ${m[1]}`);
    });
  }
});
