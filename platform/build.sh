#!/usr/bin/env bash
# Builds a game into <out>/site and, if it has one, its server into
# <out>/server/index.js. This runs the game's own code, so the job it runs in
# holds no secrets.
#   PLAN='{...}' platform/build.sh <game checkout> <out>
set -euo pipefail
platform=$(cd "$(dirname "$0")/.." && pwd)
game=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)

get() { node -e 'const v = process.argv[1].split(".").reduce((o, k) => o?.[k], JSON.parse(process.env.PLAN).game); process.stdout.write(v == null ? "" : String(v))' "$1"; }
step() { echo "::group::$1"; (cd "$game" && env -u PLAN bash -eo pipefail -c "$1" </dev/null) || { echo "::endgroup::"; echo "::error::$1 failed"; exit 1; }; echo "::endgroup::"; }

install=$(get build.install)
command=$(get build.command)
output=$(get build.output)
main=$(get server.main)

[ -z "$install" ] || step "$install"
while IFS= read -r -d '' check; do step "$check"; done \
  < <(node -e 'for (const c of JSON.parse(process.env.PLAN).game.build.checks) process.stdout.write(c + "\0")')
[ -z "$command" ] || step "$command"

[ -d "$game/$output" ] || { echo "::error::build.output is $output, but the build made no such folder"; exit 1; }
rsync -a --safe-links --exclude .git --exclude .github --exclude node_modules --exclude .wrangler --exclude '.env*' --exclude '.dev.vars*' "$game/$output/" "$out/site/"
[ -f "$out/site/index.html" ] || { echo "::error::There is no index.html in $output"; exit 1; }
count=$(find "$out/site" -type f | wc -l)
big=$(find "$out/site" -type f -size +25M -printf '%P\n' | head -3)
[ "$count" -le 20000 ] || { echo "::error::$count files is over Cloudflare's limit of 20000"; exit 1; }
[ -z "$big" ] || { echo "::error::Over Cloudflare's 25 MB limit for one file: $big"; exit 1; }

if [ -n "$main" ]; then
  [ -f "$game/$main" ] || { echo "::error::server.main is $main, which isn't in the repository"; exit 1; }
  (cd "$game" && "$platform/node_modules/.bin/esbuild" "./$main" --bundle --format=esm --target=es2024 \
    --conditions=workerd,worker,browser --external:'cloudflare:*' --external:'node:*' \
    --loader:.wasm=copy --outfile="$out/server/index.js")
fi
echo "Built $count files, $(du -sh "$out/site" | cut -f1)"
