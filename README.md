# Creator Dashboard

A private stats dashboard for your social channels. It is a single static page on **GitHub Pages**
(free), it **updates itself every 20 minutes** with GitHub Actions, and all of its data is **encrypted**
inside the page, so only someone with your password can see the numbers, even though the site and the repository are public.

- Total followers across all channels, with change over 24 h / 7 d / 30 d
- One card per channel with its follower history (7D · 30D · 90D · 1Y · All)
- New followers per day
- Goals with an estimated date at the current pace
- Latest posts from YouTube, TikTok and Instagram: views, views in the last 24 h, likes, comments, and how each compares with your typical video
- Installable on your phone (PWA), works offline, "Remember on this device", exact/compact numbers

## How it works

```
GitHub Actions (every 20 minutes)
  npm test            the tests run first: a change that breaks something is never published
  scripts/fetch.mjs   reads the previous history out of docs/index.html (decrypts it with your password),
                      adds a fresh snapshot from the APIs, and writes .state.json (never committed)
  scripts/build.mjs   gzip → AES-GCM-256 (key from PBKDF2-SHA256, 600,000 iterations) → docs/index.html
  scripts/verify.mjs  checks the new page before it's published (see below); if anything is wrong, nothing is published
GitHub Pages serves docs/ → your browser decrypts it with your password (Web Crypto)
```

The password is never stored. With "Remember on this device" the browser keeps a **non-extractable**
key in IndexedDB; **Lock** deletes it. The page has a strict Content-Security-Policy (only its own
script and stylesheet can run).

## Setup

