// Deploys the Studio backend (worker/) to Cloudflare when it changed, from GitHub Actions.
// Needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID; skips quietly without them.
// The backend's access token is derived from DASHBOARD_PASSWORD, so nothing new has to be stored.
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT, studioToken, collectorToken, readVault } from "./lib.mjs";

const gh = !!process.env.GITHUB_ACTIONS, warn = m => console.log((gh ? "::warning::" : "! ") + m);
// The account ID lives in worker/wrangler.toml (it isn't secret); only the API token is a secret
if (!process.env.CLOUDFLARE_API_TOKEN) { console.log((gh ? "::notice::" : "") + "Studio: waiting for the CLOUDFLARE_API_TOKEN secret."); process.exit(0); }
if (!process.env.CLOUDFLARE_ACCOUNT_ID) delete process.env.CLOUDFLARE_ACCOUNT_ID;
if (!process.env.DASHBOARD_PASSWORD) { warn("Studio: DASHBOARD_PASSWORD is missing."); process.exit(0); }

const dir = path.join(ROOT, "worker"), file = path.join(ROOT, "studio.json");
const files = d => readdirSync(d).flatMap(f => { const p = path.join(d, f); return statSync(p).isDirectory() ? (f === "node_modules" || f.startsWith(".") ? [] : files(p)) : [p]; });
const token = studioToken(process.env.DASHBOARD_PASSWORD);
const hash = createHash("sha256");
for (const f of files(dir).sort()) hash.update(f + "\0" + readFileSync(f));
hash.update(createHash("sha256").update(token).digest("hex"));   // a new password means a new token: redeploy
const xiKey = process.env.ELEVENLABS_API_KEY || "";
hash.update(createHash("sha256").update("xi:" + xiKey).digest("hex"));   // adding/changing the ElevenLabs key: redeploy
const ytKey = process.env.YOUTUBE_API_KEY || "";
hash.update(createHash("sha256").update("yt:" + ytKey).digest("hex"));   // the YouTube key for "Search all of YouTube" in Tools
const kickKey = process.env.RENDER_DISPATCH_TOKEN || "";
hash.update(createHash("sha256").update("kick:" + kickKey).digest("hex"));   // starts the Pixel render on GitHub right away
// To reply to comments when you tap Reply: YouTube (your Google app + the sign-in kept in the vault, with permission
// to reply), the Facebook page token (Facebook and Instagram through the page) or the Instagram Login token.
// They go to the Studio as Cloudflare secrets; they are never part of the page.
let vault = {};
try { vault = await readVault(process.env.DASHBOARD_PASSWORD); } catch (e) { warn("Studio: could not open the saved logins (" + e.message + "): replies wait for the next update."); }
const REPLY = {
  COLLECTOR_TOKEN: collectorToken(process.env.DASHBOARD_PASSWORD),
  YT_CLIENT_ID: vault.yt?.refresh ? process.env.GOOGLE_CLIENT_ID || "" : "",
  YT_CLIENT_SECRET: vault.yt?.refresh ? process.env.GOOGLE_CLIENT_SECRET || "" : "",
  YT_REFRESH: vault.yt?.refresh || "",
  META_PAGE_TOKEN: process.env.META_PAGE_TOKEN || vault.meta?.pageToken || "",
  IG_TOKEN: !vault.meta?.igId && vault.ig?.token ? vault.ig.token : ""
};
// Your Google app and Meta app, for the Connect buttons in the dashboard (the Studio does the sign-in itself)
Object.assign(REPLY, { GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || "", GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || "",
  META_APP_ID: process.env.META_APP_ID || "", META_APP_SECRET: process.env.META_APP_SECRET || "" });
for (const [k, v] of Object.entries(REPLY)) hash.update(createHash("sha256").update(k + ":" + v).digest("hex"));
const digest = hash.digest("hex").slice(0, 16);
const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
if (prev.url && prev.hash === digest) { console.log(`Studio: up to date (${prev.url})`); process.exit(0); }

const run = (args, input) => spawnSync("npx", ["--yes", "wrangler@4", ...args], { cwd: dir, input, encoding: "utf8", env: process.env });
// The worker's npm packages (the Anthropic SDK), bundled by wrangler
const inst = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir, encoding: "utf8", env: process.env });
if (inst.status !== 0) { warn("Studio: could not install its packages: " + ((inst.stderr || "").split("\n").find(l => /ERR/.test(l)) || "")); process.exit(0); }
const d = run(["deploy"]);
const out = (d.stdout || "") + (d.stderr || "");
console.log(out.replace(/[A-Za-z0-9_-]{30,}/g, "…"));
if (d.status !== 0) {
  if (/workers\.dev subdomain/i.test(out)) warn("Studio: open Cloudflare → Workers & Pages once and choose your workers.dev subdomain, then it will deploy.");
  else if (/Authentication|10000|token/i.test(out)) warn("Studio: Cloudflare rejected the API token (use the 'Edit Cloudflare Workers' template) or the account ID.");
  else warn("Studio: deploy failed: " + (out.match(/✘.*|ERROR.*/)?.[0] || "see the log"));
  process.exit(0);
}
const url = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0] || prev.url;
const s = run(["secret", "put", "STUDIO_TOKEN"], token + "\n");
if (s.status !== 0) { warn("Studio: could not set its access token: " + ((s.stderr || s.stdout || "").split("\n").find(l => l.trim()) || "")); process.exit(0); }
// Alfred uses the free Workers AI; Claude runs on the Mac with your subscription (scripts/mac/install.sh), so no Claude key here
if (xiKey) {
  const c = run(["secret", "put", "ELEVENLABS_API_KEY"], xiKey + "\n");
  if (c.status !== 0) warn("Studio: could not save the ElevenLabs key for the voice lab.");
}
if (ytKey) {
  const y = run(["secret", "put", "YOUTUBE_API_KEY"], ytKey + "\n");
  if (y.status !== 0) warn("Studio: could not save the YouTube key for Tools.");
}
if (kickKey) {
  const k = run(["secret", "put", "GH_DISPATCH_TOKEN"], kickKey + "\n");
  if (k.status !== 0) warn("Studio: could not save the token that starts Pixel renders right away (they still start on GitHub's schedule).");
}
for (const [k, v] of Object.entries(REPLY)) {
  if (!v) continue;
  const r = run(["secret", "put", k], v + "\n");
  if (r.status !== 0) {
    warn(`Studio: could not save ${k}. The next deployment will retry.`);
    process.exit(1);
  }
}
writeFileSync(file, JSON.stringify({ url, hash: digest, deployed: new Date().toISOString() }, null, 2) + "\n");
console.log(`Studio deployed: ${url}`);
