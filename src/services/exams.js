// Online exams: timing rules, who gets which question set, grading, auto-submit and certificates.
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { nextSeq } from '../lib/sequence.js';
import { notifyStudent, notifyStudentsInBackground } from './studentNotify.js';

const MIN = 60_000;
export const GRACE_MS = 20_000; // answers sent this long after the deadline still count (slow networks)

// Exam timing. A student may start between startAt and joinUntil and gets the full duration from
// when they start, so the last possible finish is joinUntil + duration.
export function timing(exam) {
  if (!exam.startAt) return null;
  const startAt = new Date(exam.startAt);
  const joinUntil = new Date(startAt.getTime() + exam.joinWindowMinutes * MIN);
  const endsAt = new Date(joinUntil.getTime() + exam.durationMinutes * MIN);
  return { startAt, joinUntil, endsAt };
}

// draft | upcoming | live (can start) | ending (no new starts) | finished | closed
export function phase(exam, now = new Date()) {
  if (exam.status === 'DRAFT') return 'draft';
  if (exam.status === 'CLOSED') return 'closed';
  const t = timing(exam);
  if (!t) return 'draft';
  if (now < t.startAt) return 'upcoming';
  if (now <= t.joinUntil) return 'live';
  if (now <= t.endsAt) return 'ending';
  return 'finished';
}

