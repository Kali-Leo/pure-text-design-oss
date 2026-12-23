#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
for file in dev/*.mjs dev/ui/*.mjs; do
  node --check "$file"
done
node dev/text-check.mjs
if command -v google-chrome >/dev/null && curl -fsS -m 2 -o /dev/null http://127.0.0.1:47833/ping 2>/dev/null; then
  node dev/load-check.mjs
else
  echo "Skipping browser check. Start the server and install Google Chrome and curl to enable it."
fi
echo "Checks passed."
