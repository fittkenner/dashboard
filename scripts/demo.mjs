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
  return { id: ("demoVideo" + i).padEnd(11, "x"), title, published, thumb: "", url: "https://www.youtube.com", views, likes: Math.round(views * 0.045), comments: Math.round(views * 0.006), hist: compactPostHistory(hist, now) };
});
videos["tiktok"] = ["Desk build in 60 seconds", "POV: your first sponsor email", "Rating my old videos"].map((title, i) => {
  const published = now - (i * 2 + 1.2) * DAY, views = [48000, 9100, 22500][i];
  return { id: "tt" + i, title, published, thumb: "", url: "https://www.tiktok.com", views, likes: Math.round(views * 0.08), comments: Math.round(views * 0.004),
    hist: [{ t: now - DAY, views: Math.round(views * 0.8) }, { t: now, views }] };
});
videos["insta"] = ["Before / after of the desk", "New merch drop"].map((title, i) => ({ id: "ig" + i, title, published: now - (i * 4 + 2) * DAY, thumb: "", url: "https://www.instagram.com", views: null, likes: [410, 260][i], comments: [22, 9][i], hist: [] }));
const tv = (id, title, channel, hours, views, score, short, extra = {}) => ({ id: ("demoTrend" + id).padEnd(11, "x").slice(0, 11), title, channel, channelId: channel, published: now - hours * HOUR, views, likes: Math.round(views * 0.05), comments: 10, duration: short ? 45 : 600, short, thumb: "", url: "https://www.youtube.com", perHour: Math.round(views / hours), lastHour: Math.round(views / hours * 1.3), score, scoreKind: "normal", source: "competitor", ...extra });
const trending = { updated: now - 17 * 6e4, region: "US", channels: [],
  niche: [tv("n1", "I turned a $20 door into a desk", "Build Bros", 30, 612000, 14.2, true), tv("n2", "Floating shelves nobody tells you about", "Wood Lab", 52, 230000, 6.1, false), tv("n3", "Cable management in 60 seconds", "Setup Daily", 20, 88000, 3.4, true), tv("n4", "The $5 monitor riser", "desk setup", 70, 41000, 1.6, true, { scoreKind: "subs", source: "search", keyword: "desk setup" })],
  popular: [tv("p1", "Big creator collab", "Popular Channel", 12, 4100000, null, false), tv("p2", "Funny pets compilation", "Pets", 8, 950000, null, true)] };
const state = { trending, settings: { region: "US", keywords: ["desk setup"], competitors: ["@buildbros"] }, studio: process.env.DEMO_STUDIO_URL ? { url: process.env.DEMO_STUDIO_URL, token: "demo-token" } : null, title: "Creator Dashboard (demo)", timezone: "America/Los_Angeles", updateEveryMinutes: 60, generatedAt: now - 17 * 6e4,
  channels: channels.map(({ id, platform, name, url }) => ({ id, platform, name, url })), history, videos,
  archive: { "yt-main": [["Why bridges hum in the wind", 48, 182000], ["The hidden part of a zipper", 61, 94000], ["How elevators know your floor", 75, 41000]]
    .map(([title, d, views], i) => ({ id: "old" + i, title, url: "https://www.youtube.com", published: now - d * 864e5, views, likes: Math.round(views / 30), lastSeen: now - (d - 20) * 864e5 })) },
  goals: [{ channel: "yt-main", target: 15000 }, { channel: "tiktok", target: 60000 }], errors: [],
  ytAnalytics: (() => {
    const d = i => new Date(now - i * DAY).toISOString().slice(0, 10), daily = [];
    for (let i = 90; i >= 2; i--) { const v = Math.round(900 + rnd() * 1400 + (i < 20 ? 1500 : 0)); daily.push({ day: d(i), views: v, estimatedMinutesWatched: Math.round(v * 0.55), averageViewDuration: 33, subscribersGained: Math.round(v / 60), subscribersLost: Math.round(rnd() * 6), likes: Math.round(v * 0.045), comments: Math.round(v * 0.006), shares: Math.round(v * 0.004) }); }
    return { connected: true, fetchedAt: now - 3 * HOUR, start: d(90), end: d(0), daily,
      videos: videos["yt-main"].map((v, i) => ({ video: v.id, title: v.title, views: v.views, estimatedMinutesWatched: Math.round(v.views * 0.5), averageViewDuration: 20 + i * 2, averageViewPercentage: 118 - i * 9, subscribersGained: Math.round(v.views / (40 + i * 12)), likes: v.likes, comments: v.comments, shares: Math.round(v.views * 0.004), engagedViews: Math.round(v.views * (0.62 + (i % 3) * 0.08)), subscribersLost: Math.round(v.views / 900) })),
      traffic: [["SHORTS", 81000], ["YT_SEARCH", 6100], ["SUBSCRIBER", 4200], ["YT_CHANNEL", 2100], ["EXT_URL", 900], ["NO_LINK_OTHER", 400]].map(([k, v]) => ({ insightTrafficSourceType: k, views: v, estimatedMinutesWatched: v / 2 })),
      countries: [["US", 41000, 610], ["GB", 9000, 120], ["CA", 7200, 98], ["IN", 6900, 40], ["AU", 4100, 51], ["DE", 2600, 19]].map(([c, v, s]) => ({ country: c, views: v, subscribersGained: s })),
      audience: [["age13-17", "male", 9], ["age13-17", "female", 5], ["age18-24", "male", 24], ["age18-24", "female", 12], ["age25-34", "male", 22], ["age25-34", "female", 9], ["age35-44", "male", 11], ["age35-44", "female", 4], ["age45-54", "male", 3], ["age55-64", "female", 1]].map(([a, g, p]) => ({ ageGroup: a, gender: g, viewerPercentage: p })),
      devices: [["MOBILE", 88000], ["DESKTOP", 4200], ["TABLET", 2100], ["TV", 900]].map(([k, v]) => ({ deviceType: k, views: v })),
      subscribed: [{ subscribedStatus: "UNSUBSCRIBED", views: 89000, estimatedMinutesWatched: 40000 }, { subscribedStatus: "SUBSCRIBED", views: 6200, estimatedMinutesWatched: 3100 }] };
  })() };

