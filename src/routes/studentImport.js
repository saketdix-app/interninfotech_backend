// Bulk upload of existing students from a CSV or Excel file: logins, enrollment numbers,
// course + batch, fee plan and the fees already paid (one opening payment with a receipt).
// One row per course; a student in two courses has two rows with the same email.
// POST /preview checks the file; POST / imports it. Nothing is sent to students unless asked.
import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { readSheet, normHeader, csvCell } from '../lib/sheet.js';
import { prisma } from '../lib/prisma.js';
import { ah, HttpError } from '../lib/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { assignEnrollmentNo } from '../services/enrollmentNo.js';
import { createEnrollments } from '../services/enrollments.js';
import { buildPlan } from '../services/feePlan.js';
import { issueReceipt } from '../services/receipts.js';
import { sendEmail } from '../services/email.js';
import { sendWhatsAppText } from '../services/whatsapp.js';
import { audit } from '../services/audit.js';

const r = Router();
r.use(requireAuth, requireRole('ACCOUNTS')); // admin and accounts

const MAX_ROWS = 3000;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const MODES = ['UPI', 'CASH', 'BANK_TRANSFER', 'CARD', 'CHEQUE', 'ONLINE'];

const COLUMNS = [
  ['name', 'Name', ['name', 'studentname', 'fullname']],
  ['email', 'Email', ['email', 'emailid', 'emailaddress']],
  ['phone', 'Phone', ['phone', 'mobile', 'mobileno', 'mobilenumber', 'phonenumber', 'contactno']],
  ['whatsappNumber', 'WhatsApp number', ['whatsappnumber', 'whatsapp', 'whatsappno']],
  ['whatsappOptIn', 'WhatsApp updates', ['whatsappupdates', 'whatsappoptin', 'whatsappconsent']],
  ['city', 'City', ['city', 'location']],
  ['parentName', 'Parent name', ['parentname', 'guardianname', 'fathername', 'mothername']],
  ['parentPhone', 'Parent phone', ['parentphone', 'guardianphone', 'parentmobile']],
  ['parentEmail', 'Parent email', ['parentemail', 'guardianemail']],
  ['course', 'Course', ['course', 'coursename', 'program', 'programme']],
  ['batch', 'Batch', ['batch', 'batchname']],
  ['totalFee', 'Total fee', ['totalfee', 'fee', 'coursefee', 'fees']],
  ['discount', 'Discount', ['discount', 'concession']],
  ['feePlan', 'Fee plan', ['feeplan', 'plan', 'paymentplan']],
  ['downPayment', 'Down payment', ['downpayment', 'advance', 'registrationamount']],
  ['installmentCount', 'Monthly installments', ['monthlyinstallments', 'installments', 'months', 'noofinstallments']],
  ['firstMonth', 'First installment month', ['firstinstallmentmonth', 'firstmonth', 'installmentstart', 'startmonth']],
  ['paid', 'Paid till date', ['paidtilldate', 'paid', 'feespaid', 'amountpaid', 'paidamount', 'totalpaid']],
  ['paidOn', 'Paid on', ['paidon', 'paymentdate', 'lastpaymentdate', 'paiddate']],
  ['mode', 'Payment mode', ['paymentmode', 'mode']],
  ['reference', 'Payment reference', ['paymentreference', 'reference', 'utr', 'transactionid', 'referenceno']],
];

