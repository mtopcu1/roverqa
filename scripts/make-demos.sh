#!/usr/bin/env bash
# Records and encodes the README demo stills and clips into docs/images/ from a running Rover QA stack.
# One command: ROVERQA_ADMIN_PASSWORD=... DEMO_ISSUE_URL=... bash scripts/make-demos.sh [scene...]
# Scenes (default: all): live stills launch agent personas queue repro usage settings themes finding issue.
# See docs/images/README.md. DEMO_FIXTURES=1 is a dry run on the dashboard's sample-data build (OUT=/tmp/... keeps
# docs/images untouched).
# Needs: node + `pnpm install` (Playwright's Chromium), ffmpeg, gifsicle; pngquant optional; gh for the issue scenes.
set -euo pipefail
cd "$(dirname "$0")/.."

export WORK="${WORK:-/tmp/roverqa-demos}"
OUT="${OUT:-docs/images}"
GIF_WIDTH="${GIF_WIDTH:-960}"
mkdir -p "$WORK" "$OUT"
scenes=("$@")
[ ${#scenes[@]} -gt 0 ] || scenes=(live stills launch agent personas queue repro usage settings themes finding issue)

[ -n "${ENCODE_ONLY:-}" ] || node scripts/demos/record.mjs "${scenes[@]}"

# frames.txt (ffconcat with durations) → MP4 (H.264, 30 fps, 0.3 s fade at both ends) + GIF (12 fps, ≤ 2 MB).
# SPEED: time-lapse factor (the map grows over minutes).
encode() {
  local dir="$WORK/$1" name="$2" speed="${3:-1}"
  [ -f "$dir/frames.txt" ] || return 0
  local dur
  dur=$(awk '/^duration/{s+=$2} END{printf "%.3f", s}' "$dir/frames.txt")
  dur=$(awk -v d="$dur" -v s="$speed" 'BEGIN{printf "%.3f", d/s}')
  local fade
  fade="fade=t=in:st=0:d=0.3,fade=t=out:st=$(awk -v d="$dur" 'BEGIN{printf "%.3f", d-0.3}'):d=0.3"
  local base="setpts=PTS/$speed,fps=30,scale=1600:900:flags=lanczos,format=yuv420p"
  ffmpeg -loglevel error -y -f concat -safe 0 -i "$dir/frames.txt" -vf "$base,$fade" \
    -c:v libx264 -preset slow -crf 24 -tune animation -movflags +faststart -an "$OUT/$name.mp4"
  ffmpeg -loglevel error -y -f concat -safe 0 -i "$dir/frames.txt" -filter_complex \
    "setpts=PTS/$speed,fps=12,scale=$GIF_WIDTH:-2:flags=lanczos,$fade,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" \
    "$WORK/$name.gif"
  gifsicle -O3 --lossy=40 "$WORK/$name.gif" -o "$OUT/$name.gif"
  echo "$name: ${dur}s, mp4 $(du -h "$OUT/$name.mp4" | cut -f1), gif $(du -h "$OUT/$name.gif" | cut -f1)"
}

# The live feed: keep frames LIVE_FROM..LIVE_TO (pick the stretch where the agent hits a bug; default: the last 20),
# 0.8 s each, the last one 2.5 s. That last frame is also the live-feed.png still.
trim_live() {
  local dir="$WORK/live-feed"
  [ -f "$dir/frames.txt" ] || return 0
  local n last from to
  n=$(ls "$dir"/[0-9]*.png | wc -l)
  last=$((n - 1))
  from=${LIVE_FROM:-$((last > 19 ? last - 19 : 0))}
  to=${LIVE_TO:-$last}
  mkdir -p "$WORK/live-feed-cut"
  {
    echo "ffconcat version 1.0"
    for i in $(seq "$from" "$to"); do
      echo "file $dir/$(printf %05d "$i").png"
      if [ "$i" = "$to" ]; then echo "duration 2.5"; else echo "duration 0.8"; fi
    done
    echo "file $dir/$(printf %05d "$to").png"
  } > "$WORK/live-feed-cut/frames.txt"
  cp "$dir/$(printf %05d "$to").png" "$WORK/stills/live-feed.png"
}

for s in "${scenes[@]}"; do
  case "$s" in
    live)
      trim_live
      encode live-feed-cut demo-live-feed
      encode map-grows demo-map-grows "${MAP_SPEED:-1}" ;;
    launch | agent | personas | queue | repro | usage | settings | themes) encode "$s" "demo-$s" ;;
    finding) encode finding-to-issue demo-finding-to-issue ;;
  esac
done

# Stills: 1600×900, palette-quantised when pngquant is installed.
for f in "$WORK"/stills/*.png; do
  [ -f "$f" ] || continue
  if command -v pngquant >/dev/null; then
    pngquant --force --quality 70-95 --speed 1 --output "$OUT/$(basename "$f")" "$f"
  else
    cp "$f" "$OUT/"
  fi
  echo "$(basename "$f"): $(du -h "$OUT/$(basename "$f")" | cut -f1)"
done
