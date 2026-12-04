// Takes a fresh snapshot of every channel in config.json and adds it to the history.
// The history lives only inside the encrypted page: it is read back from docs/index.html
// with DASHBOARD_PASSWORD, so nothing readable is ever committed to the repository.
//
// Sources (secrets come from environment variables / GitHub Actions secrets)
//   youtube    YOUTUBE_API_KEY                         channel: "youtubeHandle" or "youtubeChannelId"
//   tiktok     TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, TIKTOK_REFRESH_TOKEN   (npm run connect:tiktok)
//   facebook   META_PAGE_TOKEN                         channel: "facebookPageId"   (npm run connect:meta)
//   instagram  META_PAGE_TOKEN                         channel: "instagramUserId"  (npm run connect:meta)
//   anything   MANUAL_STATS  JSON like {"tiktok":{"followers":12345,"views":678900}}  (overrides the API for that run)
import { writeFileSync } from "node:fs";
import { loadConfig, requirePassword, readPublishedState, compactHistory, readVault, writeVault, STATE_FILE } from "./lib.mjs";

const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_API_VERSION || "v24.0"}`;
const YT = "https://www.googleapis.com/youtube/v3";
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

// ───────── YouTube (public numbers, API key) ─────────
async function youtube(ch) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new Error("YOUTUBE_API_KEY is not set");
  const who = ch.youtubeChannelId ? `id=${encodeURIComponent(ch.youtubeChannelId)}` : `forHandle=${encodeURIComponent(ch.youtubeHandle)}`;
  const c = (await getJSON(`${YT}/channels?part=snippet,statistics,contentDetails&${who}&key=${key}`)).items?.[0];
  if (!c) throw new Error("channel not found: check youtubeHandle in config.json");
  const list = await getJSON(`${YT}/playlistItems?part=contentDetails&maxResults=25&playlistId=${c.contentDetails.relatedPlaylists.uploads}&key=${key}`);
  const ids = list.items.map(i => i.contentDetails.videoId).join(",");
  const vids = ids ? (await getJSON(`${YT}/videos?part=snippet,statistics&id=${ids}&key=${key}`)).items : [];
  return {
    url: `https://www.youtube.com/channel/${c.id}`,
    snapshot: { t: now, followers: +c.statistics.subscriberCount || 0, views: +c.statistics.viewCount || 0, posts: +c.statistics.videoCount || 0 },
    posts: vids.map(v => ({
      id: v.id, title: v.snippet.title, published: Date.parse(v.snippet.publishedAt),
      thumb: v.snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`, url: `https://www.youtube.com/watch?v=${v.id}`,
      views: +v.statistics.viewCount || 0, likes: +v.statistics.likeCount || 0, comments: +v.statistics.commentCount || 0
    }))
  };
}

// ───────── TikTok (Display API, OAuth) ─────────
// The access token lasts about a day, so every run trades the refresh token for a new one.
// TikTok can hand back a new refresh token: the latest one is kept in vault.enc.json (encrypted).
async function tiktok(ch, vault) {
  const { TIKTOK_CLIENT_KEY: key, TIKTOK_CLIENT_SECRET: secret, TIKTOK_REFRESH_TOKEN: seed } = process.env;
  if (!key || !secret || !seed) throw new Error("not connected: run `npm run connect:tiktok` and add the three TIKTOK_* secrets");
  const v = vault.tiktok?.seed === seed ? vault.tiktok : { seed, refresh: seed };   // a new secret means you reconnected
  const tok = await getJSON(`${TT}/oauth/token/`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: key, client_secret: secret, grant_type: "refresh_token", refresh_token: v.refresh })
  });
  if (!tok.access_token) throw new Error(tok.error_description || "could not refresh the TikTok token: run `npm run connect:tiktok` again");
  vault.tiktok = { seed, refresh: tok.refresh_token || v.refresh, refreshExpires: tok.refresh_expires_in ? now + tok.refresh_expires_in * 1000 : v.refreshExpires };
  const auth = { authorization: `Bearer ${tok.access_token}` };
  const u = (await getJSON(`${TT}/user/info/?fields=open_id,display_name,username,profile_deep_link,follower_count,likes_count,video_count`, { headers: auth })).data.user;
  const list = await getJSON(`${TT}/video/list/?fields=id,title,video_description,create_time,cover_image_url,share_url,view_count,like_count,comment_count`, {
    method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ max_count: 20 })
  });
  const posts = (list.data?.videos || []).map(x => ({
    id: x.id, title: firstLine(x.title || x.video_description) || "TikTok video", published: x.create_time * 1000,
    thumb: x.cover_image_url, url: x.share_url, views: x.view_count ?? null, likes: x.like_count ?? null, comments: x.comment_count ?? null
  }));
  return {
    url: u.username ? `https://www.tiktok.com/@${u.username}` : u.profile_deep_link,
    snapshot: { t: now, followers: u.follower_count, likes: u.likes_count, posts: u.video_count },
    posts
  };
}

