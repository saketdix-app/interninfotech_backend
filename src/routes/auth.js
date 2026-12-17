import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, HttpError } from '../lib/http.js';
import { withRole, signToken, requireAuth, publicUser, ALL_ROLES } from '../middleware/auth.js';
import { assignEnrollmentNo } from '../services/enrollmentNo.js';
import { audit } from '../services/audit.js';

const r = Router();

const SignupSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  phone: z.string().min(10).max(15),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  role: z.enum(ALL_ROLES.filter((x) => x !== 'ADMIN')).default('STUDENT'),
  whatsappOptIn: z.boolean().optional(),
});

// Students are active immediately. Staff accounts wait for admin approval.
r.post('/signup', ah(async (req, res) => {
  const body = parse(SignupSchema, req.body);
  const email = body.email.toLowerCase();
  if (await prisma.user.findUnique({ where: { email } })) throw new HttpError(409, 'An account with this email already exists');
  const isStudent = body.role === 'STUDENT';
  const user = await prisma.user.create({
    data: {
      name: body.name, email, phone: body.phone, role: body.role,
      passwordHash: await bcrypt.hash(body.password, 10),
      status: isStudent ? 'ACTIVE' : 'PENDING',
      ...(isStudent && { studentProfile: { create: { whatsappNumber: body.phone, whatsappOptIn: !!body.whatsappOptIn } } }),
    },
  });
  if (isStudent) user.enrollmentNo = await assignEnrollmentNo(user.id);
  await audit(req, { user, action: 'user.signup', entity: 'user', entityId: user.id, summary: `${user.name} signed up as ${user.role.toLowerCase()}${isStudent ? '' : ' (waiting for approval)'}` });
  if (!isStudent) {
    const admins = await prisma.user.findMany({ where: { ...withRole('ADMIN'), status: 'ACTIVE' }, select: { id: true } });
    await prisma.notification.createMany({
      data: admins.map((a) => ({ userId: a.id, title: 'New staff sign-up', body: `${user.name} signed up as ${user.role} and needs approval.`, link: '/portal/users' })),
    });
    return res.status(201).json({ pending: true, message: 'Account created. An admin will approve it shortly.' });
  }
  res.status(201).json({ token: signToken(user), user: publicUser(user) });
}));

r.post('/login', ah(async (req, res) => {
  const { email, password } = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() }, include: { extraRoles: { select: { role: true } } } });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    await audit(req, { user, action: 'auth.login_failed', entity: 'user', entityId: user?.id, summary: `Failed sign-in for ${email.toLowerCase()}` });
    throw new HttpError(401, 'Wrong email or password');
  }
  if (user.status === 'PENDING') throw new HttpError(403, 'Your account is waiting for admin approval');
  if (user.status === 'DISABLED') throw new HttpError(403, 'Your account has been disabled');
  await audit(req, { user, action: 'auth.login', entity: 'user', entityId: user.id, summary: `${user.name} signed in` });
  res.json({ token: signToken(user), user: publicUser(user) });
}));

r.get('/me', requireAuth, ah(async (req, res) => {
  const unread = await prisma.notification.count({ where: { userId: req.user.id, read: false } });
  res.json({ user: publicUser(req.user), unreadNotifications: unread });
}));

r.post('/change-password', requireAuth, ah(async (req, res) => {
  const { currentPassword, newPassword } = parse(z.object({ currentPassword: z.string(), newPassword: z.string().min(8) }), req.body);
  if (!(await bcrypt.compare(currentPassword, req.user.passwordHash))) throw new HttpError(400, 'Current password is wrong');
  await prisma.user.update({ where: { id: req.user.id }, data: { passwordHash: await bcrypt.hash(newPassword, 10) } });
  await audit(req, { action: 'auth.change_password', entity: 'user', entityId: req.user.id, summary: `${req.user.name} changed their password` });
  res.json({ ok: true });
}));

export default r;
