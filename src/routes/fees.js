// Accounts: students, enrollments, payments and receipts.
import { Router } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole, has } from '../middleware/auth.js';
import { issueReceipt, RECEIPT_DIR } from '../services/receipts.js';
import { sendWhatsAppDocument } from '../services/whatsapp.js';
import { audit } from '../services/audit.js';
import { withCoverage, installmentsForEnrollment, sendFeeReminder } from '../services/feeSchedule.js';
import { PlanFields } from '../services/feePlan.js';
import { checkEnrollments, createEnrollments, addEnrollmentBatch } from '../services/enrollments.js';

const r = Router();
r.use(requireAuth);

const money = (v) => Number(v || 0);

// Totals per enrollment, then across them. Balance is summed per course, so an overpayment
// on one course never hides what is still owed on another.
function feeOf(e) {
  const net = money(e.totalFee) - money(e.discount);
  let paid = 0; let pending = 0;
  for (const p of e.payments || []) {
    if (p.status === 'PAID') paid += money(p.amount);
    if (p.status === 'PENDING') pending += money(p.amount);
  }
  // Overdue: what fell due before today (installment dates) and is not yet covered by payments.
  const today = new Date(new Date().toDateString());
  const dueSoFar = e.status === 'ACTIVE' ? (e.installments || []).filter((i) => new Date(i.dueDate) < today).reduce((a, i) => a + money(i.amount), 0) : 0;
  return { net, paid, pendingVerification: pending, balance: Math.max(0, net - paid), overdue: Math.max(0, Math.min(dueSoFar, net) - paid) };
}
function summarize(enrollments) {
  const t = { net: 0, paid: 0, pendingVerification: 0, balance: 0, overdue: 0, courses: 0 };
  for (const e of enrollments) {
    const f = feeOf(e);
    t.net += f.net; t.paid += f.paid; t.pendingVerification += f.pendingVerification; t.balance += f.balance; t.overdue += f.overdue; t.courses += 1;
  }
  return t;
}

/* ---------- Students (accounts, admin, counsellor) ---------- */
r.get('/students', requireRole('ACCOUNTS', 'COUNSELLOR', 'FACULTY'), ah(async (req, res) => {
  const { q, feeStatus, batchId, notInBatch, status } = req.query;
  const students = await prisma.user.findMany({
    where: {
      role: 'STUDENT',
      ...(status && { status }),
      ...(q && { OR: [{ name: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }, { enrollmentNo: { contains: q } }] }),
      ...(batchId && { batchMemberships: { some: { batchId: Number(batchId) } } }),
      ...(notInBatch && { batchMemberships: { none: { batchId: Number(notInBatch) } } }),
    },
    orderBy: { createdAt: 'desc' },
    include: {
      enrollments: { include: { course: { select: { title: true } }, payments: { select: { amount: true, status: true } }, installments: { select: { amount: true, dueDate: true } } } },
      batchMemberships: { include: { batch: { select: { id: true, name: true, isActive: true } } } },
      studentProfile: { select: { whatsappOptIn: true, whatsappNumber: true, emailNotifications: true } },
    },
  });
  const isFaculty = !has(req.user, 'ADMIN', 'ACCOUNTS', 'COUNSELLOR');
  let rows = students.map((s) => ({
    id: s.id, name: s.name, enrollmentNo: s.enrollmentNo, email: s.email, phone: s.phone, status: s.status, createdAt: s.createdAt,
    courses: s.enrollments.map((e) => e.course.title),
    batches: s.batchMemberships.map((b) => b.batch),
    whatsapp: Boolean(s.studentProfile?.whatsappOptIn && (s.studentProfile.whatsappNumber || s.phone)),
    emailOn: s.studentProfile?.emailNotifications !== false,
    ...(!isFaculty && { fees: summarize(s.enrollments) }),
  }));
  if (feeStatus === 'due') rows = rows.filter((s) => s.fees?.balance > 0);
  if (feeStatus === 'overdue') rows = rows.filter((s) => s.fees?.overdue > 0);
  if (feeStatus === 'clear') rows = rows.filter((s) => s.fees && s.fees.net > 0 && s.fees.balance === 0);
  res.json(rows);
}));

