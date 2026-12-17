import nodemailer from 'nodemailer';
import { logMessage } from './messageLog.js';

let transporter;
const configured = () => Boolean(process.env.SMTP_HOST && process.env.SMTP_USER);

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

export async function sendEmail({ to, subject, text, attachments }) {
  if (!to) return { skipped: true };
  if (!configured()) {
    console.log(`[Email test mode] to ${to}: ${subject}`);
    await logMessage({ channel: 'EMAIL', recipient: to, subject, status: 'LOGGED', mock: true });
    return { mock: true };
  }
  try {
    const r = await getTransporter().sendMail({ from: process.env.SMTP_FROM, to, subject, text, attachments });
    await logMessage({ channel: 'EMAIL', recipient: to, subject, status: 'SENT', payload: { messageId: r.messageId } });
    return r;
  } catch (e) {
    await logMessage({ channel: 'EMAIL', recipient: to, subject, status: 'FAILED', error: e.message });
    throw e;
  }
}
