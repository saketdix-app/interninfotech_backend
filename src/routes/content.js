import { Router } from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole, has, facultyOnly } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { notifyStudentsInBackground } from '../services/studentNotify.js';
import { UPLOAD_DIR, storeUpload, removeStored, signedS3Url, localPath, s3Configured } from '../services/storage.js';

const MAX_MB = Number(process.env.MAX_UPLOAD_MB || 1024);

// What each content type may contain.
const ALLOWED = {
  VIDEO: /^video\//,
  AUDIO: /^audio\//,
  IMAGE: /^image\/(png|jpe?g|webp)$/,
  FILE: /.*/,
};

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024 },
});

const r = Router();

const parseIds = (v) => {
  if (v === undefined || v === null || v === '') return [];
  const arr = Array.isArray(v) ? v : String(v).startsWith('[') ? JSON.parse(v) : String(v).split(',');
  return arr.map((x) => Number(x)).filter(Number.isInteger);
};

async function canAccess(user, content) {
  const uid = user.id;
  if (has(user, 'ADMIN') || content.uploadedById === uid) return true;
  if (has(user, 'FACULTY') && content.batches.some((b) => b.batch.facultyId === uid)) return true;
  if (has(user, 'STUDENT')) {
    const activeBatchIds = content.batches.filter((b) => b.batch.isActive).map((b) => b.batchId);
    return (await prisma.batchStudent.count({ where: { studentId: uid, batchId: { in: activeBatchIds } } })) > 0;
  }
  return false;
}

const loadWithBatches = (id) => prisma.content.findUnique({ where: { id }, include: { batches: { include: { batch: true } } } });

function sendLocal(res, content, download) {
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(content.fileName || 'file')}"`);
  res.type(content.mimeType || 'application/octet-stream');
  res.sendFile(localPath(content)); // supports range requests, so video and audio can seek
}

// Streaming link used by <video>/<audio>/<img> when files are on local disk. The short-lived
// token in the query string stands in for the login header, which media tags cannot send.
r.get('/:id/stream', ah(async (req, res) => {
  let payload;
  try { payload = jwt.verify(String(req.query.t || ''), process.env.JWT_SECRET); } catch { throw new HttpError(401, 'Link expired, please reopen the file'); }
  const id = toInt(req.params.id);
  if (payload.purpose !== 'file' || payload.cid !== id) throw new HttpError(403, 'Invalid link');
  const content = await prisma.content.findUnique({ where: { id } });
  if (!content?.filePath || content.storage !== 'local') throw new HttpError(404, 'File not found');
  sendLocal(res, content, req.query.download);
}));

r.use(requireAuth);

async function checkBatches(user, batchIds) {
  if (!batchIds.length) return [];
  const where = { id: { in: batchIds }, ...(!has(user, 'ADMIN') && { facultyId: user.id }) };
  const batches = await prisma.batch.findMany({ where, select: { id: true, name: true, isActive: true } });
  if (batches.length !== batchIds.length) throw new HttpError(403, 'You can only assign content to your own batches');
  const inactive = batches.filter((b) => !b.isActive);
  if (inactive.length) throw new HttpError(400, `Batch "${inactive[0].name}" is inactive. Activate it first.`);
  return batches;
}

async function notifyBatchStudents(batchIds, content) {
  const members = await prisma.batchStudent.findMany({ where: { batchId: { in: batchIds }, batch: { isActive: true } }, select: { studentId: true }, distinct: ['studentId'] });
  const kind = { VIDEO: 'video', AUDIO: 'audio lesson', IMAGE: 'image', FILE: 'file', LINK: 'link', NOTE: 'note' }[content.type] || 'material';
  notifyStudentsInBackground(members.map((m) => m.studentId), {
    event: 'CONTENT_ASSIGNED',
    title: 'New study material',
    text: `A new ${kind}, "${content.title}", has been shared with your batch.`,
    link: '/portal/learn',
    params: [content.title],
  });
}

// Student view: everything shared with any of their active batches, grouped by batch.
r.get('/my', ah(async (req, res) => {
  const batches = await prisma.batch.findMany({
    where: { students: { some: { studentId: req.user.id } }, isActive: true },
    include: {
      course: { select: { title: true } },
      faculty: { select: { name: true } },
      contents: { include: { content: { include: { uploadedBy: { select: { name: true } } } } }, orderBy: { assignedAt: 'desc' } },
    },
    orderBy: { createdAt: 'desc' },
  });
  res.json(batches.map((b) => ({
    id: b.id, name: b.name, course: b.course?.title, faculty: b.faculty?.name, timing: b.timing,
    contents: b.contents.map((c) => c.content),
  })));
}));

r.get('/', requireRole('FACULTY'), ah(async (req, res) => {
  const where = has(req.user, 'ADMIN') ? {} : { uploadedById: req.user.id };
  res.json(await prisma.content.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: { uploadedBy: { select: { name: true } }, batches: { include: { batch: { select: { id: true, name: true, isActive: true } } } } },
  }));
}));

r.get('/storage', requireRole('FACULTY'), (_req, res) => res.json({ s3: s3Configured(), maxMb: MAX_MB }));

