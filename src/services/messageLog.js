import { prisma } from '../lib/prisma.js';

export async function logMessage({ channel, recipient, subject, status, mock = false, error, payload }) {
  try {
    await prisma.messageLog.create({
      data: { channel, recipient, subject, status, mock, error: error ? String(error) : null, payload: payload ?? undefined },
    });
  } catch (e) {
    console.error('Failed to write message log', e);
  }
}