const fmtWhen = (d) => new Date(d).toLocaleString('en-IN', { timeZone: process.env.TZ_DISPLAY || 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

// studentId -> setId for everyone this exam is given to. A student's own assignment wins over a batch's.
export async function assignedStudents(examId) {
  const rows = await prisma.examAssignment.findMany({
    where: { examId },
    include: { batch: { select: { isActive: true, students: { select: { studentId: true } } } } },
    orderBy: { id: 'asc' },
  });
  const map = new Map();
  for (const a of rows) if (a.batchId && a.batch?.isActive) for (const s of a.batch.students) if (!map.has(s.studentId)) map.set(s.studentId, a.setId);
  for (const a of rows) if (a.studentId) map.set(a.studentId, a.setId);
  return map;
}

export async function setForStudent(examId, studentId) {
  const own = await prisma.examAssignment.findFirst({ where: { examId, studentId } });
  if (own) return own.setId;
  const viaBatch = await prisma.examAssignment.findFirst({
    where: { examId, batch: { isActive: true, students: { some: { studentId } } } },
    orderBy: { id: 'asc' },
  });
  return viaBatch?.setId ?? null;
}

// Exams a student can see: given to them directly or through one of their active batches.
export function studentExamWhere(studentId) {
  return {
    status: { in: ['SCHEDULED', 'CLOSED'] },
    assignments: {
      some: {
        OR: [{ studentId }, { batch: { isActive: true, students: { some: { studentId } } } }],
      },
    },
  };
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

// Single choice: the one right option. Multiple choice: exactly the right options (no part marks).
export function grade(questions, answers = {}) {
  let score = 0; let maxScore = 0; let correctCount = 0;
  for (const q of questions) {
    maxScore += q.marks;
    const given = (answers[q.id] || answers[String(q.id)] || []).map(Number);
    if (given.length && sameSet(given, q.correct.map(Number))) { score += q.marks; correctCount++; }
  }
  const percent = maxScore ? Math.round((score / maxScore) * 10000) / 100 : 0;
  return { score, maxScore, percent, correctCount };
}

export function cleanAnswers(questions, answers) {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const out = {};
  for (const [k, v] of Object.entries(answers || {})) {
    const q = byId.get(Number(k));
    if (!q || !Array.isArray(v)) continue;
    const n = q.options.length;
    let picks = [...new Set(v.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < n))];
    if (q.type === 'SINGLE') picks = picks.slice(0, 1);
    if (picks.length) out[q.id] = picks;
  }
  return out;
}

// Grades and closes an attempt. Safe to call twice: only the first call does anything.
export async function submitAttempt(attemptId, { answers, auto = false } = {}) {
  const attempt = await prisma.examAttempt.findUnique({
    where: { id: attemptId },
    include: { exam: true, set: { include: { questions: true } }, student: { include: { studentProfile: true } } },
  });
  if (!attempt || attempt.submittedAt) return attempt;
  const qs = attempt.set.questions;
  const final = answers ? cleanAnswers(qs, answers) : (attempt.answers || {});
  const g = grade(qs, final);
  const passed = g.percent >= attempt.exam.passPercent;
  const { count } = await prisma.examAttempt.updateMany({
    where: { id: attemptId, submittedAt: null },
    data: { answers: final, submittedAt: new Date(), autoSubmitted: auto, score: g.score, maxScore: g.maxScore, percent: g.percent, passed },
  });
  if (!count) return prisma.examAttempt.findUnique({ where: { id: attemptId } });

  let cert = null;
  if (passed) cert = await issueCertificate(attempt.id);
  const exam = attempt.exam;
  const resultText = passed
    ? `You passed "${exam.title}" with ${g.percent}%. Your certificate ${cert?.certNo || ''} is ready to download in the portal.`
    : `Your exam "${exam.title}" is submitted. You scored ${g.percent}%; the pass mark is ${exam.passPercent}%.`;
  notifyStudent(attempt.student, {
    event: 'EXAM_RESULT',
    title: passed ? 'Exam passed - certificate ready' : 'Exam result',
    text: exam.showResult || passed ? resultText : `Your exam "${exam.title}" has been submitted.`,
    link: '/portal/my-exams',
    params: [exam.title, exam.showResult || passed ? `${g.percent}%` : '-', passed ? 'Passed' : 'Submitted'],
  }).catch((e) => console.error('exam result notice failed', e.message));
  return prisma.examAttempt.findUnique({ where: { id: attemptId } });
}

export async function issueCertificate(attemptId) {
  const existing = await prisma.certificate.findUnique({ where: { attemptId } });
  if (existing) return existing;
  const a = await prisma.examAttempt.findUnique({ where: { id: attemptId } });
  const year = new Date().getFullYear();
  const n = await nextSeq(`certificate_${year}`);
  const prefix = (process.env.ENROLLMENT_PREFIX || 'IIT').trim().toUpperCase();
  return prisma.certificate.create({
    data: {
      certNo: `${prefix}-CERT-${year}-${String(n).padStart(5, '0')}`,
      verifyCode: crypto.randomBytes(6).toString('hex').toUpperCase(),
      attemptId, examId: a.examId, studentId: a.studentId,
    },
  });
}

// Submit every attempt whose time is up (the browser normally does this itself).
export async function autoSubmitExpired() {
  const due = await prisma.examAttempt.findMany({
    where: { submittedAt: null, deadlineAt: { lt: new Date(Date.now() - GRACE_MS) } },
    select: { id: true },
    take: 500,
  });
  for (const a of due) await submitAttempt(a.id, { auto: true }).catch((e) => console.error('auto-submit failed', a.id, e.message));
  return due.length;
}

export function startExamJob() {
  setInterval(() => autoSubmitExpired().catch((e) => console.error('exam job', e.message)), 30_000);
}

// Tell students an exam is scheduled (or open now).
export async function announceExam(exam, studentIds, { openNow = false } = {}) {
  if (!studentIds.length) return;
  const when = fmtWhen(exam.startAt);
  notifyStudentsInBackground(studentIds, () => ({
    event: 'EXAM_SCHEDULED',
    title: openNow ? 'Exam open now' : 'Exam scheduled',
    text: openNow
      ? `"${exam.title}" is open now. Start it from My exams within ${exam.joinWindowMinutes} minutes. Time allowed: ${exam.durationMinutes} minutes.`
      : `"${exam.title}" is scheduled for ${when}. Time allowed: ${exam.durationMinutes} minutes. Start it from My exams; you can join up to ${exam.joinWindowMinutes} minutes late.`,
    link: '/portal/my-exams',
    params: [exam.title, when, `${exam.durationMinutes} minutes`],
  }));
}

export { fmtWhen };
