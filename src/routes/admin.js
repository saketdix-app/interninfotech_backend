// Dashboard numbers for every role, plus admin views of integrations and message logs.
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse } from '../lib/http.js';
import { requireAuth, requireRole, has } from '../middleware/auth.js';
import { whatsappConfigured } from '../services/whatsapp.js';
import { s3Configured } from '../services/storage.js';
import { WHATSAPP_TEMPLATES } from '../services/studentNotify.js';
import { createLead } from '../services/leadIntake.js';
import { leadScope } from './leads.js';

const r = Router();
r.use(requireAuth);

r.get('/dashboard', ah(async (req, res) => {
  const { role, id } = req.user;
  const out = { role, roles: req.user.roles };
  const isAdmin = has(req.user, 'ADMIN');
  const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

  if (has(req.user, 'ADMIN', 'SALES', 'MARKETING', 'TELECALLER', 'COUNSELLOR')) {
    const scope = leadScope(req.user);
    const [total, newThisMonth, open, enrolled, due] = await Promise.all([
      prisma.lead.count({ where: scope }),
      prisma.lead.count({ where: { ...scope, createdAt: { gte: startOfMonth } } }),
      prisma.lead.count({ where: { ...scope, status: { notIn: ['ENROLLED', 'LOST', 'NOT_INTERESTED'] } } }),
      prisma.lead.count({ where: { ...scope, status: 'ENROLLED' } }),
      prisma.lead.count({ where: { ...scope, nextFollowUpAt: { lte: new Date() }, status: { notIn: ['ENROLLED', 'LOST', 'NOT_INTERESTED'] } } }),
    ]);
    out.leads = { total, newThisMonth, open, enrolled, dueFollowUps: due };
  }
  if (has(req.user, 'ADMIN', 'ACCOUNTS')) {
    const [students, collected, monthCollected, pending, fees] = await Promise.all([
      prisma.user.count({ where: { role: 'STUDENT' } }),
      prisma.payment.aggregate({ where: { status: 'PAID' }, _sum: { amount: true } }),
      prisma.payment.aggregate({ where: { status: 'PAID', paidAt: { gte: startOfMonth } }, _sum: { amount: true } }),
      prisma.payment.count({ where: { status: 'PENDING' } }),
      prisma.enrollment.aggregate({ where: { status: { not: 'DROPPED' } }, _sum: { totalFee: true, discount: true } }),
    ]);
    const net = Number(fees._sum.totalFee || 0) - Number(fees._sum.discount || 0);
    out.fees = {
      students, collected: Number(collected._sum.amount || 0), collectedThisMonth: Number(monthCollected._sum.amount || 0),
      pendingPayments: pending, outstanding: Math.max(0, net - Number(collected._sum.amount || 0)),
    };
  }
  if (has(req.user, 'ADMIN', 'FACULTY')) {
    const where = isAdmin ? {} : { facultyId: id };
    const [batches, students, contents] = await Promise.all([
      prisma.batch.count({ where: { ...where, isActive: true } }),
      prisma.batchStudent.count({ where: { batch: where } }),
      prisma.content.count({ where: isAdmin ? {} : { uploadedById: id } }),
    ]);
    out.teaching = { batches, students, contents };
  }
  if (has(req.user, 'ADMIN', 'EXAM_COORDINATOR')) {
    const now = new Date();
    const [upcoming, drafts, submitted, passed] = await Promise.all([
      prisma.exam.count({ where: { status: 'SCHEDULED', startAt: { gt: now } } }),
      prisma.exam.count({ where: { status: 'DRAFT' } }),
      prisma.examAttempt.count({ where: { submittedAt: { not: null } } }),
      prisma.examAttempt.count({ where: { passed: true } }),
    ]);
    out.exams = { upcoming, drafts, submitted, passed };
  }
  if (has(req.user, 'ADMIN', 'TPO')) {
    const now = new Date();
    const doneBatch = { OR: [{ isActive: false }, { endDate: { lt: now } }] };
    const [ready, certified, upcoming, selected, rejected, placed] = await Promise.all([
      prisma.user.count({ where: { role: 'STUDENT', status: { not: 'DISABLED' }, certificates: { some: {} }, batchMemberships: { some: { batch: doneBatch } } } }),
      prisma.user.count({ where: { role: 'STUDENT', status: { not: 'DISABLED' }, certificates: { some: {} } } }),
      prisma.interview.count({ where: { status: 'SCHEDULED', scheduledAt: { gte: now } } }),
      prisma.interview.count({ where: { status: 'SELECTED' } }),
      prisma.interview.count({ where: { status: 'REJECTED' } }),
      prisma.user.count({ where: { role: 'STUDENT', interviews: { some: { status: 'SELECTED' } } } }),
    ]);
    const awaitingResult = await prisma.interview.count({ where: { status: 'SCHEDULED', scheduledAt: { lt: now } } });
    out.placements = { ready, certified, upcoming, awaitingResult, selected, rejected, placed };
  }
  if (isAdmin) {
    out.pendingApprovals = await prisma.user.count({ where: { status: 'PENDING' } });
  }
  if (has(req.user, 'STUDENT')) {
    const [memberships, contents, enrollments] = await Promise.all([
      prisma.batchStudent.findMany({ where: { studentId: id }, include: { batch: { select: { id: true, name: true, timing: true, isActive: true, courseId: true } } } }),
      prisma.contentBatch.count({ where: { batch: { students: { some: { studentId: id } } } } }),
      prisma.enrollment.findMany({ where: { studentId: id }, include: { course: { select: { title: true } }, payments: { where: { status: 'PAID' } } }, orderBy: { createdAt: 'asc' } }),
    ]);
    const batches = memberships.filter((m) => m.batch.isActive).length;
    // One line per course with its own batches and balance; totals add up the per-course balances.
    const courses = enrollments.map((e) => {
      const net = Number(e.totalFee) - Number(e.discount);
      const paidHere = e.payments.reduce((a, p) => a + Number(p.amount), 0);
      return {
        id: e.id, title: e.course.title, status: e.status, paid: paidHere, balance: Math.max(0, net - paidHere),
        batches: memberships.filter((m) => m.batch.isActive && (m.batch.courseId === e.courseId || m.batchId === e.batchId)).map((m) => ({ name: m.batch.name, timing: m.batch.timing })),
      };
    });
    const paid = courses.reduce((s, c) => s + c.paid, 0);
    const feeBalance = courses.reduce((s, c) => s + c.balance, 0);
    const { studentExamWhere } = await import('../services/exams.js');
    const exams = await prisma.exam.findMany({ where: { ...studentExamWhere(id), status: 'SCHEDULED' }, select: { id: true, startAt: true, joinWindowMinutes: true, attempts: { where: { studentId: id }, select: { id: true } } } });
    const openExams = exams.filter((e) => !e.attempts.length && e.startAt && Date.now() <= e.startAt.getTime() + e.joinWindowMinutes * 60000).length;
    const upcomingInterviews = await prisma.interview.count({ where: { studentId: id, status: 'SCHEDULED', scheduledAt: { gte: new Date() } } });
    out.student = { batches, contents, courses, feeBalance, feePaid: paid, openExams, upcomingInterviews, enrollmentNo: req.user.enrollmentNo };
  }
  res.json(out);
}));

