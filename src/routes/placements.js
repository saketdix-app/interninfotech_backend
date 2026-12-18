// Placements: the TPO (Training and Placement Officer) sees students who finished a batch and
// earned a certificate, schedules interviews for one or many of them, and records the result.
// Students are told in the portal, by email and on WhatsApp (if they opted in).
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { notifyStudent } from '../services/studentNotify.js';

const fmtWhen = (d) => new Date(d).toLocaleString('en-IN', { timeZone: process.env.TZ_DISPLAY || 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const MODE_LABEL = { IN_PERSON: 'In person', ONLINE: 'Online', PHONE: 'Phone call' };
const sentence = (t) => (t ? ` ${/[.!?]$/.test(t) ? t : `${t}.`}` : '');
const where = (i) => (i.mode === 'PHONE' ? 'Phone call' : `${MODE_LABEL[i.mode]}${i.location ? `: ${i.location}` : ''}`);

// A batch counts as completed once it is deactivated or its end date has passed.
const completedBatch = (now = new Date()) => ({ OR: [{ isActive: false }, { endDate: { lt: now } }] });
const isCompleted = (b, now = new Date()) => !b.isActive || (b.endDate && new Date(b.endDate) < now);

const STUDENT_SELECT = { id: true, name: true, enrollmentNo: true, email: true, phone: true };

// Tell each student about their own interview, one after another, without holding up the request.
function notifyInterviews(interviews, build) {
  if (!interviews.length) return;
  (async () => {
    const students = await prisma.user.findMany({ where: { id: { in: [...new Set(interviews.map((i) => i.studentId))] } }, include: { studentProfile: true } });
    const byId = new Map(students.map((s) => [s.id, s]));
    for (const i of interviews) {
      const s = byId.get(i.studentId);
      if (!s) continue;
      try { await notifyStudent(s, build(i)); } catch (e) { console.error('interview notice failed', e.message); }
    }
  })();
}

const scheduledNotice = (i, { updated = false } = {}) => {
  const when = fmtWhen(i.scheduledAt);
  return {
    event: 'INTERVIEW_SCHEDULED',
    title: updated ? 'Interview updated' : 'Interview scheduled',
    text: `${updated ? 'Your interview has been updated. ' : ''}Your interview with ${i.company} for the ${i.jobRole} role is on ${when}. ${where(i)}.${sentence(i.notes)} All the best!`,
    link: '/portal/my-interviews',
    params: [i.company, i.jobRole, when, where(i)],
  };
};

const RESULT = {
  SELECTED: { label: 'Selected', title: 'Congratulations, you are selected!', text: (i) => `You have been selected by ${i.company} for the ${i.jobRole} role.` },
  REJECTED: { label: 'Not selected', title: 'Interview result', text: (i) => `Thank you for interviewing with ${i.company} for the ${i.jobRole} role. You were not selected this time. Our placement team will keep sharing new openings with you.` },
  CANCELLED: { label: 'Cancelled', title: 'Interview cancelled', text: (i) => `Your interview with ${i.company} for the ${i.jobRole} role on ${fmtWhen(i.scheduledAt)} has been cancelled.` },
};
const resultNotice = (i) => {
  const r = RESULT[i.status];
  return {
    event: 'INTERVIEW_RESULT',
    title: r.title,
    text: `${r.text(i)}${sentence(i.resultNote)}`,
    link: '/portal/my-interviews',
    params: [i.company, i.jobRole, r.label],
  };
};

// ---------- student: my interviews ----------

export const myInterviews = Router();
myInterviews.use(requireAuth);
myInterviews.get('/', ah(async (req, res) => {
  const list = await prisma.interview.findMany({
    where: { studentId: req.user.id },
    orderBy: { scheduledAt: 'desc' },
    select: { id: true, company: true, jobRole: true, scheduledAt: true, mode: true, location: true, notes: true, status: true, resultNote: true, decidedAt: true },
  });
  res.json(list);
}));

// ---------- TPO ----------

const r = Router();
r.use(requireAuth, requireRole('TPO'));

// Students with a certificate. view=ready (default): also finished at least one batch.
// view=certified: every certified student, including those whose batch is still running.
r.get('/students', ah(async (req, res) => {
  const now = new Date();
  const view = req.query.view === 'certified' ? 'certified' : 'ready';
  const q = String(req.query.q || '').trim();
  const list = await prisma.user.findMany({
    where: {
      role: 'STUDENT', status: { not: 'DISABLED' },
      certificates: { some: {} },
      ...(view === 'ready' ? { batchMemberships: { some: { batch: completedBatch(now) } } } : {}),
      ...(q ? { OR: [{ name: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }, { enrollmentNo: { contains: q } }] } : {}),
    },
    select: {
      ...STUDENT_SELECT,
      studentProfile: { select: { whatsappOptIn: true, whatsappNumber: true, emailNotifications: true, qualification: true, city: true } },
      certificates: { orderBy: { issuedAt: 'desc' }, select: { id: true, certNo: true, issuedAt: true, exam: { select: { title: true, course: { select: { title: true } } } }, attempt: { select: { percent: true } } } },
      batchMemberships: { select: { batch: { select: { id: true, name: true, isActive: true, endDate: true, course: { select: { title: true } } } } } },
      interviews: { orderBy: { scheduledAt: 'desc' }, select: { id: true, company: true, jobRole: true, scheduledAt: true, status: true } },
    },
    orderBy: { name: 'asc' },
    take: 2000,
  });
  const out = list.map((s) => {
    const batches = s.batchMemberships.map((m) => ({ ...m.batch, completed: Boolean(isCompleted(m.batch, now)) }));
    const selected = s.interviews.filter((i) => i.status === 'SELECTED');
    const upcoming = s.interviews.filter((i) => i.status === 'SCHEDULED');
    return {
      id: s.id, name: s.name, enrollmentNo: s.enrollmentNo, email: s.email, phone: s.phone,
      city: s.studentProfile?.city || null, qualification: s.studentProfile?.qualification || null,
      whatsapp: Boolean(s.studentProfile?.whatsappOptIn && (s.studentProfile.whatsappNumber || s.phone)),
      emailOn: Boolean(s.email && s.studentProfile?.emailNotifications !== false),
      certificates: s.certificates.map((c) => ({ id: c.id, certNo: c.certNo, issuedAt: c.issuedAt, exam: c.exam.title, course: c.exam.course?.title || null, percent: Number(c.attempt.percent) })),
      completedBatches: batches.filter((b) => b.completed).map((b) => ({ id: b.id, name: b.name, course: b.course?.title || null, endDate: b.endDate })),
      runningBatches: batches.filter((b) => !b.completed).map((b) => ({ id: b.id, name: b.name })),
      interviews: s.interviews.length,
      upcoming: upcoming.length,
      placedAt: selected[0]?.company || null,
      placement: selected.length ? 'placed' : upcoming.length ? 'interviewing' : 'open',
    };
  });
  const placement = String(req.query.placement || '');
  res.json(placement ? out.filter((s) => s.placement === placement) : out);
}));

r.get('/interviews', ah(async (req, res) => {
  const status = String(req.query.status || '');
  const q = String(req.query.q || '').trim();
  const list = await prisma.interview.findMany({
    where: {
      ...(['SCHEDULED', 'SELECTED', 'REJECTED', 'CANCELLED'].includes(status) ? { status } : {}),
      ...(req.query.studentId ? { studentId: toInt(req.query.studentId) } : {}),
      ...(q ? { OR: [{ company: { contains: q } }, { jobRole: { contains: q } }, { student: { name: { contains: q } } }, { student: { enrollmentNo: { contains: q } } }] } : {}),
    },
    include: { student: { select: STUDENT_SELECT }, createdBy: { select: { name: true } } },
    orderBy: status === 'SCHEDULED' ? { scheduledAt: 'asc' } : { scheduledAt: 'desc' },
    take: 1000,
  });
  res.json(list);
}));

const Details = z.object({
  company: z.string().trim().min(1, 'Company is required').max(150),
  jobRole: z.string().trim().min(1, 'Job role is required').max(150),
  scheduledAt: z.coerce.date(),
  mode: z.enum(['IN_PERSON', 'ONLINE', 'PHONE']),
  location: z.string().trim().max(1000).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
});

// Schedule one interview per student. Several students = one round sharing a groupKey.
r.post('/interviews', ah(async (req, res) => {
  const body = parse(Details.extend({
    mode: Details.shape.mode.default('IN_PERSON'),
    studentIds: z.array(z.coerce.number().int()).min(1, 'Pick at least one student').max(500),
    notify: z.boolean().default(true),
  }), req.body);
  if (body.scheduledAt.getTime() < Date.now() - 5 * 60_000) throw new HttpError(400, 'Pick a date and time in the future');
  const students = await prisma.user.findMany({ where: { id: { in: [...new Set(body.studentIds)] }, role: 'STUDENT' }, select: { id: true, name: true } });
  if (!students.length) throw new HttpError(400, 'No students found');
  // Don't book the same student twice for the same open interview.
  const dupes = await prisma.interview.findMany({
    where: { studentId: { in: students.map((s) => s.id) }, status: 'SCHEDULED', company: body.company, jobRole: body.jobRole },
    select: { studentId: true },
  });
  const skip = new Set(dupes.map((d) => d.studentId));
  const fresh = students.filter((s) => !skip.has(s.id));
  const groupKey = fresh.length > 1 ? randomUUID() : null;
  const data = { company: body.company, jobRole: body.jobRole, scheduledAt: body.scheduledAt, mode: body.mode, location: body.location || null, notes: body.notes || null, groupKey, createdById: req.user.id };
  const created = await prisma.$transaction(fresh.map((s) => prisma.interview.create({ data: { ...data, studentId: s.id } })));
  if (created.length) {
    await audit(req, {
      action: 'interview.schedule', entity: 'interview', entityId: created.length === 1 ? created[0].id : null,
      summary: `Scheduled ${created.length} interview${created.length > 1 ? 's' : ''} with ${body.company} (${body.jobRole}) on ${fmtWhen(body.scheduledAt)}`,
      details: { students: fresh.map((s) => `${s.name} (#${s.id})`), mode: body.mode },
    });
  } else req.audited = true;
  if (body.notify) notifyInterviews(created, (i) => scheduledNotice(i));
  res.status(201).json({ scheduled: created.length, alreadyScheduled: skip.size, ids: created.map((c) => c.id) });
}));

// Change the details of a scheduled interview (reschedule, new venue or link).
r.patch('/interviews/:id', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const body = parse(Details.partial().extend({ notify: z.boolean().default(true) }), req.body);
  const before = await prisma.interview.findUnique({ where: { id }, include: { student: { select: { name: true } } } });
  if (!before) throw new HttpError(404, 'Interview not found');
  if (before.status !== 'SCHEDULED') throw new HttpError(400, 'Only a scheduled interview can be changed. Set it back to scheduled first.');
  const { notify, ...fields } = body;
  for (const k of ['location', 'notes']) if (fields[k] === '') fields[k] = null;
  if (fields.scheduledAt && fields.scheduledAt.getTime() < Date.now() - 5 * 60_000) throw new HttpError(400, 'Pick a date and time in the future');
  const changed = Object.fromEntries(Object.entries(fields).filter(([k, v]) => v !== undefined && String(before[k] ?? '') !== String(v ?? '')));
  if (!Object.keys(changed).length) return res.json(before);
  const updated = await prisma.interview.update({ where: { id }, data: changed });
  await audit(req, { action: 'interview.update', entity: 'interview', entityId: id, summary: `Updated interview of ${before.student.name} with ${updated.company}`, details: Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, { from: before[k], to: v }])) });
  if (notify && ['scheduledAt', 'mode', 'location', 'company', 'jobRole', 'notes'].some((k) => k in changed)) notifyInterviews([updated], (i) => scheduledNotice(i, { updated: true }));
  res.json(updated);
}));

