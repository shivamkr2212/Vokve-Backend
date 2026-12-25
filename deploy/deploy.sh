#!/usr/bin/env bash
#
# Deploys one commit of the API and its worker, and puts the last one back
# if the new one does not come up healthy (RULES Q6).
#
#   deploy/deploy.sh <commit>
#
# Run on the server by .github/workflows/deploy.yml, after the tests have
# passed. Safe to run by hand; a commit already live is simply rebuilt.
#
# A rollback puts code back, never data. That is safe because a change to
# the database only ever adds (RULES D6, X2).
# -E: a failure inside `build` must reach the rollback, not just end the script.
set -Eeuo pipefail

TARGET="${1:?usage: deploy/deploy.sh <commit>}"
API="${API_NAME:-vokve-api-3003}"
WORKER="${WORKER_NAME:-vokve-worker}"
TRIES="${HEALTH_TRIES:-20}"

cd "${VOKVE_DIR:-$(dirname "$0")/..}"
PREVIOUS="$(git rev-parse HEAD)"

say() { echo "[deploy] $*"; }

# Where the API answers, found by asking the version now running. The process
# is named after port 3003, but `.env` may say another, and a health check at
# the wrong address would roll back every good deploy.
find_health() {
  local in_env port
  in_env="$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?PORT[[:space:]]*=[^0-9]*([0-9]+).*/\2/p' .env 2>/dev/null | tail -n 1 || true)"
  for port in ${API_PORT:-} 3003 $in_env; do
    if curl --fail --silent --max-time 5 --output /dev/null "http://127.0.0.1:$port/v1/health"; then
      echo "http://127.0.0.1:$port/v1/health"
      return 0
    fi
  done
  echo "http://127.0.0.1:${API_PORT:-3003}/v1/health"
}
HEALTH="${HEALTH_URL:-$(find_health)}"
say "health check: $HEALTH"

build() {
  git reset --hard "$1"
  REDISMS_DISABLE_POSTINSTALL=1 npm ci
  # Beside the running build, not over it: a build that fails half way must
  # leave what is being served whole.
  rm -rf dist.next
  NODE_OPTIONS="--max-old-space-size=2048" npx tsc -p tsconfig.json --outDir dist.next
  test -s dist.next/index.js
  rm -rf dist.last
  if [ -d dist ]; then mv dist dist.last; fi
  mv dist.next dist
}

restart() {
  pm2 reload "$API" --update-env
  pm2 reload "$WORKER" --update-env || pm2 start dist/worker.js --name "$WORKER" --kill-timeout 60000 --update-env
}

# Three good answers in a row: a process that starts, answers once and
# crashes on its first real request is not healthy.
healthy() {
  local good=0
  for _ in $(seq 1 "$TRIES"); do
    if curl --fail --silent --show-error --max-time 5 --output /dev/null "$HEALTH"; then
      good=$((good + 1))
      if [ "$good" -ge 3 ]; then return 0; fi
    else
      good=0
    fi
    sleep 2
  done
  return 1
}

roll_back() {
  trap - ERR
  say "putting back $PREVIOUS"
  build "$PREVIOUS"
  restart
  if healthy; then
    say "rolled back: $PREVIOUS is live again, $TARGET is not"
  else
    say "THE ROLLBACK IS NOT HEALTHY EITHER — look at it now: pm2 logs $API"
  fi
  exit 1
}

# The database or Redis being down fails the health check whatever the code
# is, and rolling back would not help. Said before anything is touched.
if ! healthy; then
  say "warning: the running version is not healthy before this deploy ($HEALTH)"
fi

# In a function, so bash has read all of it before `git reset` can change
# this file under it.
main() {
  trap 'say "failed at line $LINENO"; roll_back' ERR
  say "deploying $TARGET over $PREVIOUS"
  build "$TARGET"
  restart
  if ! healthy; then
    say "$TARGET did not come up healthy"
    roll_back
  fi
  say "$TARGET is live"
  exit 0
}
main
