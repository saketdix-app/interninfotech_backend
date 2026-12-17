// WhatsApp Cloud API adapter. Without credentials it runs in test mode:
// messages are written to the MessageLog table and the console instead of being sent.
import fs from 'node:fs/promises';
import path from 'node:path';
import { logMessage } from './messageLog.js';

const API_VERSION = process.env.WHATSAPP_API_VERSION || 'v22.0';

export const whatsappConfigured = () =>
  Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);

// WhatsApp wants international format digits only, e.g. 919826064440
export function normalizeWhatsAppNumber(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/\D/g, '');
  if (d.length === 10) d = `91${d}`; // default to India
  if (d.startsWith('0') && d.length === 11) d = `91${d.slice(1)}`;
  return d.length >= 11 ? d : null;
}

async function graph(pathPart, init) {
  const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${pathPart}`, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, ...(init?.headers || {}) },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message || `WhatsApp API error ${res.status}`);
  return json;
}

async function uploadMedia(filePath, mimeType) {
  const buf = await fs.readFile(filePath);
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([buf], { type: mimeType }), path.basename(filePath));
  const json = await graph(`${process.env.WHATSAPP_PHONE_NUMBER_ID}/media`, { method: 'POST', body: form });
  return json.id;
}

async function sendMessage(body) {
  return graph(`${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
  });
}

export async function sendWhatsAppText(to, text) {
  const num = normalizeWhatsAppNumber(to);
  if (!num) throw new Error('Invalid WhatsApp number');
  if (!whatsappConfigured()) {
    console.log(`[WhatsApp test mode] to ${num}: ${text}`);
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject: 'text', status: 'LOGGED', mock: true, payload: { text } });
    return { mock: true };
  }
  try {
    const r = await sendMessage({ to: num, type: 'text', text: { body: text } });
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject: 'text', status: 'SENT', payload: r });
    return r;
  } catch (e) {
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject: 'text', status: 'FAILED', error: e.message });
    throw e;
  }
}

// Business-initiated messages (outside the 24 hour chat window) must use a template that
// Meta has approved. Pass the template name from .env; without one a plain text message is
// sent, which WhatsApp only delivers if the student messaged you in the last 24 hours.
// Template body parameters are filled in order: {{1}}, {{2}}, ...
export async function sendWhatsAppNotice(to, { template, params = [], text, subject = 'notice' }) {
  const num = normalizeWhatsAppNumber(to);
  if (!num) throw new Error('Invalid WhatsApp number');
  if (!whatsappConfigured()) {
    console.log(`[WhatsApp test mode] ${subject} to ${num}: ${text}`);
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject, status: 'LOGGED', mock: true, payload: { text, template: template || null, params } });
    return { mock: true };
  }
  try {
    const body = template
      ? {
          to: num, type: 'template',
          template: {
            name: template,
            language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'en' },
            components: params.length ? [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) }] : [],
          },
        }
      : { to: num, type: 'text', text: { body: text } };
    const r = await sendMessage(body);
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject, status: 'SENT', payload: r });
    return r;
  } catch (e) {
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject, status: 'FAILED', error: e.message });
    throw e;
  }
}

// Sends a PDF document. If WHATSAPP_RECEIPT_TEMPLATE is set, an approved template with a
// document header is used (needed to message a student outside the 24 hour chat window).
// Template body parameters: {{1}} student name, {{2}} amount, {{3}} receipt number.
export async function sendWhatsAppDocument(to, { filePath, fileName, caption, templateParams = [] }) {
  const num = normalizeWhatsAppNumber(to);
  if (!num) throw new Error('Invalid WhatsApp number');
  if (!whatsappConfigured()) {
    console.log(`[WhatsApp test mode] document ${fileName} to ${num}: ${caption}`);
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject: fileName, status: 'LOGGED', mock: true, payload: { caption, templateParams } });
    return { mock: true };
  }
  try {
    const mediaId = await uploadMedia(filePath, 'application/pdf');
    const template = process.env.WHATSAPP_RECEIPT_TEMPLATE;
    const body = template
      ? {
          to: num,
          type: 'template',
          template: {
            name: template,
            language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'en' },
            components: [
              { type: 'header', parameters: [{ type: 'document', document: { id: mediaId, filename: fileName } }] },
              { type: 'body', parameters: templateParams.map((t) => ({ type: 'text', text: String(t) })) },
            ],
          },
        }
      : { to: num, type: 'document', document: { id: mediaId, filename: fileName, caption } };
    const r = await sendMessage(body);
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject: fileName, status: 'SENT', payload: r });
    return r;
  } catch (e) {
    await logMessage({ channel: 'WHATSAPP', recipient: num, subject: fileName, status: 'FAILED', error: e.message });
    throw e;
  }
}