r.get('/students/:id', requireRole('ACCOUNTS', 'COUNSELLOR'), ah(async (req, res) => {
  const s = await prisma.user.findFirst({
    where: { id: toInt(req.params.id), role: 'STUDENT' },
    include: {
      studentProfile: true,
      enrollments: {
        include: { course: true, batch: true, installments: { orderBy: { dueDate: 'asc' } }, payments: { include: { receipt: true, recordedBy: { select: { name: true } } }, orderBy: { createdAt: 'desc' } } },
        orderBy: { createdAt: 'desc' },
      },
      batchMemberships: { include: { batch: { include: { course: { select: { title: true } } } } } },
    },
  });
  if (!s) throw new HttpError(404, 'Student not found');
  const { passwordHash, ...student } = s;
  student.enrollments = student.enrollments.map((e) => ({
    ...e, fees: feeOf(e), batches: s.batchMemberships.filter((m) => m.batch.courseId === e.courseId || m.batchId === e.batchId).map((m) => m.batch),
    installments: withCoverage(e.installments, e.payments.filter((p) => p.status === 'PAID').reduce((a, p) => a + money(p.amount), 0)),
  }));
  res.json({ ...student, fees: summarize(s.enrollments) });
}));

// Quick edit of a student's contact details (from the side panel or the student page).
const StudentEditSchema = z.object({
  name: z.string().trim().min(2).optional(),
  phone: z.string().trim().regex(/^\+?\d[\d\s-]{8,15}$/, 'Phone number looks wrong').optional(),
  city: z.string().trim().max(80).optional().nullable(),
  whatsappNumber: z.string().trim().max(20).optional().nullable(),
  parentName: z.string().trim().max(120).optional().nullable(),
  parentPhone: z.string().trim().max(20).optional().nullable(),
  parentEmail: z.string().trim().email().optional().nullable().or(z.literal('')),
});
r.patch('/students/:id', requireRole('ACCOUNTS', 'COUNSELLOR'), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const s = await prisma.user.findFirst({ where: { id, role: 'STUDENT' }, select: { id: true, name: true } });
  if (!s) throw new HttpError(404, 'Student not found');
  const { name, phone, ...profile } = parse(StudentEditSchema, req.body);
  for (const k of Object.keys(profile)) if (profile[k] === '') profile[k] = null;
  await prisma.user.update({ where: { id }, data: { ...(name && { name }), ...(phone && { phone }) } });
  if (Object.keys(profile).length) {
    await prisma.studentProfile.upsert({ where: { userId: id }, update: profile, create: { userId: id, ...profile } });
  }
  const changed = Object.keys(req.body).filter((k) => k in StudentEditSchema.shape);
  await audit(req, { action: 'student.update', entity: 'student', entityId: id, summary: `Updated ${s.name}'s details (${changed.join(', ')})` });
  res.json({ ok: true });
}));

// Recent changes to one student (payments, enrollments, batches, notices), for the student page timeline.
r.get('/students/:id/activity', requireRole('ACCOUNTS', 'COUNSELLOR'), ah(async (req, res) => {
  req.audited = true;
  const id = toInt(req.params.id);
  const [logs, payments, enrollments, places] = await Promise.all([
    prisma.auditLog.findMany({ where: { entity: 'student', entityId: id }, orderBy: { createdAt: 'desc' }, take: 30, select: { id: true, userName: true, summary: true, createdAt: true } }),
    prisma.payment.findMany({ where: { studentId: id }, orderBy: { createdAt: 'desc' }, take: 30, include: { recordedBy: { select: { name: true } }, enrollment: { select: { course: { select: { title: true } } } }, receipt: { select: { receiptNumber: true } } } }),
    prisma.enrollment.findMany({ where: { studentId: id }, include: { course: { select: { title: true } }, createdBy: { select: { name: true } } } }),
    prisma.batchStudent.findMany({ where: { studentId: id }, include: { batch: { select: { name: true } } } }),
  ]);
  const items = [
    ...logs.map((l) => ({ key: `a${l.id}`, kind: 'note', at: l.createdAt, by: l.userName, text: l.summary })),
    ...payments.map((p) => ({
      key: `p${p.id}`, kind: p.status === 'PAID' ? 'paid' : p.status === 'PENDING' ? 'pending' : 'other', at: p.paidAt || p.createdAt, by: p.recordedBy?.name,
      text: `${p.status === 'PAID' ? 'Paid' : p.status === 'PENDING' ? 'Payment waiting for verification:' : `Payment ${p.status.toLowerCase()}:`} Rs ${Number(p.amount).toLocaleString('en-IN')} by ${p.mode.replace('_', ' ').toLowerCase()}${p.enrollment ? ` for ${p.enrollment.course.title}` : ''}${p.receipt ? ` (receipt ${p.receipt.receiptNumber})` : ''}`,
    })),
    ...enrollments.map((e) => ({ key: `e${e.id}`, kind: 'enroll', at: e.createdAt, by: e.createdBy?.name, text: `Enrolled in ${e.course.title}${e.status !== 'ACTIVE' ? ` (now ${e.status.toLowerCase()})` : ''}` })),
    ...places.map((x) => ({ key: `b${x.id}`, kind: 'batch', at: x.joinedAt, text: `Added to batch ${x.batch.name}` })),
  ].filter((x) => x.at).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40);
  res.json(items);
}));

