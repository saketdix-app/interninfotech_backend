// Single entry point for every lead source (website, LinkedIn, Meta, WhatsApp, manual).
import { prisma } from '../lib/prisma.js';
import { assignToTelecaller } from './leadAssignment.js';

const clean = (v) => (typeof v === 'string' ? v.trim() || null : v ?? null);

export async function createLead(input, { actorId = null, autoAssign = true } = {}) {
  const data = {
    name: clean(input.name) || 'Unknown',
    email: clean(input.email)?.toLowerCase() || null,
    phone: clean(input.phone),
    city: clean(input.city),
    source: input.source || 'WEBSITE',
    enquiryType: input.enquiryType || 'INDIVIDUAL',
    organization: clean(input.organization),
    designation: clean(input.designation),
    teamSize: input.teamSize ? Number(input.teamSize) || null : null,
    courseInterest: clean(input.courseInterest),
    message: clean(input.message),
    externalId: clean(input.externalId),
    campaign: clean(input.campaign),
    rawPayload: input.rawPayload ?? undefined,
  };

  // Same lead delivered twice by a webhook -> return the existing one.
  if (data.externalId) {
    const existing = await prisma.lead.findUnique({
      where: { source_externalId: { source: data.source, externalId: data.externalId } },
    });
    if (existing) return { lead: existing, duplicate: true };
  }

  const lead = await prisma.lead.create({ data });
  await prisma.leadActivity.create({
    data: { leadId: lead.id, userId: actorId, action: `Lead created from ${data.source}`, toStatus: 'NEW' },
  });
  if (autoAssign) await assignToTelecaller(lead.id, actorId);
  return { lead: await prisma.lead.findUnique({ where: { id: lead.id } }), duplicate: false };
}
