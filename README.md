# INTERNINFOTECH Platform — Backend API

REST API for the INTERNINFOTECH training institute platform: users and roles, leads CRM, courses and batches, study material, fees and PDF receipts, online exams and certificates, and WhatsApp / email notifications.

The website and portal that use this API live in the companion repository **[interninfotech_frontend](https://github.com/saketdix-app/interninfotech_frontend)**.

## Features by role

| Role | What the API lets them do |
|---|---|
| **Admin** | Everything. Approves staff sign-ups, gives people several roles, manages courses and users, bulk-uploads leads and existing students, sees dashboards, insights and the full activity log. |
| **Faculty** | Creates and runs their own batches, uploads study material (video, audio, images, documents, links, notes) and shares it with batches, messages their batches. |
| **Student** | Joins any number of courses and batches, streams batch material through short-lived links, sees fees, installments and receipts, takes online exams, downloads certificates, manages contact details, parent contacts and WhatsApp / email opt-in. |
| **Tele caller** | Works the leads auto-assigned to them (round robin, fewest open leads first): stages, follow-ups, notes, hand-off to counselling. |
| **Counsellor** | Receives leads marked *Ready for counselling*, enrolls them in one or more courses with a fee plan, adds students to batches. |
| **Sales / Marketing** | See all leads, the pipeline board, lead-source insights; marketing manages lead integrations. |
| **Accounts** | Fee due dates and installments, payments with mode and reference, auto-generated PDF receipts (portal, email and WhatsApp), reminders, student fee overview. |
| **Exam coordinator** | Creates exams, uploads question sets from CSV/Excel, assigns them to batches or students, schedules or starts them, exports results. |
| **TPO** (Training and Placement Officer) | Sees every student who finished a batch and earned a certificate, schedules interviews for one student or many at once, then marks each one selected or rejected. Students get the schedule and result in the portal, by email and on WhatsApp. |

Other highlights:

- **Leads** from website enquiry forms (individual / college / company), Meta Lead Ads, WhatsApp, LinkedIn (via Zapier / Make) and any webhook source, with auto-assignment, stage history and follow-ups.
- **Fee plans**: lump sum, or down payment + monthly installments, with automatic due reminders (portal, email, WhatsApp) until paid.
- **Enrollment numbers** (e.g. `IIT-26-00015`) and **certificate verification** by public code.
- **Activity log** of every change (passwords and tokens are never logged).
- **Test mode**: with integration keys left blank, messages are logged instead of sent and files are stored on local disk.

## Tech stack

- Node.js 22 (uses `node --env-file` and `--watch`), ES modules
- Express 5, Helmet, CORS, express-rate-limit, Morgan
- Prisma ORM 6 with **MySQL 8**
- JWT auth (`jsonwebtoken`), passwords hashed with `bcryptjs`, input validation with `zod`
- PDFKit (receipts and certificates), ExcelJS and csv-parse (imports), Multer (uploads)
- Nodemailer (SMTP email), WhatsApp Cloud API, AWS S3 SDK (or any S3-compatible storage)

## Folder structure

```
backend/
├── assets/logo.png          logo printed on receipts and certificates
├── prisma/
│   ├── schema.prisma        database tables (users, roles, courses, batches, content, leads,
│   │                        enrollments, installments, payments, receipts, exams, certificates,
│   │                        notifications, message log, webhooks, audit log, broadcasts)
│   └── seed.js              courses and demo accounts
├── src/
│   ├── server.js            Express app, route mounting, background jobs
│   ├── middleware/auth.js   JWT auth and role checks
│   ├── routes/              API endpoints (see API overview)
│   ├── services/            lead assignment and intake, receipts, certificates, WhatsApp, email,
│   │                        notifications, S3 / disk storage, fee plans and reminders, exams, audit
│   └── lib/                 Prisma client, HTTP errors, sequences, spreadsheet helpers
├── uploads/                 study material when S3 is not configured (not in git)
├── receipts/                generated receipt PDFs (not in git)
└── .env.example             every environment variable the code reads
```

## Prerequisites

- Node.js 22 or newer
- MySQL 8 (for example `brew install mysql && brew services start mysql` on macOS)

## Setup

```bash
git clone https://github.com/saketdix-app/interninfotech_backend.git
cd interninfotech_backend
npm install
cp .env.example .env        # then edit .env
```

Create a database and a user for it in MySQL:

```sql
CREATE DATABASE interninfotech CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'interninfotech'@'localhost' IDENTIFIED BY '<choose-a-password>';
GRANT ALL PRIVILEGES ON interninfotech.* TO 'interninfotech'@'localhost';
```

In `.env`, set at least `DATABASE_URL`, `JWT_SECRET` (`openssl rand -hex 32`), `FRONTEND_URL` and `SEED_PASSWORD`. Then create the tables and the demo data:

```bash
npm run db:deploy       # creates / updates tables by applying prisma/migrations
npm run db:seed         # courses + one demo account per role
```

The seed creates `admin@`, `faculty@`, `counsellor@`, `telecaller1@`, `telecaller2@`, `accounts@`, `sales@`, `marketing@`, `tpo@` and `student@interninfotech.com`, all with the password in `SEED_PASSWORD`. Change them before going live.

## Running

| Command | What it does |
|---|---|
| `npm run dev` | Starts the API with auto-reload on http://localhost:4000 |
| `npm start` | Starts the API for production |
| `npm run db:deploy` | Applies new migrations from `prisma/migrations` (marks the old db-push schema as the `0_init` baseline the first time) |
| `npm run db:migrate` | After you change `prisma/schema.prisma`: creates a new migration and applies it locally |
| `npm run db:seed` | Loads courses and demo accounts |
| `npm run db:studio` | Opens Prisma Studio to browse the data |

Health check: `GET /api/health` returns `{ "ok": true }`.

The fee reminder job (hourly by default) and the exam scheduler run inside the API process.

## Environment variables

All variables are listed with comments in [`.env.example`](.env.example). Leave an integration blank to keep it in test mode.

| Group | Variables |
|---|---|
| Core | `PORT`, `DATABASE_URL`, `JWT_SECRET`, `FRONTEND_URL` (comma-separated for several origins), `PUBLIC_API_URL`, `SEED_PASSWORD` |
| Institute (receipts, certificates) | `INSTITUTE_NAME`, `INSTITUTE_ADDRESS`, `INSTITUTE_PHONE`, `INSTITUTE_EMAIL`, `CERTIFICATE_SIGNATORY`, `ENROLLMENT_PREFIX`, `TZ_DISPLAY` |
| Lead webhooks | `LEAD_WEBHOOK_SECRET`, `META_VERIFY_TOKEN`, `META_APP_SECRET`, `META_PAGE_ACCESS_TOKEN`, `META_API_VERSION` |
| WhatsApp Cloud API | `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_NUMBER`, `WHATSAPP_API_VERSION`, `WHATSAPP_TEMPLATE_LANG`, `WHATSAPP_RECEIPT_TEMPLATE`, `WHATSAPP_TEMPLATE_*` (batch assigned, content assigned, fee due, fee overdue, broadcast, exam scheduled, exam result, interview scheduled, interview result) |
| Email | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` |
| File storage | `AWS_REGION`, `S3_BUCKET`, `S3_PREFIX`, `S3_RECEIPT_PREFIX`, `S3_ENDPOINT`, `S3_SIGNED_URL_TTL`, `MAX_UPLOAD_MB`; `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` only off EC2 (on EC2 the instance role is used) |
| Fee reminders | `FEE_DUE_DAY`, `FEE_REMINDERS` (`off` to disable), `FEE_REMINDER_DAYS_BEFORE`, `FEE_REMINDER_REPEAT_DAYS`, `FEE_REMINDER_MAX`, `FEE_REMINDER_CHECK_MINUTES` |

**Never commit `.env`.** It is in `.gitignore`.

## API overview

All endpoints are under `/api`. Send `Authorization: Bearer <token>` from `/api/auth/login` unless marked public. Role checks are enforced per route; admin passes every check.

| Area | Base path | Main endpoints |
|---|---|---|
| Auth | `/api/auth` | `POST /signup` (public), `POST /login` (public), `GET /me`, `POST /change-password` |
| Users | `/api/users` | list, create, update users and roles (admin); `GET /directory` (staff) |
| Courses | `/api/courses` | `GET /public`, `GET /public/:slug` (public); list, create, update (admin) |
| Batches | `/api/batches` | list, create, update, `PATCH /:id/status`, add / remove students |
| Study material | `/api/content` | upload, share with batches, delete (faculty); `GET /my` (student); signed `/:id/url`, `/:id/stream`, `/:id/file` |
| Leads | `/api/leads` | list, `GET /board`, `GET /stats`, create, update stage, `POST /:id/assign`, follow-ups, `POST /:id/enroll` |
| Lead import | `/api/leads/import` | `GET /template`, `POST /preview`, `POST /` (CSV / Excel, up to 5,000 rows) |
| Student import | `/api/students/import` | `GET /template`, `POST /preview`, `POST /` |
| Enquiries | `/api/enquiries` | `POST /` (public website forms → leads) |
| Webhooks | `/api/webhooks` | `GET/POST /meta`, `GET/POST /whatsapp`, `POST /linkedin`, `POST /lead` (header `x-webhook-secret`) |
| Fees | `/api` | `/students`, `/students/:id`, `/students/:id/enrollments`, `/enrollments/:id/installments`, `/installments/:id/remind`, `/payments`, `/receipts/:id/pdf`, `/receipts/:id/resend-whatsapp` |
| Me (student) | `/api/me` | `GET/PUT /profile`, `GET /fees`, `GET /notifications`, `POST /notifications/read` |
| Messages | `/api/broadcasts` | preview, send (WhatsApp / email / portal), history |
| Exams | `/api/exams` | create, question upload and template, sets, assign, `publish`, `start-now`, `unschedule`, `close`, results and `results.csv` |
| My exams | `/api/my-exams` | list, `POST /:id/start`, `PUT /:id/answers`, `POST /:id/submit` |
| Certificates | `/api/certificates` | `GET /verify/:code` (public), `GET /my`, `GET /:id/pdf` |
| Admin | `/api/admin` | `GET /dashboard`, `GET /insights`, `GET /search`, `GET /integrations`, `POST /integrations/test-lead` |
| Placements (TPO) | `/api/placements` | `GET /students?view=ready\|certified`, `GET /interviews`, `POST /interviews` (one or many students), `PATCH /interviews/:id`, `POST /interviews/status` (selected / rejected / cancelled) |
| My interviews | `/api/my-interviews` | the student's own interviews and results |
| Activity log | `/api/audit` | list, `GET /facets`, `GET /export` (CSV) |

Errors come back as `{ "error": "message", "details": ... }` with a matching HTTP status.

## Connecting the integrations

Everything works locally in test mode. To go live, fill in the keys in `.env` and restart. The API must be reachable on a public HTTPS URL (set `PUBLIC_API_URL`) for webhooks.

- **WhatsApp Cloud API**: access token, phone number ID and an approved template for each notice (body variables are documented in `.env.example`; the receipt template needs a document header). Webhook `/api/webhooks/whatsapp`, verify token `WHATSAPP_VERIFY_TOKEN`. Students reply STOP / START to turn messages off / on.
- **Meta Lead Ads**: Meta app subscribed to the Page's `leadgen` field and a Page token with `leads_retrieval`. Webhook `/api/webhooks/meta`, verify token `META_VERIFY_TOKEN`.
- **LinkedIn Lead Gen Forms**: via Zapier or Make, POST JSON to `/api/webhooks/linkedin` with header `x-webhook-secret`.
- **Any other source**: POST to `/api/webhooks/lead` with the same header and a `source` field.
- **Email**: any SMTP provider (Google Workspace, Zoho, Amazon SES...).
- **S3**: a private bucket (keep *Block all public access* on) and an IAM user limited to `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` on it. Cloudflare R2 or DigitalOcean Spaces work via `S3_ENDPOINT`.

The portal's *Integrations* page shows which ones are connected.

## Deployment

1. Provision Node.js 22 and MySQL 8 (or a managed MySQL such as AWS RDS / DigitalOcean).
2. Set the environment variables on the server or hosting platform. Use a strong unique `JWT_SECRET` and database password.
3. `npm ci && npm run db:deploy && npm start`, kept running with a process manager such as PM2 or systemd, or a platform like Render / Railway.
4. Put it behind HTTPS (Nginx, Caddy or the platform's proxy). `trust proxy` is already enabled.
5. Set `FRONTEND_URL` to the website's domain (for CORS) and `PUBLIC_API_URL` to the API's domain.
6. Use S3 for uploads in production, and back up the database and the `receipts/` folder.

Before going live: change every demo password, review the seeded course fees, set up the WhatsApp templates, and check the *Integrations* page.

## License

Private project of INTERNINFOTECH. All rights reserved.

## Deploying to AWS

Terraform, server setup scripts, nginx config and the full production checklist are in [deploy/README.md](deploy/README.md).
