// A long Pixel video written in parts at the same time: the lead's design, the writers' parts, one program from them
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { firstJSON, batchesOf, budgets, designPrompt, partPrompt, parseDesign, parsePart, joinParts } from "../scripts/pixel/split.mjs";
import { testPixelProgram } from "../scripts/pixel/make.mjs";
import { loadStore } from "./worker-stub.mjs";

test("scenes are split among 2-4 writers, every scene once, in order", () => {
  for (const n of [8, 12, 25, 40, 60]) {
    const b = batchesOf(n), all = b.flatMap(([a, z]) => Array.from({ length: z - a + 1 }, (_, i) => a + i));
    assert.deepEqual(all, Array.from({ length: n }, (_, i) => i + 1));
    assert.ok(b.length >= 2 && b.length <= 4, `${n}: ${b.length}`);
  }
  assert.deepEqual(batchesOf(25), [[1, 7], [8, 14], [15, 21], [22, 25]]);
  const { shared, part } = budgets(25); assert.ok(shared + part * 4 + 900 <= 60000);
});

const SHARED = `export function shared(px, lib) {
  const { hex, ease } = px;
  return { video: { size: 180, fps: 12, bg: "dark", light: 1 }, can: hex("#d23c3c"),
    part(p, x, y, k) { p.rect(x, y + 40 * (1 - ease.outQuart(k)), 30, 50, hex("#d23c3c")); } };
}`;
const part = (n, seed) => `export function scenes(px, lib, S) {
  return Array.from({ length: ${n} }, (_, i) => ({ bg: "dark", draw(p, t, s) { S.part(p, 70 + i * 3, 120, Math.min(1, t)); p.disc(20 + ${seed} * 10, 30, 4, S.can, 1); } }));
}`;
const design = `{"plan":{"kind":"pixelfx","notes":"red can"},"kit":{"youtube":{"title":"Soda"}}}
\`\`\`js
${SHARED}
\`\`\`
\`\`\`text
1. the can drops in
2. the tab lights up
3. bubbles rise
\`\`\``;

test("the lead's answer is read: JSON, shared code and the plan lines", () => {
  const d = parseDesign(design);
  assert.match(d.json, /"kind":"pixelfx"/); assert.match(d.shared, /export function shared/); assert.match(d.brief, /^1\. the can/);
  assert.equal(parseDesign("just words"), null);
  // a stray closing brace after the JSON (it happens) is dropped; a broken JSON means writing it in one go
  assert.equal(JSON.parse(parseDesign(design.replace("}}}\n", "}}}}\n")).json).plan.kind, "pixelfx");
  assert.equal(parseDesign(design.replace('"kind":"pixelfx"', '"kind":pixelfx')), null);
  assert.match(parsePart("Sure:\n```js\n" + part(2, 1) + "\n```"), /function scenes/);
  assert.equal(parsePart("no code"), null);
});
test("the first JSON object is found whole, braces in strings included", () => {
  assert.equal(firstJSON('Here: {"a":"x}{","b":{"c":1}}} trailing'), '{"a":"x}{","b":{"c":1}}');
  assert.equal(firstJSON('{"a":"say \\"hi\\" }"}'), '{"a":"say \\"hi\\" }"}');
  assert.equal(firstJSON("none"), null);
});
test("the prompts: the lead designs, each writer gets the design and only its scenes", () => {
  assert.match(designPrompt("BASE", 25), /BASE[\s\S]*export function shared[\s\S]*numbered 1 to 25/);
  const p = partPrompt("BASE", { shared: SHARED, brief: "1. x", from: 8, to: 14, n: 25 });
  assert.match(p, /ONLY scenes 8 to 14 .*\(7 scenes\)/); assert.match(p, /S\.part|export function shared/); assert.doesNotMatch(p, /PREVIOUS PART/);
  assert.match(partPrompt("BASE", { shared: SHARED, brief: "1. x", from: 1, to: 3, n: 25, previous: "old", problem: "it crashed" }), /PREVIOUS PART[\s\S]*old[\s\S]*it crashed/);
});
test("the parts become one program that runs, with every scene in order", async () => {
  const program = joinParts(SHARED, [part(2, 1), part(1, 2)]);
  assert.equal((await loadStore()).mod.checkProgram(program), null);
  const dir = mkdtempSync(path.join(tmpdir(), "split-"));
  try { assert.equal(await testPixelProgram({ program, scenes: 3, dir, seconds: 1 }), null); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});
test("only a long new Pixel video is split; a fix stays whole", async () => {
  const s = await loadStore(), scenes = n => Array.from({ length: n }, (_, i) => ({ say: "s" + i, image: "i" }));
  await s.storage.put("videos", ["a", "b", "c"]);
  s.mem.set("video:a", { id: "a", status: "planning", look: "pixel", scenes: scenes(25), t: Date.now() });
  s.mem.set("video:b", { id: "b", status: "planning", look: "pixel", scenes: scenes(4), t: Date.now() });
  s.mem.set("video:c", { id: "c", status: "planning", look: "pixel", scenes: scenes(25), fixing: ["n1"], notes: [{ id: "n1", at: 1, text: "x" }], plan: { kind: "pixelfx", program: "export default function video(){}" }, t: Date.now() });
  for (const id of ["a", "b", "c"]) await s.store.planVideo(s.mem.get("video:" + id));
  const got = {};
  for (let i = 0; i < 3; i++) { const t = (await s.call("/brain/next", "POST", { device: "Mac" + i })).body.task; got[s.mem.get("brain:" + t.id).videoId] = t.split; }
  assert.deepEqual(got, { a: true, b: false, c: false });
});
