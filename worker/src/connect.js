// ───────── Connect every network the way TikTok is connected, and publish from the Video Hub ─────────
//  1. Connect buttons: YouTube (Google sign-in) and Facebook + Instagram (Facebook Login). You tap Connect in the
//     dashboard, allow access on Google's / Facebook's own page, and the Studio keeps the access here (never in the page).
//     The 20-minute update reads your numbers and comments with it, and replies and publishing use it too.
//     It needs your own Google app (GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET) and Meta app (META_APP_ID + META_APP_SECRET)
//     as GitHub secrets; the dashboard says how to make them, once.
//  2. Publishing: the finished video of a Video Hub card goes to YouTube (as a Short), Instagram (Reel) and Facebook
//     (Reel) when you tap Publish, and never on its own. YouTube gets the file in pieces; Instagram and Facebook fetch it
//     from a signed link that expires. The Studio follows each one until it's live (Durable Object alarms) and sends
//     your phone the links. TikTok's connector can't post, so TikTok gets the video through your phone's share sheet.
//
// Routes (Studio token, except the two /back pages, which Google and Facebook send the browser to; a one-use state
// protects them):
//   GET  /connect/status              what's connected, and the addresses to paste in your Google and Meta apps
//   POST /connect/:net/link           net = google | meta → the address of the page to allow access (15 minutes, one use)
//   GET  /connect/:net/back           where Google / Facebook come back with the code
//   POST /connect/meta/page           { id } → which of your Facebook pages to use
//   POST /connect/:net/disconnect     forgets that access
//   GET  /connect/creds               for the 20-minute update: a fresh YouTube access (1 hour) and the page token
//   GET  /publish/:videoId            how publishing is going, network by network
//   POST /publish/:videoId            { nets: [youtube, instagram, facebook], privacy } → starts publishing

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth", GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const G_SCOPES = ["youtube.readonly", "yt-analytics.readonly", "youtube.force-ssl", "youtube.upload"].map(s => "https://www.googleapis.com/auth/" + s);
const GRAPH_V = "v24.0", GRAPH = "https://graph.facebook.com/" + GRAPH_V, FB_DIALOG = `https://www.facebook.com/${GRAPH_V}/dialog/oauth`;
const M_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_engagement", "pages_read_user_content", "pages_manage_posts", "read_insights", "business_management",
  "instagram_basic", "instagram_manage_comments", "instagram_manage_insights", "instagram_content_publish"];
