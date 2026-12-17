import { prisma } from '../lib/prisma.js';

export function notify(userId, title, body, link) {
  if (!userId) return Promise.resolve();
  return prisma.notification.create({ data: { userId, title, body, link } }).catch((e) => console.error('notify failed', e));
}