You need [Node.js 20+](https://nodejs.org) on your computer (only for the one-time connection steps)
and, optionally, the [GitHub CLI](https://cli.github.com) (`gh auth login`), so the scripts can save the secrets for you.

### 1. Put it on GitHub

1. Create a repository (public is fine, because everything is encrypted; GitHub Pages on a private repository needs a paid plan) and push this folder.
2. Settings → Secrets and variables → Actions → **New repository secret** → `DASHBOARD_PASSWORD`:
   your page password, **at least 10 characters (12+ recommended)** (a long passphrase is best; keep it in a password manager).
3. Settings → Pages → *Deploy from a branch* → `main` / `/docs`.
4. Actions → *Update dashboard* → **Run workflow** once. Your dashboard is now at `https://YOUR-USER.github.io/YOUR-REPO/`.

### 2. Connect your accounts

Run each one from this folder. They explain every step, check that the connection really works,
update `config.json` and save the secrets. Then commit `config.json` and push.

| Account | Command | What you need | Lasts |
|---|---|---|---|
| YouTube | `npm run connect:youtube` | a free API key from Google Cloud (YouTube Data API v3) | forever |
| Facebook + Instagram | `npm run connect:meta` | a Meta developer app (no review needed for your own accounts); Instagram must be a **Business or Creator** account linked to your **Facebook Page** | forever* |
| TikTok | `npm run connect:tiktok` | a TikTok developer app in **Sandbox** mode with your account as a target user, with Login Kit + Display API | about a year; the dashboard warns you a month before |

\* A Meta page token stops working if you change your Facebook password or remove the app: run `connect:meta` again.

| Secret | Set by |
|---|---|
| `DASHBOARD_PASSWORD` | you |
| `YOUTUBE_API_KEY` | `connect:youtube` |
| `META_PAGE_TOKEN` | `connect:meta` (one token for both the page and Instagram) |
| `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `TIKTOK_REFRESH_TOKEN` | `connect:tiktok` |

What each platform gives:

| | Followers | Total views / likes | Latest posts |
|---|---|---|---|
| YouTube | subscribers | channel views | last 50 videos: views, likes, comments; with YouTube Analytics also exact numbers for 90 days and the last 12 months (the year's 50 most-watched videos) |
| TikTok | followers | total likes | last 20 videos: views, likes, comments |
| Instagram | followers | — | last 20 posts: likes, comments, and views once the token has `instagram_business_manage_insights` (Instagram Login) or `instagram_manage_insights` (Facebook Page) |
| Facebook | page followers | — | Reels: plays, likes, comments (the token needs `pages_read_engagement` and `read_insights`; without them only followers count) |

TikTok's access token only lasts a day, so every run trades the refresh token for a new one; TikTok may hand
back a new refresh token, which is kept in `vault.enc.json` (encrypted with your password, committed by the workflow,
and never part of the page your browser loads).

### Numbers by hand

For any channel, Actions → *Update dashboard* → *Run workflow*, and paste into **manual** a JSON object keyed by the channel `id` from `config.json`:

```json
{"tiktok": {"followers": 31250}}
```

## Studio (AI ideas & scripts)

The **Studio** tab is an AI assistant: chat about your channels, generate video ideas, have it write full scripts,
revise them with notes, edit and approve them, and check titles. It runs on a free Cloudflare account
(a Worker with Workers AI's free daily allowance and a Durable Object for storage) and deploys itself:

1. Sign up at https://dash.cloudflare.com (free). Open **Workers & Pages** once and pick your `workers.dev` subdomain.
2. Copy your **Account ID** (Workers & Pages overview, right side) → GitHub secret `CLOUDFLARE_ACCOUNT_ID`.
3. My Profile → API Tokens → **Create Token** → template **Edit Cloudflare Workers** → create → GitHub secret `CLOUDFLARE_API_TOKEN`.
4. The next update deploys `worker/` and connects it to the page. Its access token is derived from your dashboard password.

The free AI allowance is about a few dozen scripts or chats a day and resets at 00:00 UTC. Models are tried in the
order of `AI_MODELS` in `worker/wrangler.toml`.

## Video Hub

The **Video Hub** makes animated Shorts (👾 Pixel or 🧊 3D) at **1440×2560** from a script. Claude Code on your Mac writes the scripts and
plans the shots; Mark (ElevenLabs) or your own recording is the voice.

- **👾 Pixel** is made with [pixelfx](https://github.com/patch-gg/pixelfx) (MIT, in `vendor/pixelfx`): Claude writes a small program that
  draws every frame on a 360×640 canvas with pixelfx and its 244 effects (fire, explosions, water, sparks, pickups...). `scripts/pixel/run.mjs`
  runs it in a sandbox (Node's permission model: it can't write files or start programs, and it gets no secrets), and ffmpeg blows it up 4×
  without smoothing, so every pixel stays a sharp square. Before handing it in, the Mac runs the program once; if it crashes, Claude gets the error and fixes it.
- **👾 Pixel without the Mac**: with the `CLAUDE_CODE_OAUTH_TOKEN` secret, GitHub Actions (`render.yml`) runs Claude Code itself for
  Pixel videos (script, pixelfx program, thumbnails, kit), tests the program, draws it and uploads the mp4, all in one run. Your Mac can be off.
  Set it up once:
  1. On your computer, in Terminal: `claude setup-token` (sign in with your Claude subscription; it prints a long token).
  2. GitHub → this repo → Settings → Secrets and variables → Actions → New repository secret: `CLAUDE_CODE_OAUTH_TOKEN`, paste the token.
  3. Optional, so a render starts the minute you order instead of on GitHub's schedule (which GitHub often runs late): make a
     [fine-grained token](https://github.com/settings/personal-access-tokens/new) for this repo only, with **Actions: Read and write**,
     and save it as the secret `RENDER_DISPATCH_TOKEN`. The next *Update dashboard* run hands it to Studio.
  If your Mac helper is on too, whichever is free first takes the Pixel work. 3D plans and Gemini's reviews stay on the Mac.
- **🧊 3D** is a Blender scene Claude plans from simple shapes, rendered on your Mac's GPU.
- **Skills always up to date**: the *Sync pixelfx* workflow brings pixelfx's changes into `vendor/pixelfx` every 6 hours (only if the tests pass),
  and the Mac helper pulls `~/alfreds-brain` every 10 minutes, where estudio-definitivo and pixelfx are synced from GitHub too.

**Two lanes**

| | Renders | When |
|---|---|---|
| Your Mac (`node scripts/render.mjs --gpu`) | 3D first, then Pixel | while the helper runs: the Mac awake, plugged in, online. Without it, Claude's planning and every 3D video wait |
| The cloud (the *Make AI videos* workflow on GitHub) | Pixel only (needs no Blender) | backup when the Mac is off; GitHub may start it hours late |

Which Claude (like Atomic Studio): **Opus 5.5** (high effort) for scripts, Pixel shot plans and kits; **Fable 5.2** only for the very
hard part, a 3D scene and fixing a video with your notes. If Fable needs usage credits or isn't on your plan, the Mac does it with
Opus 5.5 at once and skips Fable for the next 6 hours. While Claude thinks, the Mac still shows as on (it checks in every minute).

Each order shows its state: *Waiting for your Mac*, *Claude planning*, *Ready to render*, *Voice*, the lane and its %, or *Error*.

- **Voice takes are reused**: the same sentence with the same voice is never paid to ElevenLabs twice (kept in the Studio and on the Mac).
- **Old voices are kept too**: while idle, the Mac cuts the Mark voice of older videos into their sentences (at the scene
  starts, or at the pauses that best fit each sentence's length). Each piece is heard by Whisper on Cloudflare and kept
  only if it says that sentence, so redoing those lines costs no credits. For a video whose voice isn't in its MP4
  (made before takes, or with music), its card → **More** → **🎙 Upload this video's voice (MP3)**.
- **🎙 Use my recording** (WAV/MP3): the video is made with it instead of ElevenLabs; rendering works with no ElevenLabs key at all.
- **Review script** (step 2, like Atomic Studio): numbered sentences you tap to change, delete or leave a note for Claude;
  Alfred rates the hook and the first sentence (with a better one to use), the channel rules are checked (hook over 4 s,
  greeting or question first, no "But" before 8 s, length, hedging, asking to subscribe, sentences over 20 words, a
  repeated hook, "you" under 4 a minute); **Fix script with my notes** makes the next version on your Mac, and
  **Back to version N** brings the old one back.
- **In the Video Hub** (like Atomic Studio): the script you're reviewing is a card in *In progress* with **Review script**
  and **💡 N suggestions** (Alfred's and the channel rules'); a video you film says what's next (**Review script**, **Pick thumbnail**…).
  **Ideas for the next one** keeps up to 3 ideas from your bank (yours first) with **Make this video** and ×; ones already made don't show.
- **📝 Review draft** (full screen, like Atomic Studio): frame steps, ½× and ¼× speed, loop a scene, the safe zones of
  TikTok, Reels and Shorts, a frame strip with your notes pinned on it, the scenes and the sentence you hear. **+ Note**
  says what it's for (Animation, Pixel art, Effect, On-screen text, Script, Audio), can mark an area of the frame (Pixel
  notes reach Claude in the program's 360×640 pixels) and keeps a small photo; approve the first 3 seconds, turn the
  quality check into notes, reopen done notes and **Send to Claude** (Script notes ask first: they redo those voice lines).
  Videos made before the frame strip existed get theirs from the Mac helper while it's idle.
- **👁 Gemini watches it** (in Review draft): Gemini on your Mac watches the picture and listens to the voice of the
  draft, then suggests up to 12 notes at the exact second (with the part each one is about), a verdict and a line about the
  first 3 seconds. They're only suggestions: **Keep** turns one into your note (marked Gemini), **Dismiss** drops it, and
  only your notes go to Claude. It uses Gemini CLI with your Google account (your Gemini plan, no API key): the helper
  sends it a light copy (540 px, 15 fps, under 12 MB) and finds the CLI on its own once it's installed:
  `npm i -g @google/gemini-cli`, then type `gemini` once in Terminal and sign in with Google.
- **Long Pixel videos are written in parts** (8 scenes or more): one Claude designs what every scene shares (palette,
  the object and its parts as draw functions, layout and a plan line per scene), then 2-4 Claudes write the scenes at the
  same time from that design. Same model and effort, so the same look, in about a third of the time. Each part is test-run
  on the Mac and only a part that breaks goes back to its writer; if anything is off it's written in one go as before.
  A fix with notes changes one program, so it stays whole. While Claude works, the card shows what it's doing live
  (thinking, reading the skills, lines written, how many writers).
- **3D frames are kept**: every frame your Mac draws is saved under a fingerprint of what the camera sees (each visible
  part, the camera, lights, colors, size and quality). When a video is made again (a fix with notes, a retry), every frame
  that looks the same is copied instead of drawn, so only the scenes that changed take GPU time. Kept in
  `~/.cache/rat-society/frame-cache` for 21 days, up to 8 GB (`FRAME_CACHE_GB` to change it).
- **Resume**: if the Mac sleeps or restarts mid-render, it takes its order back and goes on from the frames it kept (`~/.cache/rat-society/frames`, cleaned after 3 days).
- **Watch** streams from a link that expires after 6 hours, so it starts at once and jumps to any second.
- **📦 Package**: one ZIP with the MP4, the approved cover (1080×1920 and 1280×720), `captions.srt`, `texts.txt` (title,
  description, captions and hashtags per network, plus what's approved or still open) and `calendar.ics` (the next best time on each network).
- **🔮 Predict**: save your guess of the views after 7 days *before* posting. Once the post is up (found by its title), the guess is
  compared with the real views, and the hub tells you whether you usually guess high or low.

## Like Atomic Studio's Ultron: replies, TikTok official, Claude in depth, tests

- **Reply to comments from the app** (Studio → Inbox): write your reply (or tap ✨ Suggest reply), then **Post on YouTube /
  Facebook / Instagram / TikTok**. Nothing is ever posted on its own: only when you tap Post, at most 80 a day, and a comment
  is answered from here only once (it's marked answered on all your devices). Each network needs permission to reply:
  - **YouTube**: open `connect-youtube.html` and sign in again: the sign-in now also asks to manage comments
    (`youtube.force-ssl`). Save the address you land on as `YOUTUBE_AUTH_CODE`, as before.
  - **Facebook / Instagram**: add `pages_manage_engagement` (Facebook) and `instagram_manage_comments` (Instagram) to your
    Meta app, then `npm run connect:meta`.
  - **TikTok**: through TikTok's official connector (next point).
  The logins reach the Studio as Cloudflare secrets on the next update (never inside the page).
- **TikTok, official, no developer app** (Studio → Inbox → **Connect TikTok**): the Studio connects to TikTok's own
  connector for assistants (TikTok Social MCP, TikTok for Business). Sign in to TikTok once and allow access: no developer
  app, no Sandbox, no review. The daily pass renews itself and access lasts a year. Then the 20-minute update reads your
  TikTok numbers, posts (with average watch time and full-watch rate) and comments through it (read-only tools only), and
  replies go through it when you tap Post. The developer app (`TIKTOK_CLIENT_KEY`…) still works as a backup.
- **🎓 Ask Claude** (Studio → Ask AI): a question answered in depth by Claude with all your numbers, the evidence, what
  the numbers can't tell and what to do next. Claude runs with your subscription on your Mac, or in the cloud (GitHub
  Actions) when the `CLAUDE_CODE_OAUTH_TOKEN` secret is set, so the Mac can be off. Usually a few minutes; your phone gets
  an alert when it's ready. 12 a day.
- **What to repeat** (Studio → Plan): log what you **tried** in a post (measured at 24 hours against the median at 24 hours
  of your other posts on that network: a fair comparison, whatever their age) or what you **changed** in a live post
  (title, thumbnail…; measured by its views per hour in the 24 h before against the 24 h after). Alfred and Claude see
  these results when they answer.

## Connect every network, publish from the Video Hub, automatic replies

Open **Settings → Connections** and select YouTube, Facebook or Instagram. Sign in on the provider's website and return to Settings. The scheduled update uses that authorization for the channel's statistics and comments. YouTube trends and search also work with this authorization. Existing API-key installations can continue using their key. Facebook connects a Page you manage. Instagram supports a separate professional account login or an account linked to the selected Facebook Page.

Each provider requires a registered app to identify this deployment. The owner sets this up once. Store credentials as **Secrets** in the Studio Cloudflare Worker under **Settings → Variables and Secrets**. Existing GitHub Actions secrets for Google and Facebook are also supported. Register the exact HTTPS callback shown in Settings.

| Provider | App registration | Worker secret names | Callback path |
| --- | --- | --- | --- |
| YouTube | Web application OAuth client, with YouTube Data API v3 and YouTube Analytics API enabled. Configure the consent screen and allowed users. | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `/connect/google/back` |
| Facebook | Facebook Login for a Page you manage. With Facebook Login for Business, select a configuration with the required Page permissions and linked Instagram permissions if used. | `META_APP_ID`, `META_APP_SECRET`, and `META_LOGIN_CONFIG_ID` for a Business Login configuration | `/connect/meta/back` |
| Instagram | Set up **Instagram → API setup with Instagram login**. Use the Instagram product's own app ID and secret. Add the professional account and grant access for basic data, insights, comments and publishing as needed. | `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET` | `/connect/instagram/back` |

The public connection status reports provider setup availability. Account names are available only after dashboard unlock. The scheduled collector authenticates separately to retrieve access tokens.
- **Publish from here** (Video Hub → Publish): YouTube Short (resumable upload in 8 MB pieces), Instagram Reel and Facebook Reel (they fetch a signed 6-hour link), only when you tap Publish now. The Studio follows each one with Durable Object alarms and pushes the links to your phone. Uploads from an unverified Google app stay private until you make them public in YouTube Studio. TikTok: Share to TikTok opens the phone's share sheet with the video and copies the caption. At most 12 publishes a day.
- **Automatic replies** (Studio → Comments): off until you turn a network on. After each update Alfred answers praise, and questions only when the post has the answer; never criticism, insults, spam, guesses, your own comments or ones older than 2 days. Each comment is looked at once; at most 20 a day by default (you choose, up to 60), and every one is listed under “What he answered”.

## Checks before publishing

`npm test` runs the tests (`tests/*.test.mjs`); `npm run verify` checks a built page. The workflow runs both and stops before
*Publish* if anything fails, so the last good version stays online. The check makes sure that:

- the page opens with `DASHBOARD_PASSWORD`, the data is from this run, every channel is there and no number is impossible;
- the history didn't collapse compared with the version online now (a sign of a wrong password or a bad merge);
- the security policy matches the page's script and style, and `sw.js`, `manifest.webmanifest`, `icon.svg` and `status.json` are next to it.

## Optional connections

| What | Secrets | Without it |
|---|---|---|
| Studio (Alfred, Video Hub) | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | no Studio tab |
| Mark's voice | `ELEVENLABS_API_KEY` | use your own recording (🎙), or make "Video only" orders |
| YouTube Analytics | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `YOUTUBE_AUTH_CODE` (sign in once at `connect-youtube.html`) | public numbers only |
| TikTok | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, then `TIKTOK_AUTH_CODE` (sign in once at `connect-tiktok.html`) | TikTok numbers by hand |
| Instagram without a Facebook page | `IG_ACCESS_TOKEN` | Instagram through the page token |

## Try it locally

```bash
npm run demo                  # builds demo/ with made-up data, password: demo-password
npx serve demo                # or: python3 -m http.server -d demo
```

With real data:

```bash
export DASHBOARD_PASSWORD='your long password' YOUTUBE_API_KEY='...'   # plus META_PAGE_TOKEN, TIKTOK_* if you use them
npm run update                # fetch + build into docs/
```

## Good to know

- **Changing the password**: first save the current one as the secret `OLD_DASHBOARD_PASSWORD`, then put the new one in
  `DASHBOARD_PASSWORD`. The next run opens the history and the vault with the old password and saves them with the new one,
  so nothing is lost; you can delete `OLD_DASHBOARD_PASSWORD` afterwards. Every device will ask for the new password.
- **Losing the password** means losing the history: keep it in a password manager. If it's lost anyway, the update stops
  (so nothing is overwritten by mistake) until you run *Update dashboard* by hand with **Start a fresh history** ticked.
- Each run commits about 60–300 KB, so the repository grows over time. If it ever gets big, squash
  the history (`git checkout --orphan fresh && git add -A && git commit -m reset && git branch -M main && git push -f`):
  only the latest `docs/index.html` matters.
- GitHub may delay scheduled runs at busy times. The dashboard warns you when the data is more than 3 hours old.
