// One place to create enrollments and batch places, so the student page and lead enrollment
// apply the same rules. A student can hold any number of enrollments (one per course) and
// belong to any number of batches, including several batches of the same course.
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/http.js';
import { notifyStudentsInBackground } from './studentNotify.js';
import { buildPlan } from './feePlan.js';

const netOf = (r) => Number(r.totalFee) - Number(r.discount || 0);

// Checks a batch can take this student for this course. Returns the batch.
async function checkBatch(batchId, courseId) {
  const batch = await prisma.batch.findUnique({ where: { id: batchId }, include: { course: { select: { title: true } } } });
  if (!batch) throw new HttpError(400, 'Batch not found');
  if (!batch.isActive) throw new HttpError(400, `Batch "${batch.name}" is turned off`);
  if (courseId && batch.courseId && batch.courseId !== courseId) {
    throw new HttpError(400, `Batch "${batch.name}" is for ${batch.course?.title || 'another course'}`);
  }
  return batch;
}

// Adds a student to a batch (no-op if already there) and tells them.
export async function addToBatch(studentId, batch, { quiet = false } = {}) {
  const { count } = await prisma.batchStudent.createMany({ data: [{ batchId: batch.id, studentId }], skipDuplicates: true });
  if (count && !quiet) {
    notifyStudentsInBackground([studentId], {
      event: 'BATCH_ASSIGNED', title: 'Added to a batch',
      text: `You have been added to batch "${batch.name}"${batch.timing ? ` (${batch.timing})` : ''}.`, link: '/portal/learn', params: [batch.name, batch.timing || '-'],
    });
  }
  return count > 0;
}

// Validates every row first, so a bad row creates nothing.
export async function checkEnrollments(studentId, rows) {
  const courseIds = rows.map((r) => r.courseId);
  if (new Set(courseIds).size !== courseIds.length) throw new HttpError(400, 'The same course is listed twice');
  const courses = await prisma.course.findMany({ where: { id: { in: courseIds } }, select: { id: true, title: true } });
  for (const id of courseIds) if (!courses.some((c) => c.id === id)) throw new HttpError(400, 'Course not found');
  if (studentId) {
    const existing = await prisma.enrollment.findFirst({
      where: { studentId, courseId: { in: courseIds }, status: 'ACTIVE' }, include: { course: { select: { title: true } } },
    });
    if (existing) throw new HttpError(409, `Already enrolled in ${existing.course.title}. Add a batch to that enrollment instead.`);
  }
  for (const r of rows) {
    if (Number(r.discount || 0) > Number(r.totalFee)) throw new HttpError(400, 'The discount is more than the fee');
    buildPlan({ net: netOf(r), ...r }); // throws on a bad plan before anything is saved
  }
  const batches = {};
  for (const r of rows) if (r.batchId) batches[r.batchId] = await checkBatch(r.batchId, r.courseId);
  return batches;
}

export async function createEnrollments(studentId, rows, createdById, batches, { quiet = false } = {}) {
  const out = [];
  for (const r of rows) {
    const e = await prisma.enrollment.create({
      data: {
        studentId, courseId: r.courseId, batchId: r.batchId ?? null, totalFee: r.totalFee, discount: r.discount || 0, createdById,
        feePlan: r.feePlan || null,
        downPayment: r.feePlan === 'INSTALLMENTS' ? r.downPayment || 0 : null,
        installmentCount: r.feePlan === 'INSTALLMENTS' ? r.installmentCount : null,
      },
      include: { course: true },
    });
    const plan = buildPlan({ net: netOf(r), ...r });
    if (plan.length) await prisma.feeInstallment.createMany({ data: plan.map((i) => ({ ...i, enrollmentId: e.id })) });
    if (r.batchId) await addToBatch(studentId, batches[r.batchId], { quiet });
    out.push(e);
  }
  return out;
}

// Puts an enrolled student in one more batch of that course (e.g. a weekend lab batch).
export async function addEnrollmentBatch(enrollmentId, batchId) {
  const e = await prisma.enrollment.findUnique({ where: { id: enrollmentId }, include: { course: true, student: { select: { name: true } } } });
  if (!e) throw new HttpError(404, 'Enrollment not found');
  const batch = await checkBatch(batchId, e.courseId);
  const added = await addToBatch(e.studentId, batch);
  if (!e.batchId) await prisma.enrollment.update({ where: { id: e.id }, data: { batchId } });
  return { enrollment: e, batch, added };
}
