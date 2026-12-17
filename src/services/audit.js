// Activity log: who did what and when. Route handlers call audit() for meaningful
// summaries; auditMiddleware records any other change (POST/PUT/PATCH/DELETE) so nothing is missed.
import { prisma } from '../lib/prisma.js';

const clientIp = (req) => req?.ip || req?.socket?.remoteAddress || null;

export async function audit(req, { action, entity, entityId, summary, details, user }) {
  const u = user || req?.user;
  if (req) req.audited = true;
  try {
    await prisma.auditLog.create({
      data: {
        userId: u?.id ?? null, userName: u?.name ?? null, userRole: u?.role ?? null,
        action, entity: entity ?? null, entityId: entityId ?? null,
        summary, details: details ?? undefined, ip: req ? clientIp(req) : null,
      },
    });
  } catch (e) {
    console.error('Audit log write failed', e.message);
  }
}

// Fields never stored in the log.
const SECRET_KEYS = /pass|token|secret/i;
const scrub = (obj) => {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !SECRET_KEYS.test(k)).map(([k, v]) => [k, typeof v === 'string' && v.length > 500 ? `${v.slice(0, 500)}…` : v]));
};

const VERB = { POST: 'Created', PUT: 'Updated', PATCH: 'Updated', DELETE: 'Deleted' };

export function auditMiddleware(req, res, next) {
  if (!VERB[req.method] || req.path.startsWith('/api/webhooks') || req.path.startsWith('/api/auth')) return next();
  res.on('finish', () => {
    if (req.audited || !req.user || res.statusCode >= 400) return;
    const parts = req.originalUrl.split('?')[0].replace(/^\/api\//, '').split('/');
    const entity = parts[0];
    const entityId = Number.parseInt(parts[1], 10);
    audit(req, {
      action: `${entity}.${req.method.toLowerCase()}`,
      entity, entityId: Number.isNaN(entityId) ? null : entityId,
      summary: `${VERB[req.method]} ${parts.join(' / ')}`,
      details: scrub(req.body),
    });
  });
  next();
}
