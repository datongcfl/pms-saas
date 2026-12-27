#!/usr/bin/env bash
# One trusted committed candidate, a private throw-away PostgreSQL cluster, no remote target.
set -Eeuo pipefail
umask 077
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
if [[ $# != 1 || ! $1 =~ ^[0-9a-f]{40}$ ]]; then echo 'Usage: bash ops/staging/run.sh FULL_COMMIT_SHA' >&2; exit 2; fi
sha=$(git rev-parse --verify "$1^{commit}"); [[ $sha == "$1" ]]
tree=$(git rev-parse "$sha^{tree}")
node -e 'if(process.versions.node.split(".")[0]!=="24")process.exit(1)'
initdb --version | grep -Eq ' 17\.' || { echo 'PostgreSQL 17 binaries must be on PATH' >&2; exit 2; }
# Never inherit a connection, credential, network bind option or production application setting.
unset DATABASE_URL PGHOST PGSERVICE PGPASSFILE PGOPTIONS PGPORT PGUSER PGDATABASE PGPASSWORD
dir=$(mktemp -d "${TMPDIR:-/tmp}/pms-s06-preview.XXXXXXXX")
api_pid=''
cleanup(){
  trap - EXIT INT TERM HUP
  if [[ -n $api_pid ]]; then kill -TERM "$api_pid" 2>/dev/null || true; wait "$api_pid" 2>/dev/null || true; fi
  if [[ -s $dir/pg/postmaster.pid ]]; then
    pg_ctl -w -D "$dir/pg" -m fast stop >/dev/null || { echo "Shutdown failed; private lab retained: $dir" >&2; return 1; }
  fi
  rm -rf -- "$dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
mkdir "$dir/src"
git archive --format=tar -o "$dir/source.tar" "$sha"
tar -xf "$dir/source.tar" -C "$dir/src"
if [[ ! -e "$dir/src/ops/staging/lab.mjs" ]]; then echo 'Chosen version has no S06 staging harness; use a retained S06-or-newer candidate.' >&2; exit 2; fi
if [[ ${PMS_PREVIEW_REUSE_DEPS:-0} == 1 ]]; then
  [[ -d "$PWD/node_modules" ]] && cmp -s package-lock.json "$dir/src/package-lock.json" || { echo 'Trusted checkout dependencies and matching lockfile required' >&2; exit 2; }
  ln -s "$(cd node_modules && pwd -P)" "$dir/src/node_modules"
else
  (cd "$dir/src" && npm ci --no-audit --no-fund)
fi
(cd "$dir/src" && npm run build)
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex")+"\n")' > "$dir/bootstrap-password"
initdb --no-locale --encoding=UTF8 -A scram-sha-256 -U preview_bootstrap --pwfile="$dir/bootstrap-password" -D "$dir/pg" >/dev/null
# TCP loopback only; local Unix sockets and unauthenticated access are disabled.
dbport=$(node --input-type=module -e "import net from 'node:net';const s=net.createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()});")
pg_ctl -w -D "$dir/pg" -l "$dir/postgres.log" -o "-h 127.0.0.1 -p $dbport -c unix_socket_directories=''" start >/dev/null
# Start even when stdin is redirected; keep credentials out of stdout/CI.
(cd "$dir/src" && exec node ops/staging/lab.mjs "$dir" "$dbport" "$sha" "$tree") &
api_pid=$!
wait "$api_pid"
