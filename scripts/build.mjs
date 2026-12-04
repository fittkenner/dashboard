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
let html = readFileSync(path.join(ROOT, "src", "template.html"), "utf8")
  .replaceAll("__TITLE__", () => (state.title || "Creator Dashboard").replace(/[<&]/g, ""))
  .replace("const BOX = __BOX__;", () => `const BOX = ${JSON.stringify(box)};`);

// Content Security Policy: only this exact script and stylesheet may run
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
const csp = [
  "default-src 'none'", `script-src '${sha256(script)}'`, `style-src '${sha256(style)}'`,
  "img-src 'self' data: https://i.ytimg.com https://*.tiktokcdn.com https://*.tiktokcdn-us.com https://*.tiktokcdn-eu.com https://*.cdninstagram.com https://*.fbcdn.net", "connect-src 'self'", "manifest-src 'self'", "worker-src 'self'",
  "base-uri 'none'", "form-action 'none'", "object-src 'none'"
].join("; ");
html = html.replace("__CSP__", csp);

mkdirSync(SITE, { recursive: true });
writeFileSync(path.join(SITE, "index.html"), html);
for (const f of ["sw.js", "manifest.webmanifest", "icon.svg", "callback.html"]) copyFileSync(path.join(ROOT, "src", f), path.join(SITE, f));
writeFileSync(path.join(SITE, ".nojekyll"), "");
console.log(`Built ${path.relative(ROOT, SITE)}/index.html (${(html.length / 1024).toFixed(0)} KB, encrypted)`);