r.get('/integrations', requireRole('MARKETING'), ah(async (_req, res) => {
  const base = process.env.PUBLIC_API_URL || 'http://localhost:4000';
  const [events, messages] = await Promise.all([
    prisma.webhookEvent.findMany({ orderBy: { createdAt: 'desc' }, take: 30 }),
    prisma.messageLog.findMany({ orderBy: { createdAt: 'desc' }, take: 30 }),
  ]);
  res.json({
    integrations: [
      { key: 'META', name: 'Meta Lead Ads (Facebook & Instagram)', live: Boolean(process.env.META_PAGE_ACCESS_TOKEN), url: `${base}/api/webhooks/meta`, needs: ['META_VERIFY_TOKEN', 'META_APP_SECRET', 'META_PAGE_ACCESS_TOKEN'] },
      { key: 'WHATSAPP', name: 'WhatsApp Cloud API (incoming leads + receipts)', live: whatsappConfigured(), url: `${base}/api/webhooks/whatsapp`, needs: ['WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_RECEIPT_TEMPLATE'] },
      { key: 'LINKEDIN', name: 'LinkedIn Lead Gen Forms (via Zapier / Make)', live: Boolean(process.env.LEAD_WEBHOOK_SECRET), url: `${base}/api/webhooks/linkedin`, needs: ['LEAD_WEBHOOK_SECRET (send as x-webhook-secret header)'] },
      { key: 'EMAIL', name: 'Email (SMTP) for receipts and notices', live: Boolean(process.env.SMTP_HOST), url: null, needs: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] },
      { key: 'S3', name: 'Amazon S3 for videos, audio, images and files', live: s3Configured(), url: null, needs: ['AWS_REGION', 'S3_BUCKET', 'EC2 instance role (or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY)'] },
    ],
    whatsappSender: process.env.WHATSAPP_BUSINESS_NUMBER || null,
    templates: [
      { key: 'WHATSAPP_RECEIPT_TEMPLATE', label: 'Fee paid / receipt', set: Boolean(process.env.WHATSAPP_RECEIPT_TEMPLATE) },
      ...Object.entries(WHATSAPP_TEMPLATES).map(([k, env]) => ({ key: env, label: k.replace(/_/g, ' ').toLowerCase(), set: Boolean(process.env[env]) })),
    ],
    events, messages,
  });
}));

