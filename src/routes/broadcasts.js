// Send a message to all students, whole batches, or hand-picked students by WhatsApp, email and/or the portal.
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, HttpError } from '../lib/http.js';
import { requireAuth, requireRole, has, facultyOnly } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { notifyStudent, channelsFor } from '../services/studentNotify.js';

const r = Router();
r.use(requireAuth, requireRole('COUNSELLOR', 'ACCOUNTS', 'FACULTY'));

const Schema = z.object({
  audience: z.enum(['ALL', 'BATCHES', 'SELECTED']),
  batchIds: z.array(z.coerce.number().int()).default([]),
  studentIds: z.array(z.coerce.number().int()).default([]),
  channels: z.array(z.enum(['WHATSAPP', 'EMAIL', 'PORTAL'])).min(1, 'Pick at least one channel'),
  subject: z.string().min(2).max(150),
  message: z.string().min(2).max(3000),
});

async function resolveStudents(user, body) {
  // Faculty can only message students in their own batches.
  const facultyScope = facultyOnly(user) ? { batchMemberships: { some: { batch: { facultyId: user.id } } } } : {};
  let where = { role: 'STUDENT', status: 'ACTIVE', ...facultyScope };
  if (body.audience === 'BATCHES') {
    if (!body.batchIds.length) throw new HttpError(400, 'Pick at least one batch');
    if (facultyOnly(user) && (await prisma.batch.count({ where: { id: { in: body.batchIds }, facultyId: user.id } })) !== body.batchIds.length) {
      throw new HttpError(403, 'You can only message your own batches');
    }
    where = { ...where, AND: [{ batchMemberships: { some: { batchId: { in: body.batchIds } } } }] };
  }
  if (body.audience === 'SELECTED') {
    if (!body.studentIds.length) throw new HttpError(400, 'Pick at least one student');
    where = { ...where, id: { in: body.studentIds } };
  }
  return prisma.user.findMany({ where, include: { studentProfile: true } });
}

// Preview: how many students each channel will actually reach.
r.post('/preview', ah(async (req, res) => {
  req.audited = true; // read-only, nothing to log
  const body = parse(Schema.partial({ subject: true, message: true, channels: true }), req.body);
  const students = await resolveStudents(req.user, body);
  const reach = students.reduce((a, s) => { const c = channelsFor(s); a.whatsapp += c.whatsapp ? 1 : 0; a.email += c.email ? 1 : 0; return a; }, { whatsapp: 0, email: 0 });
  res.json({ recipients: students.length, ...reach });
}));

r.post('/', ah(async (req, res) => {
  const body = parse(Schema, req.body);
  const students = await resolveStudents(req.user, body);
  if (!students.length) throw new HttpError(400, 'No students match this selection');
  const ch = new Set(body.channels);
  const b = await prisma.broadcast.create({
    data: {
      createdById: req.user.id, subject: body.subject, message: body.message, channels: body.channels,
      audience: { type: body.audience, batchIds: body.batchIds, studentIds: body.audience === 'SELECTED' ? body.studentIds : [] },
      recipients: students.length,
    },
  });
  await audit(req, {
    action: 'broadcast.send', entity: 'broadcast', entityId: b.id,
    summary: `Sent "${body.subject}" to ${students.length} student${students.length > 1 ? 's' : ''} by ${body.channels.map((c) => c.toLowerCase()).join(', ')}`,
    details: { audience: body.audience, batchIds: body.batchIds, studentCount: students.length },
  });
  // Sending can take a while for big lists, so it runs in the background and updates the counters.
  (async () => {
    const counts = { whatsappSent: 0, emailSent: 0, skipped: 0, failed: 0 };
    for (const s of students) {
      try {
        const out = await notifyStudent(s, {
          event: 'BROADCAST', title: body.subject, text: body.message, link: '/portal/notifications',
          params: [body.subject, body.message.slice(0, 900)],
          channels: { portal: ch.has('PORTAL'), email: ch.has('EMAIL'), whatsapp: ch.has('WHATSAPP') },
        });
        if (out.whatsapp === 'sent') counts.whatsappSent += 1;
        if (out.email === 'sent') counts.emailSent += 1;
        if (out.whatsapp === 'failed' || out.email === 'failed') counts.failed += 1;
        if (!ch.has('PORTAL') && out.whatsapp !== 'sent' && out.email !== 'sent') counts.skipped += 1;
      } catch { counts.failed += 1; }
    }
    await prisma.broadcast.update({ where: { id: b.id }, data: { ...counts, status: 'DONE' } });
  })();
  res.status(201).json(b);
}));

r.get('/', ah(async (req, res) => {
  res.json(await prisma.broadcast.findMany({
    where: has(req.user, 'ADMIN') ? {} : { createdById: req.user.id },
    orderBy: { createdAt: 'desc' }, take: 50,
    include: { createdBy: { select: { name: true } } },
  }));
}));

export default r;
