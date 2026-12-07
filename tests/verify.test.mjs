// The check before publishing: a page that's wrong never goes online
import { test } from "node:test";
import assert from "node:assert/strict";
import { encrypt, sha256 } from "../scripts/lib.mjs";
import { verifySite } from "../scripts/verify.mjs";

const NOW = Date.UTC(2026, 11, 7, 12);
const FILES = ["sw.js", "manifest.webmanifest", "icon.svg", "apple-touch-icon.png", "icon-192.png", "status.json"];
async function page(state, pw = "the-password-1") {
  const box = await encrypt(state, pw), script = `\nconst BOX = ${JSON.stringify(box)};\n`, style = "body{}";
  return `<meta http-equiv="Content-Security-Policy" content="script-src '${sha256(script)}'; style-src '${sha256(style)}'"><style>${style}</style><script>${script}</script>`;
}
const good = (n = 30) => ({ generatedAt: NOW, channels: [{ id: "yt" }, { id: "ig" }],
  history: { yt: Array.from({ length: n }, (_, i) => ({ t: NOW - (n - i) * 6e5, followers: 100 + i, views: 1000 + i })), ig: [{ t: NOW, followers: 5 }] }, videos: { yt: [{ id: "v", views: 7 }] } });
const check = async (html, extra = {}) => verifySite({ html, password: "the-password-1", channelIds: ["yt", "ig"], now: NOW, files: FILES, ...extra });

test("a good page passes", async () => assert.deepEqual(await check(await page(good())), []));
test("a page that doesn't open with the password fails", async () => assert.match((await check(await page(good(), "other-password-2")))[0], /doesn't open/));
test("impossible numbers fail", async () => {
  const st = good(); st.history.yt[3].followers = -4; st.videos.yt[0].views = -3;
  const p = await check(await page(st));
  assert.ok(p.some(x => /impossible followers/.test(x)) && p.some(x => /impossible views/.test(x)));
});
test("an old update or a missing channel fails", async () => {
  const st = good(); st.generatedAt = NOW - 5 * 3600e3; st.channels.pop();
  const p = await check(await page(st));
  assert.ok(p.some(x => /not from this update/.test(x)) && p.some(x => /"ig" is missing/.test(x)));
});
test("a history that collapses compared with the page online fails", async () => {
  const p = await check(await page(good(5)), { prevHtml: await page(good(60)) });
  assert.ok(p.some(x => /shrank from/.test(x)));
});
test("after a password change the old page is read with the old password", async () => {
  const p = await check(await page(good(5)), { prevHtml: await page(good(60), "old-password-9"), oldPassword: "old-password-9" });
  assert.ok(p.some(x => /shrank from/.test(x)));
});
test("a script that doesn't match the security policy fails", async () => {
  const html = (await page(good())).replace("</script>", "alert(1)</script>");
  assert.ok((await check(html)).some(x => /security policy/.test(x)));
});
test("missing files next to the page fail", async () => assert.ok((await check(await page(good()), { files: ["sw.js"] })).some(x => /icon.svg is missing/.test(x))));
test("starting over on purpose isn't stopped by the shrink check", async () => assert.deepEqual(await check(await page(good(5)), { prevHtml: await page(good(60)), fresh: true }), []));
