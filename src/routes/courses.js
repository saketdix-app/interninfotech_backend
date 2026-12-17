import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah, parse, toInt, HttpError } from '../lib/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const r = Router();

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

// Public: published courses for the website.
r.get('/public', ah(async (_req, res) => {
  res.json(await prisma.course.findMany({ where: { isPublished: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }));
}));

r.get('/public/:slug', ah(async (req, res) => {
  const c = await prisma.course.findFirst({ where: { slug: req.params.slug, isPublished: true } });
  if (!c) throw new HttpError(404, 'Course not found');
  res.json(c);
}));

r.get('/', requireAuth, ah(async (_req, res) => {
  res.json(await prisma.course.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], include: { _count: { select: { batches: true, enrollments: true } } } }));
}));

const CourseSchema = z.object({
  title: z.string().min(2),
  slug: z.string().optional(),
  tagline: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  durationMonths: z.coerce.number().int().positive().optional().nullable(),
  mode: z.string().optional().nullable(),
  fee: z.coerce.number().nonnegative().optional().nullable(),
  tools: z.array(z.string()).optional(),
  highlight: z.string().optional().nullable(),
  isCustom: z.boolean().optional(),
  isPublished: z.boolean().optional(),
  sortOrder: z.coerce.number().int().optional(),
});

r.post('/', requireAuth, requireRole(), ah(async (req, res) => {
  const body = parse(CourseSchema, req.body);
  const course = await prisma.course.create({ data: { ...body, slug: body.slug || slugify(body.title) } });
  res.status(201).json(course);
}));

r.patch('/:id', requireAuth, requireRole(), ah(async (req, res) => {
  const body = parse(CourseSchema.partial(), req.body);
  res.json(await prisma.course.update({ where: { id: toInt(req.params.id) }, data: body }));
}));

export default r;
