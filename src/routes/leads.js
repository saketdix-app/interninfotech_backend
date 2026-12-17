import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole, has, withRole } from '../middleware/auth.js';
import { createLead } from '../services/leadIntake.js';
import { assignToCounsellor, assignToTelecaller } from '../services/leadAssignment.js';
import { notify } from '../services/notify.js';
import { sendWhatsAppText } from '../services/whatsapp.js';
import { sendEmail } from '../services/email.js';
import { audit } from '../services/audit.js';
import { assignEnrollmentNo } from '../services/enrollmentNo.js';
import { checkEnrollments, createEnrollments } from '../services/enrollments.js';
import { PlanFields } from '../services/feePlan.js';

const r = Router();
r.use(requireAuth, requireRole('TELECALLER', 'COUNSELLOR', 'SALES', 'MARKETING'));

export const STATUSES = ['NEW', 'CONTACTED', 'FOLLOW_UP', 'NOT_INTERESTED', 'READY_FOR_COUNSELLING', 'COUNSELLING', 'ENROLLED', 'LOST'];
const SEE_ALL = ['ADMIN', 'SALES', 'MARKETING'];

// Tele callers see only their leads; counsellors only leads handed to them.
// Someone who is both sees both sets.
export function leadScope(user) {
  if (has(user, ...SEE_ALL)) return {};
  const or = [];
  if (has(user, 'TELECALLER')) or.push({ telecallerId: user.id });
  if (has(user, 'COUNSELLOR')) or.push({ counsellorId: user.id });
  return or.length === 1 ? or[0] : { OR: or.length ? or : [{ id: -1 }] };
}
const scope = leadScope;

async function loadLead(req, id) {
  const lead = await prisma.lead.findFirst({ where: { id, ...scope(req.user) } });
  if (!lead) throw new HttpError(404, 'Lead not found');
  return lead;
}

const userSel = { select: { id: true, name: true } };

r.get('/', ah(async (req, res) => {
  const { status, source, enquiryType, q, page = 1, pageSize = 25, due, sort, dir } = req.query;
  const SORTS = { name: 'name', source: 'source', status: 'status', createdAt: 'createdAt', nextFollowUpAt: 'nextFollowUpAt', enquiryType: 'enquiryType', courseInterest: 'courseInterest' };
  const orderBy = SORTS[sort] ? [{ [SORTS[sort]]: dir === 'desc' ? 'desc' : 'asc' }, { id: 'desc' }] : [{ updatedAt: 'desc' }];
  const where = {
    ...scope(req.user),
    ...(status && { status: { in: String(status).split(',') } }),
    ...(source && { source }),
    ...(enquiryType && { enquiryType }),
    ...(due === '1' && { nextFollowUpAt: { lte: new Date() } }),
    ...(q && { AND: [{ OR: [{ name: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }, { organization: { contains: q } }] }] }),
  };
  const take = Math.min(Number(pageSize) || 25, 1000);
  const [items, total] = await Promise.all([
    prisma.lead.findMany({
      where, take, skip: (Math.max(Number(page), 1) - 1) * take,
      orderBy,
      include: { telecaller: userSel, counsellor: userSel },
    }),
    prisma.lead.count({ where }),
  ]);
  res.json({ items, total, page: Number(page), pageSize: take });
}));

r.get('/stats', ah(async (req, res) => {
  const where = scope(req.user);
  const [byStatus, bySource, byType, due] = await Promise.all([
    prisma.lead.groupBy({ by: ['status'], where, _count: { _all: true } }),
    prisma.lead.groupBy({ by: ['source'], where, _count: { _all: true } }),
    prisma.lead.groupBy({ by: ['enquiryType'], where, _count: { _all: true } }),
    prisma.lead.count({ where: { ...where, nextFollowUpAt: { lte: new Date() }, status: { notIn: ['ENROLLED', 'LOST', 'NOT_INTERESTED'] } } }),
  ]);
  const toObj = (arr, k) => Object.fromEntries(arr.map((x) => [x[k], x._count._all]));
  res.json({ byStatus: toObj(byStatus, 'status'), bySource: toObj(bySource, 'source'), byType: toObj(byType, 'enquiryType'), dueFollowUps: due });
}));