r.post('/', requireRole('FACULTY'), upload.single('file'), ah(async (req, res) => {
  const cleanup = () => req.file && removeStored({ storage: 'local', filePath: req.file.filename });
  try {
    const body = parse(z.object({
      title: z.string().min(2),
      description: z.string().optional(),
      type: z.enum(['FILE', 'VIDEO', 'AUDIO', 'IMAGE', 'LINK', 'NOTE']),
      url: z.string().url().optional().or(z.literal('')),
      body: z.string().optional(),
    }), req.body);
    if (['FILE', 'AUDIO', 'IMAGE'].includes(body.type) && !req.file) throw new HttpError(400, 'Please attach a file');
    if (body.type === 'VIDEO' && !body.url && !req.file) throw new HttpError(400, 'Please upload a video or add a video link');
    if (body.type === 'LINK' && !body.url) throw new HttpError(400, 'Please add a link');
    if (req.file && ALLOWED[body.type] && !ALLOWED[body.type].test(req.file.mimetype)) {
      const want = { VIDEO: 'a video file (MP4, MOV, WebM...)', AUDIO: 'an audio file (MP3, M4A, WAV...)', IMAGE: 'a PNG, JPEG or WebP image' }[body.type];
      throw new HttpError(400, `Please upload ${want}`);
    }
    const batchIds = parseIds(req.body.batchIds);
    const batches = await checkBatches(req.user, batchIds);
    const stored = req.file ? await storeUpload(req.file) : null;
    const content = await prisma.content.create({
      data: {
        title: body.title, description: body.description, type: body.type, url: body.url || null, body: body.body,
        uploadedById: req.user.id,
        ...(stored && { filePath: stored.key, storage: stored.storage, fileName: req.file.originalname, mimeType: req.file.mimetype, fileSize: req.file.size }),
        batches: { create: batchIds.map((batchId) => ({ batchId })) },
      },
    });
    await audit(req, {
      action: 'content.upload', entity: 'content', entityId: content.id,
      summary: `Uploaded ${body.type.toLowerCase()} "${content.title}"${batches.length ? ` to ${batches.map((b) => `"${b.name}"`).join(', ')}` : ''}`,
      details: { type: body.type, file: req.file?.originalname, sizeMb: req.file ? +(req.file.size / 1048576).toFixed(1) : undefined, storage: stored?.storage },
    });
    if (batchIds.length) await notifyBatchStudents(batchIds, content);
    res.status(201).json(content);
  } catch (e) {
    cleanup();
    throw e;
  }
}));

// Replace the list of batches a piece of content is shared with.
r.put('/:id/batches', requireRole('FACULTY'), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const content = await prisma.content.findUnique({ where: { id }, include: { batches: true } });
  if (!content) throw new HttpError(404, 'Content not found');
  if (!has(req.user, 'ADMIN') && content.uploadedById !== req.user.id) throw new HttpError(403, 'Not your content');
  const batchIds = parseIds(req.body.batchIds);
  const before = new Set(content.batches.map((b) => b.batchId));
  const added = batchIds.filter((b) => !before.has(b));
  const batches = await checkBatches(req.user, added);
  await prisma.$transaction([
    prisma.contentBatch.deleteMany({ where: { contentId: id } }),
    prisma.contentBatch.createMany({ data: batchIds.map((batchId) => ({ contentId: id, batchId })) }),
  ]);
  const removed = [...before].filter((b) => !batchIds.includes(b));
  await audit(req, {
    action: 'content.assign', entity: 'content', entityId: id,
    summary: `Changed batches for "${content.title}"${batches.length ? `, shared with ${batches.map((b) => `"${b.name}"`).join(', ')}` : ''}${removed.length ? `, removed from ${removed.length}` : ''}`,
    details: { batchIds, added, removed },
  });
  if (added.length) await notifyBatchStudents(added, content);
  res.json({ ok: true });
}));

r.delete('/:id', requireRole('FACULTY'), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const content = await prisma.content.findUnique({ where: { id } });
  if (!content) throw new HttpError(404, 'Content not found');
  if (!has(req.user, 'ADMIN') && content.uploadedById !== req.user.id) throw new HttpError(403, 'Not your content');
  await prisma.content.delete({ where: { id } });
  await removeStored(content);
  await audit(req, { action: 'content.delete', entity: 'content', entityId: id, summary: `Deleted ${content.type.toLowerCase()} "${content.title}"` });
  res.json({ ok: true });
}));

// A link the browser can open or play directly: S3 pre-signed URL, or a tokened local stream.
r.get('/:id/url', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const content = await loadWithBatches(id);
  if (!content?.filePath) throw new HttpError(404, 'File not found');
  if (!(await canAccess(req.user, content))) throw new HttpError(403, 'You do not have access to this file');
  const download = req.query.download === '1';
  let url;
  if (content.storage === 's3') {
    if (!s3Configured()) throw new HttpError(503, 'File storage (S3) is not configured on the server');
    url = await signedS3Url(content, { download });
  } else {
    const t = jwt.sign({ sub: req.user.id, cid: id, purpose: 'file' }, process.env.JWT_SECRET, { expiresIn: '3h' });
    url = `${process.env.PUBLIC_API_URL || 'http://localhost:4000'}/api/content/${id}/stream?t=${t}${download ? '&download=1' : ''}`;
  }
  res.json({ url, mimeType: content.mimeType, fileName: content.fileName, type: content.type });
}));

// Older download route (login header). Redirects to S3 when files are stored there.
r.get('/:id/file', ah(async (req, res) => {
  const content = await loadWithBatches(toInt(req.params.id));
  if (!content?.filePath) throw new HttpError(404, 'File not found');
  if (!(await canAccess(req.user, content))) throw new HttpError(403, 'You do not have access to this file');
  if (content.storage === 's3') return res.redirect(await signedS3Url(content, { download: Boolean(req.query.download) }));
  sendLocal(res, content, req.query.download);
}));

export default r;