// ───────── Facebook page & Instagram (Graph API, one page token for both) ─────────
const metaToken = () => process.env.META_PAGE_TOKEN || process.env.FACEBOOK_TOKEN || process.env.INSTAGRAM_TOKEN;

async function facebook(ch) {
  const token = metaToken();
  if (!token) throw new Error("not connected: run `npm run connect:meta` and add META_PAGE_TOKEN");
  if (!ch.facebookPageId) throw new Error("add facebookPageId to this channel in config.json");
  const p = await getJSON(`${GRAPH}/${ch.facebookPageId}?fields=followers_count,fan_count,link&access_token=${token}`);
  return { url: p.link, snapshot: { t: now, followers: p.followers_count ?? p.fan_count } };
}

async function instagram(ch) {
  const token = metaToken();
  if (!token) throw new Error("not connected: run `npm run connect:meta` and add META_PAGE_TOKEN");
  if (!ch.instagramUserId) throw new Error("add instagramUserId to this channel in config.json");
  const u = await getJSON(`${GRAPH}/${ch.instagramUserId}?fields=username,followers_count,media_count&access_token=${token}`);
  const media = await getJSON(`${GRAPH}/${ch.instagramUserId}/media?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count&limit=20&access_token=${token}`);
  return {
    url: `https://www.instagram.com/${u.username}`,
    snapshot: { t: now, followers: u.followers_count, posts: u.media_count },
    posts: (media.data || []).map(m => ({
      id: m.id, title: firstLine(m.caption) || { VIDEO: "Reel", CAROUSEL_ALBUM: "Carousel", IMAGE: "Photo" }[m.media_type] || "Post",
      published: Date.parse(m.timestamp), thumb: m.thumbnail_url || (m.media_type === "VIDEO" ? "" : m.media_url), url: m.permalink,
      views: null, likes: m.like_count ?? null, comments: m.comments_count ?? null
    }))
  };
}

const SOURCES = { youtube, tiktok, facebook, instagram };

// ───────── Run ─────────
const config = loadConfig();
const password = requirePassword();
const prev = (await readPublishedState(password))?.state;
const vault = await readVault(password);
let manual = {};
try { manual = JSON.parse(process.env.MANUAL_STATS || "{}"); } catch { console.error("MANUAL_STATS is not valid JSON, ignoring it."); }

const state = {
  title: config.title, timezone: config.timezone, updateEveryMinutes: config.updateEveryMinutes ?? 60,
  generatedAt: now, channels: [], history: prev?.history || {}, videos: prev?.videos || {}, goals: config.goals || [], errors: []
};

for (const ch of config.channels) {
  const entry = { id: ch.id, platform: ch.platform, name: ch.name, url: ch.url || prev?.channels?.find(c => c.id === ch.id)?.url || null };
  const hist = state.history[ch.id] || [];
  try {
    let got = null;
    if (manual[ch.id]) got = { snapshot: { t: now, ...manual[ch.id] } };
    else if (SOURCES[ch.platform]) got = await SOURCES[ch.platform](ch, vault);
    if (got) {
      hist.push(got.snapshot);
      entry.url = ch.url || got.url || entry.url;
      if (got.posts) {
        // Each post keeps its own view history (last 30 days), for "views in the last 24 h"
        const old = new Map((state.videos[ch.id] || []).map(v => [v.id, v]));
        state.videos[ch.id] = got.posts.map(v => {
          const h = v.views == null ? [] : [...(old.get(v.id)?.hist || []), { t: now, views: v.views }].filter(p => p.t > now - 30 * 864e5);
          return { ...v, hist: compactHistory(h, now) };
        });
      }
      console.log(`✓ ${ch.name}: ${got.snapshot.followers?.toLocaleString("en-US")} followers`);
    } else console.log(`· ${ch.name}: no automatic source for "${ch.platform}", waiting for manual numbers`);
  } catch (e) {
    console.error(`✗ ${ch.name}: ${e.message}`);
    state.errors.push({ channel: ch.id, message: e.message, t: now });
  }
  state.history[ch.id] = compactHistory(hist, now);
  state.channels.push(entry);
}
// Channels removed from config.json drop out of the dashboard
for (const k of Object.keys(state.history)) if (!config.channels.some(c => c.id === k)) { delete state.history[k]; delete state.videos[k]; }
// Warn a month before the TikTok login runs out
if (vault.tiktok?.refreshExpires && vault.tiktok.refreshExpires - now < 30 * 864e5)
  state.errors.push({ channel: config.channels.find(c => c.platform === "tiktok")?.id, message: `the TikTok login expires ${new Date(vault.tiktok.refreshExpires).toDateString()}: run npm run connect:tiktok again`, t: now });

writeFileSync(STATE_FILE, JSON.stringify(state));
await writeVault(vault, password);
console.log(`State written to ${STATE_FILE}`);
