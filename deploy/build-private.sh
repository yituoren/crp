#!/usr/bin/env bash
# Build two independent clients. Only shared pages and the bundle switch overlay the public base.
# Usage: bash deploy/build-private.sh /absolute/path/to/new-release
set -euo pipefail
cd "$(dirname "$0")/.."
release=${1:?Provide an empty absolute release directory}
[[ "$release" = /* && ! -e "$release" ]] || { echo "Choose a new absolute release path" >&2; exit 1; }
public_base=0617fb8b96471fc466bf092c1471d62b41e832b2
source_dir=$(mktemp -d)
source_dir=$(cd "$source_dir" && pwd -P)
trap 'rm -rf "$source_dir"' EXIT
git archive "$public_base" web docs/user-manual.md | tar -x -C "$source_dir"
ln -s "$PWD/node_modules" "$source_dir/node_modules"
cp docs/user-manual.md "$source_dir/docs/user-manual.md"
for file in stores/auth.ts components/AppLayout.vue views/AdminView.vue views/HomeView.vue api.ts router.ts; do
  cp "web/src/$file" "$source_dir/web/src/$file"
done
mkdir -p "$release"
node_modules/.bin/vite build "$source_dir/web" --outDir "$release/public"
node_modules/.bin/vite build web --base /_ui/ --outDir "$release/internal"
node_modules/.bin/tsc -p server/tsconfig.json --outDir "$release/dist"
cp server/package.json "$release/package.json"
git rev-parse HEAD > "$release/revision"
if grep -rEq '分组赛段|groupRankEpisodeId|groupedEpisodes|oddEliminateRank|group_selection' "$release/public"; then
  echo 'Private feature found in public client' >&2
  exit 1
fi
grep -q '/_ui/assets/' "$release/internal/index.html"
node -e "const fs=require('node:fs'); console.log(require('node:crypto').createHash('sha256').update(fs.readFileSync('package-lock.json')).digest('hex'))" > "$release/lock.sha256"
