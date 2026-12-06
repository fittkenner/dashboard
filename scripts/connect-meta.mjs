// npm run connect:meta — connects your Facebook page and Instagram account with one page token that doesn't expire.
import { ask, yes, step, bold, green, red, fail, getJSON, saveSecrets, upsertChannel } from "./cli.mjs";

const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_API_VERSION || "v24.0"}`;
console.log(bold("\nConnect Facebook + Instagram") + `
Instagram has to be a ${bold("Business or Creator")} account linked to a ${bold("Facebook Page")}
(Instagram app → Settings → Account type and tools; then link it to your page in Meta Business Suite).`);

step(1, `Create a Meta app (only you will use it, no review needed):
   • https://developers.facebook.com/apps → Create app → use case "Other" → type "Business".
   • App settings → Basic: copy the App ID and App secret.`);
const appId = await ask("\nApp ID:");
const appSecret = await ask("App secret:", { hidden: true });
if (!appId || !appSecret) fail("Both are needed.");

step(2, `Get a short-lived token:
   • Open https://developers.facebook.com/tools/explorer/
   • "Meta App": pick your app. "User or Page": User Token.
   • Add these permissions: pages_show_list, pages_read_engagement, pages_read_user_content, pages_manage_engagement,
     instagram_basic, instagram_manage_comments, instagram_manage_insights, business_management
   • Click "Generate Access Token", log in, choose your page and Instagram account, then copy the token.`);
const shortToken = await ask("\nPaste the token:", { hidden: true });
if (!shortToken) fail("No token.");

let longUser, pages;
try {
  longUser = (await getJSON(`${GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${encodeURIComponent(appSecret)}&fb_exchange_token=${encodeURIComponent(shortToken)}`)).access_token;
  // Page tokens made from a long-lived user token don't expire
  pages = (await getJSON(`${GRAPH}/me/accounts?fields=id,name,access_token,followers_count,instagram_business_account{id,username,followers_count}&limit=100&access_token=${longUser}`)).data;
} catch (e) { fail("Meta said: " + e.message); }
if (!pages?.length) fail("No pages found. Make sure you chose your page when generating the token (and added business_management).");

let page = pages[0];
if (pages.length > 1) {
  console.log("\nYour pages:"); pages.forEach((p, i) => console.log(`  ${i + 1}. ${p.name}${p.instagram_business_account ? "  (Instagram @" + p.instagram_business_account.username + ")" : ""}`));
  page = pages[(+await ask("Which one?", { fallback: "1" })) - 1] || fail("Not on the list.");
}
const ig = page.instagram_business_account;
console.log(green(`\n✓ Facebook page "${page.name}" · ${(page.followers_count ?? 0).toLocaleString("en-US")} followers`));
console.log(ig ? green(`✓ Instagram @${ig.username} · ${(ig.followers_count ?? 0).toLocaleString("en-US")} followers`) : red("✗ No Instagram Business/Creator account is linked to this page (Facebook will still work)."));

try {
  const d = (await getJSON(`${GRAPH}/debug_token?input_token=${page.access_token}&access_token=${appId}|${encodeURIComponent(appSecret)}`)).data;
  console.log(d.expires_at === 0 ? green("✓ The token never expires") : `The token expires ${new Date(d.expires_at * 1000).toDateString()}`);
} catch {}

step(3, "Saving");
if (await yes("Add Facebook to config.json?")) upsertChannel({ id: "facebook", platform: "facebook", name: page.name, facebookPageId: page.id });
if (ig && await yes("Add Instagram to config.json?")) upsertChannel({ id: "instagram", platform: "instagram", name: "@" + ig.username, instagramUserId: ig.id });
await saveSecrets({ META_PAGE_TOKEN: page.access_token });
console.log(`\nDone. Commit config.json and push.
The token stops working if you change your Facebook password or remove the app: then just run this again.`);