const num = (v) => {
  const s = String(v ?? '').replace(/[₹,\s]|rs\.?|inr/gi, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};
const yes = (v, dflt) => (String(v || '').trim() === '' ? dflt : /^(y|yes|true|1|on)$/i.test(String(v).trim()));
const digits = (p) => String(p || '').replace(/\D/g, '');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// 2026-11-05, 05-11-2026, 05/11/2026 -> Date (noon, so the day never shifts)
function parseDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  let y; let mo; let d;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) [y, mo, d] = [+m[1], +m[2], +m[3]];
  m = m || s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m && !y) [y, mo, d] = [+m[3], +m[2], +m[1]];
  if (!y) return undefined;
  const date = new Date(y, mo - 1, d, 12);
  return date.getMonth() === mo - 1 && date.getDate() === d ? date : undefined; // rejects 31-02 etc.
}
// 2027-01, 01-2027, Jan 2027, January-2027, 2027-01-10 -> "2027-01"
function parseMonth(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/](\d{4})$/);
  if (m) return `${m[2]}-${m[1].padStart(2, '0')}`;
  m = s.match(/^([a-z]{3})[a-z]*[\s,-]+(\d{4})$/);
  if (m && MONTHS.includes(m[1])) return `${m[2]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}`;
  return undefined;
}
function parsePlan(v) {
  const s = normHeader(v);
  if (!s) return null;
  if (['lumpsum', 'lump', 'full', 'onetime', 'single'].includes(s)) return 'LUMP_SUM';
  if (s.startsWith('install') || s.includes('downpayment') || s === 'emi' || s === 'monthly') return 'INSTALLMENTS';
  return undefined;
}
function parseMode(v) {
  const s = normHeader(v).toUpperCase();
  if (!s) return 'CASH';
  if (s === 'BANK' || s === 'NEFT' || s === 'IMPS' || s === 'RTGS' || s === 'BANKTRANSFER') return 'BANK_TRANSFER';
  return MODES.find((m) => m.replace(/_/g, '') === s) || undefined;
}

