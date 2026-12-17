// Admin bulk lead upload from a CSV or Excel file.
// POST /preview checks the file and shows what would happen; POST / imports it.
import { Router } from 'express';
import multer from 'multer';
import { readSheet } from '../lib/sheet.js';
import { prisma } from '../lib/prisma.js';
import { ah, HttpError } from '../lib/http.js';
import { requireAuth, requireRole, withRole } from '../middleware/auth.js';
import { createLead } from '../services/leadIntake.js';
import { assignToTelecaller } from '../services/leadAssignment.js';
import { notify } from '../services/notify.js';
import { audit } from '../services/audit.js';

const r = Router();
r.use(requireAuth, requireRole()); // admin only

const MAX_ROWS = 5000;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const SOURCES = ['WEBSITE', 'LINKEDIN', 'META', 'WHATSAPP', 'MANUAL', 'REFERRAL', 'WALK_IN', 'IMPORT', 'OTHER'];
const TYPES = ['INDIVIDUAL', 'COLLEGE', 'COMPANY'];

// Column headings we understand. Matching ignores case, spaces and punctuation.
const FIELDS = {
  name: ['name', 'fullname', 'leadname', 'studentname', 'contactname', 'candidate'],
  firstName: ['firstname', 'first'],
  lastName: ['lastname', 'last', 'surname'],
  phone: ['phone', 'mobile', 'mobileno', 'mobilenumber', 'phonenumber', 'contact', 'contactno', 'contactnumber', 'whatsapp', 'whatsappnumber', 'cell'],
  email: ['email', 'emailid', 'emailaddress', 'mail'],
  city: ['city', 'location', 'town'],
  source: ['source', 'leadsource', 'channel'],
  enquiryType: ['type', 'enquirytype', 'leadtype', 'category'],
  organization: ['organization', 'organisation', 'company', 'companyname', 'college', 'collegename', 'institute'],
  designation: ['designation', 'jobtitle', 'title', 'role', 'position'],
  teamSize: ['teamsize', 'students', 'noofstudents', 'employees', 'size'],
  courseInterest: ['course', 'courseinterest', 'interest', 'interestedin', 'program', 'programme'],
  message: ['message', 'notes', 'note', 'remarks', 'comment', 'comments', 'requirement'],
  campaign: ['campaign', 'campaignname', 'utmcampaign', 'adname'],
};
const norm = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function mapHeaders(headers) {
  const map = {};
  headers.forEach((h, i) => {
    const n = norm(h);
    for (const [field, aliases] of Object.entries(FIELDS)) {
      if (map[field] === undefined && aliases.includes(n)) { map[field] = i; break; }
    }
  });
  return map;
}

const digits = (p) => String(p || '').replace(/\D/g, '');
const phoneKey = (p) => { const d = digits(p); return d.length >= 10 ? d.slice(-10) : null; };

function upperEnum(v, allowed) {
  const n = norm(v).toUpperCase();
  return allowed.find((a) => a.replace(/_/g, '') === n) || null;
}

