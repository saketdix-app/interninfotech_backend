// Public website enquiry forms: Individual, College and Company training.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { ah, parse, HttpError } from '../lib/http.js';
import { createLead } from '../services/leadIntake.js';

const r = Router();
r.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false }));

const EnquirySchema = z.object({
  enquiryType: z.enum(['INDIVIDUAL', 'COLLEGE', 'COMPANY']),
  name: z.string().min(2, 'Please enter your name'),
  email: z.string().email('Please enter a valid email'),
  phone: z.string().regex(/^[+\d][\d\s-]{8,15}$/, 'Please enter a valid phone number'),
  city: z.string().optional(),
  organization: z.string().optional(),
  designation: z.string().optional(),
  teamSize: z.coerce.number().int().positive().optional(),
  courseInterest: z.string().optional(),
  message: z.string().max(2000).optional(),
  website: z.string().optional(), // honeypot: real users never fill this
});

r.post('/', ah(async (req, res) => {
  const body = parse(EnquirySchema, req.body);
  if (body.website) return res.status(201).json({ ok: true }); // silently drop bots
  if (body.enquiryType !== 'INDIVIDUAL' && !body.organization) {
    throw new HttpError(400, `Please enter your ${body.enquiryType === 'COLLEGE' ? 'college' : 'company'} name`);
  }
  const { website, ...lead } = body;
  await createLead({ ...lead, source: 'WEBSITE' });
  res.status(201).json({ ok: true, message: 'Thank you! Our team will call you shortly.' });
}));

export default r;
