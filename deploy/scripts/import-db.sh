#!/bin/bash
# Loads a mysqldump from your Mac into the server's database, then restarts the API.
#   sudo bash /opt/interninfotech/backend/deploy/scripts/import-db.sh /tmp/interninfotech.sql.gz
# This REPLACES the tables in the server's 'interninfotech' database with the dump's.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
source /etc/interninfotech/deploy.env
DUMP="${1:?path to .sql or .sql.gz}"
STAMP=$(date +%Y%m%d-%H%M%S)
mkdir -p /var/backups/interninfotech
echo ">>> backup of the current server DB -> /var/backups/interninfotech/before-import-$STAMP.sql.gz"
mysqldump --single-transaction interninfotech | gzip > "/var/backups/interninfotech/before-import-$STAMP.sql.gz"
echo ">>> importing $DUMP"
if [[ "$DUMP" == *.gz ]]; then gunzip -c "$DUMP" | mysql interninfotech; else mysql interninfotech < "$DUMP"; fi
echo ">>> bringing the schema up to date and restarting"
sudo -u "$APP_USER" -H bash -lc "cd $APP_DIR/backend && npx prisma db push --skip-generate && pm2 restart backend"
echo ">>> done. Users: $(mysql -N interninfotech -e 'SELECT COUNT(*) FROM User' 2>/dev/null || echo '?')"
