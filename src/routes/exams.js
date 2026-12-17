// Exam coordinator (and admin): create exams, upload question sets, assign, schedule, see results.
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { readSheet, normHeader, csvCell } from '../lib/sheet.js';
import { audit } from '../services/audit.js';
import { timing, phase, assignedStudents, announceExam, submitAttempt, fmtWhen } from '../services/exams.js';

const r = Router();
r.use(requireAuth, requireRole('EXAM_COORDINATOR'));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const MAX_OPTIONS = 8;
const LETTERS = 'ABCDEFGH';

const ExamSchema = z.object({
  title: z.string().trim().min(3).max(190),
  description: z.string().max(5000).optional().nullable(),
  courseId: z.coerce.number().int().optional().nullable(),
  durationMinutes: z.coerce.number().int().min(5).max(600),
  passPercent: z.coerce.number().int().min(1).max(100),
  startAt: z.coerce.date().optional().nullable(),
  joinWindowMinutes: z.coerce.number().int().min(0).max(600).default(15),
  shuffleQuestions: z.boolean().default(true),
  showResult: z.boolean().default(true),
});

const userSel = { select: { id: true, name: true } };

async function loadExam(id) {
  const exam = await prisma.exam.findUnique({ where: { id }, include: { course: { select: { id: true, title: true } }, createdBy: userSel } });
  if (!exam) throw new HttpError(404, 'Exam not found');
  return exam;
}

function withPhase(exam) {
  const t = timing(exam);
  return { ...exam, phase: phase(exam), joinUntil: t?.joinUntil ?? null, endsAt: t?.endsAt ?? null };
}

// ---------- list / create / edit ----------

r.get('/', ah(async (req, res) => {
  const exams = await prisma.exam.findMany({
    orderBy: [{ startAt: 'desc' }, { createdAt: 'desc' }],
    include: {
      course: { select: { id: true, title: true } }, createdBy: userSel,
      _count: { select: { sets: true, assignments: true, attempts: true, certificates: true } },
    },
  });
  const counts = await prisma.examAttempt.groupBy({ by: ['examId'], where: { submittedAt: { not: null } }, _count: { _all: true } });
  const submitted = new Map(counts.map((c) => [c.examId, c._count._all]));
  res.json(exams.map((e) => ({ ...withPhase(e), submitted: submitted.get(e.id) || 0 })));
}));

r.post('/', ah(async (req, res) => {
  const body = parse(ExamSchema, req.body);
  const exam = await prisma.exam.create({ data: { ...body, createdById: req.user.id } });
  await audit(req, { action: 'exam.create', entity: 'exam', entityId: exam.id, summary: `Created exam "${exam.title}" (${exam.durationMinutes} min, pass ${exam.passPercent}%)` });
  res.status(201).json(exam);
}));

r.get('/questions/template', (req, res) => {
  const rows = [
    ['Set', 'Question', 'Type', 'Option A', 'Option B', 'Option C', 'Option D', 'Option E', 'Option F', 'Correct', 'Marks', 'Explanation'],
    ['Set A', 'Which AWS service stores objects such as images and videos?', 'Single', 'EC2', 'S3', 'RDS', 'Lambda', '', '', 'B', '1', 'S3 is object storage.'],
    ['Set A', 'Which of these are Linux distributions? (choose all that apply)', 'Multiple', 'Ubuntu', 'Windows', 'Fedora', 'macOS', '', '', 'A,C', '2', ''],
    ['Set B', 'What does CPU stand for?', 'Single', 'Central Processing Unit', 'Computer Power Unit', 'Core Program Utility', '', '', '', 'A', '1', ''],
    ['Set B', 'Which are version control systems?', 'Multiple', 'Git', 'Docker', 'Subversion', 'Jenkins', '', '', 'A,C', '2', ''],
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="exam-questions-template.csv"');
  res.send(`﻿${rows.map((x) => x.map(csvCell).join(',')).join('\n')}\n`);
});

// Pick lists for assigning exams.
r.get('/lookup/batches', ah(async (_req, res) => {
  res.json(await prisma.batch.findMany({
    where: { isActive: true }, orderBy: { name: 'asc' },
    select: { id: true, name: true, timing: true, course: { select: { title: true } }, _count: { select: { students: true } } },
  }));
}));

r.get('/lookup/students', ah(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const batchId = req.query.batchId ? toInt(req.query.batchId) : null;
  res.json(await prisma.user.findMany({
    where: {
      role: 'STUDENT', status: 'ACTIVE',
      ...(batchId && { batchMemberships: { some: { batchId } } }),
      ...(q && { OR: [{ name: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }, { enrollmentNo: { contains: q } }] }),
    },
    orderBy: { name: 'asc' }, take: 300,
    select: { id: true, name: true, email: true, enrollmentNo: true, batchMemberships: { select: { batch: { select: { name: true } } } } },
  }));
}));

