// Takes a fresh snapshot of every channel in config.json and adds it to the history.
// The history lives only inside the encrypted page: it is read back from docs/index.html
// with DASHBOARD_PASSWORD, so nothing readable is ever committed to the repository.
//
// Sources (secrets come from environment variables / GitHub Actions secrets)
//   youtube    Dashboard OAuth, or YOUTUBE_API_KEY for a configured public channel
//   tiktok     TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET + TIKTOK_REFRESH_TOKEN or TIKTOK_AUTH_CODE   (see README)
//   facebook   META_PAGE_TOKEN, or META_APP_ID + META_APP_SECRET + META_USER_TOKEN                (see README)
//   instagram  same token as facebook; IDs are found automatically
//   anything   MANUAL_STATS  JSON like {"tiktok":{"followers":12345,"views":678900}}  (overrides the API for that run)
import { writeFileSync } from "node:fs";
import { collectTrending } from "./trending.mjs";
import { collectComments, collectIgRivals, computeAlerts, sendAlerts, collectQuestions, morningBrief, collectAudience } from "./extras.mjs";
import { loadConfig, requirePassword, readPublishedState, LockedError, compactHistory, compactPostHistory, readVault, collectorToken, writeVault, archivePosts, reelPlays, fbReelPosts, studioToken, readStudio, STATE_FILE } from "./lib.mjs";

const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_API_VERSION || "v24.0"}`;
import { youtubeData } from "../worker/src/youtube.js";
const TT = "https://open.tiktokapis.com/v2";
const now = Date.now();
const firstLine = (s, n = 90) => { const t = (s || "").split("\n")[0].trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

async function getJSON(url, init) {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  const err = body?.error && (body.error.message || (body.error.code && body.error.code !== "ok" ? body.error.code : null));
  if (!r.ok || err) throw new Error(`${r.status} ${err || r.statusText}`);
  return body;
}

// Use the authorized channel for the primary slot. Explicit IDs and additional tracked channels keep their targets.
async function youtube(ch, vault, config) {
  const auth = { access: STUDIO_YT, key: process.env.YOUTUBE_API_KEY };
  const primary = config.channels.find(c => c.platform === "youtube");
  const who = ch.youtubeChannelId ? "id=" + encodeURIComponent(ch.youtubeChannelId)
    : STUDIO_YT && ch.id === primary?.id ? "mine=true"
    : ch.youtubeHandle ? "forHandle=" + encodeURIComponent(ch.youtubeHandle) : null;
  if (!who) throw new Error("Connect YouTube in Settings or set the handle of the channel to track.");
  const c = (await youtubeData("channels?part=snippet,statistics,contentDetails&" + who, auth)).items?.[0];
  if (!c) throw new Error("YouTube could not find this channel.");
  const list = await youtubeData("playlistItems?part=contentDetails&maxResults=50&playlistId=" + encodeURIComponent(c.contentDetails.relatedPlaylists.uploads), auth);
  const ids = list.items.map(i => i.contentDetails.videoId).join(",");
  const vids = ids ? (await youtubeData("videos?part=snippet,statistics,contentDetails&id=" + ids, auth)).items : [];
  return {
    url: `https://www.youtube.com/channel/${c.id}`,
    snapshot: { t: now, followers: +c.statistics.subscriberCount || 0, views: +c.statistics.viewCount || 0, posts: +c.statistics.videoCount || 0 },
    posts: vids.map(v => ({
      id: v.id, title: v.snippet.title, published: Date.parse(v.snippet.publishedAt),
      thumb: v.snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`, url: `https://www.youtube.com/watch?v=${v.id}`,
      views: +v.statistics.viewCount || 0, likes: +v.statistics.likeCount || 0, comments: +v.statistics.commentCount || 0,
      duration: isoSecs(v.contentDetails?.duration), description: String(v.snippet.description || "").slice(0, 500), tags: (v.snippet.tags || []).slice(0, 15)
    }))
  };
}

// "PT1M5S" → 65
function isoSecs(d) { const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || ""); return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : null; }


