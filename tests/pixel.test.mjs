// Pixel videos with pixelfx: Claude's answer carries a program; the Studio keeps it; the runner draws it in a sandbox
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, statSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadStore } from "./worker-stub.mjs";
import { makePixelVideo, testPixelProgram, errorOf } from "../scripts/pixel/make.mjs";
import { catalogLines } from "../scripts/pixel/catalog.mjs";
import { PIXELFX_CATALOG } from "../worker/src/pixelfx-catalog.js";

const DEMO = readFileSync(new URL("./fixtures/pixel-demo.mjs", import.meta.url), "utf8");
const answer = program => `Here it is.\n{"plan":{"kind":"pixelfx","notes":"red can"},"kit":{"youtube":{"title":"Why soda fizzes"}}}\n\`\`\`js\n${program}\n\`\`\``;

async function pixelOrder() {
  const s = await loadStore();
  await s.storage.put("videos", ["v1"]);
  s.mem.set("video:v1", { id: "v1", status: "planning", look: "pixel", seconds: 10, t: Date.now(), scenes: [{ say: "a", image: "x" }, { say: "b", image: "y" }] });
  await s.store.planVideo(s.mem.get("video:v1"));
  s.mem.set("video:v1", { ...s.mem.get("video:v1"), status: "planning" });
  return s;
}

test("a Pixel order asks Claude for a pixelfx program, with the effect library", async () => {
  const s = await pixelOrder();
  const { task } = (await s.call("/brain/next", "POST", { device: "Mac" })).body;
  assert.match(task.prompt, /pixelfx/);
  assert.match(task.prompt, /explosions\/cartoon-pow/);
  assert.match(task.prompt, /```js/);
  assert.doesNotMatch(task.prompt, /"objects":\[/);
});
test("Claude's program is kept as the plan; its braces don't confuse the JSON", async () => {
  const s = await pixelOrder();
  const { task } = (await s.call("/brain/next", "POST", { device: "Mac" })).body;
  const r = await s.call(`/brain/${task.id}/done`, "POST", { text: answer(DEMO) });
  assert.equal(r.body.ok, true);
  const v = s.mem.get("video:v1");
  assert.equal(v.plan.kind, "pixelfx");
  assert.match(v.plan.program, /export default function video/);
  assert.equal(v.plan.notes, "red can");
  assert.equal(v.kit.youtube.title, "Why soda fizzes");
  assert.equal(v.status, "queued");
  assert.equal(s.mem.get("brain:" + task.id).program, undefined);
});
test("an answer without a program, or with a forbidden one, goes back to Claude", async () => {
  for (const text of [`{"plan":{"kind":"pixelfx"}}`, answer("import fs from 'node:fs';\nexport default () => ({ scenes: [{}] })"), answer("export default () => ({ scenes: [{ draw(p) { p.px(Math.random() * 9, 1, 1) } }] })")]) {
    const s = await pixelOrder();
    const { task } = (await s.call("/brain/next", "POST", { device: "Mac" })).body;
    const r = await s.call(`/brain/${task.id}/done`, "POST", { text });
    assert.equal(r.body.ok, false);
    assert.equal(s.mem.get("brain:" + task.id).status, "queued");
    assert.equal(s.mem.get("video:v1").plan, undefined);
  }
});
test("the catalog lists the whole library, and every id in it exists", () => {
  const lines = PIXELFX_CATALOG.split("\n");
  assert.ok(lines.length >= 200);
  const md = readFileSync(new URL("../vendor/pixelfx/docs/CATALOG.md", import.meta.url), "utf8");
  assert.equal(catalogLines(md).length, lines.length, "run node scripts/pixel/catalog.mjs");
  for (const l of lines) statSync(new URL(`../vendor/pixelfx/src/fx/${l.split(" ")[0]}.js`, import.meta.url));
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
test("the runner draws Claude's program to a 1440×2560 video", { skip: !hasFfmpeg && "no ffmpeg" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pixel-"));
  try {
    const video = await makePixelVideo({ program: DEMO, durations: [1, 1], dir, crf: 30 });
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=width,height,nb_read_frames", "-of", "csv=p=0", video], { encoding: "utf8" }).stdout.trim();
    assert.equal(probe, "1440,2560,60");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("the program runs in a sandbox (no ffmpeg needed): no writing files, no secrets, and a crash says where", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pixel-"));
  process.env.SECRET_FOR_TEST = "s3cret";
  try {
    const write = `export default function video() { globalThis.process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "x"))}, "x"); return { scenes: [{}] }; }`;
    await assert.rejects(makePixelVideo({ program: write, durations: [1], dir }), /didn't start.*(restricted|ERR_ACCESS_DENIED|allow-fs-write)/);
    const env = `export default function video() { if (globalThis.process.env.SECRET_FOR_TEST) throw new Error("saw the secret"); throw new Error("clean env"); }`;
    await assert.rejects(makePixelVideo({ program: env, durations: [1], dir }), /clean env/);
    const crash = `export default function video() { return { scenes: [{ draw(p, t) { if (t > 0.2) nope(); } }] }; }`;
    assert.match(await testPixelProgram({ program: crash, dir, seconds: 1 }), /stopped at frame \d+.*nope is not defined/);
    assert.equal(await testPixelProgram({ program: DEMO, scenes: 2, dir, seconds: 1 }), null);
  } finally { delete process.env.SECRET_FOR_TEST; rmSync(dir, { recursive: true, force: true }); }
});
test("errorOf keeps the error and the line in Claude's program", () => {
  const e = errorOf("file:///x/program.mjs:3\nReferenceError: nope is not defined\n    at Object.draw (file:///x/program.mjs:3:9)\n    at file:///y/run.mjs:65:40\n");
  assert.match(e, /ReferenceError: nope/); assert.doesNotMatch(e, /run\.mjs/);
});
test("native: the program's own size and frame rate, lossless, for the final pass to enlarge once", { skip: !hasFfmpeg && "no ffmpeg" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pixel-"));
  try {
    const video = await makePixelVideo({ program: DEMO, durations: [1, 1], dir, native: true });
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=codec_name,width,height,nb_read_frames", "-of", "csv=p=0", video], { encoding: "utf8" }).stdout.trim().split(",");
    const info = JSON.parse(spawnSync(process.execPath, [new URL("../scripts/pixel/run.mjs", import.meta.url).pathname, path.join(dir, "program.mjs"), "--info"], { encoding: "utf8" }).stdout || "{}");
    assert.equal(probe[0], "ffv1");
    if (info.w) assert.deepEqual(probe.slice(1).map(Number), [info.w, info.h, 2 * info.fps]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
