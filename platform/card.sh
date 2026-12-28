#!/usr/bin/env bash
# The hub card for a finished deploy: platform/card.sh <screenshot> <file to write "true" to if the hub changed>
set -euo pipefail
: > "$2.out"
GITHUB_OUTPUT="$2.out" node platform/record.mjs "$1"
image=$(grep -A1 '^image<<' "$2.out" | tail -1)
grep -A1 '^hub<<' "$2.out" | tail -1 > "$2"
if [ "$(cat "$2")" = true ]; then npm run -s art -- --only "$image"; fi
