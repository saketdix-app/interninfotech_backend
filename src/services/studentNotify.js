// One place to tell a student about something: always in the portal, by email if they have
// an email and haven't turned email off, and on WhatsApp if they opted in with a number.
import { prisma } from '../lib/prisma.js';
import { notify } from './notify.js';
import { sendEmail } from './email.js';
import { sendWhatsAppNotice } from './whatsapp.js';

const INSTITUTE = () => process.env.INSTITUTE_NAME || 'INTERNINFOTECH';
const portalUrl = (link) => `${(process.env.FRONTEND_URL || 'http://localhost:3000').split(',')[0]}${link || '/portal'}`;

// Template names come from .env so they can be changed without code changes.
export const WHATSAPP_TEMPLATES = {
  BATCH_ASSIGNED: 'WHATSAPP_TEMPLATE_BATCH_ASSIGNED',
  CONTENT_ASSIGNED: 'WHATSAPP_TEMPLATE_CONTENT_ASSIGNED',
  FEE_DUE: 'WHATSAPP_TEMPLATE_FEE_DUE',
  FEE_OVERDUE: 'WHATSAPP_TEMPLATE_FEE_OVERDUE',
  BROADCAST: 'WHATSAPP_TEMPLATE_BROADCAST',
  EXAM_SCHEDULED: 'WHATSAPP_TEMPLATE_EXAM_SCHEDULED',
  EXAM_RESULT: 'WHATSAPP_TEMPLATE_EXAM_RESULT',
  INTERVIEW_SCHEDULED: 'WHATSAPP_TEMPLATE_INTERVIEW_SCHEDULED',
  INTERVIEW_RESULT: 'WHATSAPP_TEMPLATE_INTERVIEW_RESULT',
};

export function channelsFor(student) {
  const p = student.studentProfile;
  return {
    email: Boolean(student.email && p?.emailNotifications !== false),
    whatsapp: Boolean(p?.whatsappOptIn && (p.whatsappNumber || student.phone)),
    whatsappNumber: p?.whatsappNumber || student.phone,
  };
}

/**
 * event: key of WHATSAPP_TEMPLATES
 * params: WhatsApp template body parameters, in order
 * channels: optional subset, e.g. { email: true, whatsapp: false, portal: true }
 */
export async function notifyStudent(studentOrId, { event, title, text, link, params = [], channels }) {
  const student = typeof studentOrId === 'object' && studentOrId.studentProfile !== undefined
    ? studentOrId
    : await prisma.user.findUnique({ where: { id: Number(studentOrId?.id ?? studentOrId) }, include: { studentProfile: true } });
  if (!student) return { skipped: true };
  const want = { portal: true, email: true, whatsapp: true, ...channels };
  const can = channelsFor(student);
  const result = { email: 'skipped', whatsapp: 'skipped' };

  if (want.portal) await notify(student.id, title, text, link);

  const sends = [];
  if (want.email && can.email) {
    sends.push(sendEmail({
      to: student.email,
      subject: `${title} - ${INSTITUTE()}`,
      text: `Hi ${student.name},\n\n${text}\n\nOpen your student portal: ${portalUrl(link)}\n\n${INSTITUTE()}\n\nYou can change your notification settings in the portal under My settings.`,
    }).then(() => { result.email = 'sent'; }, (e) => { result.email = 'failed'; console.error('Email notice failed', e.message); }));
  }
  if (want.whatsapp && can.whatsapp) {
    const template = event ? process.env[WHATSAPP_TEMPLATES[event]] : undefined;
    sends.push(sendWhatsAppNotice(can.whatsappNumber, {
      template, params: [student.name, ...params], subject: event || title,
      text: `Hi ${student.name}, ${text} - ${INSTITUTE()}`,
    }).then(() => { result.whatsapp = 'sent'; }, (e) => { result.whatsapp = 'failed'; console.error('WhatsApp notice failed', e.message); }));
  }
  await Promise.all(sends);
  return result;
}

// Fire-and-forget for many students; never blocks or fails the request that triggered it.
export function notifyStudentsInBackground(studentIds, build) {
  const ids = [...new Set(studentIds)];
  if (!ids.length) return;
  (async () => {
    const students = await prisma.user.findMany({ where: { id: { in: ids }, role: 'STUDENT' }, include: { studentProfile: true } });
    for (const s of students) {
      try { await notifyStudent(s, typeof build === 'function' ? build(s) : build); } catch (e) { console.error('notify failed', e.message); }
    }
  })();
}
