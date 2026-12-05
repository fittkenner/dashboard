#!/bin/bash
# Stops and removes the 3D helper (Blender, node and ffmpeg stay installed).
PLIST="$HOME/Library/LaunchAgents/com.ratsociety.helper.plist"
launchctl unload "$PLIST" 2>/dev/null; rm -f "$PLIST"
rm -rf "$HOME/Library/Application Support/RatSocietyHelper"
echo "3D helper removed."
