// npm run connect:youtube — checks your YouTube API key and channel, then saves them.
import { ask, step, bold, green, fail, getJSON, saveSecrets, upsertChannel } from "./cli.mjs";

console.log(bold("\nConnect YouTube") + "\nYouTube only needs a free API key: the numbers it reads (subscribers, views, videos) are public.");
step(1, `Create the key:
   • Go to https://console.cloud.google.com/ and create a project (any name).
   • APIs & Services → Library → search "YouTube Data API v3" → Enable.
   • APIs & Services → Credentials → Create credentials → API key.
   • Click the key → API restrictions → Restrict key → YouTube Data API v3 → Save.`);
const key = await ask("\nPaste the API key:", { hidden: true });
if (!key) fail("No key.");
const handle = await ask("Your channel handle (like @MyChannel) or channel ID (UC…):");
const who = handle.startsWith("UC") ? `id=${encodeURIComponent(handle)}` : `forHandle=${encodeURIComponent(handle.startsWith("@") ? handle : "@" + handle)}`;
let c;
try { c = (await getJSON(`https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&${who}&key=${key}`)).items?.[0]; }
catch (e) { fail("YouTube said: " + e.message); }
if (!c) fail("No channel with that handle.");
console.log(green(`\n✓ Found "${c.snippet.title}" · ${(+c.statistics.subscriberCount).toLocaleString("en-US")} subscribers · ${(+c.statistics.videoCount).toLocaleString("en-US")} videos`));
step(2, "Saving");
upsertChannel({ id: "youtube", platform: "youtube", name: c.snippet.title, youtubeChannelId: c.id });
await saveSecrets({ YOUTUBE_API_KEY: key });
console.log("\nDone. Commit config.json and push.");