r.get('/:id', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  const [sets, assignments, attemptsBySet, assigned] = await Promise.all([
    prisma.examSet.findMany({ where: { examId: id }, orderBy: { name: 'asc' }, include: { questions: { select: { marks: true, type: true } } } }),
    prisma.examAssignment.findMany({
      where: { examId: id }, orderBy: { id: 'asc' },
      include: {
        set: { select: { id: true, name: true } },
        batch: { select: { id: true, name: true, isActive: true, _count: { select: { students: true } } } },
        student: { select: { id: true, name: true, email: true, enrollmentNo: true } },
      },
    }),
    prisma.examAttempt.groupBy({ by: ['setId'], where: { examId: id }, _count: { _all: true } }),
    assignedStudents(id),
  ]);
  const used = new Map(attemptsBySet.map((a) => [a.setId, a._count._all]));
  res.json({
    ...withPhase(exam),
    assignedCount: assigned.size,
    sets: sets.map((s) => ({
      id: s.id, name: s.name, questions: s.questions.length,
      single: s.questions.filter((q) => q.type === 'SINGLE').length,
      multiple: s.questions.filter((q) => q.type === 'MULTIPLE').length,
      totalMarks: s.questions.reduce((a, q) => a + q.marks, 0),
      attempts: used.get(s.id) || 0,
    })),
    assignments,
  });
}));

r.patch('/:id', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const before = await loadExam(id);
  const body = parse(ExamSchema.partial(), req.body);
  const started = await prisma.examAttempt.count({ where: { examId: id } });
  if (started && ['durationMinutes', 'passPercent', 'startAt', 'joinWindowMinutes'].some((k) => body[k] !== undefined && String(body[k]) !== String(before[k]))) {
    throw new HttpError(400, 'Students have already started this exam, so its timing and pass mark can no longer change');
  }
  const exam = await prisma.exam.update({ where: { id }, data: body });
  const changed = Object.keys(body).filter((k) => String(body[k]) !== String(before[k]));
  await audit(req, { action: 'exam.update', entity: 'exam', entityId: id, summary: `Updated exam "${exam.title}"${changed.length ? ` (${changed.join(', ')})` : ''}`, details: body });
  if (exam.status === 'SCHEDULED' && body.startAt && String(body.startAt) !== String(before.startAt)) {
    announceExam(exam, [...(await assignedStudents(id)).keys()]);
  }
  res.json(exam);
}));

r.delete('/:id', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  if (await prisma.examAttempt.count({ where: { examId: id } })) throw new HttpError(400, 'Students have taken this exam. Close it instead of deleting it.');
  await prisma.exam.delete({ where: { id } });
  await audit(req, { action: 'exam.delete', entity: 'exam', entityId: id, summary: `Deleted exam "${exam.title}"` });
  res.json({ ok: true });
}));

// ---------- schedule / open / close ----------

async function readyCheck(id) {
  const sets = await prisma.examSet.findMany({ where: { examId: id }, include: { _count: { select: { questions: true } } } });
  if (!sets.some((s) => s._count.questions)) throw new HttpError(400, 'Upload at least one question set first');
  const assigns = await prisma.examAssignment.findMany({ where: { examId: id }, include: { set: { include: { _count: { select: { questions: true } } } } } });
  if (!assigns.length) throw new HttpError(400, 'Assign the exam to at least one batch or student first');
  const empty = assigns.find((a) => !a.set._count.questions);
  if (empty) throw new HttpError(400, `${empty.set.name} has no questions but is assigned. Upload its questions or change the assignment.`);
  const students = await assignedStudents(id);
  if (!students.size) throw new HttpError(400, 'The assigned batches have no students yet');
  return students;
}

