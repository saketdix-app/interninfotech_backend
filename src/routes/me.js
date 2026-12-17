// The signed-in user's own profile, settings, fees, receipts and notifications.
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, HttpError } from '../lib/http.js';
import { requireAuth, publicUser } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { withCoverage } from '../services/feeSchedule.js';

const r = Router();
r.use(requireAuth);

r.get('/profile', ah(async (req, res) => {
  const profile = req.user.role === 'STUDENT'
    ? await prisma.studentProfile.upsert({ where: { userId: req.user.id }, create: { userId: req.user.id, whatsappNumber: req.user.phone }, update: {} })
    : null;
  res.json({ user: publicUser(req.user), profile });
}));

const phone = z.string().regex(/^[+\d][\d\s-]{8,15}$/, 'Enter a valid phone number');
const optPhone = phone.optional().nullable().or(z.literal(''));

r.put('/profile', ah(async (req, res) => {
  const body = parse(z.object({
    name: z.string().min(2).optional(),
    email: z.string().email().optional(),
    phone: phone.optional(),
    profile: z.object({
      whatsappNumber: optPhone,
      whatsappOptIn: z.boolean().optional(),
      emailNotifications: z.boolean().optional(),
      dateOfBirth: z.coerce.date().optional().nullable(),
      address: z.string().optional().nullable(),
      city: z.string().optional().nullable(),
      qualification: z.string().optional().nullable(),
      parentName: z.string().optional().nullable(),
      parentPhone: optPhone,
      parentAltPhone: optPhone,
      parentEmail: z.string().email().optional().nullable().or(z.literal('')),
    }).optional(),
  }), req.body);

  if (body.email && body.email.toLowerCase() !== req.user.email) {
    if (await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } })) throw new HttpError(409, 'That email is already in use');
  }
  if (body.profile?.whatsappOptIn && !(body.profile.whatsappNumber || body.phone || req.user.phone)) {
    throw new HttpError(400, 'Add a WhatsApp number to turn on WhatsApp notifications');
  }
  const user = await prisma.user.update({
    where: { id: req.user.id },
    data: { name: body.name, email: body.email?.toLowerCase(), phone: body.phone },
    include: { extraRoles: { select: { role: true } } },
  });
  let profile = null;
  if (req.user.role === 'STUDENT' && body.profile) {
    const p = Object.fromEntries(Object.entries(body.profile).map(([k, v]) => [k, v === '' ? null : v]));
    profile = await prisma.studentProfile.upsert({ where: { userId: user.id }, create: { userId: user.id, ...p }, update: p });
  }
  const fields = [...Object.keys(body).filter((k) => k !== 'profile'), ...Object.keys(body.profile || {})];
  await audit(req, { action: 'profile.update', entity: 'user', entityId: user.id, summary: `${user.name} updated their profile (${fields.join(', ') || 'no changes'})` });
  res.json({ user: publicUser(user), profile });
}));

r.get('/fees', ah(async (req, res) => {
  const enrollments = await prisma.enrollment.findMany({
    where: { studentId: req.user.id },
    include: {
      course: { select: { title: true } }, batch: { select: { name: true } },
      payments: { include: { receipt: true }, orderBy: { createdAt: 'desc' } },
      installments: { orderBy: { dueDate: 'asc' } },
    },
    orderBy: { createdAt: 'desc' },
  });
  res.json(enrollments.map((e) => {
    const net = Number(e.totalFee) - Number(e.discount);
    const paid = e.payments.filter((p) => p.status === 'PAID').reduce((s, p) => s + Number(p.amount), 0);
    return { ...e, net, paid, balance: Math.max(0, net - paid), installments: withCoverage(e.installments, paid) };
  }));
}));

r.get('/notifications', ah(async (req, res) => {
  res.json(await prisma.notification.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 50 }));
}));

r.post('/notifications/read', ah(async (req, res) => {
  await prisma.notification.updateMany({ where: { userId: req.user.id, read: false }, data: { read: true } });
  res.json({ ok: true });
}));

export default r;