// Create a sample lead as if it came from an integration, to try the flow without real accounts.
r.post('/integrations/test-lead', requireRole('MARKETING'), ah(async (req, res) => {
  const { source } = parse(z.object({ source: z.enum(['META', 'LINKEDIN', 'WHATSAPP', 'WEBSITE']) }), req.body);
  const n = Math.floor(Math.random() * 9000) + 1000;
  const samples = {
    META: { name: `Meta Test ${n}`, email: `meta${n}@example.com`, phone: `98${String(n).padStart(8, '0')}`, courseInterest: 'AWS Cloud', campaign: 'Test campaign' },
    LINKEDIN: { name: `LinkedIn Test ${n}`, email: `li${n}@example.com`, phone: `97${String(n).padStart(8, '0')}`, enquiryType: 'COMPANY', organization: 'Acme Pvt Ltd', designation: 'HR Manager', courseInterest: 'DevOps corporate training' },
    WHATSAPP: { name: `WhatsApp Test ${n}`, phone: `+9196${String(n).padStart(8, '0')}`, message: 'Hi, I want course details' },
    WEBSITE: { name: `Website Test ${n}`, email: `web${n}@example.com`, phone: `95${String(n).padStart(8, '0')}`, enquiryType: 'COLLEGE', organization: 'Sample Engineering College', courseInterest: 'Python workshop' },
  };
  const { lead } = await createLead({ ...samples[source], source, externalId: `test-${Date.now()}` });
  res.status(201).json(lead);
}));


/* ---------- Admin insights: charts, KPI trends and recent activity ---------- */
const DAY = 24 * 60 * 60 * 1000;
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
function lastMonths(n) {
  const out = []; const now = new Date();
  for (let k = n - 1; k >= 0; k -= 1) out.push(monthKey(new Date(now.getFullYear(), now.getMonth() - k, 1)));
  return out;
}

