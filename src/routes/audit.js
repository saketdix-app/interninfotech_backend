// Admin: search and filter the activity log.
import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { ah } from '../lib/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const r = Router();
r.use(requireAuth, requireRole());

function buildWhere(q) {
  const { userId, role, action, entity, entityId, from, to, search } = q;
  const end = to ? new Date(to) : null;
  if (end && /^\d{4}-\d{2}-\d{2}$/.test(to)) end.setHours(23, 59, 59, 999);
  return {
    ...(userId && { userId: Number(userId) }),
    ...(role && { userRole: role }),
    ...(action && { action: { startsWith: action } }),
    ...(entity && { entity }),
    ...(entityId && { entityId: Number(entityId) }),
    ...((from || to) && { createdAt: { ...(from && { gte: new Date(from) }), ...(end && { lte: end }) } }),
    ...(search && { OR: [{ summary: { contains: search } }, { userName: { contains: search } }, { action: { contains: search } }] }),
  };
}

r.get('/', ah(async (req, res) => {
  const where = buildWhere(req.query);
  const pageSize = Math.min(Number(req.query.pageSize) || 50, 200);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: pageSize, skip: (page - 1) * pageSize }),
    prisma.auditLog.count({ where }),
  ]);
  res.json({ items, total, page, pageSize });
}));

// Values for the filter drop-downs.
r.get('/facets', ah(async (_req, res) => {
  const [actions, users] = await Promise.all([
    prisma.auditLog.groupBy({ by: ['action'], _count: { _all: true }, orderBy: { action: 'asc' } }),
    prisma.auditLog.groupBy({ by: ['userId', 'userName', 'userRole'], where: { userId: { not: null } }, _count: { _all: true }, orderBy: { userName: 'asc' } }),
  ]);
  res.json({ actions: actions.map((a) => ({ action: a.action, count: a._count._all })), users: users.map((u) => ({ id: u.userId, name: u.userName, role: u.userRole })) });
}));

// CSV export of the current filter (up to 10,000 rows).
r.get('/export', ah(async (req, res) => {
  const rows = await prisma.auditLog.findMany({ where: buildWhere(req.query), orderBy: { createdAt: 'desc' }, take: 10000 });
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = ['Time,User,Role,Action,Summary,IP', ...rows.map((r) => [r.createdAt.toISOString(), r.userName, r.userRole, r.action, r.summary, r.ip].map(esc).join(','))].join('\n');
  res.setHeader('Content-Disposition', 'attachment; filename="activity-log.csv"');
  res.type('text/csv').send(csv);
}));

export default r;