const LeadSchema = z.object({
  name: z.string().min(2),
  email: z.string().email().optional().or(z.literal('')),
  phone: z.string().optional(),
  city: z.string().optional(),
  source: z.enum(['WEBSITE', 'LINKEDIN', 'META', 'WHATSAPP', 'MANUAL', 'REFERRAL', 'WALK_IN', 'OTHER']).default('MANUAL'),
  enquiryType: z.enum(['INDIVIDUAL', 'COLLEGE', 'COMPANY']).default('INDIVIDUAL'),
  organization: z.string().optional(),
  designation: z.string().optional(),
  teamSize: z.coerce.number().int().optional(),
  courseInterest: z.string().optional(),
  message: z.string().optional(),
});

r.post('/', ah(async (req, res) => {
  const body = parse(LeadSchema, req.body);
  const keep = has(req.user, 'TELECALLER') && !has(req.user, ...SEE_ALL);
  const { lead } = await createLead(body, { actorId: req.user.id, autoAssign: !keep });
  // A tele caller adding a lead keeps it.
  if (keep) await prisma.lead.update({ where: { id: lead.id }, data: { telecallerId: req.user.id } });
  await audit(req, { action: 'lead.create', entity: 'lead', entityId: lead.id, summary: `Added lead "${lead.name}" (${lead.source.toLowerCase()})` });
  res.status(201).json(lead);
}));

// Pipeline board: leads grouped by status, newest activity first in each column.
r.get('/board', ah(async (req, res) => {
  const { source, enquiryType, q, mine } = req.query;
  const perColumn = Math.min(Number(req.query.perColumn) || 100, 300);
  const base = {
    ...scope(req.user),
    ...(source && { source }),
    ...(enquiryType && { enquiryType }),
    ...(mine === '1' && { OR: [{ telecallerId: req.user.id }, { counsellorId: req.user.id }] }),
    ...(q && { AND: [{ OR: [{ name: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }, { organization: { contains: q } }] }] }),
  };
  const columns = await Promise.all(STATUSES.map(async (status) => {
    const where = { ...base, status };
    const [items, total] = await Promise.all([
      prisma.lead.findMany({
        where, take: perColumn, orderBy: { updatedAt: 'desc' },
        select: {
          id: true, name: true, phone: true, email: true, organization: true, enquiryType: true, source: true,
          courseInterest: true, nextFollowUpAt: true, updatedAt: true, status: true, enrolledStudentId: true,
          telecaller: userSel, counsellor: userSel,
        },
      }),
      prisma.lead.count({ where }),
    ]);
    return { status, total, items };
  }));
  res.json({ columns });
}));

r.get('/:id', ah(async (req, res) => {
  const id = toInt(req.params.id);
  await loadLead(req, id);
  const lead = await prisma.lead.findUnique({
    where: { id },
    include: {
      telecaller: userSel, counsellor: userSel,
      enrolledStudent: { select: { id: true, name: true, email: true } },
      followUps: { include: { user: userSel }, orderBy: { createdAt: 'desc' } },
      activities: { include: { user: userSel }, orderBy: { createdAt: 'desc' } },
    },
  });
  res.json(lead);
}));