r.post('/:id/publish', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  if (exam.status === 'CLOSED') throw new HttpError(400, 'This exam is closed');
  if (!exam.startAt) throw new HttpError(400, 'Set the start date and time first');
  if (new Date(exam.startAt).getTime() < Date.now() - 60_000) throw new HttpError(400, 'The start time is in the past. Pick a new time or use "Start now".');
  const students = await readyCheck(id);
  const updated = await prisma.exam.update({ where: { id }, data: { status: 'SCHEDULED' } });
  announceExam(updated, [...students.keys()]);
  await audit(req, { action: 'exam.schedule', entity: 'exam', entityId: id, summary: `Scheduled exam "${exam.title}" for ${fmtWhen(exam.startAt)} (${students.size} students)` });
  res.json(withPhase(updated));
}));

r.post('/:id/start-now', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  if (exam.status === 'CLOSED') throw new HttpError(400, 'This exam is closed');
  if (['live', 'ending'].includes(phase(exam))) throw new HttpError(400, 'This exam is already open');
  if (await prisma.examAttempt.count({ where: { examId: id } })) throw new HttpError(400, 'Students have already taken this exam');
  const students = await readyCheck(id);
  const updated = await prisma.exam.update({ where: { id }, data: { status: 'SCHEDULED', startAt: new Date() } });
  announceExam(updated, [...students.keys()], { openNow: true });
  await audit(req, { action: 'exam.start', entity: 'exam', entityId: id, summary: `Opened exam "${exam.title}" now (${students.size} students)` });
  res.json(withPhase(updated));
}));

r.post('/:id/unschedule', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  if (await prisma.examAttempt.count({ where: { examId: id } })) throw new HttpError(400, 'Students have already started this exam');
  const updated = await prisma.exam.update({ where: { id }, data: { status: 'DRAFT' } });
  await audit(req, { action: 'exam.unschedule', entity: 'exam', entityId: id, summary: `Moved exam "${exam.title}" back to draft` });
  res.json(withPhase(updated));
}));

// Ends the exam now: anyone still writing is submitted with the answers saved so far.
r.post('/:id/close', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  const open = await prisma.examAttempt.findMany({ where: { examId: id, submittedAt: null }, select: { id: true } });
  for (const a of open) await submitAttempt(a.id, { auto: true });
  const updated = await prisma.exam.update({ where: { id }, data: { status: 'CLOSED', closedAt: new Date() } });
  await audit(req, { action: 'exam.close', entity: 'exam', entityId: id, summary: `Closed exam "${exam.title}"${open.length ? ` (${open.length} in-progress attempts submitted)` : ''}` });
  res.json(withPhase(updated));
}));

// ---------- question sets ----------

const TYPE_WORDS = { single: 'SINGLE', singlechoice: 'SINGLE', one: 'SINGLE', scq: 'SINGLE', radio: 'SINGLE', multiple: 'MULTIPLE', multiplechoice: 'MULTIPLE', multi: 'MULTIPLE', mcq: 'MULTIPLE', many: 'MULTIPLE', checkbox: 'MULTIPLE' };

// Correct answer as letters (B / A,C / AC), numbers (2 / 1,3) or the option text itself.
function parseCorrect(raw, options) {
  const v = String(raw || '').trim();
  if (!v) return { error: 'correct answer missing' };
  const whole = options.findIndex((o) => o && o.toLowerCase() === v.toLowerCase());
  if (whole >= 0) return { idx: [whole] };
  let idx;
  if (/^[A-H]{2,8}$/i.test(v)) idx = [...v.toUpperCase()].map((ch) => LETTERS.indexOf(ch));
  else {
    const parts = v.split(/[,;/|&\s]+/).map((x) => x.trim()).filter((x) => x && x.toLowerCase() !== 'and');
    idx = [];
    for (const p of parts) {
      const up = p.toUpperCase().replace(/^OPTION/, '');
      if (/^[A-H]$/.test(up)) idx.push(LETTERS.indexOf(up));
      else if (/^[1-8]$/.test(up)) idx.push(Number(up) - 1);
      else return { error: `correct answer "${v}" should be option letters such as B or A,C` };
    }
  }
  const uniq = [...new Set(idx)].sort((x, y) => x - y);
  if (uniq.some((i) => i < 0 || i >= options.length || !options[i])) return { error: `correct answer "${v}" points to an empty option` };
  return { idx: uniq };
}

