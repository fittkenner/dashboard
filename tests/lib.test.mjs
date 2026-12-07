// History and encryption: nothing is lost when a network fails, the password changes or a post leaves the latest list
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { encrypt, decrypt, readPublishedState, LockedError, compactHistory, compactPostHistory, archivePosts } from "../scripts/lib.mjs";

const page = box => `<html><script>\nconst BOX = ${JSON.stringify(box)};\n</script></html>`;
const site = async (state, pw) => { const d = mkdtempSync(path.join(tmpdir(), "dash-")); writeFileSync(path.join(d, "index.html"), page(await encrypt(state, pw))); return d; };
const env = (vars, fn) => async () => { const keep = {}; for (const k in vars) { keep[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { await fn(); } finally { for (const k in keep) if (keep[k] == null) delete process.env[k]; else process.env[k] = keep[k]; } };

test("encrypt and decrypt give back the same data", async () => {
  const data = { history: { yt: [{ t: 1, followers: 5 }] }, title: "Ñandú ✓" };
  assert.deepEqual(await decrypt(await encrypt(data, "a-long-password"), "a-long-password"), data);
  await assert.rejects(decrypt(await encrypt(data, "a-long-password"), "another-password"));
});

test("a history that doesn't open stops the update instead of starting over", env({ OLD_DASHBOARD_PASSWORD: null, ALLOW_FRESH_HISTORY: null }, async () => {
  const d = await site({ history: { yt: [{ t: 1 }] } }, "old-password-123");
  await assert.rejects(readPublishedState("new-password-456", d), LockedError);
}));

test("changing the password: the old one opens the history and a new salt is used", env({ OLD_DASHBOARD_PASSWORD: "old-password-123", ALLOW_FRESH_HISTORY: null }, async () => {
  const d = await site({ history: { yt: [{ t: 1 }, { t: 2 }] } }, "old-password-123");
  const r = await readPublishedState("new-password-456", d);
  assert.equal(r.state.history.yt.length, 2);
  assert.equal(r.salt, null);
}));

test("starting over only when it was chosen", env({ OLD_DASHBOARD_PASSWORD: null, ALLOW_FRESH_HISTORY: "yes" }, async () => {
  const d = await site({ history: {} }, "old-password-123");
  assert.equal(await readPublishedState("new-password-456", d), null);
}));

test("the same password keeps the salt (remembered devices stay unlocked)", env({ OLD_DASHBOARD_PASSWORD: null }, async () => {
  const d = await site({ history: { yt: [] } }, "same-password-1");
  const r = await readPublishedState("same-password-1", d);
  assert.ok(r.salt);
}));

test("compactHistory keeps the last 14 days whole and one point per older day", () => {
  const now = Date.UTC(2026, 11, 7), H = 3600e3;
  const pts = [];
  for (let h = 0; h < 30 * 24; h += 6) pts.push({ t: now - h * H, followers: h });
  const out = compactHistory(pts, now);
  assert.ok(out.filter(p => p.t >= now - 14 * 24 * H).length === pts.filter(p => p.t >= now - 14 * 24 * H).length);
  const old = out.filter(p => p.t < now - 14 * 24 * H), days = new Set(old.map(p => new Date(p.t).toISOString().slice(0, 10)));
  assert.equal(old.length, days.size);
  assert.deepEqual(out.map(p => p.t), [...out.map(p => p.t)].sort((a, b) => a - b));
});

test("compactPostHistory drops points older than 30 days", () => {
  const now = Date.UTC(2026, 11, 7);
  const out = compactPostHistory([{ t: now - 40 * 864e5, views: 1 }, { t: now - 3600e3, views: 9 }], now);
  assert.deepEqual(out.map(p => p.views), [9]);
});

test("a post that leaves the latest list goes to the archive with its last numbers, and comes back out if listed again", () => {
  const state = { archive: {} };
  const old = [{ id: "a", title: "A", published: 1, hist: [{ t: 10, views: 50 }] }, { id: "b", title: "B", published: 2, hist: [] }];
  archivePosts(state, "yt", old, [{ id: "b" }], 100);
  assert.deepEqual(state.archive.yt.map(v => [v.id, v.views, v.lastSeen]), [["a", 50, 10]]);
  archivePosts(state, "yt", [{ id: "b" }], [{ id: "a" }, { id: "b" }], 200);
  assert.deepEqual(state.archive.yt, []);
});
