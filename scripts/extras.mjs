// Extras for each update (all read-only, with the permissions the dashboard already has):
//   comments    the newest comments on your posts (YouTube with OAuth or an API key, Facebook with the page token;
//               Instagram once the token has instagram_manage_comments). They live only in the encrypted page.
//   igRivals    Instagram creators you follow (Settings → Instagram rivals), through Instagram's business discovery
//   audience    who follows you on Instagram and Facebook, and when they are online (insights, every 6 hours)
//   alerts      what is worth a phone alert (a post taking off, a round number, a goal, new comments); the Studio
//               pushes each one once, to the devices where alerts were turned on
import { youtubeData } from "../worker/src/youtube.js";

async function getJSON(url, init) {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  const err = body?.error && (body.error.message || body.error.code);
  if (!r.ok || err) throw Object.assign(new Error(`${r.status} ${err || r.statusText}`), { code: body?.error?.code });
  return body;
}
const clip = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

// ───────── Comments ─────────
export async function collectComments({ config, state, prev, ytKey, ytAccess, graph, metaToken, igToken, fbPageId, ttCall, now }) {
  const old = prev?.comments?.items || [], status = {}, items = [];
  const keep = (ch, postIds) => old.filter(c => c.channel === ch && postIds.has(c.post.id));
  for (const ch of config.channels) {
    const posts = (state.videos[ch.id] || []).slice().sort((a, b) => b.published - a.published).slice(0, 8);
    const before = new Map((prev?.videos?.[ch.id] || []).map(v => [v.id, v.comments]));
    // Only ask again for posts whose comment count moved (or that are new): saves quota
    const changed = posts.filter(v => v.comments > 0 && (before.get(v.id) !== v.comments || !old.some(c => c.post.id === v.id)));
    const ids = new Set(posts.map(v => v.id)), refreshed = new Set();
    try {
      if (ch.platform === "youtube") {
        if (!ytKey && !ytAccess) throw new Error("Connect YouTube in Settings → Connections.");
        for (const v of changed.slice(0, 6)) {
          const r = await youtubeData(`commentThreads?part=snippet&videoId=${v.id}&maxResults=20&order=time&textFormat=plainText`, { access: ytAccess, key: ytKey });
          refreshed.add(v.id);
          for (const th of r.items || []) {
            const c = th.snippet.topLevelComment.snippet;
            items.push({ id: "yt:" + th.id, platform: "youtube", channel: ch.id, post: { id: v.id, title: v.title, url: v.url }, author: clip(c.authorDisplayName, 60),
              text: clip(c.textDisplay, 600), t: Date.parse(c.publishedAt), likes: c.likeCount || 0, replies: th.snippet.totalReplyCount || 0,
              url: `https://www.youtube.com/watch?v=${v.id}&lc=${th.id}`, mine: c.authorChannelId?.value && c.authorChannelId.value === c.channelId });
          }
        }
        status[ch.id] = "ok";
      } else if (ch.platform === "facebook") {
        const token = metaToken();
        if (!token) throw new Error("Facebook isn't connected yet");
        const pageId = ch.facebookPageId || fbPageId;
        const r = await getJSON(`${graph}/${pageId || "me"}/posts?fields=id,message,permalink_url,created_time,comments.limit(15).order(reverse_chronological){id,message,from,created_time,like_count,permalink_url}&limit=8&access_token=${token}`);
        for (const p of r.data || []) {
          ids.add(p.id); refreshed.add(p.id);
          for (const c of p.comments?.data || []) items.push({ id: "fb:" + c.id, platform: "facebook", channel: ch.id, post: { id: p.id, title: clip(p.message, 90) || "Facebook post", url: p.permalink_url },
            author: clip(c.from?.name || "Someone", 60), text: clip(c.message, 600), t: Date.parse(c.created_time), likes: c.like_count || 0, url: c.permalink_url || p.permalink_url, mine: c.from?.id && c.from.id === pageId });
        }
        status[ch.id] = "ok";
      } else if (ch.platform === "instagram") {
        const tk = igToken();
        if (!tk) throw new Error("Instagram isn't connected yet");
        const own = ((state.channels.find(c => c.id === ch.id)?.url || "").match(/instagram\.com\/([\w.]+)/)?.[1] || "").toLowerCase();
        for (const v of changed.slice(0, 6)) {
          const r = await getJSON(`${tk.base}/${v.id}/comments?fields=id,text,username,timestamp,like_count&limit=20&access_token=${tk.token}`);
          refreshed.add(v.id);
          for (const c of r.data || []) items.push({ id: "ig:" + c.id, platform: "instagram", channel: ch.id, post: { id: v.id, title: v.title, url: v.url }, author: clip(c.username || "someone", 60),
            text: clip(c.text, 600), t: Date.parse(c.timestamp), likes: c.like_count || 0, url: v.url, mine: !!own && String(c.username || "").toLowerCase() === own });
        }
        status[ch.id] = "ok";
      } else if (ch.platform === "tiktok") {
        // Only through TikTok's official connector (the developer app can't read comments)
        if (!ttCall) throw new Error("connect TikTok's official connector to see its comments (Studio → Inbox → Connect TikTok)");
        const handle = (state.channels.find(c => c.id === ch.id)?.url || "").match(/@[\w.]+/)?.[0] || "";
        for (const v of changed.slice(0, 6)) {
          const d = await ttCall("account_user_comment_list_get", { video_id: String(v.id), max_count: 30, include_replies: true, sort_field: "create_time", sort_order: "desc", status: "PUBLIC" });
          refreshed.add(v.id);
          for (const c of d.comments || []) {
            if (!c.comment_id || c.owner) continue;
            const t = /^\d+$/.test(String(c.create_time)) ? Number(c.create_time) * 1000 : Date.parse(String(c.create_time || "").replace(" ", "T") + "Z");
            items.push({ id: "tt:" + c.comment_id, platform: "tiktok", channel: ch.id, post: { id: String(v.id), title: v.title, url: v.url }, author: clip(c.username || c.display_name || "someone", 60),
              text: clip(c.text, 600), t: Number.isFinite(t) ? t : now, likes: c.likes || 0, replies: c.replies || 0,
              url: v.url || (handle ? `https://www.tiktok.com/${handle}/video/${v.id}` : null), answered: (c.reply_list || []).some(x => x.owner) });
          }
        }
        status[ch.id] = "ok";
      }
    } catch (e) {
      const perm = e.code === 10 || e.code === 200 || /permission|scope|not authorized/i.test(e.message);
      status[ch.id] = perm ? (ch.platform === "instagram" ? "needs the instagram_manage_comments permission" : "needs the pages_read_user_content permission") : e.message.slice(0, 160);
    }
    // Posts not asked again keep the comments from the last update
    items.push(...keep(ch.id, ids).filter(c => !refreshed.has(c.post.id)));
  }
  const seen = new Set(), list = items.filter(c => c.text && !seen.has(c.id) && seen.add(c.id)).sort((a, b) => b.t - a.t).slice(0, 200);
  return { updated: now, items: list, status };
}

