// Shared helpers: encryption (same scheme the page uses to decrypt), reading the
// previous encrypted state back out of docs/index.html, and history bookkeeping.
import { webcrypto as crypto, createHash, createHmac } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SITE = path.join(ROOT, "docs");
export const STATE_FILE = path.join(ROOT, ".state.json");
export const ITERATIONS = 600_000;

const b64 = buf => Buffer.from(buf).toString("base64");
const unb64 = s => new Uint8Array(Buffer.from(s, "base64"));

export const readJSON = (file, fallback) => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback;
export const loadConfig = () => readJSON(path.join(ROOT, "config.json"));

export function requirePassword() {
  const pw = process.env.DASHBOARD_PASSWORD;
  if (!pw || pw.length < 10) {
    const msg = pw ? `DASHBOARD_PASSWORD is too short (${pw.length} characters): use at least 10 (12+ is better).` : "DASHBOARD_PASSWORD is not set: add it in Settings → Secrets and variables → Actions.";
    console.error(process.env.GITHUB_ACTIONS ? "::error::" + msg : msg);
    process.exit(1);
  }
  if (pw.length < 12) console.warn((process.env.GITHUB_ACTIONS ? "::warning::" : "") + "DASHBOARD_PASSWORD is short: a longer one (12+ characters, or a few random words) is much harder to guess.");
  return pw;
}

async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// salt is kept between builds so a device that chose "Remember me" keeps working;
// the IV is new every build (AES-GCM must never reuse an IV with the same key).
export async function encrypt(data, password, saltB64) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, ITERATIONS);
  const packed = gzipSync(Buffer.from(JSON.stringify(data)), { level: 9 });
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, packed);
  return { v: 1, it: ITERATIONS, salt: b64(salt), iv: b64(iv), data: b64(sealed) };
}

export async function decrypt(box, password) {
  const key = await deriveKey(password, unb64(box.salt), box.it);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv) }, key, unb64(box.data));
  return JSON.parse(gunzipSync(Buffer.from(plain)).toString("utf8"));
}

// The previous build's box, straight from the published page
export function readPublishedBox(dir = SITE) {
  const file = path.join(dir, "index.html");
  if (!existsSync(file)) return null;
  const m = readFileSync(file, "utf8").match(/const BOX = (\{.*?\});\n/);
  return m ? JSON.parse(m[1]) : null;
}

// A history that exists but doesn't open is never thrown away by accident: the update stops instead (the last good
// page stays up). Changing the password: save the old one as the OLD_DASHBOARD_PASSWORD secret for one update and the
// history is read with it and sealed with the new one. Starting over on purpose: run the update with "fresh history".
export class LockedError extends Error {}
const fresh = () => /^(1|yes|true)$/i.test(process.env.ALLOW_FRESH_HISTORY || "");
async function openWithEither(box, password, what) {
  try { return { data: await decrypt(box, password), rotated: false }; } catch {}
  const old = process.env.OLD_DASHBOARD_PASSWORD;
  if (old && old !== password) {
    try { const data = await decrypt(box, old); console.log(`${what}: opened with the old password, sealing it with the new one.`); return { data, rotated: true }; } catch {}
  }
  if (fresh()) { console.warn(`${what}: doesn't open with this password; starting over because "fresh history" was chosen.`); return null; }
  throw new LockedError(`${what} doesn't open with DASHBOARD_PASSWORD. Nothing was published, so the last good version stays up. ` +
    `If you changed the password, add the old one as the OLD_DASHBOARD_PASSWORD secret and run the update again; to start over on purpose, run it with "fresh history".`);
}
// The previous state (history included), or null when there is none
export async function readPublishedState(password, dir = SITE) {
  const box = readPublishedBox(dir);
  if (!box) return null;
  const r = await openWithEither(box, password, "The published history");
  return r && { state: r.data, salt: r.rotated ? null : box.salt };
}

export const sha256 = s => "sha256-" + createHash("sha256").update(s, "utf8").digest("base64");