async function analyse(req) {
  if (!req.file) throw new HttpError(400, 'Choose a file to upload');
  const raw = await readSheet(req.file);
  if (raw.length < 2) throw new HttpError(400, 'The file needs a heading row and at least one lead');
  if (raw.length - 1 > MAX_ROWS) throw new HttpError(400, `Up to ${MAX_ROWS} leads per file. Split the file and upload it in parts.`);
  const headers = raw[0];
  const map = mapHeaders(headers);
  if (map.name === undefined && map.firstName === undefined) throw new HttpError(400, 'Could not find a Name column. Download the template to see the expected headings.');
  if (map.phone === undefined && map.email === undefined) throw new HttpError(400, 'Could not find a Phone or Email column. Download the template to see the expected headings.');

  const defaults = {
    source: upperEnum(req.body.source, SOURCES) || 'IMPORT',
    enquiryType: upperEnum(req.body.enquiryType, TYPES) || 'INDIVIDUAL',
    campaign: (req.body.campaign || '').trim() || null,
  };
  const get = (row, f) => (map[f] === undefined ? '' : String(row[map[f]] ?? '').trim());

  const rows = raw.slice(1).map((row, i) => {
    const name = get(row, 'name') || [get(row, 'firstName'), get(row, 'lastName')].filter(Boolean).join(' ');
    const email = get(row, 'email').toLowerCase();
    const phone = get(row, 'phone');
    const lead = {
      name, email, phone,
      city: get(row, 'city'),
      source: upperEnum(get(row, 'source'), SOURCES) || defaults.source,
      enquiryType: upperEnum(get(row, 'enquiryType'), TYPES) || defaults.enquiryType,
      organization: get(row, 'organization'),
      designation: get(row, 'designation'),
      teamSize: get(row, 'teamSize'),
      courseInterest: get(row, 'courseInterest'),
      message: get(row, 'message'),
      campaign: get(row, 'campaign') || defaults.campaign,
    };
    const errors = [];
    if (name.length < 2) errors.push('name missing');
    if (!email && !phone) errors.push('needs a phone or email');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('email looks wrong');
    if (phone && digits(phone).length < 10) errors.push('phone has fewer than 10 digits');
    return { row: i + 2, lead, errors, duplicate: null };
  }).filter((r) => Object.values(r.lead).some((v) => v && !['source', 'enquiryType', 'campaign'].includes(v)) && (r.lead.name || r.lead.phone || r.lead.email));

  // Duplicates: same phone (last 10 digits) or email, inside the file or already in the system.
  const phones = [...new Set(rows.map((r) => phoneKey(r.lead.phone)).filter(Boolean))];
  const emails = [...new Set(rows.map((r) => r.lead.email).filter(Boolean))];
  const existing = await prisma.lead.findMany({
    where: { OR: [...(emails.length ? [{ email: { in: emails } }] : []), ...phones.map((p) => ({ phone: { endsWith: p } }))].slice(0, 6000) },
    select: { id: true, name: true, phone: true, email: true },
  });
  const byPhone = new Map(); const byEmail = new Map();
  for (const e of existing) {
    const k = phoneKey(e.phone); if (k && !byPhone.has(k)) byPhone.set(k, e);
    if (e.email && !byEmail.has(e.email)) byEmail.set(e.email, e);
  }
  const seenPhone = new Map(); const seenEmail = new Map();
  for (const r of rows) {
    const k = phoneKey(r.lead.phone);
    const hit = (k && byPhone.get(k)) || (r.lead.email && byEmail.get(r.lead.email));
    if (hit) r.duplicate = { kind: 'existing', leadId: hit.id, name: hit.name };
    else {
      const prev = (k && seenPhone.get(k)) || (r.lead.email && seenEmail.get(r.lead.email));
      if (prev) r.duplicate = { kind: 'file', row: prev };
    }
    if (k && !seenPhone.has(k)) seenPhone.set(k, r.row);
    if (r.lead.email && !seenEmail.has(r.lead.email)) seenEmail.set(r.lead.email, r.row);
  }

  const matched = Object.keys(map).filter((f) => FIELDS[f]);
  const ignored = headers.filter((h, i) => h && !Object.values(map).includes(i));
  return { rows, matched, ignored, defaults };
}

function summary(rows, skipDuplicates) {
  const invalid = rows.filter((r) => r.errors.length).length;
  const duplicates = rows.filter((r) => !r.errors.length && r.duplicate).length;
  const ready = rows.length - invalid - (skipDuplicates ? duplicates : 0);
  return { total: rows.length, invalid, duplicates, ready };
}

