// Trending: what's taking off right now, measured every hour with the YouTube Data API.
//   popular      YouTube's "Trending" chart for your country (1 quota unit)
//   competitors  the latest uploads of channels you follow, scored against each channel's normal
//   keywords     the most-viewed videos of the last 7 days for up to 3 searches (every 3 h: 100 units each)
// Scores: "× normal" = views ÷ the channel's median video; for searches/popular, "× subs" = views ÷ subscribers.
const YT = "https://www.googleapis.com/youtube/v3";

async function yt(path, key) {
  const r = await fetch(`${YT}/${path}&key=${key}`);
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${b?.error?.message || r.statusText}`);
  return b;
}
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const seconds = iso => { const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || "") || []; return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0); };
const median = a => { const s = [...a].sort((x, y) => x - y), k = s.length >> 1; return s.length ? (s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2) : 0; };

async function videos(ids, key) {
  const out = [];
  for (const c of chunks([...new Set(ids)], 50)) {
    const r = await yt(`videos?part=snippet,statistics,contentDetails&id=${c.join(",")}`, key);
    out.push(...r.items);
  }
  return out;
}
async function channelInfo(ids, key) {
  const out = new Map();
  for (const c of chunks([...new Set(ids)], 50)) {
    const r = await yt(`channels?part=snippet,statistics,contentDetails&id=${c.join(",")}`, key);
    for (const ch of r.items) out.set(ch.id, ch);
  }
  return out;
}
const shape = (v, now, extra) => {
  const published = Date.parse(v.snippet.publishedAt), dur = seconds(v.contentDetails?.duration), views = +v.statistics?.viewCount || 0;
  return {
    id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, channelId: v.snippet.channelId, published,
    views, likes: +v.statistics?.likeCount || 0, comments: +v.statistics?.commentCount || 0, duration: dur, short: dur > 0 && dur <= 180,
    thumb: v.snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`,
    url: dur > 0 && dur <= 180 ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`,
    perHour: Math.round(views / Math.max(1, (now - published) / 36e5)), ...extra
  };
};

export async function collectTrending({ key, settings, prev, now }) {
  const region = (settings.region || "US").toUpperCase().slice(0, 2);
  const out = { updated: now, region, popular: [], niche: [], channels: [], handles: prev?.handles || {}, searchedAt: prev?.searchedAt || {}, searched: prev?.searched || {}, last: {} };
  const warnings = [];

  // YouTube's trending chart for the country
  try {
    const r = await yt(`videos?part=snippet,statistics,contentDetails&chart=mostPopular&regionCode=${region}&maxResults=30`, key);
    out.popular = r.items.map(v => shape(v, now, { source: "popular" }));
  } catch (e) { warnings.push("popular: " + e.message); }

  // Competitors: resolve @handles once, then their latest uploads every hour
  const wanted = (settings.competitors || []).map(h => h.trim()).filter(Boolean);
  for (const h of wanted) {
    if (out.handles[h] || /^UC[\w-]{22}$/.test(h)) continue;
    try {
      const r = await yt(`channels?part=id&forHandle=${encodeURIComponent(h.startsWith("@") ? h : "@" + h)}`, key);
      if (r.items?.[0]) out.handles[h] = r.items[0].id; else warnings.push(`competitor ${h}: not found`);
    } catch (e) { warnings.push(`competitor ${h}: ${e.message}`); }
  }
  const ids = wanted.map(h => /^UC[\w-]{22}$/.test(h) ? h : out.handles[h]).filter(Boolean);
  const before = new Map((prev?.niche || []).map(v => [v.id, v]));
  if (ids.length) {
    try {
      const chans = await channelInfo(ids, key), vidIds = [], ofChannel = new Map();
      for (const ch of chans.values()) {
        out.channels.push({ id: ch.id, title: ch.snippet.title, subs: ch.statistics.hiddenSubscriberCount ? null : +ch.statistics.subscriberCount || 0, views: +ch.statistics.viewCount || 0, videos: +ch.statistics.videoCount || 0, thumb: ch.snippet.thumbnails?.default?.url });
        try {
          const pl = await yt(`playlistItems?part=contentDetails&maxResults=15&playlistId=${ch.contentDetails.relatedPlaylists.uploads}`, key);
          const vs = pl.items.map(i => i.contentDetails.videoId); vidIds.push(...vs); ofChannel.set(ch.id, vs);
        } catch (e) { warnings.push(`${ch.snippet.title}: ${e.message}`); }
      }
      const all = (await videos(vidIds, key)).map(v => shape(v, now, { source: "competitor" }));
      for (const [cid] of ofChannel) {
        const mine = all.filter(v => v.channelId === cid);
        // "Normal" = the median of this channel's uploads that are at least 2 days old, same format (Shorts vs long)
        for (const v of mine) {
          const peers = mine.filter(x => x.short === v.short && now - x.published > 2 * 864e5).map(x => x.views);
          const base = median(peers.length >= 3 ? peers : mine.map(x => x.views));
          const old = before.get(v.id);
          out.niche.push({ ...v, score: base ? +(v.views / base).toFixed(1) : null, scoreKind: "normal",
            lastHour: old && now - old.seenAt < 2.5 * 36e5 ? Math.max(0, v.views - old.views) : null, seenAt: now });
        }
      }
    } catch (e) { warnings.push("competitors: " + e.message); }
  }
  // Competitors' growth: one snapshot a day per channel, 60 days (kept when this run couldn't read them)
  out.chHist = prev?.chHist || {};
  if (out.channels.length) {
    const day = new Date(now).toISOString().slice(0, 10);
    for (const c of out.channels) out.chHist[c.id] = [...(out.chHist[c.id] || []).filter(x => x.d !== day), { d: day, subs: c.subs, views: c.views, videos: c.videos }].slice(-60);
    for (const id of Object.keys(out.chHist)) if (!ids.includes(id)) delete out.chHist[id];
  }

  // Keyword searches (expensive: 100 units each), every 3 hours, last 7 days
  for (const kw of (settings.keywords || []).slice(0, 3)) {
    if (now - (out.searchedAt[kw] || 0) < 3 * 36e5 - 6e5) continue;
    try {
      const after = new Date(now - 7 * 864e5).toISOString();
      const r = await yt(`search?part=id&type=video&order=viewCount&maxResults=15&regionCode=${region}&publishedAfter=${after}&q=${encodeURIComponent(kw)}`, key);
      out.searched[kw] = r.items.map(i => i.id.videoId).filter(Boolean); out.searchedAt[kw] = now;
    } catch (e) { warnings.push(`search "${kw}": ${e.message}`); }
  }
  for (const k of Object.keys(out.searched)) if (!(settings.keywords || []).includes(k)) { delete out.searched[k]; delete out.searchedAt[k]; }
  const kwIds = Object.entries(out.searched).flatMap(([kw, vs]) => vs.map(id => [id, kw])).filter(([id]) => !out.niche.some(v => v.id === id));
  if (kwIds.length) {
    try {
      const vs = await videos(kwIds.map(x => x[0]), key), subs = await channelInfo(vs.map(v => v.snippet.channelId), key);
      for (const v of vs) {
        const s = +subs.get(v.snippet.channelId)?.statistics?.subscriberCount || 0, kw = kwIds.find(x => x[0] === v.id)[1], old = before.get(v.id);
        const x = shape(v, now, { source: "search", keyword: kw });
        out.niche.push({ ...x, score: s ? +(x.views / s).toFixed(1) : null, scoreKind: "subs", lastHour: old && now - old.seenAt < 2.5 * 36e5 ? Math.max(0, x.views - old.views) : null, seenAt: now });
      }
    } catch (e) { warnings.push("search videos: " + e.message); }
  }
  // Spanish inspiration: the most-viewed Spanish Shorts of the last 14 days for the niche (every 6 h, 100 units per search)
  const esKw = (settings.spanishKeywords?.length ? settings.spanishKeywords : ["datos curiosos", "qué pasaría si", "cómo funciona"]).slice(0, 3);
  out.esSearched = prev?.esSearched || {}; out.esSearchedAt = prev?.esSearchedAt || {};
  for (const kw of esKw) {
    if (now - (out.esSearchedAt[kw] || 0) < 6 * 36e5 - 6e5) continue;
    try {
      const after = new Date(now - 14 * 864e5).toISOString();
      const r = await yt(`search?part=id&type=video&videoDuration=short&order=viewCount&maxResults=15&relevanceLanguage=es&regionCode=MX&publishedAfter=${after}&q=${encodeURIComponent(kw)}`, key);
      out.esSearched[kw] = r.items.map(i => i.id.videoId).filter(Boolean); out.esSearchedAt[kw] = now;
    } catch (e) { warnings.push(`Spanish search "${kw}": ${e.message}`); }
  }
  for (const k of Object.keys(out.esSearched)) if (!esKw.includes(k)) { delete out.esSearched[k]; delete out.esSearchedAt[k]; }
  const esIds = [...new Map(Object.entries(out.esSearched).flatMap(([kw, vs]) => vs.map(id => [id, kw]))).entries()];
  out.spanish = [];
  if (esIds.length) {
    try {
      const vs = await videos(esIds.map(x => x[0]), key), subs = await channelInfo(vs.map(v => v.snippet.channelId), key);
      for (const v of vs) {
        const lang = (v.snippet.defaultAudioLanguage || v.snippet.defaultLanguage || "es").slice(0, 2);
        if (lang !== "es") continue;
        const sc = +subs.get(v.snippet.channelId)?.statistics?.subscriberCount || 0, x = shape(v, now, { source: "spanish", keyword: esIds.find(y => y[0] === v.id)[1] });
        out.spanish.push({ ...x, subs: sc, score: sc ? +(x.views / sc).toFixed(1) : null, scoreKind: "subs" });
      }
      out.spanish.sort((a, b) => b.perHour - a.perHour);
      out.spanish = out.spanish.slice(0, 40);
    } catch (e) { warnings.push("Spanish videos: " + e.message); }
  }
  for (const v of out.popular) {
    const old = (prev?.popular || []).find(x => x.id === v.id);
    v.lastHour = old && now - old.seenAt < 2.5 * 36e5 ? Math.max(0, v.views - old.views) : null; v.seenAt = now;
  }
  out.niche.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  out.niche = out.niche.filter(v => now - v.published < 30 * 864e5).slice(0, 120);
  return { trending: out, warnings };
}
