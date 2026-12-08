// Encrypts .state.json and writes the finished site to docs/ (what GitHub Pages serves).
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { ROOT, SITE as DEFAULT_SITE, STATE_FILE as DEFAULT_STATE, requirePassword, encrypt, decrypt, readPublishedBox, sha256 } from "./lib.mjs";

const password = requirePassword();
// OUT_DIR / STATE_FILE overrides are used by `npm run demo`
const SITE = process.env.OUT_DIR ? path.resolve(process.env.OUT_DIR) : DEFAULT_SITE;
const STATE_FILE = process.env.STATE_FILE ? path.resolve(process.env.STATE_FILE) : DEFAULT_STATE;
if (!existsSync(STATE_FILE)) { console.error("No .state.json yet: run `npm run fetch` first."); process.exit(1); }
const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));

// Reuse the salt while the password stays the same, so remembered devices stay unlocked
let salt = null;
const old = readPublishedBox(SITE);
if (old) { try { await decrypt(old, password); salt = old.salt; } catch { console.log("Password changed: new salt, every device will ask for it again."); } }

const box = await encrypt(state, password, salt);
// Embed the portrait once so the lock screen and the offline dashboard use the same artwork.
const artwork = "data:image/webp;base64," + readFileSync(path.join(ROOT, "src", "alfred-headset.webp")).toString("base64");
const inlineArt = file => readFileSync(path.join(ROOT, "src", file), "utf8").replace('href="alfred-headset.webp"', () => `href="${artwork}"`);
let html = readFileSync(path.join(ROOT, "src", "template.html"), "utf8")
  .replace("<!-- Alfred portrait -->", () => inlineArt("alfred.svg"))
  .replaceAll("__TITLE__", () => (state.title || "Creator Dashboard").replace(/[<&]/g, ""))
  .replace("const BOX = __BOX__;", () => `const BOX = ${JSON.stringify(box)};`)
  // The Spanish texts for «Español» in the gear menu (src/es.json: [English, Spanish] pairs; {} is a number or a name)
  .replace("const ES = null;", () => `const ES = ${existsSync(path.join(ROOT, "src", "es.json")) ? JSON.stringify(JSON.parse(readFileSync(path.join(ROOT, "src", "es.json"), "utf8"))).replace(/</g, "\u003c") : "null"};`);

// Content Security Policy: only this exact script and stylesheet may run
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
const csp = [
  "default-src 'none'", `script-src '${sha256(script)}'`, `style-src '${sha256(style)}'`,
  "img-src 'self' data: blob: https://i.ytimg.com https://*.tiktokcdn.com https://*.tiktokcdn-us.com https://*.tiktokcdn-eu.com https://*.cdninstagram.com https://*.fbcdn.net", `connect-src 'self'${state.studio?.url ? " " + new URL(state.studio.url).origin : ""}`, `media-src blob:${state.studio?.url ? " " + new URL(state.studio.url).origin : ""}`, "manifest-src 'self'", "worker-src 'self'", "font-src 'self'",
  "base-uri 'none'", "form-action 'none'", "object-src 'none'"
].join("; ");
html = html.replace("__CSP__", csp);

mkdirSync(SITE, { recursive: true });
writeFileSync(path.join(SITE, "index.html"), html);
// The Atomic Studio letters (Chakra Petch and Nunito, OFL license with its text) go next to the page
for (const f of ["sw.js", "manifest.webmanifest", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "favicon-32.png", "callback.html", "privacy.html", "terms.html", "Nunito.ttf", "ChakraPetch-Medium.ttf", "ChakraPetch-SemiBold.ttf", "ChakraPetch-Bold.ttf", "OFL-nunito.txt", "OFL-chakrapetch.txt"]) copyFileSync(path.join(ROOT, "src", f), path.join(SITE, f));
writeFileSync(path.join(SITE, "icon.svg"), inlineArt("icon.svg"));
writeFileSync(path.join(SITE, ".nojekyll"), "");

// A public status file with no numbers in it: which channels updated and why the others didn't
writeFileSync(path.join(SITE, "status.json"), JSON.stringify({
  updated: new Date(state.generatedAt).toISOString(),
  channels: state.channels.map(c => {
    const err = (state.errors || []).find(e => e.channel === c.id);
    return { id: c.id, platform: c.platform, ok: !err && (state.history[c.id] || []).some(p => p.t === state.generatedAt), error: err?.message };
  })
}, null, 2) + "\n");

