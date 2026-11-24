#!/usr/bin/env bash
# Spike: fresh Chromium window (app mode, 1280x800) on the spike's own Xvfb display, pointed at the target app.
set -euo pipefail
DISPLAY_NUM="${SPIKE_DISPLAY:-:30}"
URL="${SPIKE_APP_URL:-http://127.0.0.1:18080/}"
PROFILE="${SPIKE_PROFILE:-/root/spike-s0/chrome-profile}"
CH=$(ls -d ~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome | head -1)
pkill -f -- "--user-data-dir=$PROFILE" || true
sleep 1
rm -rf "$PROFILE"
DISPLAY="$DISPLAY_NUM" nohup "$CH" --no-sandbox --user-data-dir="$PROFILE" --no-first-run --no-default-browser-check \
  --test-type --disable-infobars --disable-features=Translate --password-store=basic --disable-gpu --window-position=0,0 --window-size=1280,800 \
  --app="$URL" > /root/spike-s0/chrome.log 2>&1 &
sleep 5