r.get('/insights', requireRole('ACCOUNTS', 'SALES', 'MARKETING'), ah(async (req, res) => {
  req.audited = true;
  const now = new Date();
  const today = new Date(now.toDateString());
  const yesterday = new Date(today.getTime() - DAY);
  const weekAgo = new Date(today.getTime() - 6 * DAY);
  const twoWeeksAgo = new Date(today.getTime() - 13 * DAY);
  const months = lastMonths(6);
  const since = new Date(now.getFullYear(), now.getMonth() - 5, 1);
  const seeLeads = has(req.user, 'ADMIN', 'SALES', 'MARKETING');
  const seeFees = has(req.user, 'ADMIN', 'ACCOUNTS');
  const out = {};

  if (seeLeads) {
    const open = { notIn: ['ENROLLED', 'LOST', 'NOT_INTERESTED'] };
    const [bySource, byStage, newToday, newYesterday, newWeek, newPrevWeek, due, leadsSince] = await Promise.all([
      prisma.lead.groupBy({ by: ['source'], _count: { _all: true } }),
      prisma.lead.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.lead.count({ where: { createdAt: { gte: today } } }),
      prisma.lead.count({ where: { createdAt: { gte: yesterday, lt: today } } }),
      prisma.lead.count({ where: { createdAt: { gte: weekAgo } } }),
      prisma.lead.count({ where: { createdAt: { gte: twoWeeksAgo, lt: weekAgo } } }),
      prisma.lead.count({ where: { nextFollowUpAt: { lte: now }, status: open } }),
      prisma.lead.findMany({ where: { createdAt: { gte: since } }, select: { createdAt: true, status: true } }),
    ]);
    out.leads = {
      bySource: bySource.map((x) => ({ key: x.source, count: x._count._all })).sort((a, b) => b.count - a.count),
      byStage: byStage.map((x) => ({ key: x.status, count: x._count._all })),
      perMonth: months.map((m) => ({ month: m, count: leadsSince.filter((l) => monthKey(l.createdAt) === m).length })),
      newToday, newYesterday, newWeek, newPrevWeek, followUpsDue: due,
    };
  }

  if (seeFees) {
    const [enrollments, payments, installments, collectedWeek, collectedPrevWeek, pendingPayments] = await Promise.all([
      prisma.enrollment.findMany({ where: { createdAt: { gte: since } }, select: { createdAt: true } }),
      prisma.payment.findMany({ where: { status: 'PAID', paidAt: { gte: since } }, select: { paidAt: true, amount: true } }),
      prisma.feeInstallment.findMany({
        where: { enrollment: { status: 'ACTIVE' } },
        select: { id: true, amount: true, dueDate: true, enrollmentId: true, enrollment: { select: { studentId: true } } },
      }),
      prisma.payment.aggregate({ where: { status: 'PAID', paidAt: { gte: weekAgo } }, _sum: { amount: true } }),
      prisma.payment.aggregate({ where: { status: 'PAID', paidAt: { gte: twoWeeksAgo, lt: weekAgo } }, _sum: { amount: true } }),
      prisma.payment.count({ where: { status: 'PENDING' } }),
    ]);
    // Work out which installments are overdue: payments cover the oldest due date first.
    const paidBy = await prisma.payment.groupBy({ by: ['enrollmentId'], where: { status: 'PAID', enrollmentId: { in: [...new Set(installments.map((i) => i.enrollmentId))] } }, _sum: { amount: true } });
    const paidMap = new Map(paidBy.map((x) => [x.enrollmentId, Number(x._sum.amount || 0)]));
    const byEnrollment = new Map();
    for (const i of installments) { if (!byEnrollment.has(i.enrollmentId)) byEnrollment.set(i.enrollmentId, []); byEnrollment.get(i.enrollmentId).push(i); }
    let overdueAmount = 0; const overdueStudents = new Set();
    const duePerMonth = new Map();
    for (const [eid, list] of byEnrollment) {
      let left = paidMap.get(eid) || 0;
      for (const i of list.sort((a, b) => a.dueDate - b.dueDate)) {
        const amt = Number(i.amount); const covered = Math.min(amt, Math.max(0, left)); left -= covered;
        const k = monthKey(i.dueDate); duePerMonth.set(k, (duePerMonth.get(k) || 0) + amt);
        if (amt - covered > 0.009 && i.dueDate < today) { overdueAmount += amt - covered; overdueStudents.add(i.enrollment.studentId); }
      }
    }
    out.fees = {
      perMonth: months.map((m) => ({
        month: m,
        collected: payments.filter((p) => p.paidAt && monthKey(p.paidAt) === m).reduce((a, p) => a + Number(p.amount), 0),
        due: duePerMonth.get(m) || 0,
      })),
      enrollmentsPerMonth: months.map((m) => ({ month: m, count: enrollments.filter((e) => monthKey(e.createdAt) === m).length })),
      overdueAmount, overdueStudents: overdueStudents.size, pendingPayments,
      collectedWeek: Number(collectedWeek._sum.amount || 0), collectedPrevWeek: Number(collectedPrevWeek._sum.amount || 0),
    };
  }

  if (has(req.user, 'ADMIN')) {
    const [batches, upcomingExams, recent] = await Promise.all([
      prisma.batch.findMany({ where: { isActive: true }, select: { id: true, name: true, course: { select: { title: true } }, _count: { select: { students: true } } }, orderBy: { createdAt: 'desc' }, take: 12 }),
      prisma.exam.findMany({ where: { status: 'SCHEDULED', OR: [{ startAt: { gte: now, lte: new Date(now.getTime() + 7 * DAY) } }] }, select: { id: true, title: true, startAt: true }, orderBy: { startAt: 'asc' }, take: 5 }),
      prisma.auditLog.findMany({ where: { NOT: [{ action: { startsWith: 'auth.' } }, { entity: 'me' }] }, orderBy: { createdAt: 'desc' }, take: 8, select: { id: true, userName: true, userRole: true, action: true, entity: true, entityId: true, summary: true, createdAt: true } }),
    ]);
    out.batches = batches.map((b) => ({ id: b.id, name: b.name, course: b.course?.title || null, students: b._count.students })).sort((a, b) => b.students - a.students);
    out.upcomingExams = upcomingExams;
    out.activity = recent;
  }
  res.json(out);
}));