// ───────── Instagram rivals (business discovery: public numbers of other creator/business accounts) ─────────
export async function collectIgRivals({ names, prev, graph, metaToken, igId, now }) {
  if (!names?.length) return null;
  const token = metaToken();
  if (!token || !igId) return { updated: now, list: prev?.list || [], error: "Instagram rivals need Instagram connected through your Facebook page" };
  const list = [], olds = new Map((prev?.list || []).map(r => [r.username, r]));
  let error = null;
  for (const u of names.slice(0, 10)) {
    try {
      const r = (await getJSON(`${graph}/${igId}?fields=business_discovery.username(${encodeURIComponent(u)}){username,name,followers_count,media_count,media.limit(12){id,caption,like_count,comments_count,timestamp,permalink,media_type}}&access_token=${token}`)).business_discovery;
      const old = olds.get(r.username), hist = [...(old?.hist || [])];
      if (!hist.length || now - hist[hist.length - 1].t > 6 * 36e5) hist.push({ t: now, followers: r.followers_count });
      const media = (r.media?.data || []).map(m => ({ id: m.id, title: clip((m.caption || "").split("\n")[0], 90) || "Post", likes: m.like_count ?? null, comments: m.comments_count ?? null, t: Date.parse(m.timestamp), url: m.permalink, type: m.media_type }));
      list.push({ username: r.username, name: r.name || r.username, followers: r.followers_count, posts: r.media_count, media, hist: hist.slice(-120) });
    } catch (e) { error = `@${u}: ${/not.*found|cannot be found|Invalid user/i.test(e.message) ? "not found (it must be a creator or business account)" : e.message.slice(0, 120)}`; if (olds.has(u)) list.push(olds.get(u)); }
  }
  return { updated: now, list, error };
}

