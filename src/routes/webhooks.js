// Lead integrations. Each endpoint works in test mode (no credentials) so the flow can be tried locally.
import { Router } from 'express';
import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { ah, HttpError } from '../lib/http.js';
import { createLead } from '../services/leadIntake.js';

const r = Router();

const pick = (obj, ...keys) => {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  return undefined;
};

// Map common form field names (Meta, LinkedIn, Zapier, Make) onto our lead fields.
function normalize(fields) {
  const f = Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [k.toLowerCase().replace(/[\s-]+/g, '_'), Array.isArray(v) ? v[0] : v]));
  const first = pick(f, 'first_name', 'firstname');
  const last = pick(f, 'last_name', 'lastname');
  return {
    name: pick(f, 'full_name', 'name', 'fullname') || [first, last].filter(Boolean).join(' ') || undefined,
    email: pick(f, 'email', 'email_address', 'work_email'),
    phone: pick(f, 'phone_number', 'phone', 'mobile', 'mobile_number', 'whatsapp_number'),
    city: pick(f, 'city', 'location'),
    organization: pick(f, 'company_name', 'company', 'organization', 'college', 'college_name'),
    designation: pick(f, 'job_title', 'designation', 'title'),
    courseInterest: pick(f, 'course', 'course_interest', 'interested_course', 'program'),
    message: pick(f, 'message', 'comments', 'query'),
    enquiryType: ['INDIVIDUAL', 'COLLEGE', 'COMPANY'].includes(String(pick(f, 'enquiry_type', 'enquirytype') || '').toUpperCase())
      ? String(pick(f, 'enquiry_type', 'enquirytype')).toUpperCase() : undefined,
    campaign: pick(f, 'campaign', 'campaign_name', 'utm_campaign'),
  };
}

async function record(source, payload, fn) {
  const ev = await prisma.webhookEvent.create({ data: { source, payload } });
  try {
    const leadId = await fn();
    await prisma.webhookEvent.update({ where: { id: ev.id }, data: { processed: true, leadId: leadId ?? null } });
    return leadId;
  } catch (e) {
    await prisma.webhookEvent.update({ where: { id: ev.id }, data: { error: e.message } });
    throw e;
  }
}

function verifyMetaSignature(req, secret) {
  if (!secret) return; // test mode
  const sig = req.get('x-hub-signature-256') || '';
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('hex')}`;
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    throw new HttpError(401, 'Bad signature');
  }
}

// Meta / WhatsApp webhook verification handshake.
const verifyHandshake = (tokenEnv) => (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === process.env[tokenEnv]) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
};

/* ---------------- Meta (Facebook / Instagram Lead Ads) ---------------- */
r.get('/meta', verifyHandshake('META_VERIFY_TOKEN'));
r.post('/meta', ah(async (req, res) => {
  verifyMetaSignature(req, process.env.META_APP_SECRET);
  const created = [];
  for (const entry of req.body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'leadgen') continue;
      const v = change.value || {};
      const id = await record('META', change, async () => {
        let fieldData = v.field_data; // test mode: fields sent inline
        if (process.env.META_PAGE_ACCESS_TOKEN && v.leadgen_id) {
          const resp = await fetch(`https://graph.facebook.com/${process.env.META_API_VERSION || 'v22.0'}/${v.leadgen_id}?access_token=${process.env.META_PAGE_ACCESS_TOKEN}`);
          const json = await resp.json();
          if (!resp.ok) throw new Error(json?.error?.message || 'Could not fetch lead from Meta');
          fieldData = json.field_data;
        }
        if (!fieldData) throw new Error('No lead data (set META_PAGE_ACCESS_TOKEN to fetch it from Meta)');
        const fields = Object.fromEntries(fieldData.map((x) => [x.name, x.values]));
        const { lead } = await createLead({ ...normalize(fields), source: 'META', externalId: v.leadgen_id, campaign: v.ad_name || v.campaign_name, rawPayload: { ...v, fields } });
        return lead.id;
      });
      created.push(id);
    }
  }
  res.json({ ok: true, leads: created });
}));

/* ---------------- WhatsApp Cloud API (incoming messages) ---------------- */
r.get('/whatsapp', verifyHandshake('WHATSAPP_VERIFY_TOKEN'));
r.post('/whatsapp', ah(async (req, res) => {
  verifyMetaSignature(req, process.env.META_APP_SECRET);
  const created = [];
  for (const entry of req.body.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      for (const msg of v.messages || []) {
        const contact = (v.contacts || []).find((c) => c.wa_id === msg.from) || {};
        const text = msg.text?.body || msg.button?.text || msg.interactive?.button_reply?.title || `[${msg.type}]`;
        const phone = msg.from;
        const last10 = phone.slice(-10);

        // STOP / START manage receipt notifications for existing students.
        const cmd = text.trim().toUpperCase();
        if (cmd === 'STOP' || cmd === 'START') {
          await prisma.studentProfile.updateMany({ where: { whatsappNumber: { endsWith: last10 } }, data: { whatsappOptIn: cmd === 'START' } });
          continue;
        }

        const id = await record('WHATSAPP', msg, async () => {
          const open = await prisma.lead.findFirst({
            where: { phone: { endsWith: last10 }, status: { notIn: ['ENROLLED', 'LOST', 'NOT_INTERESTED'] } },
            orderBy: { createdAt: 'desc' },
          });
          if (open) {
            await prisma.leadActivity.create({ data: { leadId: open.id, action: 'WhatsApp message received', note: text } });
            return open.id;
          }
          const { lead } = await createLead({
            name: contact.profile?.name || `WhatsApp ${phone}`, phone: `+${phone}`, source: 'WHATSAPP',
            message: text, externalId: msg.id, rawPayload: msg,
          });
          return lead.id;
        });
        created.push(id);
      }
    }
  }
  res.json({ ok: true, leads: created });
}));

/* ---------------- LinkedIn Lead Gen Forms + any other tool (Zapier, Make, n8n) ----------------
   LinkedIn does not push lead form data directly to a URL without an approved Marketing API app,
   so the simplest route is Zapier/Make "LinkedIn Lead Gen Forms -> Webhook" posting here. */
function checkSecret(req) {
  const secret = process.env.LEAD_WEBHOOK_SECRET;
  const given = req.get('x-webhook-secret') || req.query.secret;
  if (!secret || given !== secret) throw new HttpError(401, 'Missing or wrong x-webhook-secret');
}

r.post('/linkedin', ah(async (req, res) => {
  checkSecret(req);
  const body = req.body || {};
  const fields = body.fields || body;
  const id = await record('LINKEDIN', body, async () => {
    const { lead } = await createLead({
      ...normalize(fields), source: 'LINKEDIN',
      externalId: body.leadId || body.id || body.leadGenFormResponseId, campaign: body.campaign || body.formName, rawPayload: body,
    });
    return lead.id;
  });
  res.json({ ok: true, lead: id });
}));

r.post('/lead', ah(async (req, res) => {
  checkSecret(req);
  const body = req.body || {};
  const source = ['WEBSITE', 'LINKEDIN', 'META', 'WHATSAPP', 'REFERRAL', 'WALK_IN', 'OTHER'].includes(String(body.source).toUpperCase())
    ? String(body.source).toUpperCase() : 'OTHER';
  const id = await record(source, body, async () => {
    const { lead } = await createLead({ ...normalize(body.fields || body), source, externalId: body.externalId || body.id, rawPayload: body });
    return lead.id;
  });
  res.json({ ok: true, lead: id });
}));

export default r;