/* ---------- Quick search (Ctrl+K) across what this person may see ---------- */
r.get('/search', ah(async (req, res) => {
  req.audited = true;
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ students: [], leads: [], batches: [], receipts: [] });
  const like = { contains: q };
  const u = req.user;
  const [students, leads, batches, receipts] = await Promise.all([
    has(u, 'ADMIN', 'ACCOUNTS', 'COUNSELLOR', 'FACULTY')
      ? prisma.user.findMany({
        where: {
          role: 'STUDENT', OR: [{ name: like }, { email: like }, { phone: like }, { enrollmentNo: like }],
          ...(!has(u, 'ADMIN', 'ACCOUNTS', 'COUNSELLOR') && { batchMemberships: { some: { batch: { facultyId: u.id } } } }),
        },
        select: { id: true, name: true, email: true, phone: true, enrollmentNo: true }, take: 6,
      }) : [],
    has(u, 'ADMIN', 'TELECALLER', 'COUNSELLOR', 'SALES', 'MARKETING')
      ? prisma.lead.findMany({
        where: { AND: [leadScope(u), { OR: [{ name: like }, { email: like }, { phone: like }, { organization: like }] }] },
        select: { id: true, name: true, phone: true, status: true }, take: 6, orderBy: { updatedAt: 'desc' },
      }) : [],
    has(u, 'ADMIN', 'COUNSELLOR', 'ACCOUNTS', 'FACULTY')
      ? prisma.batch.findMany({
        where: { name: like, ...(!has(u, 'ADMIN', 'COUNSELLOR', 'ACCOUNTS') && { facultyId: u.id }) },
        select: { id: true, name: true, isActive: true, _count: { select: { students: true } } }, take: 5,
      }) : [],
    has(u, 'ADMIN', 'ACCOUNTS')
      ? prisma.receipt.findMany({
        where: { receiptNumber: like },
        select: { id: true, receiptNumber: true, payment: { select: { amount: true, studentId: true, student: { select: { name: true } } } } }, take: 5,
      }) : [],
  ]);
  res.json({
    students, leads, batches: batches.map((b) => ({ id: b.id, name: b.name, isActive: b.isActive, students: b._count.students })),
    receipts: receipts.map((x) => ({ id: x.id, receiptNumber: x.receiptNumber, amount: Number(x.payment.amount), studentId: x.payment.studentId, student: x.payment.student?.name })),
  });
}));

export default r;
