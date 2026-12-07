// Phase 4: a cut-off render goes on from its frames, captions as SRT, streaming links that expire, and the delivery package
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { crc32 as zcrc } from "node:zlib";
import { framesKey, framesToRedo, captionGroups, toSrt } from "../scripts/render-lib.mjs";
import { loadStore } from "./worker-stub.mjs";

test("frames: empty files and the last one (maybe half-written) are drawn again, the rest is kept", () => {
  const sizes = { "f_0001.jpg": 900, "f_0002.jpg": 0, "f_0003.jpg": 800, "f_0004.jpg": 700, "other.txt": 5 };
  assert.deepEqual(framesToRedo(Object.keys(sizes), n => sizes[n]), { keep: 2, drop: ["f_0002.jpg", "f_0004.jpg"] });
  assert.deepEqual(framesToRedo([], () => 0), { keep: 0, drop: [] });
});
test("frames of a changed plan are never mixed with the old ones", () => {
  assert.equal(framesKey("v1", { a: 1 }), framesKey("v1", { a: 1 }));
  assert.notEqual(framesKey("v1", { a: 1 }), framesKey("v1", { a: 2 }));
});
test("SRT: numbered groups with times inside each scene's voice", () => {
  const g = captionGroups([{ say: "the can is lying to you", voice: 2, dur: 2.5 }, { say: "look", voice: 1, dur: 1.2 }]);
  assert.deepEqual(g.map(x => x.text), ["the can is", "lying to you", "look"]);
  assert.equal(g[2].start, 2.5);
  const srt = toSrt(g);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:00,\d{3}\nthe can is\n\n2\n/);
  assert.match(srt, /\n3\n00:00:02,500 --> 00:00:03,500\nlook\n$/);
});

