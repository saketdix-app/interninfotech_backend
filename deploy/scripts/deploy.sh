#!/bin/bash
# Pulls the latest code, installs packages, updates the DB schema, builds and (re)starts.
# Run as the app user (ubuntu), not root:
#   bash /opt/interninfotech/backend/deploy/scripts/deploy.sh
set -euo pipefail
[ -r /etc/interninfotech/deploy.env ] && source /etc/interninfotech/deploy.env
APP_DIR="${APP_DIR:-/opt/interninfotech}"
BRANCH="${GIT_BRANCH:-main}"
[ "$(id -u)" != 0 ] || { echo "Run as ubuntu, not root"; exit 1; }
ECO="$APP_DIR/backend/deploy/ecosystem.config.cjs"

if [ "${1:-}" != "--no-pull" ]; then
  git -C "$APP_DIR/backend" pull --ff-only origin "$BRANCH"
  git -C "$APP_DIR/frontend" pull --ff-only origin "$BRANCH"
fi

echo ">>> backend"
cd "$APP_DIR/backend"
npm ci --no-audit --no-fund
npx prisma generate
# No migrations folder in this repo: db push applies schema.prisma to MySQL. It refuses
# changes that would lose data unless you add --accept-data-loss yourself.
npx prisma db push --skip-generate
APP_DIR="$APP_DIR" pm2 startOrReload "$ECO" --only backend --update-env

# Wait for the API so the frontend build can read the course list.
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:4000/api/health >/dev/null && break; sleep 1; done

echo ">>> frontend"
cd "$APP_DIR/frontend"
npm ci --no-audit --no-fund
# Cap the build heap so a 2 GB server swaps instead of being killed.
NODE_OPTIONS="--max-old-space-size=1536" npm run build
APP_DIR="$APP_DIR" pm2 startOrReload "$ECO" --only frontend --update-env
pm2 save
echo ">>> deployed: $(git -C "$APP_DIR/backend" rev-parse --short HEAD) / $(git -C "$APP_DIR/frontend" rev-parse --short HEAD)"