// Comments inbox and Instagram rivals (made up)
const cm = (id, platform, channel, post, author, text, hours, likes = 0) => ({ id, platform, channel, post: { id: post.id, title: post.title, url: post.url }, author, text, t: now - hours * HOUR, likes, url: post.url });
const yt0 = videos["yt-main"][0], yt2 = videos["yt-main"][2], ig0 = videos["insta"][0];
state.comments = { updated: now - 17 * 6e4, items: [
  cm("yt:c1", "youtube", "yt-main", yt0, "Maya R.", "How did you get the desk top so flat? Mine always wobbles 😅", 1.2, 14),
  cm("fb:c2", "facebook", "facebook", { id: "fbp1", title: "New desk build is live!", url: "https://www.facebook.com" }, "Carlos Méndez", "¿Dónde compraste las patas de metal?", 3.5, 2),
  cm("yt:c3", "youtube", "yt-main", yt2, "techwithtom", "You should do a video on cable trays next", 7, 31),
  cm("yt:c4", "youtube", "yt-main", yt0, "Jess", "This is the content I subscribed for. Love it!", 20, 5),
  cm("yt:c5", "youtube", "yt-main", yt2, "DIYdad", "Tried this, the glue never dried. What did I do wrong?", 30, 3),
  // TikTok's comments come through TikTok's official connector
  cm("tt:c6", "tiktok", "tiktok", videos["tiktok"][0], "desk.goblin", "wait you made that in ONE day??", 5, 44)
].sort((a, b) => b.t - a.t), status: { "yt-main": "ok", facebook: "ok", insta: "needs the instagram_manage_comments permission", tiktok: "ok" } };
state.settings.igCompetitors = ["buildbros", "setupdaily"];
// Phase 5: two keyword-search hits from a channel not watched yet, and one retention curve
trending.niche.push(tv("n5", "Desk under $100 challenge", "Desk Nerd", 40, 95000, 8.3, true, { channelId: "UCdesknerd00000000000000", scoreKind: "subs", source: "search", keyword: "desk setup" }),
  tv("n6", "I fixed my wobbly desk", "Desk Nerd", 60, 51000, 4.1, true, { channelId: "UCdesknerd00000000000000", scoreKind: "subs", source: "search", keyword: "desk setup" }));
// Phase 6: more curves to compare, where each new video's views came from, competitors' daily history
const curve = (k, end) => Array.from({ length: 101 }, (_, i) => { const x = i / 100; return [x, +Math.max(0.05, (x < 0.04 ? 1 - x * k : 1 - 0.04 * k - (1 - 0.04 * k - end) * x)).toFixed(3), 0.5]; });
const vy = videos["yt-main"];
// The last 12 months (made up): daily views growing over the year, and the year's top videos
state.ytAnalytics.year = { start: new Date(now - 365 * DAY).toISOString().slice(0, 10),
  daily: Array.from({ length: 364 }, (_, k) => { const i = 365 - k, v = Math.round(300 + (365 - i) * 6 + rnd() * 900); return [new Date(now - i * DAY).toISOString().slice(0, 10), v, Math.round(v * 0.55), Math.round(v / 160)]; }),
  videos: vy.map((v, i) => ({ video: v.id, title: v.title, views: v.views * 2, estimatedMinutesWatched: v.views, averageViewDuration: 30, averageViewPercentage: 110 - i * 7, subscribersGained: 90 - i * 8, likes: 0, comments: 0, shares: 0 })) };