async function withVideo(env = {}) {
  const s = await loadStore({ STUDIO_TOKEN: "secret-token", ...env });
  await s.storage.put("videos", ["v1"]);
  s.mem.set("video:v1", { id: "v1", status: "working", mode: "video", look: "pixel", topic: "soda", plan: { shots: [] } });
  // A 25-byte "video" in parts of 10 bytes
  const bytes = Uint8Array.from({ length: 25 }, (_, i) => i);
  for (let i = 0; i < 3; i++) await s.call(`/jobs/v1/file/${i}`, "PUT", null, bytes.slice(i * 10, i * 10 + 10));
  await s.call("/jobs/v1/done", "POST", { title: "Soda", parts: 3, size: 25, partSize: 10, srt: "1\n00:00:00,000 --> 00:00:01,000\nhi\n" });
  return { s, bytes };
}
test("the player gets only the bytes it asks for (and the whole file without a range)", async () => {
  const { s, bytes } = await withVideo();
  const call = (range) => s.store.fetch(new Request("https://studio.test/videos/v1/file", { headers: range ? { range } : {} }));
  let r = await call("bytes=8-21");
  assert.equal(r.status, 206); assert.equal(r.headers.get("content-range"), "bytes 8-21/25");
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [...bytes.slice(8, 22)]);
  r = await call("bytes=-5"); assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [20, 21, 22, 23, 24]);
  r = await call("bytes=30-"); assert.equal(r.status, 416);
  r = await call(); assert.equal(r.status, 200); assert.equal(r.headers.get("accept-ranges"), "bytes");
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [...bytes]);
});
test("ranges also work for older videos that didn't say their part size", async () => {
  const { s, bytes } = await withVideo();
  s.mem.set("video:v1", { ...s.mem.get("video:v1"), partSize: 0 });
  const r = await s.store.fetch(new Request("https://studio.test/videos/v1/file", { headers: { range: "bytes=12-" } }));
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [...bytes.slice(12)]);
});
test("captions download as an .srt file", async () => {
  const { s } = await withVideo();
  const r = await s.call("/videos/v1/srt");
  assert.equal(r.status, 200); assert.match(r.headers.get("content-disposition"), /v1\.srt/);
  assert.equal(new TextDecoder().decode(r.body), "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
});
test("a media link opens the video without the token, only for that video and only until it expires", async () => {
  const { s } = await withVideo();
  const link = (await s.call("/videos/v1/link", "POST", {})).body;
  assert.match(link.url, /^https:\/\/studio\.test\/media\/v1\/\d+\/[a-f0-9]{32}\/file$/);
  const env = { STUDIO_TOKEN: "secret-token", ALLOWED_ORIGIN: "https://me.test", STORE: { idFromName: () => "x", get: () => s.store } };
  const outer = (u, headers = {}) => s.mod.default.fetch(new Request(u, { headers }), env);
  let r = await outer(link.url, { range: "bytes=0-3" });
  assert.equal(r.status, 206); assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [0, 1, 2, 3]);
  assert.equal((await outer(link.url.replace("/v1/", "/v2/"))).status, 403);                      // another video
  const old = link.url.replace(/\/(\d+)\//, (_, e) => `/${+e - 7 * 3600}/`);
  assert.equal((await outer(old)).status, 403);                                                     // expired (and the signature no longer matches)
  const [, , exp] = link.url.match(/media\/(v1)\/(\d+)/), past = Math.floor(Date.now() / 1000) - 5;
  const signed = `https://studio.test/media/v1/${past}/${await s.mod.signMedia("secret-token", "v1", past)}/file`;
  assert.equal((await outer(signed)).status, 403);                                                  // right signature, but expired
  assert.ok(+exp > Date.now() / 1000);
  assert.equal((await outer("https://studio.test/videos/v1/file")).status, 401);                  // everything else still needs the token
});
test("a Mac that was cut off takes its own render back first, and it's counted as resumed", async () => {
  const s = await loadStore();
  await s.storage.put("videos", ["a", "b"]);
  s.mem.set("video:a", { id: "a", status: "queued", look: "3d", t: 2 });
  s.mem.set("video:b", { id: "b", status: "working", look: "3d", byDevice: "Sam's Mac", claimedAt: Date.now(), t: 1 });
  const job = (await s.call("/jobs/next", "POST", { look: "3d", any: true, device: "Sam's Mac" })).body.job;
  assert.deepEqual([job.id, job.resumed, job.by], ["b", 1, "mac"]);
  const other = (await s.call("/jobs/next", "POST", { look: "3d", any: true, device: "Other Mac" })).body.job;
  assert.deepEqual([other.id, other.resumed], ["a", 0]);
});
test("the approved cover is kept with its version", async () => {
  const { s } = await withVideo();
  const v = (await s.call("/videos/v1/cover", "POST", { text: "SODA LIES", color: "#ff4fd8" })).body.video;
  assert.deepEqual(v.cover && [v.cover.text, v.cover.color, v.cover.version], ["SODA LIES", "#ff4fd8", 1]);
  assert.equal((await s.call("/videos/v1/cover", "POST", { text: "X", color: "red" })).body.video.cover.color, "#ffe14d");
});

// The package is made in the browser: its code is taken from the page between "delivery:begin" and "delivery:end"
const page = readFileSync(new URL("../src/template.html", import.meta.url), "utf8");
const code = page.slice(page.indexOf("// delivery:begin"), page.indexOf("// delivery:end"));
const { crc32, makeZip, deliveryTexts, deliveryIcs } = new Function(code + "; return { crc32, makeZip, deliveryTexts, deliveryIcs };")();

test("the ZIP has every file, byte for byte, with the right checksums", async () => {
  const big = Uint8Array.from({ length: 5 << 20 }, (_, i) => (i * 31) & 255);
  const zip = new Uint8Array(await (await makeZip([{ name: "video.mp4", data: big }, { name: "texts.txt", data: "héllo" }], new Date(2026, 11, 7, 10, 30))).arrayBuffer());
  const dv = new DataView(zip.buffer), eocd = zip.length - 22;
  assert.equal(dv.getUint32(eocd, true), 0x06054b50); assert.equal(dv.getUint16(eocd + 10, true), 2);
  let cd = dv.getUint32(eocd + 16, true); const names = [];
  for (let i = 0; i < 2; i++) {
    assert.equal(dv.getUint32(cd, true), 0x02014b50);
    const crc = dv.getUint32(cd + 16, true), size = dv.getUint32(cd + 20, true), nl = dv.getUint16(cd + 28, true), off = dv.getUint32(cd + 42, true);
    const name = new TextDecoder().decode(zip.subarray(cd + 46, cd + 46 + nl)); names.push(name);
    const data = zip.subarray(off + 30 + nl, off + 30 + nl + size);
    assert.equal(crc, zcrc(data)); assert.equal(dv.getUint32(off, true), 0x04034b50);
    cd += 46 + nl;
  }
  assert.deepEqual(names, ["video.mp4", "texts.txt"]);
  assert.equal(zcrc(big), (crc32(big) ^ 0xffffffff) >>> 0);
});
test("texts per network say what's approved and what's still open", () => {
  const v = { id: "v1", title: "Your soda can is lying", version: 2, duration: 31, voiceUsed: "Mark", hookOk: { version: 2 }, cover: { text: "SODA", version: 1 },
    notes: [{ resolved: false }, { resolved: true }], qa: [{ ok: false }],
    kit: { youtube: { title: "YT title", description: "desc", tags: "a, b" }, tiktok: { caption: "tt cap", hashtags: "#x" }, titles: [{ title: "Alt", score: 5 }] } };
  const t = deliveryTexts(v, { youtube: Date.UTC(2026, 11, 11, 22) });
  assert.match(t, /First 3 seconds: approved · Cover: approved for an older version/);
  assert.match(t, /Open notes: 1 · Quality findings to check: 1/);
  assert.match(t, /── YouTube Shorts · post Friday, Dec 11/); assert.match(t, /Tags:\r\na, b/);
  assert.match(t, /── TikTok ──\r\nCaption:\r\ntt cap\r\n#x/);
  assert.match(t, /── Instagram Reels ──\r\n\(no text yet/); assert.match(t, /5\/6 · Alt/);
});
test("the calendar has one reminder per network, escaped and folded", () => {
  const ics = deliveryIcs({ id: "v1", title: "Soda; the truth, finally" }, { youtube: Date.UTC(2026, 11, 11, 22), tiktok: Date.UTC(2026, 11, 12, 1), facebook: null }, { youtube: "YouTube Shorts", tiktok: "TikTok" });
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 2);
  assert.match(ics, /DTSTART:20261211T220000Z/); assert.match(ics, /SUMMARY:Post on YouTube Shorts: Soda\\; the truth\\, finally/);
  assert.ok(ics.split("\r\n").every(l => l.length <= 75));
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
});