const IG = "https://graph.instagram.com";
const IG_SCOPES = ["instagram_business_basic", "instagram_business_manage_insights", "instagram_business_manage_comments", "instagram_business_content_publish"];
const PUB_NETS = ["youtube", "instagram", "facebook"], PUB_CAP = 12, CHUNK = 8 * 1024 * 1024;   // 8 MiB: a multiple of 256 KiB, as YouTube asks
const WAIT_MAX = 30 * 60e3;   // Instagram / Facebook get 30 minutes to process the video

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const clip = (s, n) => String(s ?? "").slice(0, n);
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
const esc = s => String(s).replace(/[<>&"]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
const page = (title, text, ok, dashboard) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:17px/1.5 system-ui,sans-serif;background:#0d0a14;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}main{max-width:420px}h1{font-size:22px;color:${ok ? "#7be3a5" : "#ff7aa8"}}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p>${dashboard ? `<a href="${esc(dashboard)}" style="color:#a2edff">Return to dashboard settings · Volver a Ajustes</a>` : ""}</main></body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
async function getJ(url, opts) {
  const r = await fetch(url, opts), j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { const e = new Error(clip(j.error?.message || j.error_description || (typeof j.error === "string" ? j.error : "") || "answered " + r.status, 200)); e.code = Number(j.error?.code) || r.status; throw e; }
  return j;
}
const NAME = { google: "YouTube", meta: "Facebook", instagram: "Instagram" };
export function oauthReady(env) {
  return { google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET), meta: !!(env.META_APP_ID && env.META_APP_SECRET),
    instagram: !!(env.INSTAGRAM_APP_ID && env.INSTAGRAM_APP_SECRET) };
}
const ready = (env, net) => oauthReady(env)[net];
const backOf = (origin, net) => `${origin}/connect/${net}/back`;

// ───────── Connect ─────────
async function link(S, env, net, origin) {
  if (!ready(env, net)) return json({ error: `${NAME[net]} needs your own ${net === "google" ? "Google" : "Meta"} app first (one time): see “How to set it up”.`, setup: true, back: backOf(origin, net) }, 400);
  const state = random(24), verifier = random(48), back = backOf(origin, net);
  const states = (await S.get("cx:states", [])).filter(x => x.exp > Date.now()).slice(-9);
  states.push({ state, net, verifier, back, exp: Date.now() + 15 * 60e3 });
  await S.put("cx:states", states);
  const u = new URL({ google: GOOGLE_AUTH, meta: FB_DIALOG, instagram: "https://www.instagram.com/oauth/authorize" }[net]);
  const q = net === "google"
    ? { client_id: env.GOOGLE_CLIENT_ID, redirect_uri: back, response_type: "code", scope: G_SCOPES.join(" "), access_type: "offline", prompt: "consent", include_granted_scopes: "true", state,
        code_challenge: b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))), code_challenge_method: "S256" }
    : net === "instagram" ? { client_id: env.INSTAGRAM_APP_ID, redirect_uri: back, response_type: "code", scope: IG_SCOPES.join(","), enable_fb_login: "0", state }
    : { client_id: env.META_APP_ID, redirect_uri: back, response_type: "code", ...(env.META_LOGIN_CONFIG_ID ? { config_id: env.META_LOGIN_CONFIG_ID } : { scope: M_SCOPES.join(",") }), state };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return json({ url: u.toString(), minutes: 15 });
}