// ───────── Alerts ─────────
const ROUND = [100, 250, 500, 1e3, 2.5e3, 5e3, 7.5e3, 1e4, 2.5e4, 5e4, 7.5e4, 1e5, 2.5e5, 5e5, 1e6, 2.5e6, 5e6, 1e7];
const fmt = n => n >= 1e6 ? +(n / 1e6).toFixed(1) + "M" : n >= 1e3 ? +(n / 1e3).toFixed(1) + "K" : String(n);
const LABEL = { youtube: "YouTube", tiktok: "TikTok", instagram: "Instagram", facebook: "Facebook" };
export function computeAlerts({ prev, state, config, now }) {
  const out = [];
  for (const ch of state.channels) {
    const pts = (state.history[ch.id] || []).filter(p => p.followers != null).sort((a, b) => a.t - b.t), last = pts[pts.length - 1];
    const net = LABEL[ch.platform] || ch.platform, unit = ch.platform === "youtube" ? "subscribers" : "followers";
    if (last) {
      // A round number crossed (the key never changes, so it is pushed once)
      const top = ROUND.filter(n => last.followers >= n).pop();
      if (top) out.push({ key: `milestone:${ch.id}:${top}`, kind: "milestone", title: `🎉 ${fmt(top)} ${unit} on ${net}`, body: `You're at ${last.followers.toLocaleString("en-US")} ${unit} on ${net}.`, url: "./#home" });
      for (const g of (config.goals || []).filter(g => g.channel === ch.id && last.followers >= g.target))
        out.push({ key: `goal:${ch.id}:${g.target}`, kind: "goal", title: `🏆 Goal reached on ${net}`, body: `${g.target.toLocaleString("en-US")} ${unit}. Time to set the next one.`, url: "./#home" });
    }
    // A post doing 2× (or more) its channel's typical post, in its first week
    const vids = state.videos[ch.id] || [], metric = v => v.views ?? v.likes ?? null;
    const base = median(vids.filter(v => now - v.published > 3 * 864e5).map(metric).filter(x => x != null));
    if (base) for (const v of vids.filter(v => now - v.published < 7 * 864e5 && metric(v) != null)) {
      const ratio = metric(v) / base;
      if (ratio >= 2 && metric(v) >= 200) out.push({ key: `takeoff:${ch.id}:${v.id}`, kind: "takeoff", title: `🚀 Taking off on ${net}`, body: `"${clip(v.title, 70)}" has ${fmt(metric(v))} ${v.views != null ? "views" : "likes"}, ${ratio.toFixed(1)}× your typical post.`, url: v.url || "./#home" });
    }
  }
  // A video in your niche going viral: 20× (or more) its channel's normal, in its first 3 days
  for (const v of (state.trending?.niche || []).filter(v => v.score >= 20 && now - v.published < 3 * 864e5).slice(0, 3))
    out.push({ key: `viral:${v.id}`, kind: "viral", title: `🔥 Viral in your niche: ${v.score}×`, body: `"${clip(v.title, 70)}" (${v.channel}) has ${fmt(v.views)} views, ${v.score}× ${v.scoreKind === "subs" ? "its subscribers" : "its channel's normal"}.`, url: v.url || "./#trending" });
  // New comments since the last update (one alert for the batch)
  const before = new Set((prev?.comments?.items || []).map(c => c.id)), fresh = (state.comments?.items || []).filter(c => !before.has(c.id) && !c.mine && now - c.t < 2 * 864e5);
  if (fresh.length && prev?.comments) out.push({ key: `comments:${fresh[0].id}`, kind: "comments", title: `💬 ${fresh.length} new comment${fresh.length > 1 ? "s" : ""}`, body: `${fresh[0].author}: "${clip(fresh[0].text, 90)}"`, url: "./#studio" });
  return out;
}
function median(a) { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; }

