// Admin user management: approve staff sign-ups, change roles, create staff accounts.
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole, publicUser, ALL_ROLES, withRole, rolesOf } from '../middleware/auth.js';
import { assignUnassignedLeads } from '../services/leadAssignment.js';
import { notify } from '../services/notify.js';
import { assignEnrollmentNo } from '../services/enrollmentNo.js';
import { audit } from '../services/audit.js';

const r = Router();
r.use(requireAuth);

// Lightweight directory (faculty pick lists, etc.) for any staff member.
r.get('/directory', requireRole('FACULTY', 'COUNSELLOR', 'ACCOUNTS', 'SALES', 'MARKETING', 'TELECALLER'), ah(async (req, res) => {
  const role = req.query.role;
  const users = await prisma.user.findMany({
    where: { status: 'ACTIVE', ...(role && withRole(role)) },
    select: { id: true, name: true, email: true, role: true, phone: true },
    orderBy: { name: 'asc' },
  });
  res.json(users);
}));

r.get('/', requireRole(), ah(async (req, res) => {
  const { role, status, q } = req.query;
  const users = await prisma.user.findMany({
    where: {
      ...(status && { status }),
      AND: [
        ...(role ? [withRole(role)] : []),
        ...(q ? [{ OR: [{ name: { contains: q } }, { email: { contains: q } }, { phone: { contains: q } }] }] : []),
      ],
    },
    include: { extraRoles: { select: { role: true } } },
    orderBy: { createdAt: 'desc' },
  });
  res.json(users.map(publicUser));
}));

const LEAD_ROLES = ['TELECALLER', 'COUNSELLOR'];
const RoleList = z.array(z.enum(ALL_ROLES)).min(1).max(ALL_ROLES.length);

// First role is the main one (shown on the badge, decides the home screen); the rest are extra.
// A student account can't also hold staff roles.
function splitRoles(list) {
  const roles = [...new Set(list)];
  if (roles.includes('STUDENT') && roles.length > 1) throw new HttpError(400, 'A student account cannot also have staff roles');
  return { main: roles[0], extra: roles.slice(1) };
}

async function setExtraRoles(userId, extra) {
  await prisma.$transaction([
    prisma.userRole.deleteMany({ where: { userId } }),
    ...(extra.length ? [prisma.userRole.createMany({ data: extra.map((role) => ({ userId, role })) })] : []),
  ]);
}

const loadUser = (id) => prisma.user.findUnique({ where: { id }, include: { extraRoles: { select: { role: true } } } });

r.post('/', requireRole(), ah(async (req, res) => {
  const body = parse(z.object({
    name: z.string().min(2), email: z.string().email(), phone: z.string().optional(),
    password: z.string().min(8), role: z.enum(ALL_ROLES).optional(), roles: RoleList.optional(),
  }).refine((b) => b.role || b.roles, 'Pick at least one role'), req.body);
  const { main, extra } = splitRoles(body.roles || [body.role]);
  body.role = main;
  if (await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } })) throw new HttpError(409, 'Email already exists');
  const user = await prisma.user.create({
    data: {
      name: body.name, email: body.email.toLowerCase(), phone: body.phone, role: body.role, status: 'ACTIVE',
      passwordHash: await bcrypt.hash(body.password, 10),
      ...(body.role === 'STUDENT' && { studentProfile: { create: { whatsappNumber: body.phone } } }),
    },
  });
  await setExtraRoles(user.id, extra);
  if (main === 'STUDENT') await assignEnrollmentNo(user.id);
  const roles = [main, ...extra];
  if (roles.some((x) => LEAD_ROLES.includes(x))) await assignUnassignedLeads();
  await audit(req, { action: 'user.create', entity: 'user', entityId: user.id, summary: `Created account for ${user.name} (${user.email}) with roles: ${roles.map((x) => x.toLowerCase()).join(', ')}` });
  res.status(201).json(publicUser(await loadUser(user.id)));
}));

r.patch('/:id', requireRole(), ah(async (req, res) => {
  const id = toInt(req.params.id);
  const body = parse(z.object({
    status: z.enum(['PENDING', 'ACTIVE', 'DISABLED']).optional(),
    role: z.enum(ALL_ROLES).optional(),
    roles: RoleList.optional(),
    name: z.string().min(2).optional(),
    phone: z.string().optional(),
  }), req.body);
  if (id === req.user.id && (body.status && body.status !== 'ACTIVE')) throw new HttpError(400, 'You cannot disable your own account');
  const before = await loadUser(id);
  if (!before) throw new HttpError(404, 'User not found');
  const beforeRoles = rolesOf(before);
  const { roles: newRoles, ...data } = body;
  let roleChange = null;
  if (newRoles) {
    const { main, extra } = splitRoles(newRoles);
    if (id === req.user.id && !newRoles.includes('ADMIN') && beforeRoles.includes('ADMIN')) throw new HttpError(400, 'You cannot remove your own admin role');
    if (beforeRoles.includes('STUDENT') !== (main === 'STUDENT')) throw new HttpError(400, 'Student and staff accounts cannot be switched into each other');
    data.role = main;
    await setExtraRoles(id, extra);
    const after = [main, ...extra];
    if (after.join() !== beforeRoles.join()) roleChange = `roles: ${beforeRoles.join(', ').toLowerCase()} → ${after.join(', ').toLowerCase()}`;
  }
  await prisma.user.update({ where: { id }, data });
  const user = await loadUser(id);
  delete body.roles;
  if (user.role === 'STUDENT') {
    await prisma.studentProfile.upsert({ where: { userId: id }, create: { userId: id, whatsappNumber: user.phone }, update: {} });
  }
  if (before.status !== 'ACTIVE' && user.status === 'ACTIVE') {
    await notify(user.id, 'Account approved', 'Your account has been approved. Welcome to INTERNINFOTECH!', '/portal');
  }
  if (user.status === 'ACTIVE' && rolesOf(user).some((x) => LEAD_ROLES.includes(x))) await assignUnassignedLeads();
  const changes = Object.entries(data).filter(([k, v]) => k !== 'role' && before[k] !== v).map(([k, v]) => `${k}: ${String(before[k]).toLowerCase()} → ${String(v).toLowerCase()}`);
  if (roleChange) changes.push(roleChange);
  const verb = before.status !== user.status ? (user.status === 'ACTIVE' ? (before.status === 'PENDING' ? 'Approved' : 'Activated') : user.status === 'DISABLED' ? 'Disabled' : 'Updated') : 'Updated';
  await audit(req, { action: `user.${verb.toLowerCase()}`, entity: 'user', entityId: id, summary: `${verb} ${user.name}${changes.length ? ` (${changes.join(', ')})` : ''}`, details: { ...data, ...(newRoles && { roles: newRoles }) } });
  res.json(publicUser(user));
}));

export default r;