// ───────── YouTube Analytics (OAuth, read-only) ─────────
// Exact numbers the public API doesn't have: subscribers gained per video, watch time, retention, traffic sources,
// countries, age/gender, devices. Needs GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET, then one sign-in:
// connect in dashboard Settings. Existing installations can also use YOUTUBE_AUTH_CODE.
const YTA = "https://youtubeanalytics.googleapis.com/v2/reports";
async function ytAnalytics(vault, config, prev, posts) {
  const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret, YOUTUBE_AUTH_CODE: codeIn } = process.env;
  if ((!id || !secret) && !STUDIO_YT) return null;
  let code = (codeIn || "").trim();
  if (/^https?:/.test(code)) code = new URL(code).searchParams.get("code") || "";
  const tokenReq = body => getJSON("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: id, client_secret: secret, ...body }) });
  if (!STUDIO_YT && code && id && secret && vault.yt?.code !== code) {
    const t = await tokenReq({ code, grant_type: "authorization_code", redirect_uri: new URL("yt-callback.html", config.siteUrl).href });
    if (!t.refresh_token) throw new Error("Google didn't accept the sign-in code (it may have expired): sign in again and update YOUTUBE_AUTH_CODE");
    vault.yt = { code, refresh: t.refresh_token, scope: String(t.scope || "") };   // the scope says whether the Studio may reply to comments
  }
  if (!vault.yt?.refresh && !STUDIO_YT) return { connected: false };
  // Analytics data lags 1-2 days: once every 6 hours is plenty
  if (prev?.connected && prev.fetchedAt && now - prev.fetchedAt < 6 * 36e5 - 6e5) return prev;
  // Connected with the Connect YouTube button: the Studio hands over an access that lasts an hour
  const t = STUDIO_YT ? { access_token: STUDIO_YT } : await tokenReq({ refresh_token: vault.yt.refresh, grant_type: "refresh_token" });
  if (!t.access_token) throw new Error("the YouTube Analytics sign-in stopped working: connect again in Settings → Connections");
  const day = d => new Date(d).toISOString().slice(0, 10), start = day(now - 90 * 864e5), end = day(now);
  const yearStart = day(now - 365 * 864e5);
  const report = async q => {
    const r = await getJSON(`${YTA}?${new URLSearchParams({ ids: "channel==MINE", startDate: start, endDate: end, ...q })}`, { headers: { authorization: `Bearer ${t.access_token}` } });
    const cols = (r.columnHeaders || []).map(c => c.name);
    return (r.rows || []).map(row => Object.fromEntries(row.map((v, i) => [cols[i], v])));
  };
  const safe = async (name, q) => { try { return await report(q); } catch (e) { console.warn(`YouTube Analytics (${name}): ${e.message}`); return null; } };
  const out = { connected: true, fetchedAt: now, start, end };
  out.daily = await safe("daily", { dimensions: "day", metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares", sort: "day" });
  // engagedViews = views that didn't swipe away right at the start; if YouTube refuses it, the report goes without it
  out.videos = await safe("videos", { dimensions: "video", metrics: "views,engagedViews,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares", sort: "-views", maxResults: "50" })
    || await safe("videos", { dimensions: "video", metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,comments,shares", sort: "-views", maxResults: "50" });
  // The last 12 months: views and subscribers per day, and the 50 videos with the most views in the year
  // (the 90-day report only knows recent videos; this one gives exact numbers for older ones too)
  out.year = {
    start: yearStart,
    daily: (await safe("year", { dimensions: "day", metrics: "views,estimatedMinutesWatched,subscribersGained,subscribersLost", sort: "day", startDate: yearStart }) || [])
      .map(r => [r.day, +r.views || 0, +r.estimatedMinutesWatched || 0, (+r.subscribersGained || 0) - (+r.subscribersLost || 0)]),
    videos: await safe("year videos", { dimensions: "video", metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,comments,shares", sort: "-views", maxResults: "50", startDate: yearStart }) || []
  };
  out.traffic = await safe("traffic", { dimensions: "insightTrafficSourceType", metrics: "views,estimatedMinutesWatched", sort: "-views" });
  out.countries = await safe("countries", { dimensions: "country", metrics: "views,subscribersGained", sort: "-views", maxResults: "12" });
  out.audience = await safe("audience", { dimensions: "ageGroup,gender", metrics: "viewerPercentage" });
  out.devices = await safe("devices", { dimensions: "deviceType", metrics: "views", sort: "-views" });
  out.subscribed = await safe("subscribed", { dimensions: "subscribedStatus", metrics: "views,estimatedMinutesWatched" });
  // Titles for the videos the report names
  const titles = new Map(posts.map(p => [p.id, p.title]));
  const missing = [...new Set([...(out.videos || []), ...out.year.videos].map(v => v.video))].filter(v => !titles.has(v)).slice(0, 50);
  if (missing.length) {
    try { for (const it of (await youtubeData("videos?part=snippet&id=" + missing.join(","), { access: t.access_token })).items || []) titles.set(it.id, it.snippet.title); } catch {}
  }
  for (const v of [...(out.videos || []), ...out.year.videos]) v.title = titles.get(v.video) || v.video;
  // Retention curve of the 8 newest videos (60 days): share of viewers still watching at each point of the video
  // ([position 0–1, watch ratio, vs. similar videos 0–1 where 0.5 = average]); over 1 means people rewatch that part
  out.retention = {}; out.sources = {};
  for (const p of posts.filter(p => p.published && now - p.published < 60 * 864e5).sort((a, b) => b.published - a.published).slice(0, 8)) {
    const rows = await safe("retention", { dimensions: "elapsedVideoTimeRatio", metrics: "audienceWatchRatio,relativeRetentionPerformance", filters: "video==" + p.id });
    if (rows?.length) out.retention[p.id] = rows.map(r => [+(+r.elapsedVideoTimeRatio).toFixed(2), +(+r.audienceWatchRatio).toFixed(3), r.relativeRetentionPerformance == null ? null : +(+r.relativeRetentionPerformance).toFixed(3)])
      .sort((a, b) => a[0] - b[0]);
    const src = await safe("sources", { dimensions: "insightTrafficSourceType", metrics: "views", filters: "video==" + p.id, sort: "-views" });
    if (src?.length) out.sources[p.id] = src.map(r => [r.insightTrafficSourceType, +r.views || 0]);
  }
  return out;
}

// ───────── TikTok (Display API, OAuth) ─────────
// The access token lasts about a day, so every run trades the refresh token for a new one; TikTok can hand
// back a new refresh token, and the latest one is kept in vault.enc.json (encrypted with your password).
// Two ways to connect: TIKTOK_REFRESH_TOKEN (from `npm run connect:tiktok`), or, from a phone,
// TIKTOK_AUTH_CODE: the address you land on after allowing access (callback.html?code=…), traded here once.
const ttToken = body => getJSON(`${TT}/oauth/token/`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
async function tiktok(ch, vault, config) {
  const { TIKTOK_CLIENT_KEY: key, TIKTOK_CLIENT_SECRET: secret, TIKTOK_REFRESH_TOKEN: seed, TIKTOK_AUTH_CODE: codeIn } = process.env;
  if (!key || !secret) throw new Error("not connected yet: in the dashboard open Studio → Inbox (or Settings) and tap Connect TikTok");
  let code = (codeIn || "").trim();
  if (/^https?:/.test(code)) code = new URL(code).searchParams.get("code") || "";
  if (code && vault.tiktok?.code !== code) {
    const redirect = config.tiktokRedirectUri || new URL("callback.html", config.siteUrl).href;
    const t = await ttToken({ client_key: key, client_secret: secret, code, grant_type: "authorization_code", redirect_uri: redirect });
    if (!t.refresh_token) throw new Error("TikTok didn't accept the login code (it may have expired): sign in again and update TIKTOK_AUTH_CODE");
    vault.tiktok = { code, refresh: t.refresh_token, refreshExpires: t.refresh_expires_in ? now + t.refresh_expires_in * 1000 : undefined };
  } else if (seed && vault.tiktok?.seed !== seed && !vault.tiktok?.code) vault.tiktok = { seed, refresh: seed };   // a new secret means you reconnected
  if (!vault.tiktok?.refresh) throw new Error("not signed in yet: open the TikTok login link and save the address you land on as TIKTOK_AUTH_CODE");
  const tok = await ttToken({ client_key: key, client_secret: secret, grant_type: "refresh_token", refresh_token: vault.tiktok.refresh });
  if (!tok.access_token) throw new Error(tok.error_description || "could not refresh the TikTok login: sign in again");
  vault.tiktok = { ...vault.tiktok, refresh: tok.refresh_token || vault.tiktok.refresh, refreshExpires: tok.refresh_expires_in ? now + tok.refresh_expires_in * 1000 : vault.tiktok.refreshExpires };
  const auth = { authorization: `Bearer ${tok.access_token}` };
  // Ask only for what this login allowed (the app may not have every permission yet)
  const granted = String(tok.scope || "user.info.basic,user.info.profile,user.info.stats,video.list").split(","), has = s => granted.includes(s);
  const fields = ["open_id", "display_name", ...(has("user.info.profile") ? ["username", "profile_deep_link"] : []), ...(has("user.info.stats") ? ["follower_count", "likes_count", "video_count"] : [])];
  const u = (await getJSON(`${TT}/user/info/?fields=${fields.join(",")}`, { headers: auth })).data.user;
  const list = !has("video.list") ? {} : await getJSON(`${TT}/video/list/?fields=id,title,video_description,create_time,cover_image_url,share_url,view_count,like_count,comment_count`, {
    method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ max_count: 20 })
  });
  const posts = (list.data?.videos || []).map(x => ({
    id: x.id, title: firstLine(x.title || x.video_description) || "TikTok video", published: x.create_time * 1000,
    thumb: x.cover_image_url, url: x.share_url, views: x.view_count ?? null, likes: x.like_count ?? null, comments: x.comment_count ?? null
  }));
  return {
    url: u.username ? `https://www.tiktok.com/@${u.username}` : u.profile_deep_link || "https://www.tiktok.com/@ratsocietty",
    snapshot: { t: now, followers: u.follower_count, likes: u.likes_count, posts: u.video_count },
    posts
  };
}

// ───────── Facebook page & Instagram (Graph API, one page token for both) ─────────
// Two ways to connect: META_PAGE_TOKEN (from `npm run connect:meta`), or, from a phone, META_APP_ID +
// META_APP_SECRET + META_USER_TOKEN (a short-lived token from the Graph API Explorer). The short token is
// traded here, once, for a page token that doesn't expire; it and the page/Instagram IDs go in the vault.
async function connectMeta(vault, config) {
  const { META_APP_ID: id, META_APP_SECRET: secret, META_USER_TOKEN: user } = process.env;
  if (!id || !secret || !user || vault.meta?.seed === user) return;
  try {
    const long = (await getJSON(`${GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id=${id}&client_secret=${encodeURIComponent(secret)}&fb_exchange_token=${encodeURIComponent(user)}`)).access_token;
    const pages = (await getJSON(`${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=100&access_token=${long}`)).data || [];
    const want = config.channels.find(c => c.platform === "facebook")?.facebookPageId;
    const mine = p => /rat\s*soci/i.test(p.name + " " + (p.instagram_business_account?.username || ""));
    const page = pages.find(p => p.id === want) || pages.find(mine) || pages.find(p => p.instagram_business_account) || pages[0];
    if (!page) throw new Error("the token can't see any Facebook page: when generating it, choose your page and add pages_show_list + business_management");
    vault.meta = { seed: user, pageToken: page.access_token, pageId: page.id, pageName: page.name, igId: page.instagram_business_account?.id, igUser: page.instagram_business_account?.username };
    console.log(`✓ Meta connected: page "${page.name}"${vault.meta.igUser ? ", Instagram @" + vault.meta.igUser : " (no Instagram linked)"}`);
  } catch (e) { metaError = e.message.includes("expired") || e.message.includes("Session") ? "the META_USER_TOKEN expired before it was used (they last about an hour): generate a new one" : e.message; }
}
let metaError = null, VAULT = {};
// Connected with the Connect buttons in the dashboard: the Studio keeps those logins and they win (they're the newest)
let STUDIO_META = null, STUDIO_YT = null, STUDIO_IG = null, studioIgError = null;
const META = () => STUDIO_META || VAULT.meta;
const metaToken = () => STUDIO_META?.pageToken || process.env.META_PAGE_TOKEN || VAULT.meta?.pageToken;
const needMeta = () => { if (metaError) throw new Error(metaError); throw new Error("not connected yet: tap Connect Facebook in the dashboard (Settings → Connections)"); };

async function facebook(ch) {
  const token = metaToken();
  if (!token) needMeta();
  const pageId = STUDIO_META?.pageId || ch.facebookPageId || META()?.pageId;
  if (!pageId) throw new Error("add facebookPageId to this channel in config.json");
  const p = await getJSON(`${GRAPH}/${pageId}?fields=followers_count,fan_count,link&access_token=${token}`);
  // The page's Reels with plays, likes and comments; without permission for them the followers still count
  let posts;
  try { posts = await fbReels(pageId, token); }
  catch (e) { console.warn((process.env.GITHUB_ACTIONS ? "::warning::" : "") + "Facebook Reels: " + (/permission|scope|#10|#200/i.test(e.message) ? "the token needs pages_read_engagement and read_insights to see your reels" : e.message)); }
  return { url: p.link, snapshot: { t: now, followers: p.followers_count ?? p.fan_count }, ...(posts ? { posts } : {}) };
}
async function fbReels(pageId, token) {
  const fields = "id,description,created_time,permalink_url,length,picture,likes.summary(true).limit(0),comments.summary(true).limit(0)";
  const r = await getJSON(`${GRAPH}/${pageId}/video_reels?fields=${fields}&limit=25&access_token=${encodeURIComponent(token)}`);
  const plays = {};
  await Promise.all((r.data || []).map(async v => {
    try { plays[v.id] = reelPlays((await getJSON(`${GRAPH}/${v.id}/video_insights?access_token=${encodeURIComponent(token)}`)).data); } catch {}
  }));
  return fbReelPosts(r.data || [], plays);
}

// Instagram Login (no Facebook page needed): IG_ACCESS_TOKEN from the Meta app's "Generate access tokens".
// It lasts 60 days; it is refreshed here every week and the fresh one is kept in the encrypted vault.
async function instagramDirect(seed) {
  const IG = "https://graph.instagram.com";
  if (!VAULT.ig || VAULT.ig.seed !== seed) VAULT.ig = { seed, token: seed, refreshed: 0 };
  if (now - (VAULT.ig.refreshed || 0) > 7 * 864e5) {
    try {
      const r = await getJSON(`${IG}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(VAULT.ig.token)}`);
      if (r.access_token) VAULT.ig = { ...VAULT.ig, token: r.access_token, refreshed: now, expires: now + (r.expires_in || 5184000) * 1000 };
    } catch (e) { if (!VAULT.ig.refreshed) VAULT.ig.refreshed = now - 6 * 864e5; }   // brand-new tokens can't be refreshed for 24 h: try again tomorrow
  }
  return instagramProfile(VAULT.ig.token);
}
async function instagramProfile(access) {
  const IG = "https://graph.instagram.com", t = encodeURIComponent(access);
  const u = await getJSON(`${IG}/me?fields=user_id,username,followers_count,media_count&access_token=${t}`);
  const media = await getJSON(`${IG}/me/media?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count&limit=20&access_token=${t}`);
  return { u, media };
}

async function instagram(ch) {
  if (studioIgError) throw new Error(studioIgError);
  if (STUDIO_IG) {
    const { u, media } = await instagramProfile(STUDIO_IG.access);
    return igResult(u, media, await igViews("https://graph.instagram.com", STUDIO_IG.access, media));
  }
  if (process.env.IG_ACCESS_TOKEN && !META()?.igId) {
    const { u, media } = await instagramDirect(process.env.IG_ACCESS_TOKEN.trim());
    return igResult(u, media, await igViews("https://graph.instagram.com", VAULT.ig.token, media));
  }
  const token = metaToken();
  if (!token) { if (!process.env.IG_ACCESS_TOKEN) throw new Error("Connect Instagram in Settings → Connections."); needMeta(); }
  const igId = STUDIO_META?.igId || ch.instagramUserId || META()?.igId;
  if (!igId) throw new Error("no Instagram Business/Creator account is linked to your Facebook page");
  const u = await getJSON(`${GRAPH}/${igId}?fields=username,followers_count,media_count&access_token=${token}`);
  const media = await getJSON(`${GRAPH}/${igId}/media?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count&limit=20&access_token=${token}`);
  return igResult(u, media, await igViews(GRAPH, token, media));
}
// Views per post need the instagram_business_manage_insights permission; without it they stay empty
async function igViews(base, token, media) {
  const views = {}; let denied = null;
  await Promise.all((media.data || []).map(async m => {
    try {
      const r = await getJSON(`${base}/${m.id}/insights?metric=views&access_token=${encodeURIComponent(token)}`);
      const v = r.data?.find(x => x.name === "views");
      const n = v?.values?.[0]?.value ?? v?.total_value?.value;
      if (typeof n === "number") views[m.id] = n;
    } catch (e) { denied ??= e.message; }
  }));
  if (denied && !Object.keys(views).length) console.warn("Instagram views: " + (/permission|scope|OAuth|#10|#200/i.test(denied) ? "turn on instagram_business_manage_insights and make a new token" : denied));
  return views;
}
function igResult(u, media, views = {}) {
  return {
    url: `https://www.instagram.com/${u.username}`,
    snapshot: { t: now, followers: u.followers_count, posts: u.media_count },
    posts: (media.data || []).map(m => ({
      id: m.id, title: firstLine(m.caption) || { VIDEO: "Reel", CAROUSEL_ALBUM: "Carousel", IMAGE: "Photo" }[m.media_type] || "Post",
      published: Date.parse(m.timestamp), thumb: m.thumbnail_url || (m.media_type === "VIDEO" ? "" : m.media_url), url: m.permalink,
      views: views[m.id] ?? null, likes: m.like_count ?? null, comments: m.comments_count ?? null
    }))
  };
}

// ───────── TikTok through TikTok's official connector (TikTok Social MCP), kept by the Studio ─────────
// No developer app and no Sandbox: you allow it once in the dashboard (Settings → TikTok → Connect) and the Studio keeps
// the pass (it renews itself; the long one lasts a year). Here we only ask the Studio for READ-ONLY tools.
// When it's connected it wins over the developer app (TIKTOK_CLIENT_KEY…), which stays as the backup.
let ttMcp = null;   // null = not asked yet, false = not connected
async function ttCall(tool, args) {
  const st = readStudio();
  if (!st?.url) throw new Error("the Studio isn't set up");
  const r = await fetch(st.url.replace(/\/$/, "") + "/tiktok/call", { method: "POST", signal: AbortSignal.timeout(60000),
    headers: { authorization: "Bearer " + studioToken(password), "content-type": "application/json" }, body: JSON.stringify({ tool, args }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error && typeof j.error === "string") throw new Error(j.error || "the Studio answered " + r.status);
  const d = j.data && typeof j.data === "object" ? j.data : {};
  if (j.error) throw new Error("TikTok said: " + String(typeof j.data === "string" ? j.data : d.message || JSON.stringify(d)).slice(0, 160));
  if (d.code != null && d.code !== 0) throw new Error("TikTok said: " + String(d.message || d.code).slice(0, 160));
  return d.data || d;
}
async function ttOfficial() {
  if (ttMcp !== null) return ttMcp;
  const st = readStudio();
  if (!st?.url) return (ttMcp = false);
  try {
    const r = await fetch(st.url.replace(/\/$/, "") + "/tiktok/status", { headers: { authorization: "Bearer " + studioToken(password) }, signal: AbortSignal.timeout(20000) });
    ttMcp = r.ok && (await r.json()).connected === true;
  } catch { ttMcp = false; }
  return ttMcp;
}
const pct = x => x == null || !Number.isFinite(+x) ? null : Math.round(1000 * +x) / 10;
async function tiktokOfficial() {
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const u = await ttCall("account_user_get", { start_date: day(now - 7 * 864e5), end_date: day(now - 864e5),
    fields: ["username", "display_name", "followers_count", "total_likes", "videos_count", "video_views", "profile_views"] });
  const fields = ["item_id", "caption", "create_time", "thumbnail_url", "share_url", "video_duration", "video_views", "likes", "comments", "shares", "favorites",
    "average_time_watched", "full_video_watched_rate", "new_followers"];
  const posts = [];
  let cursor = null;
  for (let page = 0; page < 3; page++) {
    const P = await ttCall("account_user_post_list_get", { max_count: 20, fields, ...(cursor ? { cursor } : {}) });
    for (const v of P.videos || []) posts.push({
      id: String(v.item_id), title: firstLine(String(v.caption || "").replace(/\s*#\S+/g, "")) || "TikTok video", published: Number(v.create_time) * 1000,
      thumb: v.thumbnail_url || null, url: v.share_url ? String(v.share_url).split("?")[0] : null,
      views: v.video_views ?? null, likes: v.likes ?? null, comments: v.comments ?? null, shares: v.shares ?? null,
      avgWatch: v.average_time_watched ?? null, fullRate: pct(v.full_video_watched_rate), seconds: v.video_duration ?? null, newFollowers: v.new_followers ?? null
    });
    if (!P.has_more || !P.cursor || posts.length >= 40) break;
    cursor = P.cursor;
  }
  return {
    url: u.username ? `https://www.tiktok.com/@${u.username}` : null,
    snapshot: { t: now, followers: u.followers_count ?? null, likes: u.total_likes ?? null, posts: u.videos_count ?? null },
    posts: posts.filter(p => p.published).sort((a, b) => b.published - a.published),
    via: "official"
  };
}
async function tiktokAny(ch, vault, config) {
  if (await ttOfficial()) {
    try { return await tiktokOfficial(); }
    catch (e) { if (!process.env.TIKTOK_CLIENT_KEY) throw new Error("TikTok's official connector: " + e.message); console.warn("TikTok's official connector failed (" + e.message + "): using the developer app"); }
  }
  return tiktok(ch, vault, config);
}
const SOURCES = { youtube, tiktok: tiktokAny, facebook, instagram };

// ───────── Run ─────────
const config = loadConfig();
const password = requirePassword();
let prev, vault;
try { prev = (await readPublishedState(password))?.state; vault = VAULT = await readVault(password); }
catch (e) { if (!(e instanceof LockedError)) throw e; console.error((process.env.GITHUB_ACTIONS ? "::error::" : "") + e.message); process.exit(1); }
await connectMeta(vault, config);
let manual = {};
try { manual = JSON.parse(process.env.MANUAL_STATS || "{}"); } catch { console.error("MANUAL_STATS is not valid JSON, ignoring it."); }

// Settings saved from the dashboard (Settings screen) live in the Studio backend and win over config.json
let settings = {};
const studio = readStudio();
if (studio?.url) {
  try {
    const r = await fetch(studio.url.replace(/\/$/, "") + "/settings", { headers: { authorization: "Bearer " + studioToken(password) } });
    if (r.ok) settings = (await r.json()).settings || {};
    else console.warn("Could not read settings from Studio: " + r.status);
  } catch (e) { console.warn("Could not reach Studio: " + e.message); }
}
// The logins made with the Connect buttons (YouTube, Facebook + Instagram), kept by the Studio
if (studio?.url) {
  try {
    const r = await fetch(studio.url.replace(/\/$/, "") + "/connect/creds", { headers: { authorization: "Bearer " + collectorToken(password) }, signal: AbortSignal.timeout(20000) });
    if (r.ok) {
      const j = await r.json();
      STUDIO_IG = j.instagram || null; studioIgError = j.instagramError || null;
      if (j.meta?.pageToken) { STUDIO_META = j.meta; console.log(`✓ Facebook connected in the Studio: page "${j.meta.pageName}"${j.meta.igUser ? ", Instagram @" + j.meta.igUser : ""}`); }
      if (j.youtube?.access) { STUDIO_YT = j.youtube.access; console.log("✓ YouTube connected in the Studio"); }
      if (j.youtubeError) console.warn((process.env.GITHUB_ACTIONS ? "::warning::" : "") + "YouTube: " + j.youtubeError);
    }
  } catch (e) { console.warn("Could not read the Studio's logins: " + e.message); }
}
if (settings.timezone) config.timezone = settings.timezone;
if (settings.youtubeHandle) for (const c of config.channels) if (c.platform === "youtube" && !c.youtubeChannelId) c.youtubeHandle = settings.youtubeHandle;

const state = {
  title: config.title, timezone: config.timezone, updateEveryMinutes: config.updateEveryMinutes ?? 60,
  generatedAt: now, studio: readStudio()?.url ? { url: readStudio().url, token: studioToken(password) } : null, channels: [], history: prev?.history || {}, videos: prev?.videos || {}, archive: prev?.archive || {}, goals: config.goals || [], errors: []
};

for (const ch of config.channels) {
  const entry = { id: ch.id, platform: ch.platform, name: ch.name, url: ch.url || prev?.channels?.find(c => c.id === ch.id)?.url || null };
  const hist = state.history[ch.id] || [];
  try {
    let got = null;
    if (manual[ch.id]) got = { snapshot: { t: now, ...manual[ch.id] } };
    else if (SOURCES[ch.platform]) got = await SOURCES[ch.platform](ch, vault, config);
    if (got) {
      hist.push(got.snapshot);
      entry.url = ch.url || got.url || entry.url;
      if (got.posts) {
        // Each post keeps its own view history (last 30 days), for "views in the last 24 h"
        const old = new Map((state.videos[ch.id] || []).map(v => [v.id, v]));
        archivePosts(state, ch.id, [...old.values()], got.posts, now);
        state.videos[ch.id] = got.posts.map(v => {
          const snap = { t: now, views: v.views };
          if (v.likes != null) snap.likes = v.likes;
          if (v.comments != null) snap.comments = v.comments;
          const h = v.views == null && v.likes == null ? [] : [...(old.get(v.id)?.hist || []), snap];
          return { ...v, hist: compactPostHistory(h, now) };
        });
      }
      console.log(`✓ ${ch.name}: ${got.snapshot.followers?.toLocaleString("en-US")} followers`);
    } else console.log(`· ${ch.name}: no automatic source for "${ch.platform}", waiting for manual numbers`);
  } catch (e) {
    console.error(`${process.env.GITHUB_ACTIONS ? "::warning::" : "✗ "}${ch.name}: ${e.message}`);
    state.errors.push({ channel: ch.id, message: e.message, t: now });
  }
  state.history[ch.id] = compactHistory(hist, now);
  state.channels.push(entry);
}
// YouTube Analytics (exact subscribers per video, watch time, traffic sources…)
try {
  const ytCh = config.channels.find(c => c.platform === "youtube");
  state.ytAnalytics = await ytAnalytics(vault, config, prev?.ytAnalytics, ytCh ? state.videos[ytCh.id] || [] : []);
} catch (e) { console.warn((process.env.GITHUB_ACTIONS ? "::warning::" : "") + "YouTube Analytics: " + e.message); state.ytAnalytics = prev?.ytAnalytics || { connected: false, error: e.message }; }
// Trending uses the same sign-in as channel statistics.
if (STUDIO_YT || process.env.YOUTUBE_API_KEY) {
  try {
    const { trending, warnings } = await collectTrending({ access: STUDIO_YT, key: process.env.YOUTUBE_API_KEY, settings, prev: prev?.trending, now });
    state.trending = trending;
    for (const w of warnings) { console.warn((process.env.GITHUB_ACTIONS ? "::warning::" : "") + "Trending: " + w); state.errors.push({ channel: "trending", message: w, t: now }); }
  } catch (e) { console.warn("Trending failed: " + e.message); state.trending = prev?.trending || null; }
} else state.trending = null;
state.settings = { region: settings.region || "US", keywords: settings.keywords || [], competitors: settings.competitors || [], igCompetitors: settings.igCompetitors || [], spanishKeywords: settings.spanishKeywords || [], youtubeHandle: settings.youtubeHandle || "", assistantName: settings.assistantName || "" };

// Comments inbox, Instagram rivals and phone alerts (scripts/extras.mjs); none of them can stop the update
const warnX = (what, e) => console.warn((process.env.GITHUB_ACTIONS ? "::warning::" : "") + what + ": " + e.message);
const igToken = () => studioIgError ? null : STUDIO_IG ? { base: "https://graph.instagram.com", token: STUDIO_IG.access } : META()?.igId && metaToken() ? { base: GRAPH, token: metaToken() } : VAULT.ig?.token ? { base: "https://graph.instagram.com", token: VAULT.ig.token } : null;
try { state.comments = await collectComments({ config, state, prev, ytAccess: STUDIO_YT, ytKey: process.env.YOUTUBE_API_KEY, graph: GRAPH, metaToken, igToken, fbPageId: META()?.pageId, ttCall: await ttOfficial() ? ttCall : null, now }); }
catch (e) { warnX("Comments", e); state.comments = prev?.comments || null; }
try { state.igRivals = await collectIgRivals({ names: settings.igCompetitors || [], prev: prev?.igRivals, graph: GRAPH, metaToken, igId: META()?.igId, now }); }
catch (e) { warnX("Instagram rivals", e); state.igRivals = prev?.igRivals || null; }
try { state.audience = await collectAudience({ prev: prev?.audience, igToken, igId: META()?.igId, graph: GRAPH, metaToken, fbPageId: META()?.pageId, now }); }
catch (e) { warnX("Audience", e); state.audience = prev?.audience || null; }
if (studio?.url) {
  const token = studioToken(password), events = computeAlerts({ prev, state, config, now });
  try { state.questions = await collectQuestions({ prev, state, studioUrl: studio.url, token, now }); }
  catch (e) { warnX("Repeated questions", e); state.questions = prev?.questions || null; }
  try { const b = await morningBrief({ state, settings, timezone: config.timezone, studioUrl: studio.url, token, now }); if (b) events.push(b); }
  catch (e) { warnX("Morning brief", e); }
  // Automatic replies (only if you turned them on in Comments): the Studio answers praise and the questions it's sure about
  try {
    const fresh = (state.comments?.items || []).filter(c => !c.mine && !c.answered && now - c.t < 2 * 864e5)
      .map(c => ({ id: c.id, platform: c.platform, postId: c.post?.id, text: c.text, author: c.author, post: c.post?.title, t: c.t }));
    if (fresh.length) {
      const r = await fetch(studio.url.replace(/\/$/, "") + "/replies/auto/run", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ comments: fresh }), signal: AbortSignal.timeout(120000) });
      const j = r.ok ? await r.json() : null;
      if (j?.replied) console.log(`Auto-replies posted: ${j.replied}`);
      if (j?.failed) warnX("Auto-replies", new Error(j.failed));
    }
  } catch (e) { warnX("Auto-replies", e); }
  try { const r = await sendAlerts({ studioUrl: studio.url, token, events }); if (r?.sent) console.log(`Phone alerts sent: ${r.sent}`); }
  catch (e) { warnX("Phone alerts", e); }
}

// Channels removed from config.json drop out of the dashboard
for (const k of Object.keys(state.history)) if (!config.channels.some(c => c.id === k)) { delete state.history[k]; delete state.videos[k]; delete state.archive[k]; }
// Warn a month before the TikTok login runs out
if (!ttMcp && vault.tiktok?.refreshExpires && vault.tiktok.refreshExpires - now < 30 * 864e5)
  state.errors.push({ channel: config.channels.find(c => c.platform === "tiktok")?.id, message: `the TikTok login expires ${new Date(vault.tiktok.refreshExpires).toDateString()}: run npm run connect:tiktok again`, t: now });

writeFileSync(STATE_FILE, JSON.stringify(state));
await writeVault(vault, password);
console.log(`State written to ${STATE_FILE}`);