// TikTok login link (the client key is public; it only identifies the app)
const config = JSON.parse(readFileSync(path.join(ROOT, "config.json"), "utf8"));
const ttKey = config.tiktokClientKey || process.env.TIKTOK_CLIENT_KEY;
if (ttKey && config.siteUrl) {
  // Several buttons: if TikTok answers "scope", one of the permissions isn't enabled for the app yet, so try the next one
  const sets = [
    ["Everything (stats + posting)", "user.info.basic,user.info.profile,user.info.stats,video.list,video.upload,video.publish"],
    ["Stats + upload drafts", "user.info.basic,user.info.profile,user.info.stats,video.list,video.upload"],
    ["Stats only", "user.info.basic,user.info.profile,user.info.stats,video.list"],
    ["Profile + follower count", "user.info.basic,user.info.profile,user.info.stats"],
    ["Basic only", "user.info.basic"]
  ];
  const link = scope => "https://www.tiktok.com/v2/auth/authorize/?" + new URLSearchParams({
    client_key: ttKey, response_type: "code", state: "dashboard", scope,
    redirect_uri: config.tiktokRedirectUri || new URL("callback.html", config.siteUrl).href
  });
  const list = sets.map(([label, scope], i) => `<p><a href="${link(scope).replace(/&/g, "&amp;")}">${i + 1}. ${label}</a></p>`).join("");
  writeFileSync(path.join(SITE, "connect-tiktok.html"), readFileSync(path.join(ROOT, "src", "callback.html"), "utf8")
    .replace("<title>Connected</title>", "<title>Connect TikTok</title>")
    .replace(/<main>[\s\S]*<\/main>/, () => `<main><h1>Connect TikTok</h1><p>Sign in with TikTok and allow access. Try option 1 first; if TikTok says "scope", go back and try the next one. You'll land on a page that says "Almost done": copy its whole address and save it as the <code>TIKTOK_AUTH_CODE</code> secret.</p>${list}</main>`));
}
// YouTube sign-in (Google OAuth): Analytics and your videos read-only, plus youtube.force-ssl so the Studio can reply to a
// comment when you tap Reply. The client ID is public; it only identifies the app.
const gId = config.googleClientId || process.env.GOOGLE_CLIENT_ID;
if (config.siteUrl) {
  const tpl = readFileSync(path.join(ROOT, "src", "callback.html"), "utf8");
  writeFileSync(path.join(SITE, "yt-callback.html"), tpl.replace(/<main>[\s\S]*<\/main>/, () => `<main><h1>Almost done</h1><p>Copy the <strong>whole address</strong> of this page from your browser's address bar and save it as the <code>YOUTUBE_AUTH_CODE</code> secret on GitHub within a few minutes. Your stats connect on the next update.</p></main>`));
  if (gId) {
    const link = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
      client_id: gId, response_type: "code", access_type: "offline", prompt: "consent", include_granted_scopes: "true",
      scope: "https://www.googleapis.com/auth/yt-analytics.readonly https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl",
      redirect_uri: new URL("yt-callback.html", config.siteUrl).href
    });
    writeFileSync(path.join(SITE, "connect-youtube.html"), tpl.replace("<title>Connected</title>", "<title>Connect YouTube</title>")
      .replace(/<main>[\s\S]*<\/main>/, () => `<main><h1>Connect YouTube</h1><p>Sign in with the Google account that owns the channel and allow access (read your numbers, and reply to comments only when you tap <strong>Reply</strong> in the dashboard). If Google warns the app isn't verified, tap <strong>Advanced → Go to the app</strong> (it's your own app). You'll land on a page that says "Almost done": copy its whole address and save it as the <code>YOUTUBE_AUTH_CODE</code> secret.</p><p><a href="${link.replace(/&/g, "&amp;")}">Sign in with Google</a></p></main>`));
  }
}
// GitHub Pages serves the repo root (index.html there redirects to docs/): public pages that other
// sites link to (TikTok/Meta login, legal pages) must also live at the root, with their exact address
if (!process.env.OUT_DIR) for (const f of ["callback.html", "privacy.html", "terms.html", "connect-tiktok.html", "yt-callback.html", "connect-youtube.html"])
  if (existsSync(path.join(SITE, f))) {
    const publicPage = readFileSync(path.join(SITE, f), "utf8").replace('href="favicon-32.png', 'href="docs/favicon-32.png');
    writeFileSync(path.join(ROOT, f), publicPage);
  }
console.log(`Built ${path.relative(ROOT, SITE)}/index.html (${(html.length / 1024).toFixed(0)} KB, encrypted)`);