function parseQuestions(rows, fallbackSet) {
  const head = rows[0].map(normHeader);
  const col = (...names) => head.findIndex((h) => names.includes(h));
  const c = {
    set: col('set', 'setname', 'paper', 'paperset'),
    q: col('question', 'questiontext', 'q'),
    type: col('type', 'questiontype', 'choice'),
    correct: col('correct', 'correctanswer', 'correctanswers', 'answer', 'answers', 'key'),
    marks: col('marks', 'mark', 'points', 'score'),
    expl: col('explanation', 'solution', 'reason'),
  };
  const opts = [];
  head.forEach((h, i) => { if (/^(option|opt|choice)?[a-h1-8]$/.test(h) && i !== c.set && i !== c.q && i !== c.type && i !== c.correct && i !== c.marks) opts.push(i); });
  if (c.q < 0) throw new HttpError(400, 'Could not find a "Question" column. Download the template to see the expected headings.');
  if (c.correct < 0) throw new HttpError(400, 'Could not find a "Correct" column. Download the template to see the expected headings.');
  if (opts.length < 2) throw new HttpError(400, 'Could not find option columns (Option A, Option B, ...). Download the template.');

  const out = []; const errors = [];
  rows.slice(1).forEach((row, i) => {
    const line = i + 2;
    const get = (k) => (k < 0 ? '' : String(row[k] ?? '').trim());
    const text = get(c.q);
    const options = opts.map((k) => get(k)).slice(0, MAX_OPTIONS);
    while (options.length && !options[options.length - 1]) options.pop();
    if (!text && !options.some(Boolean)) return; // blank line
    const errs = [];
    if (!text) errs.push('question text missing');
    if (options.filter(Boolean).length < 2) errs.push('needs at least 2 options');
    if (options.some((o) => !o)) errs.push('options must be filled in order (no gap between A, B, C...)');
    const corr = parseCorrect(get(c.correct), options);
    if (corr.error) errs.push(corr.error);
    let type = TYPE_WORDS[normHeader(get(c.type))] || null;
    if (get(c.type) && !type) errs.push(`type "${get(c.type)}" should be Single or Multiple`);
    if (!type && corr.idx) type = corr.idx.length > 1 ? 'MULTIPLE' : 'SINGLE';
    if (type === 'SINGLE' && corr.idx?.length > 1) errs.push('single choice question has more than one correct answer');
    const marks = get(c.marks) ? Number(get(c.marks)) : 1;
    if (!Number.isInteger(marks) || marks < 1 || marks > 100) errs.push('marks must be a whole number from 1 to 100');
    const setName = (get(c.set) || fallbackSet || 'Set A').slice(0, 60);
    if (errs.length) errors.push({ line, question: text.slice(0, 80), errors: errs });
    else out.push({ setName, text, type, options, correct: corr.idx, marks, explanation: get(c.expl) || null });
  });
  return { questions: out, errors };
}

// Upload questions. preview=1 only checks the file. With replace=1, sets named in the file are emptied first.
r.post('/:id/questions/upload', upload.single('file'), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  if (!req.file) throw new HttpError(400, 'Choose a file to upload');
  const rows = await readSheet(req.file);
  if (rows.length < 2) throw new HttpError(400, 'The file needs a heading row and at least one question');
  if (rows.length > 2001) throw new HttpError(400, 'Up to 2,000 questions per file');
  const { questions, errors } = parseQuestions(rows, (req.body.setName || '').trim());
  const bySet = new Map();
  for (const q of questions) { if (!bySet.has(q.setName)) bySet.set(q.setName, []); bySet.get(q.setName).push(q); }
  const summary = [...bySet.entries()].map(([name, qs]) => ({
    name, questions: qs.length, single: qs.filter((q) => q.type === 'SINGLE').length, multiple: qs.filter((q) => q.type === 'MULTIPLE').length,
    totalMarks: qs.reduce((a, q) => a + q.marks, 0),
  }));
  const preview = ['1', 'true'].includes(String(req.body.preview));
  if (preview) {
    req.audited = true;
    return res.json({ preview: true, sets: summary, errors, sample: questions.slice(0, 5) });
  }
  if (errors.length) throw new HttpError(400, `${errors.length} question${errors.length > 1 ? 's have' : ' has'} problems. Fix the file and upload again.`);
  if (!questions.length) throw new HttpError(400, 'No questions found in the file');
  const replace = ['1', 'true'].includes(String(req.body.replace));

  for (const [name, qs] of bySet) {
    let set = await prisma.examSet.findUnique({ where: { examId_name: { examId: id, name } } });
    if (set && await prisma.examAttempt.count({ where: { setId: set.id } })) throw new HttpError(400, `${name} has already been taken by students and cannot change`);
    if (!set) set = await prisma.examSet.create({ data: { examId: id, name } });
    else if (replace) await prisma.examQuestion.deleteMany({ where: { setId: set.id } });
    const start = replace ? 0 : await prisma.examQuestion.count({ where: { setId: set.id } });
    await prisma.examQuestion.createMany({
      data: qs.map((q, i) => ({ setId: set.id, position: start + i + 1, text: q.text, type: q.type, options: q.options, correct: q.correct, marks: q.marks, explanation: q.explanation })),
    });
  }
  await audit(req, {
    action: 'exam.questions_upload', entity: 'exam', entityId: id,
    summary: `Uploaded ${questions.length} questions to "${exam.title}" (${summary.map((s) => `${s.name}: ${s.questions}`).join(', ')})${replace ? ', replacing earlier questions' : ''}`,
    details: { file: req.file.originalname, sets: summary },
  });
  res.status(201).json({ sets: summary, added: questions.length });
}));

