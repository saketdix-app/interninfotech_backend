// Student enrollment numbers: <prefix>-<YY of joining>-<running number>, e.g. IIT-26-00015.
// The running number never repeats, so numbers stay unique even across years.
import { prisma } from '../lib/prisma.js';
import { nextSeq } from '../lib/sequence.js';

const PREFIX = () => (process.env.ENROLLMENT_PREFIX || 'IIT').trim().toUpperCase();

export async function assignEnrollmentNo(userId) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, enrollmentNo: true, createdAt: true } });
  if (!user || user.role !== 'STUDENT' || user.enrollmentNo) return user?.enrollmentNo || null;
  const n = await nextSeq('student_enrollment');
  const no = `${PREFIX()}-${String(user.createdAt.getFullYear()).slice(-2)}-${String(n).padStart(5, '0')}`;
  await prisma.user.update({ where: { id: userId }, data: { enrollmentNo: no } });
  return no;
}

// Gives a number to every student who doesn't have one yet, oldest first.
export async function backfillEnrollmentNos() {
  const missing = await prisma.user.findMany({ where: { role: 'STUDENT', enrollmentNo: null }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  for (const u of missing) await assignEnrollmentNo(u.id);
  if (missing.length) console.log(`Gave enrollment numbers to ${missing.length} student(s)`);
}