async function analyse(req) {
  if (!req.file) throw new HttpError(400, 'Choose a file to upload');
  const raw = await readSheet(req.file);
  if (raw.length < 2) throw new HttpError(400, 'The file needs a heading row and at least one student');
  if (raw.length - 1 > MAX_ROWS) throw new HttpError(400, `Up to ${MAX_ROWS} rows per file. Split the file and upload it in parts.`);
  const headers = raw[0];
  const map = {};
  headers.forEach((h, i) => {
    const n = normHeader(h);
    for (const [key, , aliases] of COLUMNS) if (map[key] === undefined && aliases.includes(n)) { map[key] = i; break; }
  });
  for (const k of ['name', 'email', 'course', 'totalFee']) {
    if (map[k] === undefined) throw new HttpError(400, `Could not find the "${COLUMNS.find((c) => c[0] === k)[1]}" column. Download the sample file to see the headings.`);
  }
  const get = (row, k) => (map[k] === undefined ? '' : String(row[map[k]] ?? '').trim());

  const [courses, batches] = await Promise.all([
    prisma.course.findMany({ select: { id: true, title: true, fee: true } }),
    prisma.batch.findMany({ select: { id: true, name: true, courseId: true, isActive: true } }),
  ]);
  const courseBy = new Map(courses.map((c) => [normHeader(c.title), c]));
  const batchBy = new Map(batches.map((b) => [normHeader(b.name), b]));

  const rows = raw.slice(1).map((row, i) => ({ row: i + 2, cells: row }))
    .filter(({ cells }) => cells.some((c) => String(c ?? '').trim()))
    .map(({ row, cells }) => {
      const errors = [];
      const email = get(cells, 'email').toLowerCase();
      const d = {
        name: get(cells, 'name'), email, phone: get(cells, 'phone'),
        whatsappNumber: get(cells, 'whatsappNumber'), whatsappOptIn: yes(get(cells, 'whatsappOptIn'), true),
        city: get(cells, 'city'), parentName: get(cells, 'parentName'), parentPhone: get(cells, 'parentPhone'), parentEmail: get(cells, 'parentEmail').toLowerCase(),
      };
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push(email ? 'email looks wrong' : 'email missing');
      if (d.phone && digits(d.phone).length < 10) errors.push('phone has fewer than 10 digits');

      const courseName = get(cells, 'course');
      const course = courseBy.get(normHeader(courseName));
      if (!courseName) errors.push('course missing');
      else if (!course) errors.push(`course "${courseName}" not found`);
      const batchName = get(cells, 'batch');
      const batch = batchName ? batchBy.get(normHeader(batchName)) : null;
      if (batchName && !batch) errors.push(`batch "${batchName}" not found`);
      else if (batch && course && batch.courseId && batch.courseId !== course.id) errors.push(`batch "${batch.name}" is for another course`);
      else if (batch && !batch.isActive) errors.push(`batch "${batch.name}" is turned off`);

      const paidOn = parseDate(get(cells, 'paidOn'));
      if (paidOn === undefined) errors.push('paid on should be a date like 2026-11-05');
      const totalFee = num(get(cells, 'totalFee'));
      const discount = num(get(cells, 'discount')) ?? 0;
      const paid = num(get(cells, 'paid')) ?? 0;
      if (totalFee == null || Number.isNaN(totalFee) || totalFee < 0) errors.push('total fee missing or not a number');
      if (Number.isNaN(discount) || discount < 0) errors.push('discount is not a number');
      if (Number.isNaN(paid) || paid < 0) errors.push('paid till date is not a number');
      const net = (totalFee || 0) - (discount || 0);
      if (net < 0) errors.push('discount is more than the fee');
      if (totalFee != null && !Number.isNaN(totalFee) && paid > net + 0.001) errors.push('paid till date is more than the net fee');

      let feePlan = parsePlan(get(cells, 'feePlan'));
      if (feePlan === undefined) { errors.push('fee plan should be "Lump sum" or "Installments"'); feePlan = null; }
      const downPayment = num(get(cells, 'downPayment')) ?? 0;
      const installmentCount = num(get(cells, 'installmentCount'));
      const firstMonth = parseMonth(get(cells, 'firstMonth'));
      if (firstMonth === undefined) errors.push('first installment month should look like 2027-01');
      const plan = { feePlan, downPayment, installmentCount, firstMonth: firstMonth || null };
      // Old students: the down payment was due before the first installment (the 1st of the month
      // before it, never later than today); a lump sum was due when it was paid.
      if (feePlan === 'INSTALLMENTS' && firstMonth) {
        const [fy, fm] = firstMonth.split('-').map(Number);
        const d = new Date(fy, fm - 2, 1, 12);
        if (d < new Date()) plan.downPaymentDue = d.toISOString();
      }
      if (feePlan === 'LUMP_SUM' && paidOn) plan.lumpSumDue = paidOn.toISOString().slice(0, 10);
      if (feePlan && !errors.length) {
        try { buildPlan({ net, ...plan }); } catch (e) { errors.push(e.message.toLowerCase()); }
      }


      const mode = parseMode(get(cells, 'mode'));
      if (mode === undefined) errors.push(`payment mode should be one of ${MODES.join(', ').toLowerCase().replace('_', ' ')}`);
      return {
        row, student: d, errors, warnings: [],
        enrollment: { courseId: course?.id, course: course?.title || courseName, batchId: batch?.id || null, batch: batch?.name || '', totalFee, discount, net, ...plan },
        payment: { paid, paidOn: paidOn || null, mode: mode || 'CASH', reference: get(cells, 'reference') || null },
      };
    });

  // Group by email: same email = same student. Check against people already in the system.
  const emails = [...new Set(rows.map((x) => x.student.email).filter(Boolean))];
  const existing = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true, name: true, email: true, role: true, enrollmentNo: true, enrollments: { where: { status: 'ACTIVE' }, select: { courseId: true } } },
  });
  const existingBy = new Map(existing.map((u) => [u.email, u]));
  const groups = new Map();
  for (const x of rows) {
    if (!x.student.email) continue;
    if (!groups.has(x.student.email)) groups.set(x.student.email, []);
    groups.get(x.student.email).push(x);
  }
  for (const [email, list] of groups) {
    const first = list[0];
    const u = existingBy.get(email);
    const seen = new Set();
    for (const x of list) {
      if (x !== first) {
        // later rows may leave the student's details blank; fill them from the first row
        for (const [k, v] of Object.entries(first.student)) if (!x.student[k] && v) x.student[k] = v;
      }
      if (x.enrollment.courseId && seen.has(x.enrollment.courseId)) x.errors.push(`${x.enrollment.course} is listed twice for this student`);
      seen.add(x.enrollment.courseId);
      if (u && u.role !== 'STUDENT') x.errors.push('this email belongs to a staff login');
      else if (u && u.enrollments.some((e) => e.courseId === x.enrollment.courseId)) x.errors.push(`${u.name} is already enrolled in ${x.enrollment.course}`);
      else if (u) x.existing = { id: u.id, name: u.name, enrollmentNo: u.enrollmentNo };
    }
    if (!u && (!first.student.name || first.student.name.length < 2)) first.errors.push('name missing');
    if (!u && digits(first.student.phone).length < 10) { if (!first.errors.some((e) => e.startsWith('phone'))) first.errors.push('phone missing'); }
    // A student is imported whole or not at all, so their fees never end up half there.
    if (list.some((x) => x.errors.length)) for (const x of list) if (!x.errors.length) x.errors.push('another row for this student has a problem');
  }
  return { rows, groups, matched: Object.keys(map).map((k) => COLUMNS.find((c) => c[0] === k)[1]), ignored: headers.filter((h, i) => h && !Object.values(map).includes(i)) };
}

