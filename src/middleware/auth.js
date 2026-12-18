import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/http.js';

export const STAFF_ROLES = ['ADMIN', 'FACULTY', 'COUNSELLOR', 'SALES', 'MARKETING', 'TELECALLER', 'ACCOUNTS', 'EXAM_COORDINATOR', 'TPO'];
export const ALL_ROLES = [...STAFF_ROLES, 'STUDENT'];

export function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

export async function requireAuth(req, _res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw new HttpError(401, 'Not signed in');
    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      throw new HttpError(401, 'Session expired, please sign in again');
    }
    const user = await prisma.user.findUnique({ where: { id: payload.sub }, include: { extraRoles: { select: { role: true } } } });
    if (!user || user.status !== 'ACTIVE') throw new HttpError(401, 'Account is not active');
    user.roles = rolesOf(user);
    delete user.extraRoles;
    req.user = user;
    next();
  } catch (e) {
    next(e);
  }
}

// Main role plus any extra roles the admin gave this person.
export const rolesOf = (u) => [...new Set([u.role, ...(u.roles || []), ...(u.extraRoles || []).map((r) => r.role || r)])];

// has(user, 'COUNSELLOR', 'TELECALLER'): true if the user holds any of these roles.
export const has = (user, ...roles) => rolesOf(user).some((r) => roles.includes(r));

// Faculty-only limits (own batches, own uploads) apply only when the person has no wider role.
export const facultyOnly = (user) => has(user, 'FACULTY') && !has(user, 'ADMIN', 'COUNSELLOR', 'ACCOUNTS');

// Prisma filter: users holding this role as main or extra role.
export const withRole = (role) => ({ OR: [{ role }, { extraRoles: { some: { role } } }] });

// requireRole('ADMIN', 'FACULTY') - ADMIN is always allowed. Any of the user's roles counts.
export const requireRole = (...roles) => (req, _res, next) => {
  if (!req.user) return next(new HttpError(401, 'Not signed in'));
  if (has(req.user, 'ADMIN', ...roles)) return next();
  next(new HttpError(403, 'You do not have access to this'));
};

export const publicUser = (u) => {
  if (!u) return u;
  const { passwordHash, extraRoles, ...rest } = u;
  return { ...rest, roles: rolesOf(u) };
};
