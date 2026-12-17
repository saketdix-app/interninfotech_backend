// Auto-assignment: picks the active user of the given role with the fewest open leads.
// Ties go to whoever was assigned a lead longest ago, which gives round-robin behaviour.
import { prisma } from '../lib/prisma.js';
import { notify } from './notify.js';

const OPEN_TELECALLER = ['NEW', 'CONTACTED', 'FOLLOW_UP'];
const OPEN_COUNSELLOR = ['READY_FOR_COUNSELLING', 'COUNSELLING'];

async function pickUser(role) {
  const users = await prisma.user.findMany({
    where: { status: 'ACTIVE', OR: [{ role }, { extraRoles: { some: { role } } }] },
    select: { id: true, name: true, lastLeadAssignedAt: true },
  });
  if (!users.length) return null;
  const field = role === 'TELECALLER' ? 'telecallerId' : 'counsellorId';
  const statuses = role === 'TELECALLER' ? OPEN_TELECALLER : OPEN_COUNSELLOR;
  const counts = await prisma.lead.groupBy({
    by: [field],
    where: { [field]: { in: users.map((u) => u.id) }, status: { in: statuses } },
    _count: { _all: true },
  });
  const load = new Map(counts.map((c) => [c[field], c._count._all]));
  users.sort((a, b) => {
    const d = (load.get(a.id) || 0) - (load.get(b.id) || 0);
    if (d !== 0) return d;
    return (a.lastLeadAssignedAt?.getTime() || 0) - (b.lastLeadAssignedAt?.getTime() || 0);
  });
  return users[0];
}

export async function assignToTelecaller(leadId, actorId = null, { quiet = false } = {}) {
  const user = await pickUser('TELECALLER');
  if (!user) return null;
  await prisma.$transaction([
    prisma.lead.update({ where: { id: leadId }, data: { telecallerId: user.id } }),
    prisma.user.update({ where: { id: user.id }, data: { lastLeadAssignedAt: new Date() } }),
    prisma.leadActivity.create({ data: { leadId, userId: actorId, action: `Auto-assigned to tele caller ${user.name}` } }),
  ]);
  if (!quiet) await notify(user.id, 'New lead assigned', `Lead #${leadId} has been assigned to you.`, `/portal/leads/${leadId}`);
  return user;
}

export async function assignToCounsellor(leadId, actorId = null) {
  const user = await pickUser('COUNSELLOR');
  if (!user) return null;
  await prisma.$transaction([
    prisma.lead.update({ where: { id: leadId }, data: { counsellorId: user.id } }),
    prisma.user.update({ where: { id: user.id }, data: { lastLeadAssignedAt: new Date() } }),
    prisma.leadActivity.create({ data: { leadId, userId: actorId, action: `Auto-assigned to counsellor ${user.name}` } }),
  ]);
  await notify(user.id, 'Lead ready for counselling', `Lead #${leadId} is ready for counselling.`, `/portal/leads/${leadId}`);
  return user;
}

// Leads that arrived while nobody was available get picked up when a tele caller / counsellor is approved.
export async function assignUnassignedLeads() {
  const tc = await prisma.lead.findMany({ where: { telecallerId: null, status: { in: OPEN_TELECALLER } }, select: { id: true } });
  for (const l of tc) if (!(await assignToTelecaller(l.id))) break;
  const cs = await prisma.lead.findMany({ where: { counsellorId: null, status: { in: OPEN_COUNSELLOR } }, select: { id: true } });
  for (const l of cs) if (!(await assignToCounsellor(l.id))) break;
}