function summary(rows, groups) {
  const good = [...groups.values()].filter((l) => !l.some((x) => x.errors.length));
  return {
    rows: rows.length,
    students: good.length,
    newStudents: good.filter((l) => !l[0].existing).length,
    existingStudents: good.filter((l) => l[0].existing).length,
    enrollments: good.reduce((s, l) => s + l.length, 0),
    paidTotal: good.reduce((s, l) => s + l.reduce((a, x) => a + x.payment.paid, 0), 0),
    problemRows: rows.filter((x) => x.errors.length).length,
  };
}

r.get('/template', (req, res) => {
  const head = COLUMNS.map((c) => c[1]);
  const ex = [
    ['Priya Verma', 'priya.verma@example.com', '9876543210', '', 'Yes', 'Pune', 'Suresh Verma', '9822012345', '', 'DevOps Engineer', '', '55000', '5000', 'Installments', '10000', '4', '2026-11', '20000', '2026-12-05', 'UPI', 'UTR458812'],
    ['Priya Verma', 'priya.verma@example.com', '', '', '', '', '', '', '', 'Python Programming', '', '15000', '0', 'Lump sum', '', '', '', '15000', '2026-10-20', 'Cash', ''],
    ['Rahul Sharma', 'rahul.sharma@example.com', '9123456780', '9123456780', 'No', 'Indore', 'Meena Sharma', '9425098765', 'meena.s@example.com', 'Certified System Engineer', '', '60000', '0', 'Installments', '15000', '6', '2027-01', '15000', '2026-12-01', 'Bank transfer', 'NEFT-778812'],
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="students-upload-sample.csv"');
  res.send(`﻿${[head, ...ex].map((row) => row.map(csvCell).join(',')).join('\n')}\n`);
});

r.post('/preview', upload.single('file'), ah(async (req, res) => {
  req.audited = true; // read-only
  const { rows, groups, matched, ignored } = await analyse(req);
  res.json({
    ...summary(rows, groups), matched, ignored,
    problems: rows.filter((x) => x.errors.length).slice(0, 300).map((x) => ({ row: x.row, name: x.student.name, email: x.student.email, course: x.enrollment.course, errors: x.errors })),
    sample: rows.filter((x) => !x.errors.length).slice(0, 50).map((x) => ({
      row: x.row, name: x.student.name, email: x.student.email, existing: x.existing || null,
      course: x.enrollment.course, batch: x.enrollment.batch, net: x.enrollment.net, feePlan: x.enrollment.feePlan, paid: x.payment.paid, balance: Math.max(0, x.enrollment.net - x.payment.paid),
    })),
  });
}));

r.post('/', upload.single('file'), ah(async (req, res) => {
  const { rows, groups } = await analyse(req);
  const notifyStudents = ['1', 'true', 'yes', 'on'].includes(String(req.body.notify || '').toLowerCase());
  const s = summary(rows, groups);
  if (!s.students) throw new HttpError(400, 'No student in the file is ready to import. Fix the problems listed and try again.');

  const logins = []; const failed = [];
  let enrollmentsMade = 0; let receipts = 0;
  for (const [email, list] of groups) {
    if (list.some((x) => x.errors.length)) continue;
    const first = list[0].student;
    try {
      let student = list[0].existing ? await prisma.user.findUnique({ where: { id: list[0].existing.id } }) : null;
      let tempPassword = null;
      if (!student) {
        tempPassword = `IIT@${crypto.randomInt(100000, 999999)}`;
        student = await prisma.user.create({
          data: {
            name: first.name, email, phone: first.phone, role: 'STUDENT', status: 'ACTIVE',
            passwordHash: await bcrypt.hash(tempPassword, 10),
            studentProfile: { create: {
              whatsappNumber: first.whatsappNumber || first.phone || null, whatsappOptIn: first.whatsappOptIn,
              city: first.city || null, parentName: first.parentName || null, parentPhone: first.parentPhone || null, parentEmail: first.parentEmail || null,
            } },
          },
        });
        student.enrollmentNo = await assignEnrollmentNo(student.id);
      }
      const enrollRows = list.map((x) => ({ ...x.enrollment, totalFee: x.enrollment.totalFee, discount: x.enrollment.discount }));
      const batchMap = {};
      for (const x of list) if (x.enrollment.batchId) batchMap[x.enrollment.batchId] = await prisma.batch.findUnique({ where: { id: x.enrollment.batchId } });
      const made = await createEnrollments(student.id, enrollRows, req.user.id, batchMap, { quiet: !notifyStudents });
      enrollmentsMade += made.length;
      for (const [k, e] of made.entries()) {
        const p = list[k].payment;
        if (!(p.paid > 0)) continue;
        const pay = await prisma.payment.create({
          data: {
            enrollmentId: e.id, studentId: student.id, amount: p.paid, mode: p.mode, reference: p.reference, status: 'PAID',
            paidAt: p.paidOn || new Date(), recordedById: req.user.id, remarks: 'Fees paid before joining the portal (bulk upload)',
          },
        });
        if (await issueReceipt(pay.id, { quiet: !notifyStudents })) receipts++;
      }
      if (tempPassword && notifyStudents) {
        const welcome = `Welcome to INTERNINFOTECH, ${student.name}! Your student portal login: ${process.env.FRONTEND_URL}/login  Email: ${email}  Password: ${tempPassword} (please change it after signing in).`;
        sendEmail({ to: email, subject: 'Welcome to INTERNINFOTECH - your student login', text: welcome }).catch(() => {});
        if (first.whatsappOptIn) sendWhatsAppText(first.whatsappNumber || first.phone, welcome).catch(() => {});
      }
      logins.push({ name: student.name, email, enrollmentNo: student.enrollmentNo, password: tempPassword || '(existing login)', courses: made.map((e) => e.course.title).join(' | ') });
    } catch (e) {
      failed.push({ email, rows: list.map((x) => x.row), error: e.message });
    }
  }
  await audit(req, {
    action: 'student.import', entity: 'student',
    summary: `Uploaded ${logins.length} student${logins.length === 1 ? '' : 's'} (${enrollmentsMade} enrollments, ${receipts} receipts) from ${req.file.originalname}${s.problemRows ? `, ${s.problemRows} rows with problems skipped` : ''}${notifyStudents ? ', students notified' : ', no messages sent'}`,
    details: { file: req.file.originalname, ...s, imported: logins.length, failed: failed.length, notify: notifyStudents },
  });
  res.status(201).json({ ...s, imported: logins.length, enrollmentsMade, receipts, failed, logins, notified: notifyStudents });
}));

export default r;