export async function sendAlerts({ studioUrl, token, events }) {
  if (!studioUrl || !events.length) return null;
  const r = await fetch(studioUrl.replace(/\/$/, "") + "/push/notify", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ events }) });
  return r.ok ? r.json() : { error: r.status };
}

// ───────── Questions your viewers keep asking (grouped by the Studio's AI, at most every 6 hours) ─────────
export const isQuestion = t => /\?|¿/.test(t) || /^\s*(how|what|why|where|when|which|who|can|could|does|do|is|are|will|would|should|did|cómo|como|qué|que|por qué|dónde|cuándo|cuál|cuánto|se puede)\b/i.test(t);
export async function collectQuestions({ prev, state, studioUrl, token, now }) {
  const qs = (state.comments?.items || []).filter(c => !c.mine && now - c.t < 30 * 864e5 && isQuestion(c.text));
  const old = prev?.questions, oldIds = new Set(old?.asked || []), fresh = qs.some(c => !oldIds.has(c.id));
  if (!studioUrl || qs.length < 3) return { updated: now, groups: [], asked: qs.map(c => c.id), total: qs.length };
  if (old && (!fresh || now - old.updated < 6 * 36e5)) return { ...old, total: qs.length };
  const r = await fetch(studioUrl.replace(/\/$/, "") + "/tools/questions", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ comments: qs.slice(0, 80).map(c => ({ id: c.id, text: c.text, post: c.post?.title || "" })) }) });
  if (!r.ok) throw new Error("Studio answered " + r.status);
  const j = await r.json();
  return { updated: now, groups: j.groups || [], asked: qs.map(c => c.id), total: qs.length };
}