const EnrollmentSchema = z.object({
  courseId: z.coerce.number().int(),
  batchId: z.coerce.number().int().optional().nullable(),
  totalFee: z.coerce.number().nonnegative(),
  discount: z.coerce.number().nonnegative().default(0),
});
const NewEnrollmentSchema = EnrollmentSchema.extend(PlanFields);

r.post('/students/:id/enrollments', requireRole('ACCOUNTS', 'COUNSELLOR'), ah(async (req, res) => {
  const studentId = toInt(req.params.id);
  const body = parse(NewEnrollmentSchema, req.body);
  const student = await prisma.user.findFirst({ where: { id: studentId, role: 'STUDENT' }, select: { name: true } });
  if (!student) throw new HttpError(404, 'Student not found');
  const batches = await checkEnrollments(studentId, [body]);
  const [e] = await createEnrollments(studentId, [body], req.user.id, batches);
  await audit(req, { action: 'enrollment.create', entity: 'student', entityId: studentId, summary: `Enrolled ${student.name} in ${e.course.title} (fee ${body.totalFee}, discount ${body.discount})` });
  res.status(201).json(e);
}));

// Another batch for the same enrollment (a student can sit in several batches of one course).
r.post('/enrollments/:id/batches', requireRole('ACCOUNTS', 'COUNSELLOR'), ah(async (req, res) => {
  const { batchId } = parse(z.object({ batchId: z.coerce.number().int() }), req.body);
  const { enrollment: e, batch, added } = await addEnrollmentBatch(toInt(req.params.id), batchId);
  if (!added) throw new HttpError(409, `${e.student.name} is already in ${batch.name}`);
  await audit(req, { action: 'batch.addStudents', entity: 'batch', entityId: batch.id, summary: `Added ${e.student.name} to batch ${batch.name} (${e.course.title})` });
  res.status(201).json({ ok: true });
}));

r.delete('/enrollments/:id/batches/:batchId', requireRole('ACCOUNTS', 'COUNSELLOR'), ah(async (req, res) => {
  const e = await prisma.enrollment.findUnique({ where: { id: toInt(req.params.id) }, include: { student: { select: { name: true } } } });
  if (!e) throw new HttpError(404, 'Enrollment not found');
  const batchId = toInt(req.params.batchId);
  const batch = await prisma.batch.findUnique({ where: { id: batchId } });
  await prisma.batchStudent.deleteMany({ where: { batchId, studentId: e.studentId } });
  if (e.batchId === batchId) {
    const other = await prisma.batchStudent.findFirst({ where: { studentId: e.studentId, batch: { courseId: e.courseId } } });
    await prisma.enrollment.update({ where: { id: e.id }, data: { batchId: other?.batchId ?? null } });
  }
  await audit(req, { action: 'batch.removeStudent', entity: 'batch', entityId: batchId, summary: `Removed ${e.student.name} from batch ${batch?.name || batchId}` });
  res.json({ ok: true });
}));

r.patch('/enrollments/:id', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const body = parse(EnrollmentSchema.partial().extend({ status: z.enum(['ACTIVE', 'COMPLETED', 'DROPPED']).optional() }), req.body);
  const id = toInt(req.params.id);
  const before = await prisma.enrollment.findUnique({ where: { id } });
  if (!before) throw new HttpError(404, 'Enrollment not found');
  if (body.batchId && body.batchId !== before.batchId) await addEnrollmentBatch(id, body.batchId);
  const e = await prisma.enrollment.update({ where: { id }, data: body, include: { course: true, student: { select: { name: true } } } });
  await audit(req, { action: 'enrollment.update', entity: 'student', entityId: e.studentId, summary: `Updated ${e.student.name}'s ${e.course.title} enrollment`, details: body });
  res.json(e);
}));

