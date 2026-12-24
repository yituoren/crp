#!/usr/bin/env bash
# Private rollout only. Do not push to the public remotes or upload a mini-program build.
# Build a clean commit with build-private.sh. Send the archive via SSH, then run
# bash deploy/activate-private.sh <full SHA> on the server with that archive on stdin.
# Provision /opt/crp-private/grouped.env separately (root, 0600).
set -euo pipefail
umask 077
base=/opt/crp-private
rev=${1:?Missing revision}
[[ "$rev" =~ ^[0-9a-f]{40}$ && $EUID = 0 ]]
dir="$base/$rev"
conf=/etc/systemd/system/crp.service.d/private-ui.conf
live=/opt/crp/data/crp.db
[[ -f "$live" && -s "$base/grouped.env" && ! -e "$dir" ]]
[[ $(stat -c '%a:%U' "$base/grouped.env") == 600:root ]]
grep -q '^GROUPED_EPISODE_CODE=.' "$base/grouped.env"
exec 9>"$base/activation.lock"
flock -n 9
scratch=$(mktemp -d "$base/check.XXXXXXXX")
switched=0
cleanup() {
  if (( switched )); then
    echo 'Restoring previous service configuration' >&2
    if [[ -e "$scratch/previous" ]]; then cp -p "$scratch/previous" "$conf"; else rm -f "$conf"; fi
    systemctl daemon-reload
    systemctl restart crp
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
install -d -m 750 -g crp "$dir"
cd "$dir"
tar --no-same-owner -xzf -
[[ $(cat revision) == "$rev" && -f dist/index.js && -s public/index.html && -s internal/index.html ]]
# Reuse the installed native dependencies only if they match this build.
[[ $(sha256sum /opt/crp/package-lock.json | cut -d' ' -f1) == "$(cat lock.sha256)" ]]
cp -a --reflink=auto /opt/crp/node_modules node_modules
chown -R root:crp "$dir"
chmod -R u=rwX,g=rX,o= "$dir"
runuser -u crp -- node --input-type=module -e "import 'hono'; import '@hono/node-server'; import 'bcryptjs'; import 'socket.io'"
backup="$base/pre-$rev.db"
sqlite3 -cmd '.timeout 10000' "$live" ".backup '$backup'"
[[ $(sqlite3 -readonly "$backup" 'PRAGMA quick_check') == ok ]]
cp "$backup" "$scratch/crp.db"
DATA_DIR="$scratch" node --input-type=module -e "import './dist/db.js'"
[[ $(sqlite3 -readonly "$scratch/crp.db" 'PRAGMA quick_check') == ok ]]
[[ $(sqlite3 -readonly "$scratch/crp.db" 'SELECT COUNT(*) FROM episode_groups') =~ ^[0-9]+$ ]]
echo "Backup and schema rehearsal passed: $backup"
if [[ -f "$conf" ]]; then cp -p "$conf" "$scratch/previous"; fi
cat > "$scratch/next" <<CONFIG
[Service]
WorkingDirectory=$dir
EnvironmentFile=$base/grouped.env
Environment=PRIVATE_UI_DIR=$dir/internal
CONFIG
switched=1
install -m 644 "$scratch/next" "$conf"
systemctl daemon-reload
systemctl restart crp
http=http://127.0.0.1:3000
for attempt in {1..25}; do
  if curl -fs --max-time 2 "$http/api/health" | grep -q '"ok":true'; then break; fi
  sleep 0.4
done
systemctl is-active --quiet crp
[[ $(readlink "/proc/$(systemctl show -p MainPID --value crp)/cwd") == "$dir" ]]
curl -fsS --max-time 5 "$http/api/health" | grep -q '"ok":true'
curl -fsS --max-time 5 "$http/" | cmp - public/index.html
asset=$(basename internal/assets/EpisodesView-*.js)
[[ $(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$http/_ui/assets/$asset") == 404 ]]
[[ $(sqlite3 -readonly -cmd '.timeout 10000' "$live" 'PRAGMA quick_check') == ok ]]
switched=0
echo "Active private release $rev"
