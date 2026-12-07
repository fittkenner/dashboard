// Voice: a sentence already read by Mark is never paid for twice; your own recording replaces ElevenLabs
import { test } from "node:test";
import assert from "node:assert/strict";
import { takeHash, splitByWords } from "../scripts/render-lib.mjs";
import { loadStore } from "./worker-stub.mjs";

test("the same words in the same voice give the same take, whatever the spacing", () => {
  assert.equal(takeHash("v1", "Your soda can  is fighting\nitself."), takeHash("v1", "Your soda can is fighting itself."));
  assert.notEqual(takeHash("v1", "a b"), takeHash("v2", "a b"));
  assert.notEqual(takeHash("v1", "a b"), takeHash("v1", "a c"));
});
test("Studio fingerprints a take exactly like the helper does", async () => {
  const s = await loadStore({ ELEVENLABS_API_KEY: "x" });
  const h = takeHash("WTUK291rZZ9CLPCiFTfh", "Hello there.");
  await s.call(`/takes/${h}?chars=12`, "PUT", null, new Uint8Array([1, 2, 3]));
  const r = await s.call("/ai/voice", "POST", { text: "Hello  there." });
  assert.equal(r.headers.get("x-take"), "reused");
  assert.deepEqual([...r.body], [1, 2, 3]);
  const st = (await s.call("/takes")).body.stats;
  assert.equal(st.reused, 1); assert.equal(st.reusedChars, 13);
});
test("a missing take is a 404, so the helper knows to make it", async () => {
  const s = await loadStore();
  assert.equal((await s.call(`/takes/${"a".repeat(64)}`)).status, 404);
});
test("a new sentence is made once by ElevenLabs and kept", async () => {
  let calls = 0; const real = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return new Response(new Uint8Array([9, 9]), { status: 200 }); };
  try {
    const s = await loadStore({ ELEVENLABS_API_KEY: "x" });
    const a = await s.call("/ai/voice", "POST", { text: "Brand new line." }), b = await s.call("/ai/voice", "POST", { text: "Brand new line." });
    assert.equal(a.headers.get("x-take"), "new"); assert.equal(b.headers.get("x-take"), "reused"); assert.equal(calls, 1);
  } finally { globalThis.fetch = real; }
});
test("your recording is shared between scenes by how many words each says", () => {
  const d = splitByWords([{ say: "one two three" }, { say: "four" }, { say: "" }], 14);
  assert.deepEqual(d.map(x => +x.toFixed(2)), [8, 4, 2]);
  assert.equal(+d.reduce((a, b) => a + b, 0).toFixed(6), 14);
});
test("a recording uploaded to a finished video makes it again, and goes away with the video", async () => {
  const s = await loadStore();
  await s.storage.put("videos", ["v1"]); s.mem.set("video:v1", { id: "v1", status: "done", mode: "video+voice", plan: { shots: [] }, parts: 1 });
  await s.call("/videos/v1/narration/0", "PUT", null, new Uint8Array([5, 6])); await s.call("/videos/v1/narration/1", "PUT", null, new Uint8Array([7]));
  const v = (await s.call("/videos/v1/narration", "POST", { parts: 2, name: "me.wav", render: true })).body.video;
  assert.equal(v.status, "queued"); assert.equal(v.narration.name, "me.wav");
  assert.deepEqual([...(await s.call("/videos/v1/narration")).body], [5, 6, 7]);
  await s.call("/videos/v1", "DELETE");
  assert.ok(![...s.mem.keys()].some(k => k.startsWith("vbin:v1:narr")));
});

// ── Old videos' voices kept as takes ──
import { sceneCuts } from "../scripts/render-lib.mjs";
test("an old voice is cut where the scenes meet: the silences that fit each scene's share of the words", () => {
  // three scenes of 6, 3 and 9 words (2.4 s, 1.2 s, 3.6 s); pauses inside scenes too (commas)
  const says = ["one two three four five six", "seven eight nine", "a b c d e f g h i"];
  const gaps = [[1.1, 1.3], [2.3, 2.6], [3.0, 3.1], [3.75, 4.05], [5.5, 5.7]];
  assert.deepEqual(sceneCuts(says, gaps, 7.3).map(x => +x.toFixed(2)), [2.56, 4.01]);
});
test("no cut when the voice doesn't fit the words (a wrong take is worse than none)", () => {
  assert.equal(sceneCuts(["one two three", "four five six"], [[0.5, 0.7]], 6), null);   // only a cut at 0.7 s for 3 s scenes
  assert.equal(sceneCuts(["one", "two", "three"], [[1, 1.2]], 3), null);                // fewer silences than borders
  assert.equal(sceneCuts(["one", ""], [[1, 1.2]], 3), null);                            // a silent scene: needs the exact starts
  assert.deepEqual(sceneCuts(["just one scene"], [], 2), []);
});
