// Checks the freshly built page before it is published. If anything is wrong the update stops before "Publish",
// so the last good version stays online. Run by the "Update dashboard" workflow after the build; `npm run verify` locally.
//   · the page opens with the password and the numbers inside make sense (finite, not negative, every channel there)
//   · the history didn't shrink compared with the version online now (a sign of a wrong password or a bad merge)
//   · the security policy matches the exact script and style in the page (otherwise the browser would block them)
//   · the files the page needs are next to it
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ROOT, SITE, decrypt, sha256 } from "./lib.mjs";

const boxOf = html => { const m = html?.match(/const BOX = (\{.*?\});\n/); return m ? JSON.parse(m[1]) : null; };
const points = st => Object.values(st?.history || {}).reduce((a, h) => a + (h?.length || 0), 0);
const NEEDED = ["sw.js", "manifest.webmanifest", "icon.svg", "apple-touch-icon.png", "icon-192.png", "status.json"];

export async function verifySite({ html, password, oldPassword, prevHtml, channelIds = [], now = Date.now(), files = [], fresh = false }) {
  const problems = [];
  if (!html) return ["the page wasn't built"];
  const box = boxOf(html);
  if (!box) return ["the page has no encrypted data in it"];
  let st;
  try { st = await decrypt(box, password); } catch { return ["the page doesn't open with DASHBOARD_PASSWORD"]; }

  // Security policy: the hashes must be those of the script and style actually in the page
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1], style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  if (html.includes("__CSP__") || html.includes("__BOX__")) problems.push("a placeholder was left in the page");
  if (!script || !html.includes(sha256(script))) problems.push("the security policy doesn't match the page's script (the browser would block it)");
  if (!style || !html.includes(sha256(style))) problems.push("the security policy doesn't match the page's style");

  // Fresh, complete, sensible numbers
  if (!Number.isFinite(st.generatedAt) || Math.abs(now - st.generatedAt) > 3 * 3600e3) problems.push(`the data is not from this update (generatedAt ${st.generatedAt})`);
  for (const id of channelIds) if (!st.channels?.some(c => c.id === id)) problems.push(`channel "${id}" is missing`);
  for (const [id, h] of Object.entries(st.history || {})) {
    if (!Array.isArray(h)) { problems.push(`the history of "${id}" is broken`); continue; }
    for (const p of h) for (const k of ["followers", "views", "posts", "likes"]) {
      if (p[k] == null) continue;
      if (!Number.isFinite(p[k]) || p[k] < 0) { problems.push(`"${id}" has an impossible ${k} (${p[k]})`); break; }
    }
    for (let i = 1; i < h.length; i++) if (h[i].t < h[i - 1].t) { problems.push(`the history of "${id}" is out of order`); break; }
  }
  for (const [id, list] of Object.entries(st.videos || {})) if (list?.some(v => v.views != null && (!Number.isFinite(v.views) || v.views < 0)))
    problems.push(`a post on "${id}" has impossible views`);

  // Compared with the version online now: the history may grow or be compacted, never collapse
  const prevBox = boxOf(prevHtml);
  if (prevBox && !fresh) {
    let prev = null;
    for (const pw of [password, oldPassword].filter(Boolean)) { try { prev = await decrypt(prevBox, pw); break; } catch {} }
    if (prev) {
      const before = points(prev), after = points(st);
      if (before >= 20 && after < before * 0.5) problems.push(`the history shrank from ${before} to ${after} points`);
      for (const id of Object.keys(prev.history || {})) if ((prev.history[id]?.length || 0) >= 10 && channelIds.includes(id) && !(st.history?.[id]?.length))
        problems.push(`the history of "${id}" disappeared`);
    }
  }
  for (const f of NEEDED) if (!files.includes(f)) problems.push(`${f} is missing next to the page`);
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.env.OUT_DIR ? path.resolve(process.env.OUT_DIR) : SITE;
  const file = path.join(dir, "index.html");
  let prevHtml = null;
  try { prevHtml = execFileSync("git", ["show", "HEAD:" + path.relative(ROOT, file)], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 }); } catch {}
  const config = JSON.parse(readFileSync(path.join(ROOT, "config.json"), "utf8"));
  const problems = await verifySite({
    html: existsSync(file) ? readFileSync(file, "utf8") : null, password: process.env.DASHBOARD_PASSWORD, oldPassword: process.env.OLD_DASHBOARD_PASSWORD,
    prevHtml, fresh: /^(1|yes|true)$/i.test(process.env.ALLOW_FRESH_HISTORY || ""), channelIds: process.env.OUT_DIR ? [] : (config.channels || []).map(c => c.id), files: NEEDED.filter(f => existsSync(path.join(dir, f)))
  });
  if (problems.length) {
    for (const p of problems) console.error((process.env.GITHUB_ACTIONS ? "::error::" : "✗ ") + "Check before publishing: " + p);
    console.error("Nothing was published: the last good version stays online.");
    process.exit(1);
  }
  console.log("✓ The page opens, its numbers make sense and nothing was lost: ready to publish.");
}
