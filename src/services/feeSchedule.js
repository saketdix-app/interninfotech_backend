// Fee installments and automatic due-date reminders.
import { prisma } from '../lib/prisma.js';
import { notifyStudent } from './studentNotify.js';
import { dueDay } from './feePlan.js';

const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;

const DAY = 24 * 60 * 60 * 1000;
const inr = (n) => `Rs. ${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const fmt = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

// Marks each installment paid / part-paid by applying PAID payments to the oldest due date first.
export function withCoverage(installments, paidTotal) {
  let left = Number(paidTotal || 0);
  return [...installments].sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate)).map((i) => {
    const amount = Number(i.amount);
    const covered = Math.min(amount, Math.max(0, left));
    left -= covered;
    const outstanding = Math.round((amount - covered) * 100) / 100;
    const overdue = outstanding > 0 && new Date(i.dueDate) < new Date(new Date().toDateString());
    return { ...i, amount, paidAmount: covered, outstanding, status: outstanding === 0 ? 'PAID' : overdue ? 'OVERDUE' : covered > 0 ? 'PART_PAID' : 'DUE' };
  });
}

export async function installmentsForEnrollment(enrollmentId) {
  const [list, paid] = await Promise.all([
    prisma.feeInstallment.findMany({ where: { enrollmentId }, orderBy: { dueDate: 'asc' } }),
    prisma.payment.aggregate({ where: { enrollmentId, status: 'PAID' }, _sum: { amount: true } }),
  ]);
  return withCoverage(list, paid._sum.amount);
}

const startOfToday = () => new Date(new Date().toDateString());
const isOverdue = (i) => new Date(new Date(i.dueDate).toDateString()) < startOfToday();

// Before the due date: a gentle note that the payment window is open.
// After it: "your installment is due, please pay on time, or ignore this if you have already paid".
export async function sendFeeReminder(installment, enrollment) {
  const late = isOverdue(installment);
  const amount = inr(installment.outstanding);
  const course = enrollment.course.title;
  const r = await notifyStudent(enrollment.studentId, late ? {
    event: 'FEE_OVERDUE',
    title: 'Your fee installment is due',
    text: `Your installment of ${amount} for ${course} is due (it was to be paid by ${fmt(installment.dueDate)}). Please pay on time, or ignore this message if you have already paid.`,
    link: '/portal/fees',
    params: [amount, course, fmt(installment.dueDate)],
  } : {
    event: 'FEE_DUE',
    title: 'Fee payment reminder',
    text: `Your fee installment of ${amount} for ${course} is due by ${fmt(installment.dueDate)}.${new Date(installment.dueDate).getDate() === dueDay() ? ` Monthly installments are paid between the 1st and the ${ordinal(dueDay())} of the month.` : ''} Ignore this message if you have already paid.`,
    link: '/portal/fees',
    params: [amount, course, fmt(installment.dueDate)],
  });
  await prisma.feeInstallment.update({ where: { id: installment.id }, data: { lastReminderAt: new Date(), reminderCount: { increment: 1 } } });
  return r;
}

// Should this unpaid installment get a reminder now?
//  - once when its payment window opens (FEE_REMINDER_DAYS_BEFORE days ahead; 9 means the 1st
//    for an installment due on the 10th), unless it was only just created;
//  - from the day after the due date, every FEE_REMINDER_REPEAT_DAYS days (7 = weekly) until paid.
//    FEE_REMINDER_MAX caps the total (0 = no limit).
export function reminderDue(i, now = new Date()) {
  const before = Number(process.env.FEE_REMINDER_DAYS_BEFORE ?? 9);
  const repeat = Number(process.env.FEE_REMINDER_REPEAT_DAYS ?? 7);
  const max = Number(process.env.FEE_REMINDER_MAX ?? 0);
  if (max > 0 && i.reminderCount >= max) return false;
  const due = new Date(new Date(i.dueDate).toDateString());
  const today = new Date(now.toDateString());
  const last = i.lastReminderAt ? new Date(i.lastReminderAt) : null;
  if (today <= due) {
    const opens = new Date(due.getTime() - before * DAY);
    const justCreated = i.createdAt && new Date(i.createdAt) > new Date(opens.getTime() - DAY) && new Date(i.createdAt).toDateString() === today.toDateString();
    return today >= opens && !last && !justCreated;
  }
  if (!last || last <= new Date(due.getTime() + DAY)) return true; // first reminder after the due date
  return now.getTime() - last.getTime() >= repeat * DAY - 60 * 60 * 1000;
}

export async function runFeeReminders() {
  const before = Number(process.env.FEE_REMINDER_DAYS_BEFORE ?? 9);
  const candidates = await prisma.feeInstallment.findMany({
    where: { dueDate: { lte: new Date(Date.now() + (before + 1) * DAY) }, enrollment: { status: 'ACTIVE' } },
    include: { enrollment: { include: { course: true } } },
  });
  let sent = 0;
  const byEnrollment = new Map();
  for (const c of candidates) {
    if (!reminderDue(c)) continue;
    if (!byEnrollment.has(c.enrollmentId)) byEnrollment.set(c.enrollmentId, await installmentsForEnrollment(c.enrollmentId));
    const state = byEnrollment.get(c.enrollmentId).find((i) => i.id === c.id);
    if (!state || state.outstanding <= 0) continue;
    await sendFeeReminder(state, c.enrollment);
    sent += 1;
  }
  if (sent) console.log(`Fee reminders sent: ${sent}`);
  return sent;
}

export function startFeeReminderJob() {
  const minutes = Number(process.env.FEE_REMINDER_CHECK_MINUTES || 60);
  const tick = () => runFeeReminders().catch((e) => console.error('Fee reminder job failed', e.message));
  setTimeout(tick, 15_000);
  setInterval(tick, minutes * 60 * 1000).unref();
}
