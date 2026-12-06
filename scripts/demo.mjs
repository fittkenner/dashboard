// Builds demo/index.html with made-up numbers so you can try the dashboard.
// Password: demo-password
import { writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { ROOT, compactHistory, compactPostHistory } from "./lib.mjs";

const now = Date.now(), HOUR = 36e5, DAY = 864e5;
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const channels = [
  { id: "yt-main", platform: "youtube", name: "Demo YouTube", url: "https://www.youtube.com", start: 6200, perDay: 38, views: 1.9e6 },
  { id: "tiktok", platform: "tiktok", name: "Demo TikTok", url: "https://www.tiktok.com", start: 31000, perDay: 140, views: 8.4e6 },
  { id: "insta", platform: "instagram", name: "Demo Instagram", url: "https://www.instagram.com", start: 4100, perDay: 9 },
  { id: "facebook", platform: "facebook", name: "Demo Facebook", url: "https://www.facebook.com", start: 2300, perDay: 3 }
];
const history = {}, videos = {};
for (const c of channels) {
  const pts = []; let f = c.start, v = c.views || 0;
  for (let t = now - 180 * DAY; t <= now; t += HOUR) {
    const spike = rnd() < 0.004 ? c.perDay * (3 + rnd() * 8) : 0;   // the odd video that takes off
    f += Math.max(-2, (c.perDay / 24) * (0.2 + rnd() * 1.6) + spike / 24 * 6 - (rnd() < 0.02 ? 3 : 0));
    v += (c.perDay * 45 / 24) * (0.5 + rnd());
    pts.push({ t, followers: Math.round(f), views: c.views ? Math.round(v) : undefined, posts: 100 });
  }
  history[c.id] = compactHistory(pts, now);
}
const titles = ["I tried building a desk in 24 hours", "The cheapest setup that actually works", "Answering your questions (Q&A)", "Why nobody talks about this tool",
  "Day in the life: editing 3 videos", "My honest review after 6 months", "5 mistakes I made starting out", "Testing viral life hacks", "Room makeover on a budget", "Behind the scenes of my last video"];
videos["yt-main"] = titles.map((title, i) => {
  const published = now - (i * 3.2 + 0.4) * DAY - rnd() * DAY, age = (now - published) / DAY;
  const views = Math.round((i === 2 ? 3.2 : 0.6 + rnd()) * 4200 * Math.min(1, Math.sqrt(age / 5)));
  // Views come in faster in the evening (Los Angeles time), like a real audience
  const hist = [], rate = t => { const h = (new Date(t).getUTCHours() + 16) % 24; return 0.25 + Math.exp(-((h - 19) ** 2) / 8) + 0.5 * Math.exp(-((h - 12) ** 2) / 6); };
  let acc = 0; const pts = [];
  for (let t = published; t <= now; t += 20 * 6e4) { acc += rate(t) / Math.sqrt(1 + (t - published) / DAY); pts.push([t, acc]); }
  for (const [t, a] of pts) if (t >= now - 30 * DAY) hist.push({ t, views: Math.round(views * a / acc), likes: Math.round(views * 0.045 * a / acc), comments: Math.round(views * 0.006 * a / acc) });
  return { id: "demo" + i, title, published, thumb: "", url: "https://www.youtube.com", views, likes: Math.round(views * 0.045), comments: Math.round(views * 0.006), hist: compactPostHistory(hist, now) };
});
videos["tiktok"] = ["Desk build in 60 seconds", "POV: your first sponsor email", "Rating my old videos"].map((title, i) => {
  const published = now - (i * 2 + 1.2) * DAY, views = [48000, 9100, 22500][i];
  return { id: "tt" + i, title, published, thumb: "", url: "https://www.tiktok.com", views, likes: Math.round(views * 0.08), comments: Math.round(views * 0.004),
    hist: [{ t: now - DAY, views: Math.round(views * 0.8) }, { t: now, views }] };
});
videos["insta"] = ["Before / after of the desk", "New merch drop"].map((title, i) => ({ id: "ig" + i, title, published: now - (i * 4 + 2) * DAY, thumb: "", url: "https://www.instagram.com", views: null, likes: [410, 260][i], comments: [22, 9][i], hist: [] }));
const tv = (id, title, channel, hours, views, score, short, extra = {}) => ({ id, title, channel, channelId: channel, published: now - hours * HOUR, views, likes: Math.round(views * 0.05), comments: 10, duration: short ? 45 : 600, short, thumb: "", url: "https://www.youtube.com", perHour: Math.round(views / hours), lastHour: Math.round(views / hours * 1.3), score, scoreKind: "normal", source: "competitor", ...extra });
const trending = { updated: now - 17 * 6e4, region: "US", channels: [],
  niche: [tv("n1", "I turned a $20 door into a desk", "Build Bros", 30, 612000, 14.2, true), tv("n2", "Floating shelves nobody tells you about", "Wood Lab", 52, 230000, 6.1, false), tv("n3", "Cable management in 60 seconds", "Setup Daily", 20, 88000, 3.4, true), tv("n4", "The $5 monitor riser", "desk setup", 70, 41000, 1.6, true, { scoreKind: "subs", source: "search", keyword: "desk setup" })],
  popular: [tv("p1", "Big creator collab", "Popular Channel", 12, 4100000, null, false), tv("p2", "Funny pets compilation", "Pets", 8, 950000, null, true)] };
const state = { trending, settings: { region: "US", keywords: ["desk setup"], competitors: ["@buildbros"] }, studio: process.env.DEMO_STUDIO_URL ? { url: process.env.DEMO_STUDIO_URL, token: "demo-token" } : null, title: "Creator Dashboard (demo)", timezone: "America/Los_Angeles", updateEveryMinutes: 60, generatedAt: now - 17 * 6e4,
  channels: channels.map(({ id, platform, name, url }) => ({ id, platform, name, url })), history, videos,
  goals: [{ channel: "yt-main", target: 15000 }, { channel: "tiktok", target: 60000 }], errors: [],
  ytAnalytics: (() => {
    const d = i => new Date(now - i * DAY).toISOString().slice(0, 10), daily = [];
    for (let i = 90; i >= 2; i--) { const v = Math.round(900 + rnd() * 1400 + (i < 20 ? 1500 : 0)); daily.push({ day: d(i), views: v, estimatedMinutesWatched: Math.round(v * 0.55), averageViewDuration: 33, subscribersGained: Math.round(v / 60), subscribersLost: Math.round(rnd() * 6), likes: Math.round(v * 0.045), comments: Math.round(v * 0.006), shares: Math.round(v * 0.004) }); }
    return { connected: true, fetchedAt: now - 3 * HOUR, start: d(90), end: d(0), daily,
      videos: videos["yt-main"].map((v, i) => ({ video: v.id, title: v.title, views: v.views, estimatedMinutesWatched: Math.round(v.views * 0.5), averageViewDuration: 20 + i * 2, averageViewPercentage: 118 - i * 9, subscribersGained: Math.round(v.views / (40 + i * 12)), likes: v.likes, comments: v.comments, shares: Math.round(v.views * 0.004) })),
      traffic: [["SHORTS", 81000], ["YT_SEARCH", 6100], ["SUBSCRIBER", 4200], ["YT_CHANNEL", 2100], ["EXT_URL", 900], ["NO_LINK_OTHER", 400]].map(([k, v]) => ({ insightTrafficSourceType: k, views: v, estimatedMinutesWatched: v / 2 })),
      countries: [["US", 41000, 610], ["GB", 9000, 120], ["CA", 7200, 98], ["IN", 6900, 40], ["AU", 4100, 51], ["DE", 2600, 19]].map(([c, v, s]) => ({ country: c, views: v, subscribersGained: s })),
      audience: [["age13-17", "male", 9], ["age13-17", "female", 5], ["age18-24", "male", 24], ["age18-24", "female", 12], ["age25-34", "male", 22], ["age25-34", "female", 9], ["age35-44", "male", 11], ["age35-44", "female", 4], ["age45-54", "male", 3], ["age55-64", "female", 1]].map(([a, g, p]) => ({ ageGroup: a, gender: g, viewerPercentage: p })),
      devices: [["MOBILE", 88000], ["DESKTOP", 4200], ["TABLET", 2100], ["TV", 900]].map(([k, v]) => ({ deviceType: k, views: v })),
      subscribed: [{ subscribedStatus: "UNSUBSCRIBED", views: 89000, estimatedMinutesWatched: 40000 }, { subscribedStatus: "SUBSCRIBED", views: 6200, estimatedMinutesWatched: 3100 }] };
  })() };

// Thumbnails: a plain placeholder (data: URL) so the demo works offline
const ph = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#2a2a2a"/><path d="M6.5 3v3l2.6-1.5z" fill="#666"/></svg>');
for (const v of [...Object.values(state.videos).flat(), ...trending.niche, ...trending.popular]) v.thumb = "data:image/svg+xml," + ph;

const dir = path.join(ROOT, "demo"); mkdirSync(dir, { recursive: true });
const stateFile = path.join(ROOT, ".demo-state.json");   // kept outside the served folder
writeFileSync(stateFile, JSON.stringify(state));
execFileSync(process.execPath, [path.join(ROOT, "scripts", "build.mjs")], { stdio: "inherit", env: { ...process.env, DASHBOARD_PASSWORD: "demo-password", OUT_DIR: dir, STATE_FILE: stateFile } });
console.log("Open demo/index.html (serve it over http, e.g. `npx serve demo`). Password: demo-password");
