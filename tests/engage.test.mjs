// Replies to comments, TikTok's official connector and questions in depth (worker/src/engage.js).
// Every network is a fake fetch: nothing here reaches YouTube, Meta or TikTok.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadStore } from "./worker-stub.mjs";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
// Answers by URL; records every call
function fakeNet(routes) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url), body = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body) : opts.body ? (() => { try { return JSON.parse(opts.body); } catch { return opts.body; } })() : null;
    calls.push({ url: u, method: opts.method || "GET", body, headers: opts.headers || {} });
    for (const [re, fn] of routes) if (re.test(u)) { const [status, data, headers = {}] = await fn(u, body); return new Response(typeof data === "string" ? data : JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } }); }
    throw new Error("unexpected fetch " + u);
  };
  return calls;
}
const YT_ENV = { YT_CLIENT_ID: "cid", YT_CLIENT_SECRET: "sec", YT_REFRESH: "refresh-token-123" };

test("a reply is posted on YouTube only once, and the comment is marked answered", async () => {
  const s = await loadStore(YT_ENV);
  const calls = fakeNet([
    [/oauth2\.googleapis\.com\/token/, () => [200, { access_token: "at", expires_in: 3600 }]],
    [/youtube\/v3\/comments/, (u, b) => [200, { id: "reply1", snippet: b.snippet }]]
  ]);
  const st = await s.call("/replies/status");
  assert.equal(st.body.can.youtube, true);
  assert.equal(st.body.can.tiktok, false);
  const r = await s.call("/replies/publish", "POST", { id: "yt:Ugx123", platform: "youtube", text: "Thanks! 🐀", author: "Ana" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const post = calls.find(c => /youtube\/v3\/comments/.test(c.url));
  assert.deepEqual(post.body, { snippet: { parentId: "Ugx123", textOriginal: "Thanks! 🐀" } });
  assert.equal(post.headers.authorization, "Bearer at");
  assert.deepEqual((await s.call("/doc/inbox")).body.doc.done, ["yt:Ugx123"]);
  const again = await s.call("/replies/publish", "POST", { id: "yt:Ugx123", platform: "youtube", text: "again" });
  assert.equal(again.status, 409);
  assert.equal(calls.filter(c => /youtube\/v3\/comments/.test(c.url)).length, 1);
});

test("replies stop at 80 a day and need text and a known network", async () => {
  const s = await loadStore({ META_PAGE_TOKEN: "page" });
  fakeNet([[/graph\.facebook\.com/, () => [200, { id: "c" }]]]);
  assert.equal((await s.call("/replies/publish", "POST", { id: "fb:1_2", platform: "myspace", text: "hi" })).status, 400);
  assert.equal((await s.call("/replies/publish", "POST", { id: "fb:1_2", platform: "facebook", text: "  " })).status, 400);
  await s.storage.put(`cap:publish:${new Date().toISOString().slice(0, 10)}`, 80);
  assert.equal((await s.call("/replies/publish", "POST", { id: "fb:1_3", platform: "facebook", text: "hi" })).status, 429);
});

test("Facebook and Instagram replies go to the right Graph address; a missing permission is explained", async () => {
  const s = await loadStore({ META_PAGE_TOKEN: "page" });
  const calls = fakeNet([
    [/graph\.facebook\.com\/v[\d.]+\/111_222\/comments/, () => [200, { id: "r1" }]],
    [/graph\.facebook\.com\/v[\d.]+\/1789\/replies/, () => [400, { error: { message: "(#10) no permission", code: 10 } }]]
  ]);
  assert.equal((await s.call("/replies/publish", "POST", { id: "fb:111_222", platform: "facebook", text: "hey" })).status, 200);
  assert.equal(calls[0].body.message, "hey");
  const ig = await s.call("/replies/publish", "POST", { id: "ig:1789", platform: "instagram", text: "hey" });
  assert.equal(ig.status, 502);
  assert.match(ig.body.error, /instagram_manage_comments/);
  // A failed post doesn't use up the comment: it can be tried again
  assert.ok(!(await s.call("/replies/status")).body.replies.some(r => r.id === "ig:1789"));
});

test("TikTok: register once, allow on TikTok's page, come back, then read-only calls and replies work", async () => {
  const s = await loadStore();
  const rpc = [];
  fakeNet([
    [/oauth\/tiktok\/register$/, () => [201, { client_id: "client-1" }]],
    [/oauth\/tiktok\/token$/, (u, b) => b.grant_type === "authorization_code" ? [200, { access_token: "tt-at", refresh_token: "tt-rt", expires_in: 86400, scope: "user.info.basic comment.list" }] : [400, {}]],
    [/tt-ads-mcp-organic-social$/, (u, b) => { rpc.push(b); return [200, { jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: JSON.stringify({ code: 0, data: { followers_count: 1234, comment_id: "reply-9" } }) }] } }]; }]
  ]);
  assert.equal((await s.call("/tiktok/status")).body.connected, false);
  const link = (await s.call("/tiktok/link", "POST", {})).body.url;
  const u = new URL(link);
  assert.equal(u.searchParams.get("client_id"), "client-1");
  assert.equal(u.searchParams.get("redirect_uri"), "https://studio.test/tiktok/back");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  // A made-up state is refused; the real one works once
  const bad = await s.call("/tiktok/back?code=abc&state=" + "x".repeat(20));
  assert.match(new TextDecoder().decode(bad.body), /expired/);
  const ok = await s.call(`/tiktok/back?code=abc&state=${u.searchParams.get("state")}`);
  assert.match(new TextDecoder().decode(ok.body), /connected/);
  const twice = await s.call(`/tiktok/back?code=abc&state=${u.searchParams.get("state")}`);
  assert.match(new TextDecoder().decode(twice.body), /expired/);
  assert.equal((await s.call("/tiktok/status")).body.connected, true);
  // Only read-only tools from the update
  assert.equal((await s.call("/tiktok/call", "POST", { tool: "account_user_comment_reply_create", args: {} })).status, 400);
  const got = await s.call("/tiktok/call", "POST", { tool: "account_user_get", args: { fields: ["followers_count"] } });
  assert.equal(got.body.data.data.followers_count, 1234);
  // A reply goes through the connector with the comment and its video
  const r = await s.call("/replies/publish", "POST", { id: "tt:7001", platform: "tiktok", postId: "7300000000000000001", text: "🐀" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const call = rpc.find(x => x.params?.name === "account_user_comment_reply_create");
  assert.deepEqual(call.params.arguments, { comment_id: "7001", video_id: "7300000000000000001", text: "🐀" });
});

test("a question in depth becomes a task for Claude (cloud too) and its answer comes back with an alert", async () => {
  const s = await loadStore();
  const q = await s.call("/deep", "POST", { question: "Why did my elevator video get more views?", context: "YouTube: 1,200 subscribers" });
  assert.equal(q.status, 200);
  const id = q.body.question.id;
  assert.equal(q.body.questions[0].status, "waiting");
  // The cloud may take it (it needs only Claude)
  assert.equal((await s.call("/brain/cloud")).body.waiting, 1);
  const t = (await s.call("/brain/next", "POST", { cloud: true })).body.task;
  assert.equal(t.kind, "deep");
  assert.match(t.prompt, /elevator video/);
  assert.match(t.prompt, /1,200 subscribers/);
  assert.equal((await s.call("/deep")).body.questions[0].status, "working");
  let pushed = null; s.store.pushAll = async m => { pushed = m; return 1; };
  const done = await s.call(`/brain/${t.id}/done`, "POST", { text: "**In short:** the hook was a surprise.\n\nEvidence: …" });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const after = (await s.call("/deep")).body.questions[0];
  assert.equal(after.status, "ready");
  assert.match(after.answer, /In short/);
  assert.match(pushed.title, /Claude answered/);
  assert.equal((await s.call(`/deep/${id}/dismiss`, "POST", {})).body.questions.length, 0);
});

test("the change log keeps the kind of change and what it was", async () => {
  const s = await loadStore();
  const doc = { items: [{ id: "a", key: "yt:1:v1", title: "Elevator", network: "youtube", tag: "New title", kind: "title", before: "Old", after: "What Really Happens", t: 1 }, { id: "b", key: "yt:1:v2", title: "Cart", network: "youtube", tag: "question hook", t: 2 }] };
  const r = await s.call("/doc/changes", "PUT", { doc });
  assert.equal(r.body.doc.items[0].kind, "title");
  assert.equal(r.body.doc.items[0].after, "What Really Happens");
  assert.equal(r.body.doc.items[1].kind, "test");
});
