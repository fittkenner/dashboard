#!/bin/bash
# Helper for your Mac: Alfred's video brain (Claude Code with your Claude subscription writes the scripts, shot plans
# and publishing kits) + 3D Pro renders on your Mac's GPU (Metal). Everything you order from the app on your phone.
# Run once:   bash scripts/mac/install.sh        Remove:   bash scripts/mac/uninstall.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
HOME_DIR="$HOME/Library/Application Support/RatSocietyHelper"
PLIST="$HOME/Library/LaunchAgents/com.ratsociety.helper.plist"

echo "🧠🧊 Rat Society helper (Claude + Blender)"
if ! command -v brew >/dev/null; then
  echo "Installing Homebrew (it asks for your Mac password)…"
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  eval "$(/opt/homebrew/bin/brew shellenv)"
fi
command -v node >/dev/null || brew install node
command -v ffmpeg >/dev/null || brew install ffmpeg
[ -d /Applications/Blender.app ] || brew install --cask blender
command -v gh >/dev/null || brew install gh
export PATH="$HOME/.local/bin:$PATH"
if ! command -v claude >/dev/null; then
  echo "Installing Claude Code…"
  curl -fsSL https://claude.ai/install.sh | bash
fi

# Claude Code must be signed in with your Claude account (subscription), not an API key
unset ANTHROPIC_API_KEY
if ! claude -p "Reply with the word ok" --output-format json </dev/null 2>/dev/null | grep -q '"is_error":false'; then
  echo ""
  echo "👉 Sign Claude Code in to your Claude account: it opens now. Choose your Claude subscription account,"
  echo "   finish the sign-in in the browser, then type /exit to come back here."
  read -r -p "Press Enter to open Claude Code… " _
  claude || true
  claude -p "Reply with the word ok" --output-format json </dev/null 2>/dev/null | grep -q '"is_error":false' \
    || { echo "❌ Claude Code still isn't signed in. Run this script again after signing in."; exit 1; }
fi
echo "✅ Claude Code is signed in."

# Alfred's brain (CLAUDE.md + the channel skills) so Claude writes in the channel's style
if [ ! -d "$HOME/alfreds-brain" ]; then
  gh auth status >/dev/null 2>&1 || { echo "👉 Sign in to GitHub (to download your private alfreds-brain repo):"; gh auth login --web --git-protocol https; }
  gh auth setup-git >/dev/null 2>&1 || true
  gh repo clone fittkenner/alfreds-brain "$HOME/alfreds-brain" -- --recurse-submodules || echo "⚠️  Couldn't download alfreds-brain: Claude still works, just without the channel skills."
fi

mkdir -p "$HOME_DIR"; chmod 700 "$HOME_DIR"
if [ ! -f "$HOME_DIR/token" ]; then
  read -r -s -p "Your dashboard password (stays on this Mac, only a token is saved): " PW; echo
  DASHBOARD_PASSWORD="$PW" node --input-type=module -e "import { studioToken } from '$REPO/scripts/lib.mjs'; process.stdout.write(studioToken(process.env.DASHBOARD_PASSWORD))" > "$HOME_DIR/token"
  chmod 600 "$HOME_DIR/token"; unset PW
fi

# The helper starts in the background, without your Terminal setup (nvm, .zshrc…): remember exactly where node is
NODE_BIN="$(command -v node)"
NODE_DIR="$(dirname "$NODE_BIN")"
echo "Using node: $NODE_BIN ($("$NODE_BIN" -v))"

cat > "$HOME_DIR/run.sh" <<RUN
#!/bin/bash
export PATH="$NODE_DIR:\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\$PATH"
unset ANTHROPIC_API_KEY   # Claude Code uses your subscription, never an API key
export STUDIO_TOKEN="\$(cat "$HOME_DIR/token")"
cd "$REPO" && git pull -q --rebase 2>/dev/null || true
[ -d "\$HOME/alfreds-brain" ] && git -C "\$HOME/alfreds-brain" pull -q --rebase 2>/dev/null || true
# caffeinate: the Mac doesn't sleep while the helper runs (the screen still turns off)
exec caffeinate -is "$NODE_BIN" scripts/render.mjs --gpu
RUN
chmod 700 "$HOME_DIR/run.sh"

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.ratsociety.helper</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$HOME_DIR/run.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME_DIR/helper.log</string>
  <key>StandardErrorPath</key><string>$HOME_DIR/helper.log</string>
</dict></plist>
PL
launchctl unload "$PLIST" 2>/dev/null || true
: > "$HOME_DIR/helper.log"
launchctl load "$PLIST"
sleep 5
if grep -q "Helper on" "$HOME_DIR/helper.log" 2>/dev/null; then echo "🟢 The helper is running: the app shows MAC ONLINE within a minute."
else echo "⚠️  The helper didn't start yet. Last lines of its log:"; tail -5 "$HOME_DIR/helper.log" 2>/dev/null; fi
echo "✅ Done. The helper starts by itself every time you log in."
echo "   Log: $HOME_DIR/helper.log"
tail -3 "$HOME_DIR/helper.log" 2>/dev/null || true
