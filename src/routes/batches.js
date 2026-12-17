import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole, has, facultyOnly } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { notifyStudentsInBackground } from '../services/studentNotify.js';

const r = Router();
r.use(requireAuth);

const ALL_BATCH_VIEWERS = ['ADMIN', 'COUNSELLOR', 'ACCOUNTS'];
// Who can activate/deactivate batches and add or remove students. Faculty only for their own batches.
const BATCH_MANAGERS = ['FACULTY', 'COUNSELLOR', 'ACCOUNTS'];

async function loadBatchForEdit(req, id) {
  const batch = await prisma.batch.findUnique({ where: { id } });
  if (!batch) throw new HttpError(404, 'Batch not found');
  if (facultyOnly(req.user) && batch.facultyId !== req.user.id) throw new HttpError(403, 'This is not your batch');
  return batch;
}

r.get('/', ah(async (req, res) => {
  const { id } = req.user;
  let where = {};
  if (has(req.user, ...ALL_BATCH_VIEWERS)) where = {};
  else if (has(req.user, 'FACULTY')) where = { facultyId: id };
  else if (has(req.user, 'STUDENT')) where = { students: { some: { studentId: id } }, isActive: true };
  // Lead handlers pick a batch when they enroll a lead: active batches only, no student lists.
  else if (has(req.user, 'TELECALLER', 'SALES', 'MARKETING')) where = { isActive: true };
  else throw new HttpError(403, 'No access');
  if (req.query.active === '1') where.isActive = true;
  if (req.query.active === '0' && where.isActive !== true) where.isActive = false;
  const batches = await prisma.batch.findMany({
    where,
    orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    include: {
      course: { select: { id: true, title: true } },
      faculty: { select: { id: true, name: true } },
      createdBy: { select: { id: true, name: true } },
      _count: { select: { students: true, contents: true } },
    },
  });
  res.json(batches);
}));

const BatchSchema = z.object({
  name: z.string().min(2),
  courseId: z.coerce.number().int().optional().nullable(),
  facultyId: z.coerce.number().int().optional().nullable(),
  startDate: z.coerce.date().optional().nullable(),
  endDate: z.coerce.date().optional().nullable(),
  timing: z.string().optional().nullable(),
  isActive: z.boolean().optional(),
});

r.post('/', requireRole('FACULTY'), ah(async (req, res) => {
  const body = parse(BatchSchema, req.body);
  if (!has(req.user, 'ADMIN')) body.facultyId = req.user.id;
  const batch = await prisma.batch.create({ data: { ...body, createdById: req.user.id } });
  await audit(req, { action: 'batch.create', entity: 'batch', entityId: batch.id, summary: `Created batch "${batch.name}"`, details: body });
  res.status(201).json(batch);
}));

r.patch('/:id', requireRole('FACULTY'), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const before = await loadBatchForEdit(req, id);
  const body = parse(BatchSchema.partial(), req.body);
  if (!has(req.user, 'ADMIN')) delete body.facultyId;
  if (body.isActive !== undefined && body.isActive !== before.isActive) body.statusChangedAt = new Date();
  const batch = await prisma.batch.update({ where: { id }, data: body });
  const changed = Object.fromEntries(Object.entries(body).filter(([k, v]) => k !== 'statusChangedAt' && String(before[k]) !== String(v)).map(([k, v]) => [k, { from: before[k], to: v }]));
  await audit(req, { action: 'batch.update', entity: 'batch', entityId: id, summary: `Updated batch "${batch.name}"`, details: changed });
  res.json(batch);
}));

// Activate / deactivate. Students don't see an inactive batch or its material.
r.patch('/:id/status', requireRole(...BATCH_MANAGERS), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const before = await loadBatchForEdit(req, id);
  const { isActive } = parse(z.object({ isActive: z.boolean() }), req.body);
  const batch = await prisma.batch.update({ where: { id }, data: { isActive, statusChangedAt: new Date() } });
  if (before.isActive !== isActive) {
    await audit(req, { action: isActive ? 'batch.activate' : 'batch.deactivate', entity: 'batch', entityId: id, summary: `${isActive ? 'Activated' : 'Deactivated'} batch "${batch.name}"` });
  }
  res.json(batch);
}));

