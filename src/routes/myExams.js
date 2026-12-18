// Students: see their exams, start one in its window, save answers, submit, download certificates.
// Certificates: download (student's own, or exam staff) and public verification.
import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, has } from '../middleware/auth.js';
import { timing, phase, setForStudent, studentExamWhere, cleanAnswers, submitAttempt, GRACE_MS } from '../services/exams.js';
import { writeCertificate } from '../services/certificatePdf.js';

export const myExams = Router();
myExams.use(requireAuth, (req, _res, next) => (has(req.user, 'STUDENT') ? next() : next(new HttpError(403, 'Only students take exams'))));

const summary = (exam, attempt, now = new Date()) => {
  const t = timing(exam);
  const showScore = attempt?.submittedAt && (exam.showResult || attempt.passed);
  return {
    id: exam.id, title: exam.title, description: exam.description, course: exam.course?.title || null,
    durationMinutes: exam.durationMinutes, passPercent: exam.passPercent,
    startAt: exam.startAt, joinUntil: t?.joinUntil, endsAt: t?.endsAt, phase: phase(exam, now),
    attempt: attempt && {
      startedAt: attempt.startedAt, deadlineAt: attempt.deadlineAt, submittedAt: attempt.submittedAt, autoSubmitted: attempt.autoSubmitted,
      inProgress: !attempt.submittedAt,
      ...(showScore && { score: attempt.score, maxScore: attempt.maxScore, percent: Number(attempt.percent), passed: attempt.passed }),
      ...(attempt.submittedAt && !showScore && { resultHidden: true }),
      certificate: attempt.certificate ? { id: attempt.certificate.id, certNo: attempt.certificate.certNo, verifyCode: attempt.certificate.verifyCode } : null,
    },
    serverNow: now,
  };
};

myExams.get('/', ah(async (req, res) => {
  const exams = await prisma.exam.findMany({
    where: studentExamWhere(req.user.id),
    orderBy: { startAt: 'desc' },
    include: { course: { select: { title: true } }, attempts: { where: { studentId: req.user.id }, include: { certificate: true } } },
  });
  // A closed exam the student never started is not interesting to them.
  const now = new Date();
  res.json(exams.filter((e) => e.status !== 'CLOSED' || e.attempts.length).map((e) => summary(e, e.attempts[0], now)));
}));

async function examForStudent(req) {
  const id = toInt(req.params.id);
  const exam = await prisma.exam.findFirst({ where: { id, ...studentExamWhere(req.user.id) }, include: { course: { select: { title: true } } } });
  if (!exam) throw new HttpError(404, 'Exam not found');
  return exam;
}

const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

// The question paper without answers, in this student's order.
async function paper(attempt) {
  const qs = await prisma.examQuestion.findMany({ where: { setId: attempt.setId }, select: { id: true, text: true, type: true, options: true, marks: true } });
  const byId = new Map(qs.map((q) => [q.id, q]));
  return attempt.questionOrder.map((qid) => byId.get(qid)).filter(Boolean);
}

myExams.get('/:id', ah(async (req, res) => {
  const exam = await examForStudent(req);
  const attempt = await prisma.examAttempt.findUnique({ where: { examId_studentId: { examId: exam.id, studentId: req.user.id } }, include: { certificate: true } });
  const out = summary(exam, attempt);
  if (attempt && !attempt.submittedAt) {
    if (Date.now() > attempt.deadlineAt.getTime() + GRACE_MS) {
      const done = await submitAttempt(attempt.id, { auto: true });
      return res.json(summary(exam, await prisma.examAttempt.findUnique({ where: { id: done.id }, include: { certificate: true } })));
    }
    out.questions = await paper(attempt);
    out.answers = attempt.answers || {};
  }
  res.json(out);
}));

myExams.post('/:id/start', ah(async (req, res) => {
  const exam = await examForStudent(req);
  const existing = await prisma.examAttempt.findUnique({ where: { examId_studentId: { examId: exam.id, studentId: req.user.id } } });
  if (existing) {
    if (existing.submittedAt) throw new HttpError(400, 'You have already submitted this exam');
    return res.json({ ok: true, resumed: true });
  }
  const p = phase(exam);
  if (p === 'upcoming') throw new HttpError(400, 'This exam has not started yet');
  if (p !== 'live') throw new HttpError(400, 'The time to start this exam is over. Please contact your exam coordinator.');
  const setId = await setForStudent(exam.id, req.user.id);
  if (!setId) throw new HttpError(400, 'No question set is assigned to you for this exam');
  const qs = await prisma.examQuestion.findMany({ where: { setId }, orderBy: { position: 'asc' }, select: { id: true } });
  if (!qs.length) throw new HttpError(400, 'This exam has no questions yet. Please contact your exam coordinator.');
  const order = exam.shuffleQuestions ? shuffle(qs.map((q) => q.id)) : qs.map((q) => q.id);
  const now = new Date();
  try {
    await prisma.examAttempt.create({
      data: { examId: exam.id, setId, studentId: req.user.id, questionOrder: order, answers: {}, startedAt: now, deadlineAt: new Date(now.getTime() + exam.durationMinutes * 60_000) },
    });
  } catch (e) {
    if (e.code !== 'P2002') throw e; // started twice at the same moment: keep the first
  }
  req.audited = true;
  res.status(201).json({ ok: true });
}));

