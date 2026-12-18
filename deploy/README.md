# Deploying INTERNINFOTECH to AWS (EC2 + S3)

One Ubuntu 24.04 EC2 server runs everything: nginx (HTTPS), the Next.js site, the API and MySQL.
Study material, receipt PDFs and nightly DB backups go to the private S3 bucket.

```
browser ──https──> nginx :443 ──/api/*──> backend  127.0.0.1:4000 ──> MySQL 127.0.0.1:3306
                               └──/*─────> frontend 127.0.0.1:3000      └──> S3 (instance role)
```

- Canonical address: **https://www.interninfotech.com**. `http://…` and `https://interninfotech.com` redirect there.
- The API is never exposed directly; the browser reaches it at `https://www.interninfotech.com/api/…`.
- No AWS keys on the server: the EC2 IAM role may read/write only the files bucket.

## What is in this folder

| Path | What it does |
|---|---|
| `terraform/` | Remote state in S3 (`backend.hcl`). New EC2 instance in the existing VPC/subnet/security group/key pair, Elastic IP, IAM role scoped to the bucket, the S3 bucket (private, encrypted, versioned). Does **not** modify certezy-backend-ec2, launch-wizard-1 or the VPC. |
| `terraform/user_data.sh.tftpl` | First boot: clones this repo and runs `scripts/setup-server.sh`. |
| `scripts/setup-server.sh` | Adds 4 GB swap, installs Node 22, pm2, nginx, MySQL 8 (tuned for 2 GB RAM), certbot; creates the DB + user with a generated password; writes `.env` files with generated secrets; temporary self-signed cert; builds and starts both apps under pm2 (restart on boot). Safe to re-run. |
| `scripts/deploy.sh` | Later updates: `git pull`, `npm ci`, `npm run db:deploy` (Prisma migrations), build, zero-downtime reload. |
| `scripts/enable-https.sh` | Gets the free Let's Encrypt certificate once DNS points here; auto-renews. |
| `scripts/import-db.sh` | Loads your local MySQL dump into the server DB (backs up the server DB first). |
| `scripts/backup-db.sh` | Nightly `mysqldump` → S3 `db-backups/`, keeps 7 days locally. |
| `nginx/` | Site config template and TLS settings. |
| `env/` | Production `.env` templates for backend and frontend (placeholders only). |
| `ecosystem.config.cjs` | pm2 process list. |

Why not an OpenSSL certificate: a certificate you make yourself with `openssl` is not signed by a
trusted authority, so every visitor gets a full-page "Your connection is not private" warning.
Let's Encrypt is free, trusted by all browsers, and certbot renews it automatically (every ~60 days,
via `certbot.timer`). OpenSSL is used only for a throw-away certificate so nginx can start before DNS
is switched.

## Manual steps, in order

**0. Confirm the switch.** `interninfotech.com` currently serves your existing brand website. Step 10
points the domain at this server, which **replaces that site** with the new one.

**1. Push the code.** Commit and push `interninfotech_backend` (including this `deploy/` folder and the
S3 changes) and `interninfotech_frontend` to `main`. The server clones them over HTTPS, so they must be
public (for private repos, add a deploy key on the server and change the repo URLs to SSH).