r.get('/:id', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const uid = req.user.id;
  const batch = await prisma.batch.findUnique({
    where: { id },
    include: {
      course: true,
      faculty: { select: { id: true, name: true, email: true } },
      createdBy: { select: { id: true, name: true } },
      students: { include: { student: { select: { id: true, name: true, email: true, phone: true } } }, orderBy: { joinedAt: 'desc' } },
      contents: { include: { content: { include: { uploadedBy: { select: { name: true } } } } }, orderBy: { assignedAt: 'desc' } },
    },
  });
  if (!batch) throw new HttpError(404, 'Batch not found');
  if (has(req.user, ...ALL_BATCH_VIEWERS)) { /* full access */ } else if (has(req.user, 'FACULTY')) {
    if (batch.facultyId !== uid) throw new HttpError(403, 'This is not your batch');
  } else if (has(req.user, 'STUDENT')) {
    if (!batch.isActive || !batch.students.some((s) => s.studentId === uid)) throw new HttpError(403, 'You are not in this batch');
    batch.students = []; // students don't see classmates' contact details
  } else throw new HttpError(403, 'No access');
  res.json(batch);
}));

// Add one or many students to a batch. A student can belong to any number of batches.
r.post('/:id/students', requireRole(...BATCH_MANAGERS), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const batch = await loadBatchForEdit(req, id);
  if (!batch.isActive) throw new HttpError(400, 'This batch is inactive. Activate it before adding students.');
  const { studentIds } = parse(z.object({ studentIds: z.array(z.coerce.number().int()).min(1).max(1000) }), req.body);
  const [students, existing] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: studentIds }, role: 'STUDENT' }, select: { id: true, name: true } }),
    prisma.batchStudent.findMany({ where: { batchId: id, studentId: { in: studentIds } }, select: { studentId: true } }),
  ]);
  const already = new Set(existing.map((e) => e.studentId));
  const fresh = students.filter((s) => !already.has(s.id));
  req.audited = true; // logged below only when something changed
  await prisma.batchStudent.createMany({ data: fresh.map((s) => ({ batchId: id, studentId: s.id })), skipDuplicates: true });
  if (fresh.length) {
    await audit(req, {
      action: 'batch.assign_students', entity: 'batch', entityId: id,
      summary: `Added ${fresh.length} student${fresh.length > 1 ? 's' : ''} to batch "${batch.name}"`,
      details: { students: fresh.map((s) => `${s.name} (#${s.id})`) },
    });
    const extra = [batch.timing, batch.startDate && `starting ${new Date(batch.startDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`].filter(Boolean).join(', ');
    notifyStudentsInBackground(fresh.map((s) => s.id), {
      event: 'BATCH_ASSIGNED',
      title: 'Added to a batch',
      text: `You have been added to batch "${batch.name}"${extra ? ` (${extra})` : ''}. Your study material will appear in the portal.`,
      link: '/portal/learn',
      params: [batch.name, batch.timing || '-'],
    });
  }
  res.json({ added: fresh.length, alreadyInBatch: already.size });
}));

r.delete('/:id/students/:studentId', requireRole(...BATCH_MANAGERS), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const batch = await loadBatchForEdit(req, id);
  const studentId = toInt(req.params.studentId);
  const student = await prisma.user.findUnique({ where: { id: studentId }, select: { name: true } });
  const { count } = await prisma.batchStudent.deleteMany({ where: { batchId: id, studentId } });
  if (count) await audit(req, { action: 'batch.remove_student', entity: 'batch', entityId: id, summary: `Removed ${student?.name || `student #${studentId}`} from batch "${batch.name}"` });
  res.json({ ok: true });
}));

export default r;