export async function connectBack(S, req) {
  const env = S.env || {}, u = new URL(req.url), net = u.pathname.split("/")[2];
  const result = (title, text, ok = false) => page(title, text, ok, env.DASHBOARD_SETTINGS_URL);
  const code = u.searchParams.get("code") || "", state = u.searchParams.get("state") || "";
  const denied = u.searchParams.has("error") || u.searchParams.has("error_reason");
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(state) || (!code && !denied) || code.length > 2000) return result("Link not valid", "This link doesn't come from your dashboard, or it was already used.");
  const states = await S.get("cx:states", []), hit = states.find(x => x.state === state && x.net === net && x.exp > Date.now());
  await S.put("cx:states", states.filter(x => (x.state !== state || x.net !== net) && x.exp > Date.now()));
  if (!hit) return result("The link expired", "Links last 15 minutes and work once. Tap Connect again in the dashboard.");
  if (denied) return result("Not connected", "Access was cancelled. Return to Settings to try again.");
  try {
    if (net === "instagram") {
      const form = new FormData();
      for (const [key, value] of Object.entries({ client_id: env.INSTAGRAM_APP_ID, client_secret: env.INSTAGRAM_APP_SECRET,
        grant_type: "authorization_code", redirect_uri: hit.back, code })) form.set(key, value);
      const exchange = await getJ("https://api.instagram.com/oauth/access_token", { method: "POST", body: form });
      const short = exchange.data?.[0] || exchange;
      if (!short.access_token) throw new Error("Instagram did not grant access. Try connecting again.");
      const long = await getJ(IG + "/access_token?" + new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: env.INSTAGRAM_APP_SECRET, access_token: short.access_token }));
      if (!long.access_token || !(long.expires_in > 0)) throw new Error("Instagram did not grant lasting access.");
      const user = await getJ(IG + "/me?fields=user_id,username", { headers: { authorization: "Bearer " + long.access_token } });
      if (!user.user_id || !user.username) throw new Error("Select a professional Instagram account and try again.");
      const scope = String(short.permissions || "").split(/[, ]+/).filter(Boolean);
      await S.put("ig:oauth", { access: long.access_token, expires: Date.now() + long.expires_in * 1000, id: String(user.user_id), username: clip(user.username, 60), scope });
      return result("Instagram is connected ✓", "@" + user.username + " is connected. Return to Settings to see its status.", true);
    }
    if (net === "google") {
      const t = await getJ(GOOGLE_TOKEN, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: hit.back, grant_type: "authorization_code", code_verifier: hit.verifier }) });
      if (!t.refresh_token) throw new Error("Google didn't hand over lasting access: remove the app's access at myaccount.google.com/permissions and connect again");
      let channel = null;
      try {
        const c = await getJ("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { authorization: "Bearer " + t.access_token } });
        const it = c.items?.[0]; if (it) channel = { id: it.id, title: clip(it.snippet?.title, 100) };
      } catch {}
      await S.put("gg:token", { refresh: t.refresh_token, access: t.access_token, exp: Date.now() + ((t.expires_in || 3600) - 300) * 1000, scope: clip(t.scope, 2000), since: Date.now(), channel });
      return result("YouTube is connected ✓", `${channel ? "Channel “" + channel.title + "”. " : ""}Your dashboard can now read your YouTube Analytics, reply to comments when you tap Reply, and upload the videos you publish from the Video Hub. You can close this page.`, true);
    }
    // Facebook: the code → your access (1 hour) → a 60-day one → your pages' tokens, which don't expire
    const short = await getJ(`${GRAPH}/oauth/access_token?` + new URLSearchParams({ client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: hit.back, code }));
    const long = await getJ(`${GRAPH}/oauth/access_token?` + new URLSearchParams({ grant_type: "fb_exchange_token", client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, fb_exchange_token: short.access_token }));
    const list = await getJ(`${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=100&access_token=${encodeURIComponent(long.access_token)}`);
    const pages = (list.data || []).filter(p => p.access_token).slice(0, 20).map(p => ({ id: p.id, name: clip(p.name, 100), token: p.access_token,
      ig: p.instagram_business_account?.id ? { id: p.instagram_business_account.id, username: clip(p.instagram_business_account.username, 60) } : null }));
    if (!pages.length) throw new Error("Facebook didn't share any page: tap Connect again and, on Facebook's page, choose your page (and its Instagram account)");
    const old = await S.get("meta:token", null), keep = pages.find(p => p.id === old?.page);
    const pick = keep || pages.find(p => p.ig) || pages[0];
    await S.put("meta:token", { user: long.access_token, userExp: Date.now() + (Number(long.expires_in) || 5184000) * 1000, pages, page: pick.id, since: Date.now() });
    return result("Facebook is connected ✓", `Page “${pick.name}”${pick.ig ? " and Instagram @" + pick.ig.username : " (no Instagram account is linked to it)"}. Your dashboard can now read their numbers and comments, reply when you tap Reply, and publish Reels from the Video Hub. You can close this page.`, true);
  } catch (e) { return result("Not connected", clip(e.message || e, 300)); }
}