// ───────── Morning brief on the phone: the Studio writes "today" once a day, GitHub pushes its headline in the morning ─────────
const LABELS = { youtube: "YouTube", tiktok: "TikTok", instagram: "Instagram", facebook: "Facebook" };
export function briefContext(state, now) {
  const lines = [], DAY = 864e5;
  const change = (pts, ms) => { const last = pts[pts.length - 1], base = pts.filter(p => p.t <= last.t - ms).pop(); return base ? last.followers - base.followers : null; };
  const signed = n => n == null ? "—" : (n > 0 ? "+" : "") + n.toLocaleString("en-US");
  for (const ch of state.channels) {
    const pts = (state.history[ch.id] || []).filter(p => p.followers != null).sort((a, b) => a.t - b.t);
    if (!pts.length) continue;
    lines.push(`${LABELS[ch.platform] || ch.platform} "${ch.name}": ${pts[pts.length - 1].followers.toLocaleString("en-US")} followers; last 7 days ${signed(change(pts, 7 * DAY))}, last 30 days ${signed(change(pts, 30 * DAY))}.`);
  }
  const posts = state.channels.flatMap(ch => {
    const vids = state.videos[ch.id] || [], m = v => v.views ?? v.likes, base = median(vids.map(m).filter(x => x != null));
    return vids.map(v => ({ ...v, net: LABELS[ch.platform], ratio: base && m(v) != null ? m(v) / base : null }));
  }).sort((a, b) => b.published - a.published).slice(0, 12);
  if (posts.length) lines.push("Latest posts:", ...posts.map(v => `- [${v.net}] "${clip(v.title, 90)}" · ${Math.max(0, Math.round((now - v.published) / 36e5))} h ago · ${v.views != null ? v.views.toLocaleString("en-US") + " views" : (v.likes || 0).toLocaleString("en-US") + " likes"}${v.ratio != null ? ` · ${v.ratio.toFixed(1)}× the channel's typical post` : ""}`));
  const hot = (state.trending?.niche || []).slice(0, 5);
  if (hot.length) lines.push("Taking off in my niche right now:", ...hot.map(v => `- "${clip(v.title, 90)}" (${v.channel}) · ${v.views.toLocaleString("en-US")} views${v.score ? ` · ${v.score}× their normal` : ""}`));
  return lines.join("\n") || "No numbers yet.";
}
export async function morningBrief({ state, settings, timezone, studioUrl, token, now }) {
  if (!studioUrl) return null;
  const hour = +new Intl.DateTimeFormat("en-US", { timeZone: timezone || "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(now);
  if (hour < 7 || hour >= 11) return null;
  const base = studioUrl.replace(/\/$/, ""), headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  let j = await (await fetch(base + "/brief", { headers })).json();
  if (!j.brief) {
    const r = await fetch(base + "/brief", { method: "POST", headers, body: JSON.stringify({ context: briefContext(state, now) }) });
    if (!r.ok) throw new Error("Studio answered " + r.status);
    j = await r.json();
  }
  if (!j.brief?.headline) return null;
  return { key: `brief:${j.date}`, kind: "brief", title: `☀️ ${settings.assistantName || "Alfred"} today`, body: clip(j.brief.headline, 160) + (j.brief.today?.[0] ? ` First: ${clip(j.brief.today[0], 90)}` : ""), url: "./#home" };
}

// ───────── Your audience: who follows you on Instagram and Facebook (insights, every 6 hours) ─────────
// Instagram: followers by age, gender, country and city, who engages this month, when followers are online
// (Meta gives the hours in Pacific time) and the last 28 days. Facebook: followers by country and city and
// the last 28 days (Meta no longer gives a page's ages). Anything that doesn't come this time keeps the last copy.
const AGES = ["13-17", "18-24", "25-34", "35-44", "45-54", "55-64", "65+"];
export async function collectAudience({ prev, igToken, igId, graph, metaToken, fbPageId, now }) {
  if (prev?.updated && now - prev.updated < 6 * 36e5 - 6e5) return prev;
  const out = { updated: now, ig: prev?.ig || null, fb: prev?.fb || null };
  const ig = igToken?.();
  if (ig) out.ig = await igAudience(ig.base, ig.base === graph ? igId : "me", ig.token, now, prev?.ig);
  const tok = metaToken?.();
  if (tok && fbPageId) out.fb = await fbAudience(graph, fbPageId, tok, now, prev?.fb);
  return out;
}
const asker = (base, token, warn) => ({
  q: (path, p) => getJSON(`${base}/${path}?${new URLSearchParams({ ...p, access_token: token })}`),
  tryIt: async (name, f) => { try { return await f(); } catch (e) { warn.push(name + ": " + clip(e.message, 140)); return null; } }
});
async function igAudience(base, id, token, now, before) {
  const warnings = [], { q, tryIt } = asker(base, token, warnings);
  const split = async (metric, by, extra = {}) => ((await q(id + "/insights", { metric, period: "lifetime", metric_type: "total_value", breakdown: by, ...extra })).data?.[0]?.total_value?.breakdowns?.[0]?.results || [])
    .map(x => ({ k: x.dimension_values, v: x.value || 0 }));
  const ages = rows => { const by = {}; for (const r of rows) { const [a, g] = r.k, o = by[a] ||= { age: a, m: 0, f: 0, u: 0 }; o[g === "M" ? "m" : g === "F" ? "f" : "u"] += r.v; } return AGES.filter(a => by[a]).map(a => by[a]); };
  const top = (rows, n) => rows.sort((a, b) => b.v - a.v).slice(0, n).map(r => [String(r.k[0]).split(",")[0], r.v]);
  const followers = await tryIt("followers", async () => ({ ages: ages(await split("follower_demographics", "age,gender")), countries: top(await split("follower_demographics", "country"), 10), cities: top(await split("follower_demographics", "city"), 8) }));
  const engaged = await tryIt("who engages", async () => ({ ages: ages(await split("engaged_audience_demographics", "age,gender", { timeframe: "this_month" })), countries: top(await split("engaged_audience_demographics", "country", { timeframe: "this_month" }), 8) }));
  const until = Math.floor(now / 1000), since = until - 28 * 86400;
  const online = await tryIt("online hours", async () => {
    const days = ((await q(id + "/insights", { metric: "online_followers", period: "lifetime", since, until })).data?.[0]?.values || []).map(x => x.value || {}).filter(v => Object.keys(v).length === 24);
    return days.length ? { days: days.length, hours: Array.from({ length: 24 }, (_, h) => Math.round(days.reduce((a, v) => a + (v[h] || 0), 0) / days.length)) } : null;
  });
  const month = await tryIt("last 28 days", async () => {
    const d = Object.fromEntries(((await q(id + "/insights", { metric: "reach,views,profile_views,accounts_engaged,total_interactions", period: "day", metric_type: "total_value", since, until })).data || []).map(x => [x.name, x.total_value?.value ?? null]));
    let follows = null, unfollows = null;
    try {
      for (const x of (await q(id + "/insights", { metric: "follows_and_unfollows", period: "day", metric_type: "total_value", breakdown: "follow_type", since, until })).data?.[0]?.total_value?.breakdowns?.[0]?.results || []) {
        if (x.dimension_values[0] === "FOLLOWER") follows = x.value; if (x.dimension_values[0] === "NON_FOLLOWER") unfollows = x.value;
      }
    } catch (e) { warnings.push("follows: " + clip(e.message, 140)); }
    return { reach: d.reach ?? null, views: d.views ?? null, profileViews: d.profile_views ?? null, engaged: d.accounts_engaged ?? null, interactions: d.total_interactions ?? null, follows, unfollows };
  });
  return { followers: followers || before?.followers || null, engaged: engaged || before?.engaged || null, online: online || before?.online || null, month: month || before?.month || null, warnings, t: now };
}
async function fbAudience(graph, page, token, now, before) {
  const warnings = [], { q, tryIt } = asker(graph, token, warnings), until = Math.floor(now / 1000);
  const share = async (metric, n) => {
    const vals = (await q(page + "/insights", { metric, period: "day", since: until - 7 * 86400, until })).data?.[0]?.values || [];
    const v = vals.slice().reverse().find(x => x.value && Object.keys(x.value).length);
    return v ? Object.entries(v.value).map(([k, x]) => [k.split(",")[0], +x || 0]).sort((a, b) => b[1] - a[1]).slice(0, n) : null;
  };
  const sum28 = async metric => ((await q(page + "/insights", { metric, period: "day", since: until - 28 * 86400, until })).data?.[0]?.values || []).reduce((a, x) => a + (+x.value || 0), 0);
  const countries = await tryIt("countries", () => share("page_follows_country", 10));
  const cities = await tryIt("cities", () => share("page_follows_city", 8));
  const month = await tryIt("last 28 days", async () => ({ follows: await sum28("page_daily_follows_unique"), unfollows: await sum28("page_daily_unfollows_unique"), pageViews: await sum28("page_views_total"), engagements: await sum28("page_post_engagements") }));
  return { countries: countries || before?.countries || null, cities: cities || before?.cities || null, month: month || before?.month || null, warnings, t: now };
}
