#!/usr/bin/env bash
# Builds getrover.me into one directory: the files in site/ plus the clips, stills and brand files from the rest of the
# repo, so the repo keeps a single copy of each. The Pages workflow (.github/workflows/site.yml) runs this.
# Usage (bash, repo root): bash site/build.sh [OUT_DIR]   (default: dist/site)
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/dist/site}"

rm -rf "$out"
mkdir -p "$out/media" "$out/brand" "$out/fonts"

# The page itself. build.sh, check.mjs and README.md are tooling, not part of the site.
for f in index.html 404.html styles.css noscript.css main.js manifest.webmanifest robots.txt sitemap.xml CNAME; do
  cp "$root/site/$f" "$out/$f"
done
cp "$root/site/fonts/"*.woff2 "$root/site/fonts/OFL.txt" "$out/fonts/"

# Clips (MP4 + GIF fallback) and their stills, used as posters.
for clip in live-feed launch map-grows queue repro; do
  cp "$root/docs/images/demo-$clip.mp4" "$root/docs/images/demo-$clip.gif" "$out/media/"
done
for still in live-feed launch map queue finding-repro; do
  cp "$root/docs/images/$still.png" "$out/media/"
done

# Logo, favicon, app icons and the social preview.
for f in rover-lockup-on-dark.svg rover-favicon.svg rover-app-icon.svg social-preview.png; do
  cp "$root/docs/assets/brand/$f" "$out/brand/"
done
for f in favicon-32.png apple-touch-icon.png icon-192.png icon-512.png; do
  cp "$root/packages/dashboard/public/$f" "$out/brand/"
done

echo "built $out"
