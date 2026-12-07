// Phase 6: a guess saved before posting is checked against the real views 7 days later; Facebook Reels as posts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reelPlays, fbReelPosts } from "../scripts/lib.mjs";
import { loadStore } from "./worker-stub.mjs";

const page = readFileSync(new URL("../src/template.html", import.meta.url), "utf8");
const code = page.slice(page.indexOf("// predict:begin"), page.indexOf("// predict:end"));
const P = new Function(code + "; return { titleMatch, matchPost, viewsAt7, baselineViews, predictionCheck, predictionSummary, parseViews };")();
const DAY = 864e5, NOW = Date.UTC(2026, 11, 7);

test("the post is found by its title, even when the network's title is a bit different", () => {
  const pred = { t: NOW - 10 * DAY, views: 10000 };
  const posts = [
    { id: "old", title: "Your soda can is lying to you", published: NOW - 30 * DAY },                  // before the guess
    { id: "x", title: "Why fridge doors have magnets", published: NOW - 8 * DAY },
    { id: "ok", title: "This soda can is LYING to you 🥤 #shorts", published: NOW - 9 * DAY } ];
  assert.equal(P.matchPost(pred, ["Your soda can is lying to you"], posts)?.id, "ok");
  assert.equal(P.matchPost(pred, ["How an ATM counts bills"], posts), null);
});
test("views at 7 days come from the first snapshot after day 7; before that they're 'so far'", () => {
  const post = { published: NOW - 10 * DAY, views: 9000, hist: [{ t: NOW - 6 * DAY, views: 3000 }, { t: NOW - 3 * DAY + 3600e3, views: 5200 }, { t: NOW, views: 9000 }] };
  assert.deepEqual(P.viewsAt7(post, NOW), { views: 5200, final: true });
  assert.deepEqual(P.viewsAt7({ published: NOW - 2 * DAY, views: 800 }, NOW), { views: 800, final: false });
});
test("a check: waiting, early and done with the ratio", () => {
  const pred = { t: NOW - 12 * DAY, views: 4000 };
  assert.equal(P.predictionCheck(pred, null, NOW).state, "waiting");
  const early = P.predictionCheck(pred, { published: NOW - 2 * DAY, views: 1000 }, NOW);
  assert.deepEqual([early.state, early.daysLeft], ["early", 5]);
  const done = P.predictionCheck(pred, { published: NOW - 9 * DAY, views: 9000, hist: [{ t: NOW - 2 * DAY + 1, views: 6000 }] }, NOW);
  assert.deepEqual([done.state, done.real, done.ratio], ["done", 6000, 1.5]);
});
test("the summary says if the guesses run high or low", () => {
  assert.equal(P.predictionSummary([{ state: "early", ratio: 9 }]), null);
  const s = P.predictionSummary([{ state: "done", ratio: 0.5 }, { state: "done", ratio: 0.4 }, { state: "done", ratio: 0.9 }]);
  assert.deepEqual([s.n, s.within, s.text], [3, 1, "you usually guess 2.0× too high"]);
  assert.equal(P.predictionSummary([{ state: "done", ratio: 1.1 }]).text, "your guesses are usually close");
});
test("your normal: the median 7-day views of your last posts (needs 3)", () => {
  const p = (d, v) => ({ published: NOW - d * DAY, views: v });
  assert.equal(P.baselineViews([p(8, 100), p(9, 300), p(2, 9999)], NOW), null);
  assert.equal(P.baselineViews([p(8, 100), p(9, 300), p(10, 200), p(2, 9999)], NOW), 200);
});
test("views can be typed as 12k, 1.5m or 12,000", () => {
  assert.deepEqual(["12k", "1.5m", "12,000", "abc"].map(P.parseViews), [12000, 1500000, 12000, NaN]);
});
test("the Studio keeps one guess per network and refuses empty ones", async () => {
  const s = await loadStore();
  s.mem.set("video:v1", { id: "v1", status: "done", version: 2 });
  assert.equal((await s.call("/videos/v1/predict", "POST", { platform: "myspace", views: 10 })).status, 400);
  assert.equal((await s.call("/videos/v1/predict", "POST", { platform: "tiktok", views: 0 })).status, 400);
  await s.call("/videos/v1/predict", "POST", { platform: "tiktok", views: 5000 });
  const v = (await s.call("/videos/v1/predict", "POST", { platform: "tiktok", views: 8000, why: "strong hook" })).body.video;
  assert.equal(v.predictions.length, 1); assert.deepEqual([v.predictions[0].views, v.predictions[0].version, v.predictions[0].why], [8000, 2, "strong hook"]);
  const after = (await s.call(`/videos/v1/predict/${v.predictions[0].id}`, "DELETE")).body.video;
  assert.equal(after.predictions.length, 0);
});
test("Facebook Reels become posts with plays, likes and comments", () => {
  assert.equal(reelPlays([{ name: "blue_reels_play_count", values: [{ value: 1234 }] }]), 1234);
  assert.equal(reelPlays([{ name: "fb_reels_total_plays", values: [{ value: 99 }] }, { name: "blue_reels_play_count", values: [{ value: 1 }] }]), 99);
  assert.equal(reelPlays([]), null);
  const [p] = fbReelPosts([{ id: "77", description: "Your soda can is lying\nmore text", created_time: "2026-12-01T18:00:00+0000", permalink_url: "/reel/77", length: 31.4,
    picture: "https://scontent.fbcdn.net/x.jpg", likes: { summary: { total_count: 12 } }, comments: { summary: { total_count: 3 } } }], { 77: 5400 });
  assert.deepEqual(p, { id: "77", title: "Your soda can is lying", published: Date.UTC(2026, 11, 1, 18), thumb: "https://scontent.fbcdn.net/x.jpg",
    url: "https://www.facebook.com/reel/77", views: 5400, likes: 12, comments: 3, duration: 31 });
  assert.equal(fbReelPosts([{ id: "8" }])[0].title, "Reel");
});
test("a short topic or common words never match an unrelated post", () => {
  const pred = { t: NOW - 10 * DAY, views: 1 }, posts = [{ id: "a", title: "I tried building a desk in 24 hours", published: NOW - 5 * DAY }, { id: "b", title: "Why your fridge hums at night", published: NOW - 5 * DAY }];
  assert.equal(P.matchPost(pred, ["2 km building", "Why your soda can is lying"], posts), null);
  assert.equal(P.matchPost(pred, ["The fridge hums: why at night?"], posts)?.id, "b");
});