// Record the result for one or many interviews: selected, rejected, cancelled
// (or back to scheduled to undo a mistake, which sends nothing).
r.post('/interviews/status', ah(async (req, res) => {
  const body = parse(z.object({
    ids: z.array(z.coerce.number().int()).min(1, 'Pick at least one interview').max(500),
    status: z.enum(['SCHEDULED', 'SELECTED', 'REJECTED', 'CANCELLED']),
    note: z.string().trim().max(2000).optional().nullable(),
    notify: z.boolean().default(true),
  }), req.body);
  const list = await prisma.interview.findMany({ where: { id: { in: body.ids } }, include: { student: { select: { name: true } } } });
  const toChange = list.filter((i) => i.status !== body.status);
  if (toChange.length) {
    const decided = body.status !== 'SCHEDULED';
    await prisma.interview.updateMany({
      where: { id: { in: toChange.map((i) => i.id) } },
      data: { status: body.status, decidedAt: decided ? new Date() : null, resultNote: decided ? body.note || null : null },
    });
    await audit(req, {
      action: `interview.${body.status.toLowerCase()}`, entity: 'interview', entityId: toChange.length === 1 ? toChange[0].id : null,
      summary: `Marked ${toChange.length} interview${toChange.length > 1 ? 's' : ''} as ${body.status.toLowerCase()}`,
      details: { interviews: toChange.map((i) => `${i.student.name}: ${i.company} (${i.jobRole})`), note: body.note || undefined },
    });
    if (decided && body.notify) {
      notifyInterviews(toChange.map((i) => ({ ...i, status: body.status, resultNote: body.note || null })), resultNotice);
    }
  } else req.audited = true;
  res.json({ updated: toChange.length, unchanged: list.length - toChange.length });
}));

export default r;
