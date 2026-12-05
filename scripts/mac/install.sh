#!/bin/bash
# 3D Pro helper for your Mac: renders the 3D videos you order from the app, on your Mac's GPU (Metal).
# Run once:   bash scripts/mac/install.sh        Remove:   bash scripts/mac/uninstall.sh
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
HOME_DIR="$HOME/Library/Application Support/RatSocietyHelper"
PLIST="$HOME/Library/LaunchAgents/com.ratsociety.helper.plist"

echo "🧊 Rat Society 3D helper"
if ! command -v brew >/dev/null; then
  echo "Installing Homebrew (it asks for your Mac password)…"
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  eval "$(/opt/homebrew/bin/brew shellenv)"
fi
command -v node >/dev/null || brew install node
command -v ffmpeg >/dev/null || brew install ffmpeg
[ -d /Applications/Blender.app ] || brew install --cask blender

mkdir -p "$HOME_DIR"; chmod 700 "$HOME_DIR"
if [ ! -f "$HOME_DIR/token" ]; then
  read -r -s -p "Your dashboard password (stays on this Mac, only a token is saved): " PW; echo
  DASHBOARD_PASSWORD="$PW" node --input-type=module -e "import { studioToken } from '$REPO/scripts/lib.mjs'; process.stdout.write(studioToken(process.env.DASHBOARD_PASSWORD))" > "$HOME_DIR/token"
  chmod 600 "$HOME_DIR/token"; unset PW
fi

cat > "$HOME_DIR/run.sh" <<RUN
#!/bin/bash
export PATH="/opt/homebrew/bin:/usr/local/bin:\$PATH"
export STUDIO_TOKEN="\$(cat "$HOME_DIR/token")"
cd "$REPO" && git pull -q --rebase 2>/dev/null || true
# caffeinate: the Mac doesn't sleep while the helper runs (the screen still turns off)
exec caffeinate -is node scripts/render.mjs --gpu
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
launchctl load "$PLIST"
sleep 3
echo "✅ Done. The helper starts by itself every time you log in."
echo "   Log: $HOME_DIR/helper.log"
tail -3 "$HOME_DIR/helper.log" 2>/dev/null || true
