// npm run connect:tiktok — signs in to TikTok once and gives you a refresh token for the hourly updates.
import { randomBytes } from "node:crypto";
import { ask, yes, step, bold, green, red, fail, getJSON, saveSecrets, upsertChannel } from "./cli.mjs";

const TT = "https://open.tiktokapis.com/v2";
const SCOPES = ["user.info.basic", "user.info.profile", "user.info.stats", "video.list"];
console.log(bold("\nConnect TikTok") + "\nTikTok needs a small developer app; in Sandbox mode it works for your own account without a review.");

step(1, `Create the app:
   • https://developers.tiktok.com/ → log in → Manage apps → Connect an app.
   • Turn on ${bold("Sandbox")} mode, and in Sandbox settings add your TikTok account as a target user.
   • Add products: ${bold("Login Kit")} and ${bold("Display API")}. Scopes: ${SCOPES.join(", ")}.
   • Login Kit → Web → Redirect URI: your dashboard address + callback.html,
     for example https://YOUR-USER.github.io/YOUR-REPO/callback.html  (push the project first so the page exists).
   • Copy the Client key and Client secret.`);
const clientKey = await ask("\nClient key:");
const clientSecret = await ask("Client secret:", { hidden: true });
const redirect = await ask("Redirect URI (exactly as you entered it):");
if (!clientKey || !clientSecret || !/^https:\/\//.test(redirect)) fail("The three values are needed (the redirect URI must start with https://).");

const state = randomBytes(12).toString("hex");
const url = `https://www.tiktok.com/v2/auth/authorize/?${new URLSearchParams({ client_key: clientKey, scope: SCOPES.join(","), response_type: "code", redirect_uri: redirect, state })}`;
step(2, `Open this link, log in with your TikTok account and allow access:\n\n   ${url}\n
   You'll land on your callback page. Copy the ${bold("whole address")} from the browser's address bar.`);
const back = await ask("\nPaste the address:");
let params;
try { params = new URL(back).searchParams; } catch { fail("That isn't an address."); }
if (params.get("error")) fail("TikTok said: " + (params.get("error_description") || params.get("error")));
if (params.get("state") !== state) fail("This address belongs to a different login attempt: run the script again.");

let tok;
try {
  tok = await getJSON(`${TT}/oauth/token/`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: clientKey, client_secret: clientSecret, code: params.get("code"), grant_type: "authorization_code", redirect_uri: redirect })
  });
} catch (e) { fail("TikTok said: " + e.message); }
if (!tok.refresh_token) fail("TikTok didn't return a token: " + JSON.stringify(tok));
const granted = (tok.scope || "").split(","), missing = SCOPES.filter(s => !granted.includes(s));
if (missing.length) console.log(red(`! Not granted: ${missing.join(", ")}. Add them to the app and run this again, or some numbers will be missing.`));

let user = {};
try { user = (await getJSON(`${TT}/user/info/?fields=display_name,username,follower_count,video_count`, { headers: { authorization: "Bearer " + tok.access_token } })).data.user; }
catch (e) { console.log(red("! Could not read your profile yet: " + e.message)); }
console.log(green(`\n✓ Connected ${user.display_name || "your account"}${user.follower_count != null ? " · " + user.follower_count.toLocaleString("en-US") + " followers" : ""}`));
if (tok.refresh_expires_in) console.log(`  The login lasts until ${new Date(Date.now() + tok.refresh_expires_in * 1000).toDateString()}; the dashboard warns you a month before.`);

step(3, "Saving");
if (await yes("Add TikTok to config.json?")) upsertChannel({ id: "tiktok", platform: "tiktok", name: user.display_name || (user.username ? "@" + user.username : "TikTok") });
await saveSecrets({ TIKTOK_CLIENT_KEY: clientKey, TIKTOK_CLIENT_SECRET: clientSecret, TIKTOK_REFRESH_TOKEN: tok.refresh_token });
console.log("\nDone. Commit config.json and push.");