/* ---------- Fee installments (due dates) ---------- */
r.get('/enrollments/:id/installments', requireRole('ACCOUNTS', 'COUNSELLOR'), ah(async (req, res) => {
  res.json(await installmentsForEnrollment(toInt(req.params.id)));
}));

r.post('/enrollments/:id/installments', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const enrollmentId = toInt(req.params.id);
  const { installments } = parse(z.object({
    installments: z.array(z.object({ amount: z.coerce.number().positive(), dueDate: z.coerce.date(), note: z.string().optional().nullable() })).min(1).max(24),
  }), req.body);
  const e = await prisma.enrollment.findUnique({ where: { id: enrollmentId }, include: { course: true, student: { select: { name: true } } } });
  if (!e) throw new HttpError(404, 'Enrollment not found');
  await prisma.feeInstallment.createMany({ data: installments.map((i) => ({ ...i, enrollmentId })) });
  await audit(req, {
    action: 'fees.schedule', entity: 'student', entityId: e.studentId,
    summary: `Added ${installments.length} fee due date${installments.length > 1 ? 's' : ''} for ${e.student.name} (${e.course.title})`,
    details: { installments: installments.map((i) => ({ amount: i.amount, dueDate: i.dueDate.toISOString().slice(0, 10) })) },
  });
  res.status(201).json(await installmentsForEnrollment(enrollmentId));
}));

r.delete('/installments/:id', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const inst = await prisma.feeInstallment.findUnique({ where: { id: toInt(req.params.id) }, include: { enrollment: { include: { student: { select: { name: true } } } } } });
  if (!inst) throw new HttpError(404, 'Due date not found');
  await prisma.feeInstallment.delete({ where: { id: inst.id } });
  await audit(req, { action: 'fees.schedule_delete', entity: 'student', entityId: inst.enrollment.studentId, summary: `Removed a fee due date of ${money(inst.amount)} (${inst.dueDate.toISOString().slice(0, 10)}) for ${inst.enrollment.student.name}` });
  res.json({ ok: true });
}));

// Send the fee due reminder now instead of waiting for the automatic one.
r.post('/installments/:id/remind', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const inst = await prisma.feeInstallment.findUnique({ where: { id: toInt(req.params.id) }, include: { enrollment: { include: { course: true, student: { select: { name: true } } } } } });
  if (!inst) throw new HttpError(404, 'Due date not found');
  const state = (await installmentsForEnrollment(inst.enrollmentId)).find((i) => i.id === inst.id);
  if (!state || state.outstanding <= 0) throw new HttpError(400, 'This installment is already paid');
  const result = await sendFeeReminder(state, inst.enrollment);
  await audit(req, { action: 'fees.remind', entity: 'student', entityId: inst.enrollment.studentId, summary: `Sent fee reminder to ${inst.enrollment.student.name} for ${state.outstanding}`, details: result });
  res.json(result);
}));

/* ---------- Payments ---------- */
r.get('/payments', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const { status, from, to } = req.query;
  res.json(await prisma.payment.findMany({
    where: {
      ...(status && { status }),
      ...((from || to) && { createdAt: { ...(from && { gte: new Date(from) }), ...(to && { lte: new Date(to) }) } }),
    },
    orderBy: { createdAt: 'desc' },
    take: 500,
    include: {
      student: { select: { id: true, name: true, email: true } },
      enrollment: { include: { course: { select: { title: true } } } },
      receipt: true,
      recordedBy: { select: { name: true } },
    },
  }));
}));

const PaymentSchema = z.object({
  enrollmentId: z.coerce.number().int(),
  amount: z.coerce.number().positive(),
  mode: z.enum(['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'CHEQUE', 'ONLINE']),
  reference: z.string().optional().nullable(),
  status: z.enum(['PENDING', 'PAID', 'FAILED', 'REFUNDED']).default('PENDING'),
  paidAt: z.coerce.date().optional().nullable(),
  remarks: z.string().optional().nullable(),
});

// Marking a payment PAID generates the receipt and sends it automatically.
r.post('/payments', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const body = parse(PaymentSchema, req.body);
  if (body.mode !== 'CASH' && body.status === 'PAID' && !body.reference) {
    throw new HttpError(400, 'Please add the transaction / cheque reference number');
  }
  const enrollment = await prisma.enrollment.findUnique({ where: { id: body.enrollmentId } });
  if (!enrollment) throw new HttpError(404, 'Enrollment not found');
  const payment = await prisma.payment.create({
    data: { ...body, studentId: enrollment.studentId, recordedById: req.user.id, paidAt: body.status === 'PAID' ? body.paidAt || new Date() : body.paidAt },
  });
  const receipt = payment.status === 'PAID' ? await issueReceipt(payment.id) : null;
  const who = await prisma.user.findUnique({ where: { id: enrollment.studentId }, select: { name: true } });
  await audit(req, {
    action: payment.status === 'PAID' ? 'payment.paid' : 'payment.create', entity: 'student', entityId: enrollment.studentId,
    summary: `Recorded ${payment.status.toLowerCase()} payment of ${money(payment.amount)} (${payment.mode.toLowerCase()}) for ${who?.name}${receipt ? `, receipt ${receipt.receiptNumber}` : ''}`,
    details: { paymentId: payment.id, reference: payment.reference },
  });
  res.status(201).json({ ...payment, receipt });
}));