const AnswersSchema = z.object({ answers: z.record(z.string(), z.array(z.coerce.number().int())).default({}) });

async function openAttempt(req) {
  const exam = await examForStudent(req);
  const attempt = await prisma.examAttempt.findUnique({ where: { examId_studentId: { examId: exam.id, studentId: req.user.id } }, include: { set: { include: { questions: true } } } });
  if (!attempt) throw new HttpError(400, 'Start the exam first');
  return { exam, attempt };
}

// Autosave while writing.
myExams.put('/:id/answers', ah(async (req, res) => {
  req.audited = true;
  const { answers } = parse(AnswersSchema, req.body);
  const { attempt } = await openAttempt(req);
  if (attempt.submittedAt) throw new HttpError(400, 'This exam is already submitted');
  if (Date.now() > attempt.deadlineAt.getTime() + GRACE_MS) {
    await submitAttempt(attempt.id, { auto: true });
    throw new HttpError(400, 'Time is up. Your exam was submitted with the answers saved so far.');
  }
  const clean = cleanAnswers(attempt.set.questions, answers);
  await prisma.examAttempt.updateMany({ where: { id: attempt.id, submittedAt: null }, data: { answers: clean } });
  res.json({ saved: Object.keys(clean).length, savedAt: new Date() });
}));

myExams.post('/:id/submit', ah(async (req, res) => {
  req.audited = true;
  const { answers } = parse(AnswersSchema, req.body);
  const { exam, attempt } = await openAttempt(req);
  if (attempt.submittedAt) throw new HttpError(400, 'This exam is already submitted');
  const late = Date.now() > attempt.deadlineAt.getTime() + GRACE_MS;
  // After the deadline only what was autosaved in time counts.
  await submitAttempt(attempt.id, late ? { auto: true } : { answers });
  const fresh = await prisma.examAttempt.findUnique({ where: { id: attempt.id }, include: { certificate: true } });
  res.json(summary({ ...exam, course: null }, fresh));
}));

// ---------- certificates ----------

export const certificates = Router();

// Public: anyone (an employer, a college) can check a certificate by its code.
certificates.get('/verify/:code', ah(async (req, res) => {
  req.audited = true;
  const cert = await prisma.certificate.findUnique({
    where: { verifyCode: String(req.params.code).toUpperCase().slice(0, 32) },
    include: { student: { select: { name: true, enrollmentNo: true } }, exam: { select: { title: true, passPercent: true, course: { select: { title: true } } } }, attempt: { select: { percent: true } } },
  });
  if (!cert) throw new HttpError(404, 'No certificate found with this code');
  res.json({
    valid: true, certNo: cert.certNo, issuedAt: cert.issuedAt, name: cert.student.name, enrollmentNo: cert.student.enrollmentNo,
    exam: cert.exam.title, course: cert.exam.course?.title || null, percent: Number(cert.attempt.percent),
  });
}));

certificates.get('/my', requireAuth, ah(async (req, res) => {
  const list = await prisma.certificate.findMany({
    where: { studentId: req.user.id }, orderBy: { issuedAt: 'desc' },
    include: { exam: { select: { title: true } }, attempt: { select: { percent: true } } },
  });
  res.json(list.map((c) => ({ id: c.id, certNo: c.certNo, verifyCode: c.verifyCode, issuedAt: c.issuedAt, exam: c.exam.title, percent: Number(c.attempt.percent) })));
}));

certificates.get('/:id/pdf', requireAuth, ah(async (req, res) => {
  const cert = await prisma.certificate.findUnique({
    where: { id: toInt(req.params.id) },
    include: { student: true, exam: { include: { course: true } }, attempt: true },
  });
  if (!cert) throw new HttpError(404, 'Certificate not found');
  if (cert.studentId !== req.user.id && !has(req.user, 'ADMIN', 'EXAM_COORDINATOR', 'TPO')) throw new HttpError(403, 'Not your certificate');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${cert.certNo}.pdf"`);
  writeCertificate(res, { cert, student: cert.student, exam: cert.exam, attempt: cert.attempt });
}));