r.get('/:id/sets/:setId', ah(async (req, res) => {
  const set = await prisma.examSet.findFirst({ where: { id: toInt(req.params.setId), examId: toInt(req.params.id) }, include: { questions: { orderBy: { position: 'asc' } } } });
  if (!set) throw new HttpError(404, 'Set not found');
  res.json(set);
}));

r.patch('/:id/sets/:setId', ah(async (req, res) => {
  const { name } = parse(z.object({ name: z.string().trim().min(1).max(60) }), req.body);
  const set = await prisma.examSet.findFirst({ where: { id: toInt(req.params.setId), examId: toInt(req.params.id) } });
  if (!set) throw new HttpError(404, 'Set not found');
  try { res.json(await prisma.examSet.update({ where: { id: set.id }, data: { name } })); } catch { throw new HttpError(409, 'Another set already has that name'); }
}));

r.delete('/:id/sets/:setId', ah(async (req, res) => {
  const set = await prisma.examSet.findFirst({ where: { id: toInt(req.params.setId), examId: toInt(req.params.id) }, include: { exam: true } });
  if (!set) throw new HttpError(404, 'Set not found');
  if (await prisma.examAttempt.count({ where: { setId: set.id } })) throw new HttpError(400, 'Students have taken this set, so it cannot be deleted');
  await prisma.examSet.delete({ where: { id: set.id } });
  await audit(req, { action: 'exam.set_delete', entity: 'exam', entityId: set.examId, summary: `Deleted ${set.name} from "${set.exam.title}"` });
  res.json({ ok: true });
}));

// ---------- assignment ----------

r.post('/:id/assign', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  const body = parse(z.object({
    setId: z.coerce.number().int(),
    batchIds: z.array(z.coerce.number().int()).max(200).default([]),
    studentIds: z.array(z.coerce.number().int()).max(2000).default([]),
  }), req.body);
  if (!body.batchIds.length && !body.studentIds.length) throw new HttpError(400, 'Pick at least one batch or student');
  const set = await prisma.examSet.findFirst({ where: { id: body.setId, examId: id } });
  if (!set) throw new HttpError(400, 'Pick a question set of this exam');
  const batches = await prisma.batch.findMany({ where: { id: { in: body.batchIds } }, select: { id: true, name: true } });
  const students = await prisma.user.findMany({ where: { id: { in: body.studentIds }, role: 'STUDENT' }, select: { id: true } });
  const before = new Set((await assignedStudents(id)).keys());
  await prisma.$transaction([
    ...batches.map((b) => prisma.examAssignment.upsert({ where: { examId_batchId: { examId: id, batchId: b.id } }, create: { examId: id, setId: set.id, batchId: b.id }, update: { setId: set.id } })),
    ...students.map((s) => prisma.examAssignment.upsert({ where: { examId_studentId: { examId: id, studentId: s.id } }, create: { examId: id, setId: set.id, studentId: s.id }, update: { setId: set.id } })),
  ]);
  const after = await assignedStudents(id);
  const fresh = [...after.keys()].filter((s) => !before.has(s));
  if (exam.status === 'SCHEDULED' && !['finished'].includes(phase(exam))) announceExam(exam, fresh);
  await audit(req, {
    action: 'exam.assign', entity: 'exam', entityId: id,
    summary: `Assigned ${set.name} of "${exam.title}" to ${[batches.length && `${batches.length} batch${batches.length > 1 ? 'es' : ''} (${batches.map((b) => b.name).join(', ')})`, students.length && `${students.length} student${students.length > 1 ? 's' : ''}`].filter(Boolean).join(' and ')}`,
  });
  res.json({ assignedStudents: after.size, newStudents: fresh.length });
}));

