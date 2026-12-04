# Creator Dashboard

A private stats dashboard for your social channels. It is a single static page on **GitHub Pages**
(free), it **updates itself every hour** with GitHub Actions, and all of its data is **encrypted**
inside the page, so only someone with your password can see the numbers, even though the site and the repository are public.

- Total followers across all channels, with change over 24 h / 7 d / 30 d
- One card per channel with its follower history (7D · 30D · 90D · 1Y · All)
- New followers per day
- Goals with an estimated date at the current pace
- Latest YouTube videos: views, views in the last 24 h, likes, comments, and how each compares with your typical video
- Installable on your phone (PWA), works offline, "Remember on this device", exact/compact numbers

## How it works

```
GitHub Actions (hourly)
  scripts/fetch.mjs   reads the previous history out of docs/index.html (decrypts it with your password),
                      adds a fresh snapshot from the APIs, and writes .state.json (never committed)
  scripts/build.mjs   gzip → AES-GCM-256 (key from PBKDF2-SHA256, 600,000 iterations) → docs/index.html
GitHub Pages serves docs/ → your browser decrypts it with your password (Web Crypto)
```

The password is never stored. With "Remember on this device" the browser keeps a **non-extractable**
key in IndexedDB; **Lock** deletes it. The page has a strict Content-Security-Policy (only its own
script and stylesheet can run).

## Setup (about 10 minutes)

1. **Create a repository** on GitHub (public works fine, because the data is encrypted; GitHub Pages
   on a private repository needs a paid plan) and push this folder to it.
2. **Edit `config.json`**: your channels, goals and time zone.
   - YouTube: `"youtubeHandle": "@yourhandle"` (or `"youtubeChannelId": "UC..."`).
   - Instagram (Business/Creator account): `"instagramUserId": "1784..."`.
   - Facebook page: `"facebookPageId": "1234..."`.
   - Anything else (TikTok, X, Twitch…): just list it; you enter its numbers by hand (see below).
3. **Get a YouTube API key**: Google Cloud Console → new project → enable *YouTube Data API v3* →
   Credentials → *Create API key* (restrict it to that API). The hourly updates use about 70 of the 10,000 free daily quota units per channel.
4. **Add the secrets**: repository → Settings → Secrets and variables → Actions → *New repository secret*:
   | Secret | Needed for |
   |---|---|
   | `DASHBOARD_PASSWORD` | always: the page password, **at least 12 characters**; a long passphrase is best |
   | `YOUTUBE_API_KEY` | YouTube channels |
   | `INSTAGRAM_TOKEN` | optional: long-lived Instagram Graph API token |
   | `FACEBOOK_TOKEN` | optional: Facebook page access token |
5. **Turn on Pages**: Settings → Pages → *Deploy from a branch* → `main` / `/docs`.
6. **Run it once**: Actions → *Update dashboard* → *Run workflow*. Your dashboard will be at
   `https://<your-user>.github.io/<repo>/`. After that it runs every hour on its own.

### Numbers by hand (TikTok and others)

Actions → *Update dashboard* → *Run workflow*, and paste into **manual** a JSON object keyed by the channel `id` from `config.json`:

```json
{"tiktok": {"followers": 31250, "views": 8400000}}
```

## Try it locally

```bash
npm run demo                  # builds demo/ with made-up data, password: demo-password
npx serve demo                # or: python3 -m http.server -d demo
```

With real data:

```bash
export DASHBOARD_PASSWORD='your long password' YOUTUBE_API_KEY='...'
npm run update                # fetch + build into docs/
```

## Good to know

- **Changing the password**: update the secret. The next run cannot read the old history, so the history starts over.
  Every device will ask for the new password.
- **Losing the password** means losing the history: keep it in a password manager.
- Each hourly run commits about 60–300 KB, so the repository grows over time. If it ever gets big, squash
  the history (`git checkout --orphan fresh && git add -A && git commit -m reset && git branch -M main && git push -f`):
  only the latest `docs/index.html` matters.
- GitHub may delay scheduled runs at busy times. The dashboard warns you when the data is more than 3 hours old.
