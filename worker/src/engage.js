// ───────── What Atomic Studio's Ultron does, in the Studio too ─────────
//  1. Reply to comments from the app (YouTube, Facebook, Instagram and TikTok): one tap per reply, never on its own,
//     at most 80 a day, and a comment is answered from here only once.
//  2. TikTok through TikTok's official connector for assistants (the "TikTok Social MCP Server", TikTok for Business):
//     no developer app, no Sandbox, no review. The Studio registers itself (dynamic client registration) and you allow
//     it once on TikTok's page. The day pass lasts 24 hours and is renewed here; the long one lasts a year.
//  3. Questions in depth: Claude (your Claude subscription, on your Mac or in the cloud) answers with all your numbers
//     and your phone gets an alert when the answer is ready.
//
// Routes (all with the Studio token, except /tiktok/back, which TikTok's page sends the browser to):
//   GET  /replies/status       which networks can reply, today's count and the latest replies
//   POST /replies/publish      { id, platform, commentId, postId, text } → posts the reply, marks the comment answered
//   GET  /tiktok/status        connected or not, since when, until when, what it allows
//   POST /tiktok/link          the address of TikTok's page to allow access (valid 15 minutes, one use)
//   GET  /tiktok/back          where TikTok comes back with the code; saves the pass
//   POST /tiktok/call          { tool, args }: READ-ONLY tools (…_get, discovery_search…) for the 20-minute update
//   POST /tiktok/disconnect    forgets the pass
//   GET  /deep                 the questions in depth, with their state and answer
//   POST /deep                 { question, context } → a task for Claude
//   POST /deep/:id/dismiss     hides it on every device

export const TT_SERVER = "https://business-api.tiktok.com/open_mcp/tt-ads-mcp-organic-social";
const TT_OAUTH = TT_SERVER + "/oauth/tiktok";
const TT_CLIENT_NAME = "Creator Dashboard Studio";
const REPLY_CAP = 80, REPLY_MAX = 1000, DEEP_CAP = 12, DEEP_KEEP = 25;
const NETS = ["youtube", "facebook", "instagram", "tiktok"];
const GRAPH = "https://graph.facebook.com/v24.0";

