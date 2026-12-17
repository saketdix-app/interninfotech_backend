#!/bin/bash
# Swaps the temporary self-signed certificate for a free Let's Encrypt certificate.
# Run after DNS for both names points at this server's Elastic IP:
#   sudo bash /opt/interninfotech/backend/deploy/scripts/enable-https.sh you@example.com
# Renewal is automatic (certbot.timer + reload hook). Check with: sudo certbot renew --dry-run
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
source /etc/interninfotech/deploy.env
IF_READY=0; EMAIL=""
for a in "$@"; do case "$a" in --if-ready) IF_READY=1 ;; *) EMAIL="$a" ;; esac; done

if [ -e "/etc/letsencrypt/live/${DOMAIN}/fullchain.pem" ] && [ "$(readlink /etc/nginx/ssl/interninfotech/fullchain.pem)" = "/etc/letsencrypt/live/${DOMAIN}/fullchain.pem" ]; then
  echo "Let's Encrypt certificate already active."; exit 0
fi

TOKEN=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 60")
MY_IP=$(curl -fsS -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)
ok=1
for name in "$DOMAIN" "$APEX_DOMAIN"; do
  ip=$(getent ahostsv4 "$name" | awk '{print $1; exit}' || true)
  if [ "$ip" != "$MY_IP" ]; then echo "DNS: $name -> ${ip:-nothing}, expected $MY_IP"; ok=0; fi
done
if [ $ok = 0 ]; then
  echo "Point both names at $MY_IP first (DNS changes can take a while), then run this again."
  [ "$IF_READY" = 1 ] && exit 0; exit 1
fi

if [ -n "$EMAIL" ]; then REG=(--email "$EMAIL" --no-eff-email); else REG=(--register-unsafely-without-email); fi
certbot certonly --webroot -w /var/www/certbot -d "$DOMAIN" -d "$APEX_DOMAIN" \
  --agree-tos --non-interactive --keep-until-expiring "${REG[@]}"

ln -sfn "/etc/letsencrypt/live/${DOMAIN}/fullchain.pem" /etc/nginx/ssl/interninfotech/fullchain.pem
ln -sfn "/etc/letsencrypt/live/${DOMAIN}/privkey.pem" /etc/nginx/ssl/interninfotech/privkey.pem
nginx -t && systemctl reload nginx
echo "HTTPS is live with Let's Encrypt. Auto-renewal: $(systemctl is-active certbot.timer)"