// Keep every snapshot for the last 14 days, then one per day (the last of each day)
// A post's own history: every snapshot for 2 days, then one per 2 hours to 14 days, then one per day to 30 days.
// Enough for "views per hour" and peak hours, small enough to keep the page light.
export function compactPostHistory(points, now = Date.now()) {
  const keep = new Map();
  for (const p of [...points].sort((a, b) => a.t - b.t)) {
    const age = now - p.t;
    if (age > 30 * 864e5) continue;
    const k = age <= 2 * 864e5 ? "a" + p.t : age <= 14 * 864e5 ? "h" + Math.floor(p.t / 72e5) : "d" + new Date(p.t).toISOString().slice(0, 10);
    keep.set(k, p);
  }
  return [...keep.values()];
}
export function compactHistory(points, now = Date.now()) {
  const recent = now - 14 * 864e5, byDay = new Map(), out = [];
  for (const p of [...points].sort((a, b) => a.t - b.t)) {
    if (p.t >= recent) out.push(p);
    else byDay.set(new Date(p.t).toISOString().slice(0, 10), p);
  }
  return [...byDay.values(), ...out];
}

// Tokens that change by themselves (TikTok refresh token) are kept here, encrypted with the same password.
// The file is committed by the workflow; it is never part of the page, so the browser never sees a token.
export const VAULT_FILE = path.join(ROOT, "vault.enc.json");
export async function readVault(password) {
  if (!existsSync(VAULT_FILE)) return {};
  const r = await openWithEither(JSON.parse(readFileSync(VAULT_FILE, "utf8")), password, "The saved logins (vault.enc.json)");
  return r ? r.data : {};
}
export async function writeVault(vault, password) {
  if (!Object.keys(vault).length) return;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(VAULT_FILE, JSON.stringify(await encrypt(vault, password)) + "\n");
}

// The Studio backend's access token: derived from the dashboard password, so it never has to be stored
export const collectorToken = password => createHmac("sha256", password).update("social-collector-v1").digest("base64url");
export const studioToken = password => createHmac("sha256", password).update("studio-token-v1").digest("base64url");
export const readStudio = () => readJSON(path.join(ROOT, "studio.json"), null);

// The archive by ID: a post that drops out of a network's "latest posts" keeps its last known numbers here,
// so it still counts as an example (titles, what worked) after the network stops listing it.
export function archivePosts(state, chId, oldPosts, newPosts, now = Date.now()) {
  const fresh = new Set(newPosts.map(v => v.id)), arc = new Map((state.archive[chId] || []).map(v => [v.id, v]));
  for (const id of fresh) arc.delete(id);
  for (const v of oldPosts) if (!fresh.has(v.id)) {
    const last = (v.hist || []).at(-1) || {};
    arc.set(v.id, { id: v.id, title: v.title, url: v.url, thumb: v.thumb, published: v.published, duration: v.duration,
      views: last.views ?? v.views, likes: last.likes ?? v.likes, comments: last.comments ?? v.comments, lastSeen: last.t || now });
  }
  state.archive[chId] = [...arc.values()].sort((a, b) => (b.published || 0) - (a.published || 0)).slice(0, 400);
}

// ───────── Facebook Reels ─────────
// Plays of one reel from its video_insights (Meta has renamed the metric over time: the first one found wins)
export function reelPlays(data) {
  for (const name of ["fb_reels_total_plays", "blue_reels_play_count", "post_video_views"]) {
    const m = (data || []).find(x => x.name === name), v = m?.values?.[0]?.value ?? m?.total_value?.value;
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}
// The page's reels (/{page}/video_reels) as dashboard posts
export function fbReelPosts(reels, plays = {}) {
  return (reels || []).map(r => {
    const link = String(r.permalink_url || "");
    return {
      id: String(r.id), title: String(r.description || "").split("\n")[0].trim().slice(0, 140) || "Reel", published: Date.parse(r.created_time) || null,
      thumb: r.picture || "", url: link ? (link.startsWith("http") ? link : "https://www.facebook.com" + (link.startsWith("/") ? "" : "/") + link) : `https://www.facebook.com/reel/${r.id}`,
      views: plays[r.id] ?? null, likes: r.likes?.summary?.total_count ?? null, comments: r.comments?.summary?.total_count ?? null,
      duration: Number.isFinite(+r.length) && r.length != null ? Math.round(+r.length) : null
    };
  });
}
