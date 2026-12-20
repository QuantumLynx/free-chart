#!/bin/sh
# Double-click this on a Mac to start Quant Terminal if stopped, or stop it if running.
cd "$(dirname "$0")" || exit 1
if curl -fsS http://127.0.0.1:3777/api/health >/dev/null 2>&1; then
  node scripts/stop.js
else
  node scripts/launch.js
fi