state.ytAnalytics.sources = { [vy[0].id]: [["SHORTS", 52000], ["YT_SEARCH", 3100], ["SUBSCRIBER", 1900], ["YT_CHANNEL", 800], ["EXT_URL", 200]] };
trending.channels = [{ id: "UCbuildbros0000000000000", title: "Build Bros", subs: 391000, views: 9.1e7, videos: 640 }, { id: "UCwoodlab000000000000000", title: "Wood Lab", subs: 48200, views: 6.2e6, videos: 210 }];
trending.chHist = Object.fromEntries(trending.channels.map((c, k) => [c.id, Array.from({ length: 35 }, (_, i) => ({ d: new Date(now - (34 - i) * DAY).toISOString().slice(0, 10), subs: Math.round(c.subs - (34 - i) * [900, 60][k]), views: c.views, videos: c.videos - Math.floor((34 - i) / 4) }))]));
state.ytAnalytics.retention = { [videos["yt-main"][0].id]: Array.from({ length: 101 }, (_, i) => { const x = i / 100; return [x, +(x < 0.06 ? 1.02 - x * 4 : 0.8 - 0.25 * x + (x > 0.92 ? (x - 0.92) * 1.5 : 0)).toFixed(3), +(0.62 - 0.1 * x).toFixed(3)]; }), [vy[2].id]: curve(9, 0.4), [vy[3].id]: curve(3, 0.75) };
state.questions = { updated: now - 2 * HOUR, total: 3, asked: ["yt:c1", "yt:c5", "fb:c2"], groups: [
  { question: "How do you get the desk top flat so it doesn't wobble?", ids: ["yt:c1", "yt:c5"], idea: "Why your desk wobbles (and the 2-minute fix)" }
] };
const igm = (id, title, days, likes, comments) => ({ id, title, likes, comments, t: now - days * DAY, url: "https://www.instagram.com", type: "VIDEO" });
state.igRivals = { updated: now - 17 * 6e4, error: null, list: [
  { username: "buildbros", name: "Build Bros", followers: 182000, posts: 640, hist: [{ t: now - 8 * DAY, followers: 176500 }, { t: now, followers: 182000 }],
    media: [igm("b1", "I turned a $20 door into a desk", 1, 48200, 610), igm("b2", "Floating shelf trick", 3, 9100, 120), igm("b3", "Workshop tour", 6, 8700, 95), igm("b4", "Glue test: which one wins?", 9, 11800, 230), igm("b5", "Sanding hack", 12, 7400, 60)] },
  { username: "setupdaily", name: "Setup Daily", followers: 64000, posts: 410, hist: [{ t: now, followers: 64000 }],
    media: [igm("s1", "Cable management in 60 seconds", 2, 5200, 88), igm("s2", "Desk lamp under $30", 5, 2100, 30), igm("s3", "Monitor arm install", 8, 1900, 25)] }
] };

// Phase 7: who follows the demo Instagram and Facebook (made up)
const ag = (a, m, f) => ({ age: a, m, f, u: Math.round((m + f) * 0.04) });
state.audience = { updated: now - 2 * HOUR,
  ig: { t: now - 2 * HOUR, warnings: [],
    followers: { ages: [ag("13-17", 210, 120), ag("18-24", 980, 610), ag("25-34", 1020, 520), ag("35-44", 430, 160), ag("45-54", 120, 50), ag("55-64", 30, 12)], countries: [["US", 2300], ["GB", 420], ["CA", 380], ["MX", 260], ["AU", 190]], cities: [["Los Angeles", 310], ["New York", 260], ["Houston", 140], ["London", 130]] },
    engaged: { ages: [ag("13-17", 90, 40), ag("18-24", 640, 380), ag("25-34", 300, 140), ag("35-44", 80, 30)], countries: [["US", 980], ["GB", 160]] },
    online: { days: 27, hours: Array.from({ length: 24 }, (_, h) => Math.round(900 + 1500 * Math.exp(-((h - 19) ** 2) / 10) + 500 * Math.exp(-((h - 12) ** 2) / 5))) },
    month: { reach: 48200, views: 131000, profileViews: 2900, engaged: 3100, interactions: 7400, follows: 310, unfollows: 42 } },
  fb: { t: now - 2 * HOUR, warnings: ["cities: 100 (#100) The value must be a valid insights metric"], countries: [["US", 1200], ["PH", 300], ["MX", 210]], cities: null, month: { follows: 64, unfollows: 9, pageViews: 820, engagements: 1900 } } };

// Thumbnails: a plain placeholder (data: URL) so the demo works offline
const ph = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#2a2a2a"/><path d="M6.5 3v3l2.6-1.5z" fill="#666"/></svg>');
for (const v of [...Object.values(state.videos).flat(), ...trending.niche, ...trending.popular]) v.thumb = "data:image/svg+xml," + ph;

const dir = path.join(ROOT, "demo"); mkdirSync(dir, { recursive: true });
const stateFile = path.join(ROOT, ".demo-state.json");   // kept outside the served folder
writeFileSync(stateFile, JSON.stringify(state));
execFileSync(process.execPath, [path.join(ROOT, "scripts", "build.mjs")], { stdio: "inherit", env: { ...process.env, DASHBOARD_PASSWORD: "demo-password", OUT_DIR: dir, STATE_FILE: stateFile } });
console.log("Open demo/index.html (serve it over http, e.g. `npx serve demo`). Password: demo-password");