const flag = (v, dflt) => (v === undefined || v === '' ? dflt : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

r.get('/template', (req, res) => {
  const head = 'Name,Phone,Email,City,Type,Organization,Designation,Course interest,Source,Campaign,Notes';
  const ex = [
    'Priya Verma,9876543210,priya@example.com,Pune,Individual,,,AWS Cloud,Referral,,Wants weekend batch',
    'Rohit Nair,+91 98765 43211,rohit@college.example,Kochi,College,ABC Engineering College,Placement Officer,DevOps,,Campus drive Jan,Needs training for 60 students',
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="leads-template.csv"');
  res.send(`﻿${[head, ...ex].join('\n')}\n`);
});

r.post('/preview', upload.single('file'), ah(async (req, res) => {
  req.audited = true; // read-only
  const { rows, matched, ignored, defaults } = await analyse(req);
  const skipDuplicates = flag(req.body.skipDuplicates, true);
  res.json({
    ...summary(rows, skipDuplicates), matched, ignored, defaults,
    sample: rows.slice(0, 50),
    problems: rows.filter((r) => r.errors.length || r.duplicate).slice(0, 200),
  });
}));

r.post('/', upload.single('file'), ah(async (req, res) => {
  const { rows, defaults } = await analyse(req);
  const skipDuplicates = flag(req.body.skipDuplicates, true);
  const assign = req.body.assign || 'auto'; // auto | none | <tele caller id>
  let fixedTc = null;
  if (!['auto', 'none'].includes(assign)) {
    fixedTc = await prisma.user.findFirst({ where: { id: Number(assign), status: 'ACTIVE', ...withRole('TELECALLER') }, select: { id: true, name: true } });
    if (!fixedTc) throw new HttpError(400, 'Pick an active tele caller');
  }

  const perTc = new Map();
  let created = 0;
  const failed = [];
  for (const r of rows) {
    if (r.errors.length || (skipDuplicates && r.duplicate)) continue;
    try {
      const { lead } = await createLead({ ...r.lead, rawPayload: { importedFrom: req.file.originalname, row: r.row } }, { actorId: req.user.id, autoAssign: false });
      let tc = null;
      if (fixedTc) {
        await prisma.$transaction([
          prisma.lead.update({ where: { id: lead.id }, data: { telecallerId: fixedTc.id } }),
          prisma.leadActivity.create({ data: { leadId: lead.id, userId: req.user.id, action: `Assigned to tele caller ${fixedTc.name} (bulk upload)` } }),
        ]);
        tc = fixedTc;
      } else if (assign === 'auto') {
        tc = await assignToTelecaller(lead.id, req.user.id, { quiet: true });
      }
      if (tc) perTc.set(tc.id, { name: tc.name, count: (perTc.get(tc.id)?.count || 0) + 1 });
      created++;
    } catch (e) {
      failed.push({ row: r.row, error: e.message });
    }
  }
  for (const [id, { count }] of perTc) {
    await notify(id, 'New leads assigned', `${count} new lead${count > 1 ? 's' : ''} from a bulk upload ${count > 1 ? 'have' : 'has'} been assigned to you.`, '/portal/leads?status=NEW');
  }
  const s = summary(rows, skipDuplicates);
  const assignedTo = [...perTc.values()].map((v) => `${v.name} ${v.count}`).join(', ');
  await audit(req, {
    action: 'lead.import', entity: 'lead',
    summary: `Uploaded ${created} lead${created === 1 ? '' : 's'} from ${req.file.originalname}${s.invalid ? `, ${s.invalid} with errors skipped` : ''}${skipDuplicates && s.duplicates ? `, ${s.duplicates} duplicates skipped` : ''}${assignedTo ? ` (assigned: ${assignedTo})` : ''}`,
    details: { file: req.file.originalname, ...s, created, failed: failed.length, assign, source: defaults.source },
  });
  res.status(201).json({ ...s, created, failed, skippedDuplicates: skipDuplicates ? s.duplicates : 0, assigned: [...perTc.values()] });
}));

export default r;