r.delete('/:id/assignments/:aid', ah(async (req, res) => {
  const a = await prisma.examAssignment.findFirst({ where: { id: toInt(req.params.aid), examId: toInt(req.params.id) }, include: { exam: true, batch: true, student: true, set: true } });
  if (!a) throw new HttpError(404, 'Not found');
  await prisma.examAssignment.delete({ where: { id: a.id } });
  await audit(req, { action: 'exam.unassign', entity: 'exam', entityId: a.examId, summary: `Removed ${a.batch ? `batch ${a.batch.name}` : a.student?.name} from "${a.exam.title}"` });
  res.json({ ok: true });
}));

// ---------- results ----------

async function results(id) {
  const [assigned, attempts] = await Promise.all([
    assignedStudents(id),
    prisma.examAttempt.findMany({
      where: { examId: id },
      include: { set: { select: { name: true } }, certificate: { select: { id: true, certNo: true } } },
    }),
  ]);
  const ids = [...new Set([...assigned.keys(), ...attempts.map((a) => a.studentId)])];
  const [students, sets] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true, enrollmentNo: true } }),
    prisma.examSet.findMany({ where: { examId: id }, select: { id: true, name: true } }),
  ]);
  const setName = new Map(sets.map((s) => [s.id, s.name]));
  const byStudent = new Map(attempts.map((a) => [a.studentId, a]));
  const now = new Date();
  return students.map((s) => {
    const a = byStudent.get(s.id);
    const status = !a ? 'NOT_STARTED' : a.submittedAt ? (a.passed ? 'PASSED' : 'FAILED') : now > a.deadlineAt ? 'SUBMITTING' : 'IN_PROGRESS';
    return {
      student: s, set: a ? a.set.name : setName.get(assigned.get(s.id)) || '-', status,
      startedAt: a?.startedAt ?? null, submittedAt: a?.submittedAt ?? null, autoSubmitted: a?.autoSubmitted ?? false,
      score: a?.score ?? null, maxScore: a?.maxScore ?? null, percent: a?.percent != null ? Number(a.percent) : null,
      certificate: a?.certificate ?? null,
    };
  }).sort((x, y) => (y.percent ?? -1) - (x.percent ?? -1) || x.student.name.localeCompare(y.student.name));
}

r.get('/:id/results', ah(async (req, res) => {
  const id = toInt(req.params.id);
  await loadExam(id);
  const rows = await results(id);
  const done = rows.filter((x) => x.submittedAt);
  res.json({
    rows,
    stats: {
      assigned: rows.length, started: rows.filter((x) => x.status !== 'NOT_STARTED').length, submitted: done.length,
      passed: rows.filter((x) => x.status === 'PASSED').length, failed: rows.filter((x) => x.status === 'FAILED').length,
      average: done.length ? Math.round((done.reduce((a, x) => a + x.percent, 0) / done.length) * 10) / 10 : null,
      highest: done.length ? Math.max(...done.map((x) => x.percent)) : null,
    },
  });
}));

r.get('/:id/results.csv', ah(async (req, res) => {
  const id = toInt(req.params.id);
  const exam = await loadExam(id);
  const rows = await results(id);
  const head = ['Enrollment no', 'Student', 'Email', 'Set', 'Status', 'Score', 'Out of', 'Percent', 'Started', 'Submitted', 'Auto submitted', 'Certificate'];
  const when = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) : '');
  const lines = rows.map((x) => [x.student.enrollmentNo, x.student.name, x.student.email, x.set, x.status.replace('_', ' ').toLowerCase(), x.score ?? '', x.maxScore ?? '', x.percent ?? '', when(x.startedAt), when(x.submittedAt), x.autoSubmitted ? 'yes' : '', x.certificate?.certNo || ''].map(csvCell).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="results-${exam.title.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.csv"`);
  res.send(`﻿${[head.join(','), ...lines].join('\n')}\n`);
}));

export default r;
