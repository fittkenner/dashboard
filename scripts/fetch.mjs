// Takes a fresh snapshot of every channel in config.json and adds it to the history.
// The history lives only inside the encrypted page: it is read back from docs/index.html
// with DASHBOARD_PASSWORD, so nothing readable is ever committed to the repository.
//
// Sources
//   youtube    YOUTUBE_API_KEY  (YouTube Data API v3, public numbers: subscribers, views, uploads)
//   instagram  INSTAGRAM_TOKEN  (Graph API, Business/Creator account; channel needs "instagramUserId")
//   facebook   FACEBOOK_TOKEN   (Graph API page token; channel needs "facebookPageId")
//   anything   MANUAL_STATS     JSON like {"tiktok":{"followers":12345,"views":678900,"posts":120}}
import { writeFileSync } from "node:fs";
import { loadConfig, requirePassword, readPublishedState, compactHistory, STATE_FILE } from "./lib.mjs";

const GRAPH = "https://graph.facebook.com/v21.0";
const YT = "https://www.googleapis.com/youtube/v3";
const now = Date.now();

async function getJSON(url) {
  const r = await fetch(url);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${body?.error?.message || r.statusText}`);
  return body;
}

async function youtube(ch) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new Error("YOUTUBE_API_KEY is not set");
  const who = ch.youtubeChannelId ? `id=${encodeURIComponent(ch.youtubeChannelId)}` : `forHandle=${encodeURIComponent(ch.youtubeHandle)}`;
  const c = (await getJSON(`${YT}/channels?part=snippet,statistics,contentDetails&${who}&key=${key}`)).items?.[0];
  if (!c) throw new Error("channel not found");
  const uploads = c.contentDetails.relatedPlaylists.uploads;
  const list = await getJSON(`${YT}/playlistItems?part=contentDetails&maxResults=25&playlistId=${uploads}&key=${key}`);
  const ids = list.items.map(i => i.contentDetails.videoId).join(",");
  const vids = ids ? (await getJSON(`${YT}/videos?part=snippet,statistics,contentDetails&id=${ids}&key=${key}`)).items : [];
  return {
    url: `https://www.youtube.com/channel/${c.id}`,
    snapshot: { t: now, followers: +c.statistics.subscriberCount || 0, views: +c.statistics.viewCount || 0, posts: +c.statistics.videoCount || 0 },
    videos: vids.map(v => ({
      id: v.id, title: v.snippet.title, published: Date.parse(v.snippet.publishedAt),
      thumb: v.snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${v.id}`, duration: v.contentDetails.duration,
      views: +v.statistics.viewCount || 0, likes: +v.statistics.likeCount || 0, comments: +v.statistics.commentCount || 0
    }))
  };
}

async function instagram(ch) {
  const token = process.env.INSTAGRAM_TOKEN;
  if (!token || !ch.instagramUserId) throw new Error("needs INSTAGRAM_TOKEN and instagramUserId");
  const u = await getJSON(`${GRAPH}/${ch.instagramUserId}?fields=followers_count,media_count,username&access_token=${token}`);
  return { url: `https://www.instagram.com/${u.username}`, snapshot: { t: now, followers: u.followers_count, posts: u.media_count } };
}

async function facebook(ch) {
  const token = process.env.FACEBOOK_TOKEN;
  if (!token || !ch.facebookPageId) throw new Error("needs FACEBOOK_TOKEN and facebookPageId");
  const p = await getJSON(`${GRAPH}/${ch.facebookPageId}?fields=followers_count,fan_count,link&access_token=${token}`);
  return { url: p.link, snapshot: { t: now, followers: p.followers_count ?? p.fan_count } };
}

const SOURCES = { youtube, instagram, facebook };

const config = loadConfig();
const password = requirePassword();
const prev = (await readPublishedState(password))?.state;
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
    else if (SOURCES[ch.platform] && (ch.platform !== "instagram" || ch.instagramUserId) && (ch.platform !== "facebook" || ch.facebookPageId)) got = await SOURCES[ch.platform](ch);
    if (got) {
      hist.push(got.snapshot);
      if (got.url) entry.url = entry.url || got.url;
      if (got.videos) {
        // Each video keeps its own view history (last 30 days), for "views in the last 24 h"
        const old = new Map((state.videos[ch.id] || []).map(v => [v.id, v]));
        state.videos[ch.id] = got.videos.map(v => {
          const h = [...(old.get(v.id)?.hist || []), { t: now, views: v.views }].filter(p => p.t > now - 30 * 864e5);
          return { ...v, hist: compactHistory(h, now) };
        });
      }
      console.log(`✓ ${ch.name}: ${got.snapshot.followers?.toLocaleString("en-US")} followers`);
    } else console.log(`· ${ch.name}: no automatic source, waiting for manual numbers`);
  } catch (e) {
    console.error(`✗ ${ch.name}: ${e.message}`);
    state.errors.push({ channel: ch.id, message: e.message, t: now });
  }
  state.history[ch.id] = compactHistory(hist, now);
  state.channels.push(entry);
}
// Channels removed from config.json drop out of the dashboard
for (const k of Object.keys(state.history)) if (!config.channels.some(c => c.id === k)) { delete state.history[k]; delete state.videos[k]; }

writeFileSync(STATE_FILE, JSON.stringify(state));
console.log(`State written to ${STATE_FILE}`);
