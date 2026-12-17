#!/bin/bash
# Nightly MySQL backup to S3 (installed as a cron job by the README step; uses the instance role).
#   sudo bash /opt/interninfotech/backend/deploy/scripts/backup-db.sh
set -euo pipefail
source /etc/interninfotech/deploy.env
F="/var/backups/interninfotech/db-$(date +%Y%m%d-%H%M).sql.gz"
mkdir -p /var/backups/interninfotech
mysqldump --single-transaction --routines interninfotech | gzip > "$F"
sudo -u "$APP_USER" -H bash -lc "cd $APP_DIR/backend && node --env-file=.env -e \"
import('./src/services/storage.js').then(s => s.putFile('db-backups/' + require('node:path').basename('$F'), '$F', 'application/gzip'))
  .then(() => console.log('uploaded $F')).catch(e => { console.error(e.message); process.exit(1); })\""
find /var/backups/interninfotech -name 'db-*.sql.gz' -mtime +7 -delete
