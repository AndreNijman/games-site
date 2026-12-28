#!/usr/bin/env bash
# Runs a command that changes files on top of the newest main, and pushes the
# result. Starts over if someone else pushed first.
#   platform/commit.sh "<message>" <command...>
set -euo pipefail
message=$1; shift
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
for attempt in 1 2 3 4 5 6; do
  git fetch -q origin main
  git reset -q --hard origin/main
  "$@"
  git add platform/deployed src/data public
  if git diff --cached --quiet; then exit 0; fi
  git commit -q -m "$message"
  if git push -q origin HEAD:main; then exit 0; fi
  sleep $((attempt * 3))
done
echo "::error::Could not push to main"
exit 1
