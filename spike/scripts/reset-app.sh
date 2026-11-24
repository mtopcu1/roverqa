#!/usr/bin/env bash
# Fresh app instance (new container = fresh demo data dir) + fresh browser window on :30.
set -euo pipefail
docker rm -f roverqa-s0-target >/dev/null 2>&1 || true
docker run -d --name roverqa-s0-target -p 127.0.0.1:18080:8080 roverqa-spike/target:s0 >/dev/null
for i in $(seq 1 60); do curl -sf -o /dev/null http://127.0.0.1:18080/ && break; sleep 1; done
"$(dirname "$0")/start-browser.sh"
