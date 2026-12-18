import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { HttpError } from './lib/http.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import courseRoutes from './routes/courses.js';
import batchRoutes from './routes/batches.js';
import contentRoutes from './routes/content.js';
import leadRoutes from './routes/leads.js';
import leadImportRoutes from './routes/leadImport.js';
import studentImportRoutes from './routes/studentImport.js';
import enquiryRoutes from './routes/enquiries.js';
import webhookRoutes from './routes/webhooks.js';
import feeRoutes from './routes/fees.js';
import meRoutes from './routes/me.js';
import adminRoutes from './routes/admin.js';
import broadcastRoutes from './routes/broadcasts.js';
import auditRoutes from './routes/audit.js';
import examRoutes from './routes/exams.js';
import { myExams, certificates } from './routes/myExams.js';
import placementRoutes, { myInterviews } from './routes/placements.js';
import { startExamJob } from './services/exams.js';
import { backfillEnrollmentNos } from './services/enrollmentNo.js';
import { auditMiddleware } from './services/audit.js';
import { startFeeReminderJob } from './services/feeSchedule.js';

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: (process.env.FRONTEND_URL || 'http://localhost:3000').split(','), credentials: true }));
// Keep the raw body so Meta webhook signatures can be verified.
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan('dev'));
app.use(auditMiddleware);

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/courses', courseRoutes);
app.use('/api/batches', batchRoutes);
app.use('/api/content', contentRoutes);
app.use('/api/leads/import', leadImportRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/students/import', studentImportRoutes);
app.use('/api/enquiries', enquiryRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/me', meRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/broadcasts', broadcastRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/exams', examRoutes);
app.use('/api/my-exams', myExams);
app.use('/api/certificates', certificates);
app.use('/api/placements', placementRoutes);
app.use('/api/my-interviews', myInterviews);
app.use('/api', feeRoutes);

app.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err.code === 'P2002') return res.status(409).json({ error: 'This record already exists' });
  if (err.code === 'P2025') return res.status(404).json({ error: 'Record not found' });
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: `File is too large (max ${process.env.MAX_UPLOAD_MB || 1024} MB)` });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong' : err.message, details: err.details });
});

const port = Number(process.env.PORT || 4000);
// HOST=127.0.0.1 in production so only nginx on the same server can reach the API.
const host = process.env.HOST || undefined;
app.listen(port, host, () => console.log(`INTERNINFOTECH API running on http://${host || 'localhost'}:${port}`));
if (process.env.FEE_REMINDERS !== 'off') startFeeReminderJob();
  startExamJob();
  backfillEnrollmentNos().catch((e) => console.error('enrollment numbers', e.message));
