#!/bin/bash
# Installs and configures everything on a fresh Ubuntu 24.04 server. Safe to run again.
#   sudo bash /opt/interninfotech/backend/deploy/scripts/setup-server.sh
# Reads /etc/interninfotech/deploy.env (written by Terraform's user_data).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
source /etc/interninfotech/deploy.env
DEPLOY_DIR="$APP_DIR/backend/deploy"
export DEBIAN_FRONTEND=noninteractive
as_app() { sudo -u "$APP_USER" -H bash -lc "$*"; }
rand() { openssl rand -hex "${1:-24}"; }

echo ">>> 4 GB swap (a 2 GB t2.small needs it for the Next.js build)"
if [ "$(stat -c %s /swapfile 2>/dev/null || echo 0)" -lt 4000000000 ]; then
  swapoff /swapfile 2>/dev/null || true
  rm -f /swapfile
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile
fi
grep -q /swapfile /proc/swaps || swapon /swapfile
grep -q /swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
sysctl -q vm.swappiness=10
echo 'vm.swappiness=10' > /etc/sysctl.d/90-interninfotech.conf

echo ">>> packages"
apt-get update -y
apt-get install -y curl git openssl nginx mysql-server certbot unattended-upgrades
if ! command -v node >/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" != "$NODE_MAJOR" ]; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
command -v pm2 >/dev/null || npm install -g pm2

echo ">>> MySQL (listens on 127.0.0.1 only)"
# Small-server memory settings (MySQL's defaults assume a bigger box).
cat > /etc/mysql/mysql.conf.d/zz-interninfotech.cnf <<'CNF'
[mysqld]
bind-address = 127.0.0.1
innodb_buffer_pool_size = 256M
innodb_log_buffer_size = 8M
max_connections = 60
performance_schema = OFF
table_open_cache = 400
CNF
systemctl enable mysql
systemctl restart mysql
if [ ! -f /etc/interninfotech/db.env ]; then
  DB_PASSWORD=$(rand 24)
  mysql <<SQL
CREATE DATABASE IF NOT EXISTS interninfotech CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'interninfotech'@'localhost' IDENTIFIED BY '${DB_PASSWORD}';
CREATE USER IF NOT EXISTS 'interninfotech'@'127.0.0.1' IDENTIFIED BY '${DB_PASSWORD}';
ALTER USER 'interninfotech'@'localhost' IDENTIFIED BY '${DB_PASSWORD}';
ALTER USER 'interninfotech'@'127.0.0.1' IDENTIFIED BY '${DB_PASSWORD}';
GRANT ALL PRIVILEGES ON interninfotech.* TO 'interninfotech'@'localhost';
GRANT ALL PRIVILEGES ON interninfotech.* TO 'interninfotech'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL
  echo "DB_PASSWORD=${DB_PASSWORD}" > /etc/interninfotech/db.env
  chmod 600 /etc/interninfotech/db.env
fi
source /etc/interninfotech/db.env

echo ">>> code"
[ -d "$APP_DIR/backend/.git" ] || as_app "git clone --branch $GIT_BRANCH $BACKEND_REPO_URL $APP_DIR/backend"
[ -d "$APP_DIR/frontend/.git" ] || as_app "git clone --branch $GIT_BRANCH $FRONTEND_REPO_URL $APP_DIR/frontend"

echo ">>> env files (created once, never overwritten)"
if [ ! -f "$APP_DIR/backend/.env" ]; then
  sed -e "s|__DB_PASSWORD__|${DB_PASSWORD}|" -e "s|__JWT_SECRET__|$(rand 32)|" \
      -e "s|__DOMAIN__|${DOMAIN}|g" -e "s|__S3_BUCKET__|${S3_BUCKET}|" -e "s|__AWS_REGION__|${AWS_REGION}|" \
      -e "s|__LEAD_WEBHOOK_SECRET__|$(rand 20)|" -e "s|__META_VERIFY_TOKEN__|$(rand 16)|" \
      -e "s|__WHATSAPP_VERIFY_TOKEN__|$(rand 16)|" \
      "$DEPLOY_DIR/env/backend.env.production.example" > "$APP_DIR/backend/.env"
  chown "$APP_USER:$APP_USER" "$APP_DIR/backend/.env"; chmod 600 "$APP_DIR/backend/.env"
fi
if [ ! -f "$APP_DIR/frontend/.env.production" ]; then
  sed -e "s|__DOMAIN__|${DOMAIN}|g" "$DEPLOY_DIR/env/frontend.env.production.example" > "$APP_DIR/frontend/.env.production"
  chown "$APP_USER:$APP_USER" "$APP_DIR/frontend/.env.production"
fi

echo ">>> nginx with a temporary self-signed certificate (replaced by Let's Encrypt in enable-https.sh)"
mkdir -p /var/www/certbot /etc/nginx/ssl/interninfotech /etc/nginx/ssl/selfsigned
if [ ! -f /etc/nginx/ssl/selfsigned/privkey.pem ]; then
  openssl req -x509 -nodes -newkey rsa:2048 -days 30 \
    -keyout /etc/nginx/ssl/selfsigned/privkey.pem -out /etc/nginx/ssl/selfsigned/fullchain.pem \
    -subj "/CN=${DOMAIN}" -addext "subjectAltName=DNS:${DOMAIN},DNS:${APEX_DOMAIN}"
fi
if [ ! -e /etc/nginx/ssl/interninfotech/fullchain.pem ]; then
  ln -sfn /etc/nginx/ssl/selfsigned/fullchain.pem /etc/nginx/ssl/interninfotech/fullchain.pem
  ln -sfn /etc/nginx/ssl/selfsigned/privkey.pem /etc/nginx/ssl/interninfotech/privkey.pem
fi
install -m 644 "$DEPLOY_DIR/nginx/interninfotech-ssl.conf" /etc/nginx/snippets/interninfotech-ssl.conf
install -m 644 "$DEPLOY_DIR/nginx/connection-upgrade.conf" /etc/nginx/conf.d/connection-upgrade.conf
sed -e "s|__DOMAIN__|${DOMAIN}|g" -e "s|__APEX__|${APEX_DOMAIN}|g" \
  "$DEPLOY_DIR/nginx/interninfotech.conf.template" > /etc/nginx/sites-available/interninfotech.conf
ln -sfn /etc/nginx/sites-available/interninfotech.conf /etc/nginx/sites-enabled/interninfotech.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable nginx
systemctl reload nginx || systemctl restart nginx

echo ">>> Let's Encrypt renewal hook (certbot's systemd timer renews twice a day when due)"
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh <<'HOOK'
#!/bin/sh
systemctl reload nginx
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
systemctl enable --now certbot.timer 2>/dev/null || true

echo ">>> build and start the apps"
as_app "bash $DEPLOY_DIR/scripts/deploy.sh --no-pull"

echo ">>> pm2 on boot"
env PATH="$PATH:/usr/bin" pm2 startup systemd -u "$APP_USER" --hp "/home/$APP_USER" >/dev/null
as_app "pm2 save"
as_app "pm2 install pm2-logrotate >/dev/null 2>&1 || true"

echo ">>> try HTTPS now (works only once DNS already points at this server)"
bash "$DEPLOY_DIR/scripts/enable-https.sh" --if-ready || true

echo ">>> setup done. Next: see backend/deploy/README.md (import DB, sync files to S3, DNS, enable-https)."