r.patch('/:id', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const lead = await loadLead(req, id);
  // Build the update schema without defaults so a partial update never resets source / enquiry type.
  const UpdateSchema = z.object(Object.fromEntries(Object.entries(LeadSchema.shape).map(([k, v]) => [k, (v.removeDefault ? v.removeDefault() : v).optional()])));
  const body = parse(UpdateSchema.extend({
    status: z.enum(['NEW', 'CONTACTED', 'FOLLOW_UP', 'NOT_INTERESTED', 'READY_FOR_COUNSELLING', 'COUNSELLING', 'ENROLLED', 'LOST']).optional(),
    nextFollowUpAt: z.coerce.date().optional().nullable(),
    note: z.string().optional(),
  }), req.body);
  const { note, ...data } = body;
  // Anyone who manages the lead (tele caller, counsellor, sales, marketing, admin) can move it to any
  // stage, including Enrolled. Every move is recorded on the lead and in the activity log.
  if (data.status && data.status !== lead.status && lead.status === 'ENROLLED' && lead.enrolledStudentId) {
    throw new HttpError(400, 'This lead already has a student account, so it stays in Enrolled');
  }

  const updated = await prisma.lead.update({ where: { id }, data });
  if (data.status && data.status !== lead.status) {
    await prisma.leadActivity.create({
      data: {
        leadId: id, userId: req.user.id, fromStatus: lead.status, toStatus: data.status, note,
        action: data.status === 'ENROLLED' && !lead.enrolledStudentId ? 'Marked enrolled (no student account created)' : 'Status changed',
      },
    });
    // Hand-off: once a lead is ready for counselling it goes to a counsellor automatically.
    if (data.status === 'READY_FOR_COUNSELLING' && !updated.counsellorId) {
      const c = await assignToCounsellor(id, req.user.id);
      if (!c) await prisma.leadActivity.create({ data: { leadId: id, action: 'No active counsellor available; waiting for assignment' } });
    }
  } else if (note) {
    await prisma.leadActivity.create({ data: { leadId: id, userId: req.user.id, action: 'Note', note } });
  }
  const statusText = data.status && data.status !== lead.status ? `: status ${lead.status.toLowerCase().replace(/_/g, ' ')} → ${data.status.toLowerCase().replace(/_/g, ' ')}` : '';
  await audit(req, { action: statusText ? 'lead.status' : 'lead.update', entity: 'lead', entityId: id, summary: `Updated lead "${lead.name}"${statusText}`, details: body });
  res.json(await prisma.lead.findUnique({ where: { id } }));
}));

// Admin: reassign manually (or re-run auto assignment).
r.post('/:id/assign', requireRole(), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const body = parse(z.object({
    telecallerId: z.coerce.number().int().optional().nullable(),
    counsellorId: z.coerce.number().int().optional().nullable(),
    auto: z.enum(['TELECALLER', 'COUNSELLOR']).optional(),
  }), req.body);
  if (body.auto === 'TELECALLER') await assignToTelecaller(id, req.user.id);
  else if (body.auto === 'COUNSELLOR') await assignToCounsellor(id, req.user.id);
  else {
    const data = {};
    if (body.telecallerId !== undefined) data.telecallerId = body.telecallerId;
    if (body.counsellorId !== undefined) data.counsellorId = body.counsellorId;
    await prisma.lead.update({ where: { id }, data });
    await prisma.leadActivity.create({ data: { leadId: id, userId: req.user.id, action: 'Manually reassigned' } });
    if (data.telecallerId) await notify(data.telecallerId, 'Lead assigned', `Lead #${id} has been assigned to you.`, `/portal/leads/${id}`);
    if (data.counsellorId) await notify(data.counsellorId, 'Lead assigned', `Lead #${id} has been assigned to you.`, `/portal/leads/${id}`);
  }
  await audit(req, { action: 'lead.assign', entity: 'lead', entityId: id, summary: `Reassigned lead #${id}${body.auto ? ` automatically to a ${body.auto.toLowerCase()}` : ''}`, details: body });
  res.json(await prisma.lead.findUnique({ where: { id } }));
}));

r.post('/:id/followups', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const lead = await loadLead(req, id);
  const body = parse(z.object({
    note: z.string().min(1),
    outcome: z.string().optional(),
    scheduledAt: z.coerce.date().optional().nullable(),
  }), req.body);
  const fu = await prisma.leadFollowUp.create({ data: { leadId: id, userId: req.user.id, ...body } });
  await audit(req, { action: 'lead.followup', entity: 'lead', entityId: id, summary: `Added follow-up on lead "${lead.name}"${body.scheduledAt ? ` for ${new Date(body.scheduledAt).toLocaleString('en-IN')}` : ''}` });
  await prisma.lead.update({
    where: { id },
    data: {
      nextFollowUpAt: body.scheduledAt ?? null,
      ...(body.scheduledAt && lead.status === 'NEW' && { status: 'FOLLOW_UP' }),
    },
  });
  res.status(201).json(fu);
}));