import { googleAccess, instagramAccess, metaPage } from "./connect.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const clip = (s, n) => String(s ?? "").slice(0, n);
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
const esc = s => String(s).replace(/[<>&"]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);

// Only tools that read: those ending in _get and TikTok's trend search. Nothing that creates, deletes, posts or changes.
export const readOnlyTool = t => typeof t === "string" && /^[a-z_]{3,80}$/.test(t) && (/_get$/.test(t) || /^discovery_search/.test(t));

// ───────── TikTok's official connector ─────────
async function ttClient(S, back) {
  const saved = await S.get("tt:client", null);
  if (saved?.client_id && saved.back === back) return saved;
  const r = await fetch(TT_OAUTH + "/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: TT_CLIENT_NAME, redirect_uris: [back], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.client_id) throw new Error("TikTok didn't let the Studio register (" + clip(j.error_description || j.error || r.status, 120) + ")");
  const c = { client_id: j.client_id, back, t: Date.now() };
  await S.put("tt:client", c);
  return c;
}
async function ttLink(S, req) {
  const back = new URL(req.url).origin + "/tiktok/back", c = await ttClient(S, back);
  const verifier = random(48), state = random(24);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  // One-use states, 15 minutes each (older ones are swept here)
  const states = (await S.get("tt:states", [])).filter(x => x.exp > Date.now()).slice(-9);
  states.push({ state, verifier, exp: Date.now() + 15 * 60e3 });
  await S.put("tt:states", states);
  const u = new URL(TT_OAUTH + "/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", resource: TT_SERVER, client_id: c.client_id, redirect_uri: back, code_challenge: challenge, code_challenge_method: "S256", state })) u.searchParams.set(k, v);
  return { url: u.toString(), minutes: 15 };
}
const page = (title, text, ok) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:17px/1.5 system-ui,sans-serif;background:#0d0a14;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}main{max-width:420px}h1{font-size:22px;color:${ok ? "#7be3a5" : "#ff7aa8"}}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });

export async function ttBack(S, req) {
  const u = new URL(req.url), code = u.searchParams.get("code") || "", state = u.searchParams.get("state") || "";
  if (u.searchParams.get("error")) return page("Not connected", "TikTok says access wasn't allowed. You can close this page and ask for a new link in the dashboard.");
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(state) || !code || code.length > 2000) return page("Link not valid", "This link doesn't come from your dashboard, or it was already used.");
  const states = await S.get("tt:states", []), hit = states.find(x => x.state === state && x.exp > Date.now());
  await S.put("tt:states", states.filter(x => x.state !== state && x.exp > Date.now()));
  if (!hit) return page("The link expired", "Links last 15 minutes and work once. Ask for a new one in the dashboard.");
  const c = await S.get("tt:client", null);
  if (!c) return page("Not registered", "Ask for a new link in the dashboard.");
  const r = await fetch(TT_OAUTH + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: hit.verifier, redirect_uri: c.back, client_id: c.client_id }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token || !j.refresh_token) return page("Not connected", "TikTok didn't hand over access (" + clip(j.error_description || j.error || r.status, 120) + "). Ask for a new link.");
  await ttSave(S, j, Date.now());
  return page("TikTok is connected ✓", "Your dashboard can now read your TikTok numbers and comments, and reply when you tap Reply. Access lasts a year. You can close this page.", true);
}
async function ttSave(S, j, since) {
  const now = Date.now();
  const t = { access: j.access_token, refresh: j.refresh_token, exp: now + (Number(j.expires_in) || 86400) * 1000 - 5 * 60e3,
    refreshExp: now + (Number(j.refresh_token_expires_in) || 31536000) * 1000, scope: clip(j.scope, 2000), since, renewed: now };
  await S.put("tt:token", t);
  return t;
}
async function ttAccess(S) {
  const t = await S.get("tt:token", null);
  if (!t) throw new Error("TikTok isn't connected yet: tap Connect TikTok in the dashboard");
  if (Date.now() < t.exp) return t.access;
  const c = await S.get("tt:client", null);
  const r = await fetch(TT_OAUTH + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh, client_id: c?.client_id || "" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("TikTok's access stopped working (" + clip(j.error_description || j.error || r.status, 120) + "): connect TikTok again");
  return (await ttSave(S, { ...j, refresh_token: j.refresh_token || t.refresh }, t.since)).access;
}
// One JSON-RPC call to the connector; if it asks for a session first, it opens one and tries again
async function ttRpc(S, method, params, session) {
  const access = await ttAccess(S);
  const h = { authorization: "Bearer " + access, "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (session) h["mcp-session-id"] = session;
  const r = await fetch(TT_SERVER, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: params || {} }) });
  const type = r.headers.get("content-type") || "", text = await r.text();
  let j = null;
  if (type.includes("event-stream")) { for (const l of text.split(/\r?\n/)) if (l.startsWith("data:")) { try { const x = JSON.parse(l.slice(5)); if (x && (x.result || x.error)) j = x; } catch {} } }
  else { try { j = JSON.parse(text); } catch {} }
  return { status: r.status, j, session: r.headers.get("mcp-session-id"), raw: j ? null : text.slice(0, 300) };
}
async function ttSession(S) {
  const r = await ttRpc(S, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: TT_CLIENT_NAME, version: "1.0" } });
  if (r.session) {
    const access = await ttAccess(S);
    await fetch(TT_SERVER, { method: "POST", headers: { authorization: "Bearer " + access, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": r.session },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }).catch(() => {});
  }
  return r.session || null;
}
export async function ttTool(S, tool, args) {
  const method = tool === "tools/list" ? "tools/list" : "tools/call", params = method === "tools/list" ? {} : { name: tool, arguments: args || {} };
  let r = await ttRpc(S, method, params);
  const wantsSession = x => x.status === 400 || x.status === 404 || (x.j?.error && /session|initiali/i.test(String(x.j.error.message || "")));
  if (wantsSession(r)) r = await ttRpc(S, method, params, await ttSession(S));
  if (!r.j) throw new Error("TikTok's connector answered " + r.status + (r.raw ? ": " + r.raw : ""));
  if (r.j.error) throw new Error("TikTok's connector said: " + clip(r.j.error.message || JSON.stringify(r.j.error), 220));
  const res = r.j.result || {};
  if (method === "tools/list") return res;
  // The answer comes as text (almost always JSON) inside "content"; structured data wins when it's there
  if (res.structuredContent) return { error: !!res.isError, data: res.structuredContent };
  let data = (res.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
  try { data = JSON.parse(data); } catch {}
  return { error: !!res.isError, data };
}
async function ttReply(S, commentId, videoId, text) {
  const r = await ttTool(S, "account_user_comment_reply_create", { comment_id: commentId, video_id: videoId, text });
  const code = r.data && typeof r.data === "object" ? r.data.code : null;
  if (r.error || (code != null && code !== 0)) throw new Error("TikTok said: " + clip(typeof r.data === "string" ? r.data : (r.data?.message || JSON.stringify(r.data)), 200));
  const d = r.data?.data || r.data;
  return d?.comment_id || d?.reply_id || d?.id || null;
}

// ───────── Replying to comments ─────────
async function ytAccess(S, env) {
  const here = await googleAccess(S, env);   // connected with the Connect YouTube button
  if (here) return here;
  if (!env.YT_CLIENT_ID || !env.YT_CLIENT_SECRET || !env.YT_REFRESH) throw new Error("YouTube can't reply yet: tap Connect YouTube (in Comments → Connections)");
  const c = await S.get("yt:access", null);
  if (c && c.exp > Date.now() && c.for === env.YT_REFRESH.slice(-12)) return c.token;
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.YT_CLIENT_ID, client_secret: env.YT_CLIENT_SECRET, refresh_token: env.YT_REFRESH, grant_type: "refresh_token" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error === "invalid_grant" ? "YouTube's sign-in expired: tap Connect YouTube again" : "Google answered: " + clip(j.error || r.status, 80));
  await S.put("yt:access", { token: j.access_token, exp: Date.now() + ((j.expires_in || 3600) - 300) * 1000, for: env.YT_REFRESH.slice(-12) });
  return j.access_token;
}
async function metaPost(path, token, message, net) {
  const base = net === "instagram" && token.ig ? "https://graph.instagram.com" : GRAPH;
  const r = await fetch(`${base}/${path}`, { method: "POST", headers: { authorization: "Bearer " + token.value, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ message }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const code = Number(j.error?.code);
    // Missing permission: Meta's codes 10 and 200-299 (100 is "that comment doesn't exist")
    if (code === 10 || (code >= 200 && code < 300)) throw new Error(net === "facebook" ? "Facebook needs one more permission to reply: pages_manage_engagement (add it to your Meta app, then tap Connect Facebook again)" : "Instagram needs one more permission to reply: instagram_manage_comments (add it to your Meta app, then tap Connect Facebook again)");
    throw new Error("Meta answered: " + clip(j.error?.message || r.status, 160) + (code ? ` (code ${code})` : ""));
  }
  return j.id || null;
}
async function canReply(S, env) {
  const g = await S.get("gg:token", null), p = await metaPage(S), tt = await S.get("tt:token", null);
  const ig = await S.get("ig:oauth", null);
  const ggOk = !!(g?.refresh && !g.broken && String(g.scope).includes("youtube.force-ssl") && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  return { youtube: ggOk || !!(env.YT_CLIENT_ID && env.YT_CLIENT_SECRET && env.YT_REFRESH), facebook: !!(p || env.META_PAGE_TOKEN), instagram: ig ? !ig.broken && ig.expires > Date.now() && ig.scope.includes("instagram_business_manage_comments") : !!(p?.ig || env.IG_TOKEN || env.META_PAGE_TOKEN), tiktok: !!tt };
}
async function publishReply(S, env, body) {
  try { return json({ ok: true, ...(await postReply(S, env, body)) }); }
  catch (e) { return json({ error: String(e.message || e).slice(0, 260) }, e.status || 502); }
}
// Posts one reply; throws with .status (400 / 409 / 429 / 502). Auto-replies come through here too.
async function postReply(S, env, body) {
  const fail = (m, status) => { throw Object.assign(new Error(m), { status }); };
  const net = clip(body.platform, 20), id = clip(body.id, 140), text = clip(body.text, REPLY_MAX).trim();
  const raw = id.replace(/^(yt|fb|ig|tt):/, ""), postId = clip(body.postId, 80);
  if (!NETS.includes(net) || !/^[\w.:-]{3,140}$/.test(id) || !/^[\w.-]+$/.test(raw)) fail("which comment?", 400);
  if (!text) fail("write the reply first", 400);
  const replies = await S.get("replies", []);
  if (replies.some(x => x.id === id)) fail("this comment was already answered from here", 409);
  await S.cap("publish", REPLY_CAP);
  let replyId = null;
  try {
    if (net === "youtube") {
      const access = await ytAccess(S, env);
      const r = await fetch("https://www.googleapis.com/youtube/v3/comments?part=snippet", { method: "POST",
        headers: { authorization: "Bearer " + access, "content-type": "application/json" }, body: JSON.stringify({ snippet: { parentId: raw, textOriginal: text } }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(r.status === 403 && /scope|insufficient/i.test(JSON.stringify(j)) ? "YouTube needs permission to reply: tap Connect YouTube again" : "YouTube answered: " + clip(j.error?.message || r.status, 160));
      replyId = j.id || null;
    } else if (net === "tiktok") {
      if (!/^\d{5,30}$/.test(postId)) throw new Error("which TikTok video is this comment on?");
      replyId = await ttReply(S, raw, postId, text);
    } else {
      const p = await metaPage(S);
      if (net === "facebook") {
        const token = p?.token || env.META_PAGE_TOKEN;
        if (!token) throw new Error("Facebook isn't connected yet: tap Connect Facebook");
        replyId = await metaPost(raw + "/comments", { value: token }, text, net);
      } else {
        const direct = await instagramAccess(S);
        const token = direct ? { value: direct.access, ig: true } : p?.ig ? { value: p.token } : env.IG_TOKEN ? { value: env.IG_TOKEN, ig: true } : env.META_PAGE_TOKEN ? { value: env.META_PAGE_TOKEN } : null;
        if (!token) throw new Error("Connect Instagram in Settings → Connections.");
        replyId = await metaPost(raw + "/replies", token, text, net);
      }
    }
  } catch (e) { fail(String(e.message || e).slice(0, 260), 502); }
  const row = { id, platform: net, text, t: Date.now(), replyId: replyId ? clip(replyId, 120) : null, author: clip(body.author, 60), post: clip(body.post, 120), comment: clip(body.comment, 300), ...(body.auto ? { auto: body.auto } : {}) };
  await S.put("replies", [row, ...(await S.get("replies", []))].slice(0, 400));
  // Answered on every device (the inbox's own list)
  const inbox = await S.get("doc:inbox", null) || { done: [] };
  if (!inbox.done.includes(id)) await S.put("doc:inbox", { ...inbox, done: [...inbox.done, id].slice(-3000) });
  return { reply: row, used: await S.get(`cap:publish:${new Date().toISOString().slice(0, 10)}`, 0), cap: REPLY_CAP };
}

// ───────── Automatic replies: praise and questions (Alfred writes, the Studio posts) ─────────
// You turn it on per network. After every 20-minute update, GitHub sends the new comments here; Alfred sorts each one
// (praise, question, criticism, spam, insult, other) and answers ONLY praise, and questions it is sure about from the
// post itself. Never: criticism, insults, spam, anything it would have to guess, comments older than 2 days, your own,
// or ones already answered. At most `cap` a day (default 20), and every one is listed in the inbox.
const AUTO_DEFAULT = { on: { youtube: false, facebook: false, instagram: false, tiktok: false }, cap: 20, questions: true };
const AUTO_MAX_RUN = 8, AUTO_AGE = 2 * 864e5;
async function autoCfg(S) { const c = await S.get("auto:cfg", null); return { ...AUTO_DEFAULT, ...(c || {}), on: { ...AUTO_DEFAULT.on, ...(c?.on || {}) } }; }
const hasLink = t => /https?:\/\/|www\.|\.com\b|@\w{3,}/i.test(t);
async function autoRun(S, env, X, list) {
  const cfg = await autoCfg(S), can = await canReply(S, env);
  if (!NETS.some(n => cfg.on[n] && can[n])) return { replied: 0, off: true };
  const day = new Date().toISOString().slice(0, 10), usedKey = `cap:auto:${day}`;
  let used = await S.get(usedKey, 0);
  const seen = new Set(await S.get("auto:seen", [])), answered = new Set((await S.get("replies", [])).map(r => r.id)), done = new Set((await S.get("doc:inbox", null))?.done || []);
  const now = Date.now(), todo = (Array.isArray(list) ? list : []).slice(0, 300).map(c => ({ id: clip(c.id, 140), platform: clip(c.platform, 20), postId: clip(c.postId, 80), text: clip(c.text, 600).trim(),
    author: clip(c.author, 60), post: clip(c.post, 200), t: +c.t || 0, mine: !!c.mine, answered: !!c.answered }))
    .filter(c => cfg.on[c.platform] && can[c.platform] && !c.mine && !c.answered && c.text && now - c.t < AUTO_AGE && c.t <= now + 6e5 && !seen.has(c.id) && !answered.has(c.id) && !done.has(c.id))
    .sort((a, b) => a.t - b.t).slice(0, AUTO_MAX_RUN);
  const out = { replied: 0, skipped: 0, posted: [] };
  const lessons = await S.lessonsText().catch(() => "");
  for (const c of todo) {
    if (used >= cfg.cap) { out.capped = true; break; }
    let r;
    try {
      const a = await X.ask(env, [
        { role: "system", content: X.SYSTEM + lessons },
        { role: "user", content: `A viewer commented on my ${c.platform} post "${c.post}".
${c.author || "Someone"} wrote: """${c.text}"""
Decide if I can answer it AUTOMATICALLY, without checking with me. Sort it first:
- praise: they liked it, thanked me, or are cheering (emojis count)
- question: they ask something
- criticism, spam, insult, other: anything else (a correction, a complaint, self-promotion, a link, politics, a request, a joke I might misread)
For a question, "sure" is true ONLY if the post's title or what you know about the channel clearly answers it; if you'd have to guess a fact, a number, a date, a plan or a promise, "sure" is false.
If it's praise, or a question you're sure about, write my reply: 1 short sentence (2 at most), warm and natural, in the language of the comment, in the channel's voice. No links, no hashtags, no promises about future videos, no "follow me", no invented facts. Don't start with their name.
Answer ONLY with JSON: {"kind":"praise|question|criticism|spam|insult|other","sure":true|false,"reply":"..."}` }
      ], { temperature: 0.4, maxTokens: 300 });
      r = X.parseJSON(a.text) || {};
    } catch (e) { out.error = clip(e.message, 160); break; }   // the AI is busy: these comments wait for the next update
    seen.add(c.id);
    const kind = String(r.kind || "other").toLowerCase(), reply = clip(r.reply, 400).trim().replace(/^["“]|["”]$/g, "");
    const ok = (kind === "praise" || (kind === "question" && cfg.questions && r.sure === true)) && reply.length >= 2 && !hasLink(reply);
    if (!ok) { out.skipped++; continue; }
    try {
      const res = await postReply(S, env, { id: c.id, platform: c.platform, postId: c.postId, text: reply, author: c.author, post: c.post, comment: c.text, auto: kind });
      used++; await S.put(usedKey, used); out.replied++; out.posted.push(res.reply);
    } catch (e) { if (e.status === 429) { out.capped = true; break; } out.failed = clip(e.message, 160); }
  }
  await S.put("auto:seen", [...seen].slice(-3000));
  if (out.replied) await S.pushAll({ title: `🤖 Alfred replied to ${out.replied} comment${out.replied > 1 ? "s" : ""}`, body: out.posted.slice(0, 2).map(x => `${x.author}: “${clip(x.text, 60)}”`).join(" · "), url: "./#studio", tag: "auto-replies" }).catch(() => 0);
  return { ...out, used, cap: cfg.cap };
}

// ───────── Questions in depth (Claude) ─────────
function deepPrompt(X, q, ctx, notebook) {
  return `${X.CLAUDE_INTRO}
The creator asked a question in their dashboard and wants it answered IN DEPTH, with their real numbers.
Question: """${q}"""

Their dashboard data right now (followers, growth, latest posts with views and how each compares with their typical post):
${clip(ctx, 9000) || "(no numbers were sent)"}
${notebook ? "\nWhat you know about the creator (Alfred's notebook):\n" + clip(notebook, 3000) : ""}

How to answer:
- Start with one line in bold: **In short:** the answer in one sentence.
- Then the evidence: the numbers that support it, each with its network and date. Use ONLY the numbers above; if one is missing, say so. Never invent numbers.
- Say what the numbers can't tell (few posts = something to test, not a rule).
- End with **Do this next:** 1 to 3 concrete actions, the first one doable today.
- Plain, easy words; short sentences; about 250 to 450 words; Markdown with short lists. Reply in the language of the question.`;
}
async function deepList(S) {
  const list = await S.get("deep", []);
  let changed = false;
  for (const d of list) if (d.status === "waiting" || d.status === "working") {
    const t = await S.get("brain:" + d.task, null);
    const st = !t ? "failed" : t.status === "failed" ? "failed" : t.status === "working" ? "working" : t.status === "done" ? d.status : "waiting";
    if (st !== d.status) { d.status = st; if (st === "failed") d.error = clip(t?.error || "the task was lost", 200); changed = true; }
  }
  if (changed) await S.put("deep", list);
  return list;
}
export async function deepDone(S, t, raw) {
  const text = String(raw || "").trim();
  if (text.length < 40) return "the answer came back empty";
  const list = await S.get("deep", []), d = list.find(x => x.task === t.id);
  if (d) Object.assign(d, { status: "ready", answer: text.slice(0, 12000), answered: Date.now(), who: t.device === "cloud" ? "Claude (cloud)" : "Claude on your Mac" });
  await S.put("deep", list);
  Object.assign(t, { status: "done", done: Date.now(), prompt: "" }); await S.put("brain:" + t.id, t);
  if (d) await S.pushAll({ title: "Claude answered your question", body: "“" + clip(d.q, 90) + "”", url: "./#studio", tag: "deep-" + d.id }).catch(() => 0);
  return null;
}

// ───────── Routes ─────────
export async function engageRoutes(S, req, p, m, body, X) {
  const env = S.env || {};
  if (p === "/replies/status" && m === "GET") {
    return json({ can: await canReply(S, env), used: await S.get(`cap:publish:${new Date().toISOString().slice(0, 10)}`, 0), cap: REPLY_CAP, replies: (await S.get("replies", [])).slice(0, 60) });
  }
  if (p === "/replies/publish" && m === "POST") return publishReply(S, env, body);
  if (p === "/replies/auto" && m === "GET") {
    const cfg = await autoCfg(S);
    return json({ cfg, can: await canReply(S, env), used: await S.get(`cap:auto:${new Date().toISOString().slice(0, 10)}`, 0), log: (await S.get("replies", [])).filter(r => r.auto).slice(0, 30) });
  }
  if (p === "/replies/auto" && m === "PUT") {
    const cfg = await autoCfg(S), on = { ...cfg.on };
    if (body.on && typeof body.on === "object") for (const n of NETS) if (n in body.on) on[n] = !!body.on[n];
    const next = { on, cap: body.cap != null ? Math.max(1, Math.min(60, Math.round(+body.cap) || 20)) : cfg.cap, questions: body.questions != null ? !!body.questions : cfg.questions };
    await S.put("auto:cfg", next);
    return json({ cfg: next });
  }
  if (p === "/replies/auto/run" && m === "POST") return json(await autoRun(S, env, X, body.comments));

  if (p === "/tiktok/status" && m === "GET") {
    const t = await S.get("tt:token", null);
    return json(t ? { connected: true, since: t.since, renewed: t.renewed, until: t.refreshExp, scope: String(t.scope).split(/[\s,]+/).filter(Boolean) } : { connected: false });
  }
  if (p === "/tiktok/link" && m === "POST") {
    try { return json(await ttLink(S, req)); } catch (e) { return json({ error: clip(e.message || e, 220) }, 502); }
  }
  if (p === "/tiktok/disconnect" && m === "POST") { await S.ctx.storage.delete("tt:token"); return json({ ok: true }); }
  if (p === "/tiktok/call" && m === "POST") {
    if (body.tool !== "tools/list" && !readOnlyTool(body.tool)) return json({ error: "only read-only tools can be called here" }, 400);
    const args = body.args && typeof body.args === "object" ? body.args : {};
    if (JSON.stringify(args).length > 4000) return json({ error: "arguments too long" }, 400);
    try { return json(await ttTool(S, body.tool, args)); } catch (e) { return json({ error: clip(e.message || e, 300) }, 502); }
  }

  if (p === "/deep" && m === "GET") return json({ questions: (await deepList(S)).filter(d => !d.hidden).slice(0, DEEP_KEEP) });
  if (p === "/deep" && m === "POST") {
    const q = clip(body.question, 1500).trim();
    if (q.length < 4) return json({ error: "write the question first" }, 400);
    await S.cap("deep", DEEP_CAP);
    const nb = await S.get("notebook", null);
    const task = await S.newTask("deep", deepPrompt(X, q, body.context, nb?.text), {});
    const d = { id: task.id, task: task.id, q, status: "waiting", t: Date.now() };
    const list = [d, ...(await S.get("deep", []))].slice(0, 60);
    await S.put("deep", list);
    return json({ question: d, questions: list.filter(x => !x.hidden).slice(0, DEEP_KEEP) });
  }
  const mm = p.match(/^\/deep\/([\w-]+)\/dismiss$/);
  if (mm && m === "POST") {
    const list = await S.get("deep", []), d = list.find(x => x.id === mm[1]);
    if (!d) return json({ error: "not found" }, 404);
    d.hidden = Date.now(); await S.put("deep", list);
    return json({ questions: list.filter(x => !x.hidden).slice(0, DEEP_KEEP) });
  }
  return null;
}