**2. Open ports on security group `launch-wizard-1`** (EC2 → Security Groups → Inbound rules). Terraform
only reads this group. It is shared with certezy-backend-ec2, so these rules apply there too.
| Type | Port | Source |
|---|---|---|
| SSH | 22 | My IP |
| HTTP | 80 | 0.0.0.0/0 and ::/0 (needed for Let's Encrypt and the http→https redirect) |
| HTTPS | 443 | 0.0.0.0/0 and ::/0 |
Do **not** open 3000, 4000 or 3306.

**3. Check the bucket name.** S3 names are global.
```bash
aws s3api head-bucket --bucket interninfotech
```
`404 Not Found` = free, Terraform will create it. `403 Forbidden` = owned by someone else: set
`s3_bucket_name = "interninfotech-files"` (any free name). No error = it is already yours: set
`create_s3_bucket = false`.

**4. Create the server.** Needs Terraform ≥ 1.10 (`brew install hashicorp/tap/terraform`) and AWS
credentials allowed to manage EC2, IAM and S3. Terraform state is kept in its own private S3 bucket
(`interninfotech-tfstate`, separate from the files bucket), versioned and encrypted, with native S3
locking (`use_lockfile`), so no DynamoDB table is needed and two people can't apply at once.

4a. Create the state bucket once (us-east-1 takes no LocationConstraint). If the name is taken, pick
another and use it in `backend.hcl` too.
```bash
aws s3api create-bucket --bucket interninfotech-tfstate --region us-east-1
aws s3api put-bucket-versioning --bucket interninfotech-tfstate --versioning-configuration Status=Enabled
aws s3api put-public-access-block --bucket interninfotech-tfstate --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-encryption --bucket interninfotech-tfstate --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
```

4b. Configure and run Terraform:
```bash
cd backend/deploy/terraform
cp backend.hcl.example backend.hcl
cp terraform.tfvars.example terraform.tfvars
```
Edit `terraform.tfvars` (set `key_name`, and the bucket settings from step 3), then:
```bash
terraform init -backend-config=backend.hcl
terraform plan -out=tfplan
terraform apply tfplan
```
Check the plan: it should only add the instance, Elastic IP, IAM role/profile/policies and the files
bucket with its settings; it must not change or destroy anything. Note the outputs `public_ip` and
`ssh_command` (`terraform output` shows them again later). `backend.hcl` and `terraform.tfvars` are
git-ignored; the state itself lives only in S3.

**5. Wait for setup (~15–25 min on a t2.small) and check it.**
```bash
ssh -i ~/.ssh/<your-key>.pem ubuntu@<public_ip>
sudo tail -f /var/log/interninfotech-setup.log     # ends with "setup done"
pm2 status                                          # backend + frontend online
curl -s localhost:4000/api/health                   # {"ok":true}
```

**6. Copy your local database.** On the Mac:
```bash
mysqldump -u root -p --single-transaction --routines --no-tablespaces interninfotech | gzip > ~/interninfotech.sql.gz
scp -i ~/.ssh/<your-key>.pem ~/interninfotech.sql.gz ubuntu@<public_ip>:/tmp/
```
On the server:
```bash
sudo bash /opt/interninfotech/backend/deploy/scripts/import-db.sh /tmp/interninfotech.sql.gz
rm /tmp/interninfotech.sql.gz
```
Users keep their existing passwords. Change the passwords of any demo accounts afterwards.

**7. Move uploaded files into S3.** On the Mac, from the project folder:
```bash
scp -i ~/.ssh/<your-key>.pem -r backend/uploads/. ubuntu@<public_ip>:/opt/interninfotech/backend/uploads/
scp -i ~/.ssh/<your-key>.pem -r backend/receipts/. ubuntu@<public_ip>:/opt/interninfotech/backend/receipts/
```
On the server:
```bash
cd /opt/interninfotech/backend
npm run storage:sync-s3 -- --dry      # shows what will move
npm run storage:sync-s3               # uploads, then marks each study-material row as stored in S3
```
New uploads and new receipts go to S3 automatically from now on. Once the portal plays the material
fine, you can delete the local copies in `uploads/`.

**8. Try the site before switching DNS (optional).** On the Mac add to `/etc/hosts`:
`<public_ip> www.interninfotech.com interninfotech.com`, open https://www.interninfotech.com and accept
the certificate warning (temporary certificate). Remove the line afterwards.

**9. Fill in the integration keys** in `/opt/interninfotech/backend/.env` (see the list below), then
`pm2 restart backend --update-env`. In Meta / WhatsApp / Zapier, change the webhook URLs to
`https://www.interninfotech.com/api/webhooks/meta`, `/whatsapp`, `/linkedin` and use the verify tokens
and webhook secret that were generated in `.env`.

**10. Point DNS at the server** (at your domain registrar / DNS host). Lower the TTL to 300 a few hours
before if you can.
| Name | Type | Value |
|---|---|---|
| `interninfotech.com` (@) | A | `<public_ip>` |
| `www` | A (or CNAME → interninfotech.com) | `<public_ip>` |
Delete any old A/AAAA/CNAME records for `@` and `www` that point at the current host. Leave MX, TXT
(SPF/DKIM) and other records alone so email keeps working. If the DNS is on Cloudflare, set these two
records to "DNS only" (grey cloud) at least until step 11 is done.

**11. Turn on the real certificate** once `dig +short www.interninfotech.com` shows the new IP:
```bash
sudo bash /opt/interninfotech/backend/deploy/scripts/enable-https.sh you@yourdomain.com
sudo certbot renew --dry-run     # confirms auto-renewal works
```
(This accepts the Let's Encrypt subscriber agreement for that email.)

**12. Nightly DB backup to S3** (3:00 AM IST):
```bash
echo '30 21 * * * root bash /opt/interninfotech/backend/deploy/scripts/backup-db.sh >> /var/log/interninfotech-backup.log 2>&1' | sudo tee /etc/cron.d/interninfotech-backup
```

### Updating the site later
```bash
ssh ubuntu@<public_ip>
bash /opt/interninfotech/backend/deploy/scripts/deploy.sh
```

### Useful commands
`pm2 logs backend` · `pm2 logs frontend` · `sudo nginx -t && sudo systemctl reload nginx` ·
`sudo cat /etc/interninfotech/db.env` (DB password) · `sudo mysql interninfotech`

## Environment values in production

### Backend: `/opt/interninfotech/backend/.env`
Created by `setup-server.sh` from `env/backend.env.production.example`.

Set automatically (no action needed):
| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` / `HOST` | `4000` / `127.0.0.1` |
| `DATABASE_URL` | `mysql://interninfotech:<generated>@127.0.0.1:3306/interninfotech` |
| `JWT_SECRET` | generated (64 hex chars) |
| `FRONTEND_URL` / `PUBLIC_API_URL` | `https://www.interninfotech.com` |
| `AWS_REGION` / `S3_BUCKET` | `us-east-1` / your bucket |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | **leave blank** (instance role is used) |
| `S3_PREFIX` / `S3_RECEIPT_PREFIX` | `study-material/` / `receipts/` |
| `LEAD_WEBHOOK_SECRET`, `META_VERIFY_TOKEN`, `WHATSAPP_VERIFY_TOKEN` | generated; copy them into Meta / Zapier |

You fill in (blank = that channel stays in test mode, messages only logged):
| Variable | Where it comes from |
|---|---|
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Your mail provider (e.g. Google Workspace, Zoho, Amazon SES) |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_NUMBER` | Meta Business → WhatsApp Manager (use a permanent system-user token) |
| `WHATSAPP_RECEIPT_TEMPLATE`, `WHATSAPP_TEMPLATE_*` | Names of your approved message templates |
| `META_APP_SECRET`, `META_PAGE_ACCESS_TOKEN` | Meta app settings / page token for Lead Ads |
| `LINKEDIN_ACCESS_TOKEN` | Only if you pull LinkedIn leads directly |
| `INSTITUTE_*`, `CERTIFICATE_SIGNATORY`, `FEE_*`, `ENROLLMENT_PREFIX` | Already filled with current values; change if needed |
| `SEED_PASSWORD` | Leave blank (you import your DB, you don't seed) |

After editing: `pm2 restart backend --update-env`.

### Frontend: `/opt/interninfotech/frontend/.env.production`
| Variable | Value |
|---|---|
| `NEXT_PUBLIC_API_URL` | `https://www.interninfotech.com` (built into the site; run `deploy.sh` after changing) |
| `API_URL` | `http://127.0.0.1:4000` |

## Rough monthly cost (us-east-1, on-demand)
t2.small ≈ $17 (plus a little for "unlimited" CPU credits during builds), 64 GB gp3 ≈ $5.10, public IPv4 ≈ $3.60, S3 ≈ $0.023 per GB stored plus transfer out.
The root disk is kept if the instance is terminated (`delete_on_termination = false`); delete it by
hand if you really mean to throw the server away.