r.patch('/:id/followups/:fid', ah(async (req, res) => {
  const id = toInt(req.params.id);
  await loadLead(req, id);
  const body = parse(z.object({ completed: z.boolean() }), req.body);
  res.json(await prisma.leadFollowUp.update({ where: { id: toInt(req.params.fid) }, data: body }));
}));

// Counsellor enrolls the lead: creates (or reuses) the student account, enrollment and batch membership.
r.post('/:id/enroll', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const lead = await loadLead(req, id);
  if (lead.status === 'ENROLLED') throw new HttpError(400, 'Lead is already enrolled');
  const Course = z.object({
    courseId: z.coerce.number().int(),
    batchId: z.coerce.number().int().optional().nullable(),
    totalFee: z.coerce.number().nonnegative(),
    discount: z.coerce.number().nonnegative().default(0),
    ...PlanFields,
  });
  const body = parse(z.object({
    name: z.string().min(2),
    email: z.string().email(),
    phone: z.string().min(10),
    // Several courses at once; the single-course fields are still accepted.
    courses: z.array(Course).min(1).max(10).optional(),
    courseId: z.coerce.number().int().optional(),
    batchId: z.coerce.number().int().optional().nullable(),
    totalFee: z.coerce.number().nonnegative().optional(),
    discount: z.coerce.number().nonnegative().default(0),
    whatsappOptIn: z.boolean().default(true),
  }), req.body);
  const rows = body.courses || (body.courseId ? [parse(Course, body)] : []);
  if (!rows.length) throw new HttpError(400, 'Pick at least one course');

  const email = body.email.toLowerCase();
  let student = await prisma.user.findUnique({ where: { email } });
  let tempPassword = null;
  if (student && student.role !== 'STUDENT') throw new HttpError(409, 'This email belongs to a staff account');
  const batches = await checkEnrollments(student?.id, rows);
  if (!student) {
    tempPassword = `IIT@${crypto.randomInt(100000, 999999)}`;
    student = await prisma.user.create({
      data: {
        name: body.name, email, phone: body.phone, role: 'STUDENT', status: 'ACTIVE',
        passwordHash: await bcrypt.hash(tempPassword, 10),
        studentProfile: { create: { whatsappNumber: body.phone, whatsappOptIn: body.whatsappOptIn } },
      },
    });
    student.enrollmentNo = await assignEnrollmentNo(student.id);
  }
  const enrollments = await createEnrollments(student.id, rows, req.user.id, batches);
  const titles = enrollments.map((e) => e.course.title).join(', ');
  const enrollment = enrollments[0];
  await audit(req, { action: 'lead.enroll', entity: 'lead', entityId: id, summary: `Enrolled ${student.name} in ${titles} from lead #${id}`, details: { studentId: student.id, enrollments: rows } });
  await prisma.lead.update({ where: { id }, data: { status: 'ENROLLED', enrolledStudentId: student.id } });
  await prisma.leadActivity.create({
    data: { leadId: id, userId: req.user.id, action: `Enrolled in ${titles}`, fromStatus: lead.status, toStatus: 'ENROLLED' },
  });

  // Tell accounts there's a new enrollment to collect fees for.
  const accounts = await prisma.user.findMany({ where: { ...withRole('ACCOUNTS'), status: 'ACTIVE' }, select: { id: true } });
  await Promise.all(accounts.map((a) => notify(a.id, 'New enrollment', `${student.name} enrolled in ${titles}.`, `/portal/students/${student.id}`)));

  if (tempPassword) {
    const welcome = `Welcome to INTERNINFOTECH, ${student.name}! Your student portal login: ${process.env.FRONTEND_URL}/login  Email: ${email}  Password: ${tempPassword} (please change it after signing in).`;
    sendEmail({ to: email, subject: 'Welcome to INTERNINFOTECH - your student login', text: welcome }).catch(() => {});
    if (body.whatsappOptIn) sendWhatsAppText(body.phone, welcome).catch(() => {});
  }
  res.status(201).json({ student: { id: student.id, name: student.name, email }, enrollment, enrollments, tempPassword });
}));

export default r;