r.patch('/payments/:id', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const before = await prisma.payment.findUnique({ where: { id }, include: { receipt: true } });
  if (!before) throw new HttpError(404, 'Payment not found');
  const body = parse(PaymentSchema.omit({ enrollmentId: true }).partial(), req.body);
  if (before.receipt && body.amount && Number(body.amount) !== Number(before.amount)) {
    throw new HttpError(400, 'A receipt was already issued for this payment; record a new payment instead of changing the amount');
  }
  const next = { ...before, ...body };
  if (next.status === 'PAID' && next.mode !== 'CASH' && !next.reference) throw new HttpError(400, 'Please add the transaction / cheque reference number');
  const payment = await prisma.payment.update({
    where: { id },
    data: { ...body, ...(body.status === 'PAID' && !before.paidAt && { paidAt: body.paidAt || new Date() }) },
  });
  const receipt = payment.status === 'PAID' ? await issueReceipt(id) : null;
  await audit(req, {
    action: before.status !== payment.status && payment.status === 'PAID' ? 'payment.paid' : 'payment.update', entity: 'student', entityId: payment.studentId,
    summary: `Updated payment #${id}${before.status !== payment.status ? `: ${before.status.toLowerCase()} → ${payment.status.toLowerCase()}` : ''}${receipt && !before.receipt ? `, receipt ${receipt.receiptNumber}` : ''}`,
    details: body,
  });
  res.json({ ...payment, receipt });
}));

/* ---------- Receipts ---------- */
r.get('/receipts/:id/pdf', ah(async (req, res) => {
  const receipt = await prisma.receipt.findUnique({ where: { id: toInt(req.params.id) }, include: { payment: true } });
  if (!receipt) throw new HttpError(404, 'Receipt not found');
  if (!(has(req.user, 'ADMIN', 'ACCOUNTS') || receipt.payment.studentId === req.user.id)) {
    throw new HttpError(403, 'You do not have access to this receipt');
  }
  const file = path.join(RECEIPT_DIR, path.basename(receipt.pdfPath));
  if (!fs.existsSync(file)) throw new HttpError(404, 'Receipt file missing');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${receipt.receiptNumber}.pdf"`);
  res.type('application/pdf').sendFile(file);
}));

r.post('/receipts/:id/resend-whatsapp', requireRole('ACCOUNTS'), ah(async (req, res) => {
  const receipt = await prisma.receipt.findUnique({
    where: { id: toInt(req.params.id) },
    include: { payment: { include: { student: { include: { studentProfile: true } } } } },
  });
  if (!receipt) throw new HttpError(404, 'Receipt not found');
  const s = receipt.payment.student;
  if (!s.studentProfile?.whatsappOptIn) throw new HttpError(400, 'Student has not opted in to WhatsApp notifications');
  const result = await sendWhatsAppDocument(s.studentProfile.whatsappNumber || s.phone, {
    filePath: path.join(RECEIPT_DIR, receipt.pdfPath), fileName: `${receipt.receiptNumber}.pdf`,
    caption: `Hi ${s.name}, here is your receipt ${receipt.receiptNumber}. - INTERNINFOTECH`,
    templateParams: [s.name, `Rs. ${receipt.payment.amount}`, receipt.receiptNumber],
  });
  await prisma.receipt.update({ where: { id: receipt.id }, data: { whatsappSentAt: new Date() } });
  await audit(req, { action: 'receipt.resend', entity: 'student', entityId: s.id, summary: `Resent receipt ${receipt.receiptNumber} to ${s.name} on WhatsApp` });
  res.json({ ok: true, testMode: !!result.mock });
}));

export default r;
