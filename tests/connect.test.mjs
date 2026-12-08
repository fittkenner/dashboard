// Connect buttons (Google for YouTube, Facebook Login for Facebook + Instagram), publishing from the Video Hub and
// automatic replies (worker/src/connect.js, worker/src/engage.js). Every network is a fake fetch.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadStore } from "./worker-stub.mjs";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function fakeNet(routes) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url), raw = opts.body;
    const body = raw instanceof URLSearchParams ? Object.fromEntries(raw) : raw instanceof Uint8Array ? raw : raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : null;
    calls.push({ url: u, method: opts.method || "GET", body, headers: opts.headers || {} });
    for (const [re, fn] of routes) if (re.test(u)) {
      const [status, data, headers = {}] = await fn(u, body, opts);
      return new Response(status === 308 || data == null ? null : typeof data === "string" ? data : JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
    }
    throw new Error("unexpected fetch " + u);
  };
  return calls;
}
const G = { GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gsec" }, M = { META_APP_ID: "mid", META_APP_SECRET: "msec" };
const stateOf = url => new URL(url).searchParams.get("state");
const html = r => new TextDecoder().decode(r.body);

test("Connect YouTube: needs the Google app, then one sign-in; the state works once; replies and the update use it", async () => {
  const none = await loadStore({});
  const no = await none.call("/connect/google/link", "POST", {});
  assert.equal(no.status, 400); assert.equal(no.body.setup, true);
  assert.equal(no.body.back, "https://studio.test/connect/google/back");

  const s = await loadStore({ ...G, STUDIO_TOKEN: "t" });
  const l = await s.call("/connect/google/link", "POST", {});
  const u = new URL(l.body.url);
  assert.equal(u.origin + u.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.match(u.searchParams.get("scope"), /youtube\.upload/); assert.match(u.searchParams.get("scope"), /youtube\.force-ssl/);
  assert.equal(u.searchParams.get("access_type"), "offline"); assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  const calls = fakeNet([
    [/oauth2\.googleapis\.com\/token/, (x, b) => b.grant_type === "authorization_code" ? [200, { access_token: "a1", refresh_token: "r1", expires_in: 3600, scope: "https://www.googleapis.com/auth/youtube.force-ssl https://www.googleapis.com/auth/youtube.upload" }] : [200, { access_token: "a2", expires_in: 3600 }]],
    [/youtube\/v3\/channels/, () => [200, { items: [{ id: "UC1", snippet: { title: "Rat Society" } }] }]],
    [/youtube\/v3\/comments/, () => [200, { id: "rep" }]]
  ]);
  const back = await s.call(`/connect/google/back?code=abc&state=${stateOf(l.body.url)}`);
  assert.match(html(back), /YouTube is connected/);
  const tok = calls.find(c => c.body?.grant_type === "authorization_code");
  assert.equal(tok.body.redirect_uri, "https://studio.test/connect/google/back"); assert.ok(tok.body.code_verifier.length > 40);
  assert.match(html(await s.call(`/connect/google/back?code=abc&state=${stateOf(l.body.url)}`)), /expired/);
  const st = (await s.call("/connect/status")).body.google;
  assert.equal(st.connected, true); assert.equal(st.canUpload, true); assert.equal(st.channel.title, "Rat Society");
  assert.equal((await s.call("/replies/status")).body.can.youtube, true);
  assert.equal((await s.call("/replies/publish", "POST", { id: "yt:Ug1", platform: "youtube", text: "Thanks!" })).status, 200);
  assert.equal(calls.find(c => /comments/.test(c.url)).headers.authorization, "Bearer a1");
  assert.equal((await s.call("/connect/creds")).body.youtube.access, "a1");
  await s.call("/connect/google/disconnect", "POST", {});
  assert.equal((await s.call("/connect/status")).body.google.connected, false);
});

test("Connect Facebook: the page with Instagram is chosen, you can switch pages, replies use the page token", async () => {
  const s = await loadStore(M);
  const l = await s.call("/connect/meta/link", "POST", {});
  assert.match(l.body.url, /facebook\.com\/v[\d.]+\/dialog\/oauth/);
  assert.match(new URL(l.body.url).searchParams.get("scope"), /instagram_content_publish/);
  const calls = fakeNet([
    [/oauth\/access_token\?.*code=/, () => [200, { access_token: "short" }]],
    [/oauth\/access_token\?.*fb_exchange_token/, () => [200, { access_token: "long", expires_in: 5184000 }]],
    [/me\/accounts/, () => [200, { data: [{ id: "p1", name: "Other page", access_token: "pt1" }, { id: "p2", name: "Rat Society", access_token: "pt2", instagram_business_account: { id: "ig2", username: "ratsociety" } }] }]],
    [/\/c9\/comments/, () => [200, { id: "r" }]]
  ]);
  assert.match(html(await s.call(`/connect/meta/back?code=xyz&state=${stateOf(l.body.url)}`)), /Instagram @ratsociety/);
  let st = (await s.call("/connect/status")).body.meta;
  assert.equal(st.page.id, "p2"); assert.equal(st.ig.username, "ratsociety"); assert.equal(st.pages.length, 2);
  assert.ok(!JSON.stringify(st).includes("pt2"), "page tokens never go to the page");
  const can = (await s.call("/replies/status")).body.can;
  assert.equal(can.facebook, true); assert.equal(can.instagram, true);
  await s.call("/replies/publish", "POST", { id: "fb:c9", platform: "facebook", text: "hey" });
  assert.equal(calls.at(-1).headers.authorization, "Bearer pt2");
  assert.equal((await s.call("/connect/meta/page", "POST", { id: "nope" })).status, 400);
  st = (await s.call("/connect/meta/page", "POST", { id: "p1" })).body.meta;
  assert.equal(st.page.id, "p1"); assert.equal(st.ig, null);
  const creds = (await s.call("/connect/creds")).body.meta;
  assert.equal(creds.pageToken, "pt1");
});

// A finished hub video whose file is SIZE bytes in parts of PART bytes
const CHUNK = 8 * 1024 * 1024, SIZE = CHUNK + 1000, PART = 3 * 1024 * 1024;
async function withVideo(s) {
  const v = { id: "v1", hub: true, stage: "publish", title: "Why rats win", text: { ytTitle: "Why rats win 🐀", ytDesc: "desc", meta: "Reel caption #rats" }, final: { parts: Math.ceil(SIZE / PART), size: SIZE, partSize: PART, thumbParts: 1 } };
  await s.storage.put("video:v1", v);
  for (let i = 0; i < v.final.parts; i++) await s.storage.put(`vbin:v1:final:${i}`, new Uint8Array(Math.min(PART, SIZE - i * PART)).fill(i + 1));
  await s.storage.put("gg:token", { refresh: "r", access: "ya", exp: Date.now() + 3e6, scope: "youtube.upload youtube.force-ssl" });
  await s.storage.put("meta:token", { pages: [{ id: "p2", name: "Rat Society", token: "pt", ig: { id: "ig2", username: "rs" } }], page: "p2" });
}
async function runAlarms(s, n = 12) {
  for (let i = 0; i < n && s.storage.alarm; i++) {
    const job = s.mem.get("pub:v1"); for (const x of Object.values(job?.nets || {})) x.after = 0; s.mem.set("pub:v1", job);
    s.storage.alarm = null; await s.store.alarm();
  }
}

test("Publish: YouTube gets the file in 8 MB pieces, Instagram and Facebook fetch a signed link, the card gets the links", async () => {
  const s = await loadStore({ ...G, STUDIO_TOKEN: "tok" });
  await withVideo(s);
  const pieces = [];
  const calls = fakeNet([
    [/upload\/youtube\/v3\/videos/, () => [200, {}, { location: "https://upload.example/session1" }]],
    [/upload\.example\/session1/, (u, b, o) => {
      const range = o.headers["content-range"]; pieces.push([range, b.length, b[0], b[b.length - 1]]);
      const end = +range.match(/-(\d+)\//)[1];
      return end + 1 < SIZE ? [308, null, { range: `bytes=0-${end}` }] : [200, { id: "ytVid", status: { privacyStatus: "public" } }];
    }],
    [/graph\.facebook\.com\/v[\d.]+\/ig2\/media$/, () => [200, { id: "cont1" }]],
    [/cont1\?fields=status_code/, () => [200, { status_code: "FINISHED" }]],
    [/ig2\/media_publish/, () => [200, { id: "m1" }]],
    [/m1\?fields=permalink/, () => [200, { permalink: "https://www.instagram.com/reel/abc/" }]],
    [/p2\/video_reels/, (u, b) => b.upload_phase === "start" ? [200, { video_id: "fb1", upload_url: "https://rupload.facebook.com/video-upload/v24.0/fb1" }] : [200, { success: true }]],
    [/rupload\.facebook\.com/, () => [200, { success: true }]],
    [/fb1\?fields=status/, () => [200, { status: { video_status: "ready" }, permalink_url: "/reel/fb1" }]]
  ]);
  assert.equal((await s.call("/publish/v1", "POST", { nets: [] })).status, 400);
  const r = await s.call("/publish/v1", "POST", { nets: ["youtube", "instagram", "facebook", "myspace"], privacy: "unlisted" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body.publish.nets), ["youtube", "instagram", "facebook"]);
  assert.ok(s.storage.alarm, "an alarm is set");
  assert.equal((await s.call("/publish/v1", "POST", { nets: ["youtube"] })).status, 409);
  await runAlarms(s);
  const pub = (await s.call("/publish/v1")).body.publish;
  for (const n of ["youtube", "instagram", "facebook"]) assert.equal(pub.nets[n].status, "done", n + ": " + JSON.stringify(pub.nets[n]));
  assert.equal(pub.nets.youtube.link, "https://youtube.com/shorts/ytVid");
  assert.equal(pub.nets.instagram.link, "https://www.instagram.com/reel/abc/");
  assert.equal(pub.nets.facebook.link, "https://www.facebook.com/reel/fb1");
  // YouTube: the right title and privacy, two pieces (8 MiB, then the rest), bytes from the right parts
  const start = calls.find(c => /uploadType=resumable/.test(c.url));
  assert.equal(start.body.snippet.title, "Why rats win 🐀"); assert.equal(start.body.status.privacyStatus, "unlisted");
  assert.equal(start.headers["x-upload-content-length"], String(SIZE));
  assert.deepEqual(pieces, [[`bytes 0-${CHUNK - 1}/${SIZE}`, CHUNK, 1, 3], [`bytes ${CHUNK}-${SIZE - 1}/${SIZE}`, 1000, 3, 3]]);
  // Instagram and Facebook get a signed link to the final video, and the caption
  const ig = calls.find(c => /ig2\/media$/.test(c.url));
  assert.match(ig.body.video_url, /^https:\/\/studio\.test\/media\/v1\/\d+\/[a-f0-9]{32}\/final$/);
  assert.match(ig.body.cover_url, /\/fthumb$/); assert.equal(ig.body.caption, "Reel caption #rats"); assert.equal(ig.body.media_type, "REELS");
  assert.match(calls.find(c => /rupload/.test(c.url)).headers.file_url, /\/final$/);
  assert.equal(calls.find(c => c.body?.upload_phase === "finish").body.description, "Reel caption #rats");
  assert.deepEqual(s.mem.get("video:v1").pubLinks.length, 3);
  assert.equal(s.storage.alarm, null, "nothing left to do");
  assert.equal((await s.call("/publish/v1", "POST", { nets: ["instagram"] })).status, 409);
});

test("Publish: a network that isn't connected is refused; a failure is reported and can be tried again", async () => {
  const s = await loadStore({ STUDIO_TOKEN: "tok" });
  await withVideo(s);
  assert.match((await s.call("/publish/v1", "POST", { nets: ["youtube"] })).body.error, /connect YouTube/);
  fakeNet([[/ig2\/media$/, () => [400, { error: { message: "video too long", code: 100 } }]]]);
  assert.equal((await s.call("/publish/v1", "POST", { nets: ["instagram"] })).status, 200);
  await runAlarms(s);
  const n = (await s.call("/publish/v1")).body.publish.nets.instagram;
  assert.equal(n.status, "failed"); assert.match(n.error, /too long/);
  assert.equal((await s.call("/publish/v1", "POST", { nets: ["instagram"] })).status, 200, "a failed network can go again");
  await s.storage.put("video:v2", { id: "v2", hub: true, stage: "final" });
  assert.match((await s.call("/publish/v2", "POST", { nets: ["instagram"] })).body.error, /render/);
});

test("Auto-replies: off until you turn them on; only praise and sure questions, recent, not yours, once, within the cap", async () => {
  const s = await loadStore({ YT_CLIENT_ID: "c", YT_CLIENT_SECRET: "s", YT_REFRESH: "r" });
  const posted = [];
  fakeNet([
    [/oauth2\.googleapis\.com\/token/, () => [200, { access_token: "at", expires_in: 3600 }]],
    [/youtube\/v3\/comments/, (u, b) => { posted.push(b.snippet); return [200, { id: "rep" + posted.length }]; }]
  ]);
  // Alfred's verdict depends on the comment
  s.store.env.AI.run = async (model, input) => {
    const t = input.messages.at(-1).content;
    const v = /love this/.test(t) ? { kind: "praise", sure: true, reply: "Thank you so much! 🐀" }
      : /how long/.test(t) ? { kind: "question", sure: false, reply: "About 3 years" }
      : /what is this/.test(t) ? { kind: "question", sure: true, reply: "It's a rat-sized city! Check http://spam.com" }
      : /trash/.test(t) ? { kind: "insult", sure: true, reply: "ok" } : { kind: "praise", sure: true, reply: "Thanks!" };
    return { choices: [{ message: { content: JSON.stringify(v) } }] };
  };
  const now = Date.now(), c = (id, text, extra = {}) => ({ id, platform: "youtube", text, author: "A" + id, post: "Rat city", t: now - 3600e3, ...extra });
  const list = [c("yt:1", "I love this video"), c("yt:2", "how long do rats live?"), c("yt:3", "what is this"), c("yt:4", "this is trash"),
    c("yt:5", "I love this old one", { t: now - 5 * 864e5 }), c("yt:6", "I love this, me", { mine: true }), c("yt:7", "great!!", { platform: "facebook" })];
  assert.equal((await s.call("/replies/auto/run", "POST", { comments: list })).body.off, true);
  const cfg = (await s.call("/replies/auto", "PUT", { on: { youtube: true, facebook: true }, cap: 2 })).body.cfg;
  assert.deepEqual([cfg.on.youtube, cfg.on.facebook, cfg.cap], [true, true, 2]);
  const r = (await s.call("/replies/auto/run", "POST", { comments: list })).body;
  assert.equal(r.replied, 1, JSON.stringify(r));
  assert.deepEqual(posted, [{ parentId: "1", textOriginal: "Thank you so much! 🐀" }]);
  const log = (await s.call("/replies/auto")).body.log;
  assert.equal(log[0].auto, "praise"); assert.equal(log[0].comment, "I love this video");
  // Same comments again: nothing new (each one is looked at once)
  assert.equal((await s.call("/replies/auto/run", "POST", { comments: list })).body.replied, 0);
  // The daily cap
  await s.call("/replies/auto/run", "POST", { comments: [c("yt:8", "nice"), c("yt:9", "cool"), c("yt:10", "wow")] });
  assert.equal(posted.length, 2, "cap of 2 a day");
});

test("Instagram Login works without a Facebook Page and never returns the token in account status", async () => {
  const s = await loadStore({ INSTAGRAM_APP_ID: "iid", INSTAGRAM_APP_SECRET: "isecret", DASHBOARD_SETTINGS_URL: "https://dashboard.test/#settings" });
  const url = new URL((await s.call("/connect/instagram/link", "POST", {})).body.url);
  assert.equal(url.origin, "https://www.instagram.com");
  assert.equal(url.searchParams.get("client_id"), "iid");
  assert.equal(url.searchParams.get("redirect_uri"), "https://studio.test/connect/instagram/back");
  const scope = url.searchParams.get("scope");
  const calls = fakeNet([
    [/api\.instagram\.com\/oauth\/access_token/, () => [200, { data: [{ access_token: "short", permissions: scope }] }]],
    [/graph\.instagram\.com\/access_token/, () => [200, { access_token: "long-secret", expires_in: 60 * 86400 }]],
    [/graph\.instagram\.com\/me\?fields=/, () => [200, { user_id: "12345", username: "rats" }]],
    [/graph\.instagram\.com\/refresh_access_token/, () => [200, { access_token: "renewed", expires_in: 60 * 86400 }]]
  ]);
  const callback = "/connect/instagram/back?code=ok&state=" + stateOf(url);
  assert.match(html(await s.call(callback)), /Return to dashboard settings/);
  const st = (await s.call("/connect/status")).body;
  assert.equal(st.instagram.username, "rats"); assert.ok(st.instagram.canPublish);
  assert.equal(st.meta.connected, false); assert.ok(!JSON.stringify(st).includes("long-secret"));
  assert.match(html(await s.call(callback)), /expired/);
  assert.equal((await s.call("/connect/creds")).body.instagram.access, "long-secret");
  assert.equal(calls.filter(c => c.url.includes("refresh_access_token")).length, 0);
  const saved = await s.storage.get("ig:oauth");
  await s.storage.put("ig:oauth", { ...saved, expires: Date.now() + 2 * 864e5 });
  assert.equal((await s.call("/connect/creds")).body.instagram.access, "renewed");
  assert.equal((await s.call("/connect/instagram/disconnect", "POST", {})).body.instagram.connected, false);
  assert.equal((await s.call("/connect/creds")).body.instagram, null);
});

test("private collector credentials and browser connections have separate audiences", async () => {
  const { mod } = await loadStore();
  const env = { STUDIO_TOKEN: "browser", COLLECTOR_TOKEN: "scheduled", STORE: { idFromName: () => "main", get: () => ({ fetch: () => Response.json({ ok: true }) }) } };
  const call = (path, token) => mod.default.fetch(new Request("https://studio.test" + path, { headers: { authorization: "Bearer " + token } }), env);
  assert.equal((await call("/connect/creds", "browser")).status, 401);
  assert.equal((await call("/connect/creds/", "scheduled")).status, 200);
  assert.equal((await call("/connect/status", "scheduled")).status, 401);
  assert.equal((await call("/connect/status", "browser")).status, 200);
});

test("YouTube search and scheduled trends use the connected account without a key", async () => {
  const { collectTrending } = await import("../scripts/trending.mjs");
  const s = await loadStore(G);
  await s.storage.put("gg:token", { access: "connected", refresh: "r", exp: Date.now() + 3600e3 });
  const calls = fakeNet([[/youtube\/v3\//, () => [200, { items: [] }]]]);
  const res = await s.call("/tools/youtube", "POST", { q: "rats" });
  assert.equal(res.status, 200); assert.deepEqual(res.body.results, []);
  const { warnings } = await collectTrending({ access: "connected", settings: {}, now: Date.now() });
  assert.deepEqual(warnings, []);
  assert.ok(calls.length >= 2);
  for (const c of calls) {
    assert.equal(c.headers.authorization, "Bearer connected");
    assert.equal(new URL(c.url).searchParams.has("key"), false);
  }
});