// A YouTube access token (1 hour), from the sign-in kept here; null when YouTube isn't connected here
export async function googleAccess(S, env) {
  const t = await S.get("gg:token", null);
  if (!t?.refresh || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  if (t.access && t.exp > Date.now()) return t.access;
  const r = await fetch(GOOGLE_TOKEN, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: t.refresh, grant_type: "refresh_token" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    if (j.error === "invalid_grant") { await S.put("gg:token", { ...t, broken: Date.now() }); throw new Error("YouTube's access stopped working (it expires after 7 days while your Google app is in Testing): tap Connect YouTube again"); }
    throw new Error("Google answered: " + clip(j.error || r.status, 80));
  }
  await S.put("gg:token", { ...t, access: j.access_token, exp: Date.now() + ((j.expires_in || 3600) - 300) * 1000, broken: null });
  return j.access_token;
}
// A direct Instagram login takes precedence over a linked Facebook Page. Refresh during the last two weeks.
export async function instagramAccess(S) {
  const t = await S.get("ig:oauth", null);
  if (!t) return null;
  if (t.broken || t.expires <= Date.now()) throw new Error("Reconnect Instagram in Settings → Connections.");
  if (t.expires - Date.now() > 14 * 864e5) return t;
  let next;
  try {
    const updated = await getJ(IG + "/refresh_access_token?" + new URLSearchParams({ grant_type: "ig_refresh_token", access_token: t.access }));
    if (!updated.access_token || !(updated.expires_in > 0)) return t;
    next = { ...t, access: updated.access_token, expires: Date.now() + updated.expires_in * 1000 };
  } catch (e) {
    if (e.code !== 190) return t;
    next = { ...t, broken: true };
  }
  // A callback or disconnect may have completed while the provider was answering.
  const current = await S.get("ig:oauth", null);
  if (current?.access !== t.access) return current ? instagramAccess(S) : null;
  await S.put("ig:oauth", next);
  if (next.broken) throw new Error("Reconnect Instagram in Settings → Connections.");
  return next;
}
// The Facebook page chosen here: its token, id and Instagram account; null when Facebook isn't connected here
export async function metaPage(S) {
  const t = await S.get("meta:token", null);
  const p = t?.pages?.find(x => x.id === t.page) || t?.pages?.[0];
  return p ? { token: p.token, id: p.id, name: p.name, ig: p.ig } : null;
}
async function status(S, env, origin) {
  const g = await S.get("gg:token", null), m = await S.get("meta:token", null), p = await metaPage(S), ig = await S.get("ig:oauth", null);
  const scopes = String(g?.scope || "");
  return {
    google: { ready: ready(env, "google"), connected: !!g?.refresh, broken: !!g?.broken, since: g?.since || null, channel: g?.channel || null,
      canUpload: scopes.includes("youtube.upload"), canReply: scopes.includes("youtube.force-ssl"), back: backOf(origin, "google") },
    meta: { ready: ready(env, "meta"), connected: !!p, since: m?.since || null, page: p ? { id: p.id, name: p.name } : null, ig: p?.ig ? { username: p.ig.username } : null,
      pages: (m?.pages || []).map(x => ({ id: x.id, name: x.name, ig: x.ig?.username || null })), userExp: m?.userExp || null, back: backOf(origin, "meta") },
    instagram: { ready: ready(env, "instagram"), connected: !!ig, broken: !!ig && (ig.expires <= Date.now() || !!ig.broken),
      username: ig?.username || null, canPublish: !!ig?.scope?.includes("instagram_business_content_publish"),
      linked: p?.ig?.username || null, back: backOf(origin, "instagram") },
    old: { youtube: !!env.YT_REFRESH, meta: !!(env.META_PAGE_TOKEN || env.IG_TOKEN) }
  };
}

// ───────── Publish ─────────
// Reads bytes [start, start+len) of a stored file (its parts are partSize bytes each, the last one shorter)
async function readRange(S, prefix, box, start, len) {
  const out = new Uint8Array(Math.min(len, box.size - start));
  let i = box.partSize ? Math.floor(start / box.partSize) : 0, off = box.partSize ? i * box.partSize : 0, at = 0;
  for (; i < box.parts && at < out.length; i++) {
    const b = await S.ctx.storage.get(prefix + i); if (!b) throw new Error("a piece of the video is missing: render it again");
    const u = new Uint8Array(b), from = Math.max(0, start - off), to = Math.min(u.length, from + out.length - at);
    if (to > from) { out.set(u.subarray(from, to), at); at += to - from; }
    off += u.length;
  }
  if (at < out.length) throw new Error("the video is shorter than it says: render it again");
  return out;
}
const textsOf = v => {
  const t = v.text || {}, k = v.kit || {}, line = x => [x?.caption || x?.description || "", (x?.hashtags || []).join(" ")].filter(Boolean).join("\n\n");
  return { ytTitle: clip(t.ytTitle || k.youtube?.title || v.title || v.topic || "New video", 100), ytDesc: clip(t.ytDesc ?? k.youtube?.description ?? "", 4900),
    meta: clip(t.meta ?? line(k.instagram || k.facebook), 2200), tiktok: clip(t.tiktok ?? line(k.tiktok), 2200), tags: (k.youtube?.tags || []).slice(0, 15).map(x => clip(x, 30)) };
};
async function mediaLink(S, X, job, kind) {
  const exp = Math.floor(Date.now() / 1000) + 6 * 3600, sig = await X.signMedia(S.env.STUDIO_TOKEN, job.video, exp);
  return `${job.origin}/media/${job.video}/${exp}/${sig}/${kind}`;
}
async function startPublish(S, env, X, id, body, origin) {
  const v = await S.get("video:" + id, null);
  if (!v?.hub) return json({ error: "not found" }, 404);
  if (!v.final?.parts || !v.final.size) return json({ error: "render the final video first" }, 400);
  const nets = [...new Set((Array.isArray(body.nets) ? body.nets : []).filter(n => PUB_NETS.includes(n)))];
  if (!nets.length) return json({ error: "choose where to publish" }, 400);
  const job = (await S.get("pub:" + id, null)) || { video: id, nets: {} };
  const busy = nets.filter(n => ["queued", "working", "waiting"].includes(job.nets[n]?.status)), live = nets.filter(n => job.nets[n]?.status === "done");
  if (busy.length) return json({ error: "it's already being published there" }, 409);
  if (live.length) return json({ error: `it's already on ${live.map(n => n[0].toUpperCase() + n.slice(1)).join(" and ")}` }, 409);
  const p = await metaPage(S), g = await S.get("gg:token", null), ig = await S.get("ig:oauth", null);
  for (const n of nets) {
    if (n === "youtube" && (!g?.refresh || !String(g.scope).includes("youtube.upload") || !ready(env, "google"))) return json({ error: "connect YouTube first (in Comments → Connections)" }, 400);
    if (n === "facebook" && !p) return json({ error: "connect Facebook first (in Comments → Connections)" }, 400);
    if (n === "instagram" && (ig ? (ig.broken || ig.expires <= Date.now() || !ig.scope.includes("instagram_business_content_publish")) : !p?.ig && !env.IG_TOKEN)) return json({ error: "connect Instagram in Settings and allow publishing" }, 400);
  }
  await S.cap("upload", PUB_CAP);
  const privacy = ["public", "unlisted", "private"].includes(body.privacy) ? body.privacy : "public";
  Object.assign(job, { origin, privacy, t: Date.now(), texts: textsOf(v) });
  for (const n of nets) job.nets[n] = { status: "queued", step: "Waiting its turn", t: Date.now() };
  await S.put("pub:" + id, job);
  await S.put("pub:queue", [...new Set([...(await S.get("pub:queue", [])), id])]);
  await S.ctx.storage.setAlarm?.(Date.now() + 500);
  return json({ publish: view(job) });
}
const view = job => job && ({ video: job.video, t: job.t, privacy: job.privacy, nets: Object.fromEntries(Object.entries(job.nets).map(([k, x]) => [k, { status: x.status, step: x.step, link: x.link || null, error: x.error || null, pct: x.pct ?? null, t: x.t }])) });

// One step of each network's work; the alarm comes back until every network is live or failed
async function stepYouTube(S, X, job, n) {
  const env = S.env, v = await S.get("video:" + job.video, null), box = v?.final;
  if (!box?.parts) throw new Error("the final video was deleted");
  const access = await googleAccess(S, env);
  if (!access) throw new Error("YouTube isn't connected anymore: tap Connect YouTube");
  if (!n.session) {
    const meta = { snippet: { title: job.texts.ytTitle, description: job.texts.ytDesc, tags: job.texts.tags, categoryId: "22" },
      status: { privacyStatus: job.privacy, selfDeclaredMadeForKids: false, embeddable: true } };
    const r = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", { method: "POST",
      headers: { authorization: "Bearer " + access, "content-type": "application/json; charset=UTF-8", "x-upload-content-length": String(box.size), "x-upload-content-type": "video/mp4" }, body: JSON.stringify(meta) });
    if (!r.ok) {
      const j = await r.json().catch(() => ({})), why = j.error?.errors?.[0]?.reason || "";
      throw new Error(why === "quotaExceeded" ? "YouTube's daily upload quota is used up: try again tomorrow" : /uploadLimitExceeded/.test(why) ? "YouTube says this channel reached its upload limit for today" : "YouTube answered: " + clip(j.error?.message || r.status, 160));
    }
    Object.assign(n, { session: r.headers.get("location"), offset: 0, status: "working", step: "Uploading to YouTube", pct: 0 });
    if (!n.session) throw new Error("YouTube didn't open an upload");
    return 500;
  }
  // Up to 6 pieces of 8 MB per turn, then the alarm comes back (each turn stays short)
  for (let k = 0; k < 6 && n.offset < box.size; k++) {
    const bytes = await readRange(S, `vbin:${job.video}:final:`, box, n.offset, CHUNK), end = n.offset + bytes.length - 1;
    const r = await fetch(n.session, { method: "PUT", headers: { authorization: "Bearer " + access, "content-range": `bytes ${n.offset}-${end}/${box.size}` }, body: bytes });
    if (r.status === 308) { const got = r.headers.get("range"); n.offset = got ? +got.split("-")[1] + 1 : 0; n.pct = Math.round(n.offset / box.size * 100); continue; }
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      if (!j.id) throw new Error("YouTube took the file but didn't say its address");
      Object.assign(n, { status: "done", step: job.privacy === "public" ? "Live on YouTube" : `On YouTube (${job.privacy})`, link: "https://youtube.com/shorts/" + j.id, postId: j.id, pct: 100, session: null,
        note: j.status?.privacyStatus && j.status.privacyStatus !== job.privacy ? "YouTube kept it private: your Google app isn't verified yet, so uploads from it stay private until you make them public in YouTube Studio" : null });
      if (n.note) n.step = "On YouTube (private: see note)";
      return 0;
    }
    if (r.status === 404 || r.status === 410) { Object.assign(n, { session: null, offset: 0 }); throw Object.assign(new Error("the upload expired, starting again"), { retry: true }); }
    if (r.status >= 500) throw Object.assign(new Error("YouTube is busy (" + r.status + ")"), { retry: true });
    const j = await r.json().catch(() => ({}));
    throw new Error("YouTube answered: " + clip(j.error?.message || r.status, 160));
  }
  return 300;
}
async function stepInstagram(S, X, job, n) {
  const env = S.env, p = await metaPage(S);
  const direct = await instagramAccess(S);
  const acct = direct ? { base: IG, id: direct.id, token: direct.access } : p?.ig ? { base: GRAPH, id: p.ig.id, token: p.token } : env.IG_TOKEN ? { base: "https://graph.instagram.com", id: "me", token: env.IG_TOKEN } : null;
  if (!acct) throw new Error("Instagram isn't connected anymore");
  const post = (path, q) => getJ(`${acct.base}/${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...q, access_token: acct.token }) });
  if (!n.container) {
    const v = await S.get("video:" + job.video, null), q = { media_type: "REELS", video_url: await mediaLink(S, X, job, "final"), caption: job.texts.meta, share_to_feed: "true" };
    if (v?.final?.thumbParts) q.cover_url = await mediaLink(S, X, job, "fthumb");
    const r = await post(`${acct.id}/media`, q);
    Object.assign(n, { container: r.id, status: "waiting", step: "Instagram is processing the video", since: Date.now() });
    return 20e3;
  }
  if (!n.mediaId) {
    const s = await getJ(`${acct.base}/${n.container}?fields=status_code,status&access_token=${encodeURIComponent(acct.token)}`);
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error("Instagram couldn't use the video: " + clip(s.status || s.status_code, 160));
    if (s.status_code !== "FINISHED") { if (Date.now() - n.since > WAIT_MAX) throw new Error("Instagram took more than 30 minutes to process it: try again"); return 20e3; }
    const r = await post(`${acct.id}/media_publish`, { creation_id: n.container });
    n.mediaId = r.id;
  }
  let link = null;
  try { link = (await getJ(`${acct.base}/${n.mediaId}?fields=permalink&access_token=${encodeURIComponent(acct.token)}`)).permalink || null; } catch {}
  Object.assign(n, { status: "done", step: "Live on Instagram", link: link || "https://www.instagram.com/", postId: n.mediaId, pct: 100 });
  return 0;
}
async function stepFacebook(S, X, job, n) {
  const p = await metaPage(S);
  if (!p) throw new Error("Facebook isn't connected anymore");
  const post = q => getJ(`${GRAPH}/${p.id}/video_reels`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...q, access_token: p.token }) });
  if (!n.fbVideo) {
    const r = await post({ upload_phase: "start" });
    if (!r.video_id) throw new Error("Facebook didn't open an upload");
    Object.assign(n, { fbVideo: r.video_id, upload: r.upload_url || `https://rupload.facebook.com/video-upload/${GRAPH_V}/${r.video_id}`, status: "working", step: "Sending to Facebook" });
  }
  if (!n.sent) {
    // Facebook fetches the file itself from the signed link
    const r = await fetch(n.upload, { method: "POST", headers: { authorization: "OAuth " + p.token, file_url: await mediaLink(S, X, job, "final") } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new Error("Facebook didn't take the video: " + clip(j.debug_info?.message || j.error?.message || r.status, 160));
    n.sent = true;
  }
  if (!n.finished) {
    await post({ upload_phase: "finish", video_id: n.fbVideo, video_state: "PUBLISHED", description: job.texts.meta });
    Object.assign(n, { finished: true, status: "waiting", step: "Facebook is processing the video", since: Date.now() });
    return 20e3;
  }
  const s = await getJ(`${GRAPH}/${n.fbVideo}?fields=status,permalink_url&access_token=${encodeURIComponent(p.token)}`);
  const vs = s.status?.video_status, phase = s.status?.publishing_phase?.status;
  if (vs === "error" || phase === "error") throw new Error("Facebook couldn't publish it: " + clip(s.status?.processing_phase?.error?.message || s.status?.publishing_phase?.error?.message || "processing failed", 160));
  const link = s.permalink_url ? (s.permalink_url.startsWith("http") ? s.permalink_url : "https://www.facebook.com" + s.permalink_url) : "https://www.facebook.com/reel/" + n.fbVideo;
  if (phase === "complete" || vs === "ready" || vs === "published") { Object.assign(n, { status: "done", step: "Live on Facebook", link, postId: n.fbVideo, pct: 100 }); return 0; }
  if (Date.now() - n.since > WAIT_MAX) { Object.assign(n, { status: "done", step: "Sent to Facebook (still processing there)", link, postId: n.fbVideo }); return 0; }
  return 20e3;
}
const STEP = { youtube: stepYouTube, instagram: stepInstagram, facebook: stepFacebook };

// The alarm: one turn of every video being published
export async function publishAlarm(S, X) {
  const queue = await S.get("pub:queue", []), left = [];
  let next = Infinity;
  for (const id of queue) {
    const job = await S.get("pub:" + id, null);
    if (!job) continue;
    for (const [net, n] of Object.entries(job.nets)) {
      if (!["queued", "working", "waiting"].includes(n.status)) continue;
      if (n.after && n.after > Date.now()) { next = Math.min(next, n.after); continue; }
      try { const wait = await STEP[net](S, X, job, n); n.after = wait ? Date.now() + wait : 0; n.tries = 0; }
      catch (e) {
        n.tries = (n.tries || 0) + 1;
        if (e.retry && n.tries < 6) { n.after = Date.now() + 30e3 * n.tries; n.step = clip(e.message, 160); }
        else Object.assign(n, { status: "failed", error: clip(e.message || e, 260), step: "Didn't publish" });
      }
      n.t = Date.now();
      if (["queued", "working", "waiting"].includes(n.status)) next = Math.min(next, n.after || Date.now());
      await S.put("pub:" + id, job);
    }
    const open = Object.values(job.nets).some(n => ["queued", "working", "waiting"].includes(n.status));
    if (open) { left.push(id); continue; }
    if (job.told) continue;
    // All done: links on the card and an alert on your phone
    job.told = Date.now(); await S.put("pub:" + id, job);
    const ok = Object.entries(job.nets).filter(([, n]) => n.status === "done"), bad = Object.entries(job.nets).filter(([, n]) => n.status === "failed");
    const v = await S.get("video:" + id, null);
    if (v && ok.length) { v.pubLinks = [...new Set([...(v.pubLinks || []), ...ok.map(([, n]) => n.link).filter(Boolean)])].slice(0, 6); v.updated = Date.now(); await S.put("video:" + id, v); }
    const name = k => k[0].toUpperCase() + k.slice(1);
    await S.pushAll({ title: ok.length ? `📣 Published on ${ok.map(([k]) => name(k)).join(", ")}` : "Publishing failed",
      body: `“${clip(v?.title || v?.topic || "Your video", 70)}”` + (bad.length ? ` · didn't publish on ${bad.map(([k]) => name(k)).join(", ")}: ${clip(bad[0][1].error, 80)}` : ""), url: "./#studio", tag: "pub-" + id }).catch(() => 0);
  }
  await S.put("pub:queue", left);
  if (left.length && S.ctx.storage.setAlarm) await S.ctx.storage.setAlarm(Math.max(Date.now() + 200, next === Infinity ? Date.now() + 5e3 : next));
}

// ───────── Routes ─────────
export async function connectRoutes(S, req, p, m, body, X) {
  const env = S.env || {}, origin = new URL(req.url).origin;
  if (p === "/connect/status" && m === "GET") return json(await status(S, env, origin));
  let mm = p.match(/^\/connect\/(google|meta|instagram)\/(link|disconnect)$/);
  if (mm && m === "POST") {
    if (mm[2] === "link") { try { return await link(S, env, mm[1], origin); } catch (e) { return json({ error: clip(e.message || e, 220) }, 502); } }
    await S.ctx.storage.delete({ google: "gg:token", meta: "meta:token", instagram: "ig:oauth" }[mm[1]]);
    return json(await status(S, env, origin));
  }
  if (p === "/connect/meta/page" && m === "POST") {
    const t = await S.get("meta:token", null);
    if (!t?.pages?.some(x => x.id === body.id)) return json({ error: "not one of your pages" }, 400);
    await S.put("meta:token", { ...t, page: body.id });
    return json(await status(S, env, origin));
  }
  if (p === "/connect/creds" && m === "GET") {
    // For the 20-minute update (GitHub): what it needs to read your numbers and comments
    let youtube = null, error = null;
    try { youtube = await googleAccess(S, env); } catch (e) { error = clip(e.message, 200); }
    const pg = await metaPage(S), g = await S.get("gg:token", null);
    let instagram = null, instagramError = null;
    try { const ig = await instagramAccess(S); if (ig) instagram = { access: ig.access, id: ig.id, username: ig.username }; }
    catch (e) { instagramError = clip(e.message, 140); }
    return json({ instagram, instagramError, youtube: youtube ? { access: youtube, scope: g?.scope || "" } : null, youtubeError: error,
      meta: pg ? { pageToken: pg.token, pageId: pg.id, pageName: pg.name, igId: pg.ig?.id || null, igUser: pg.ig?.username || null } : null });
  }
  mm = p.match(/^\/publish\/([\w-]+)$/);
  if (mm && m === "GET") return json({ publish: view(await S.get("pub:" + mm[1], null)) });
  if (mm && m === "POST") return startPublish(S, env, X, mm[1], body, origin);
  return null;
}
