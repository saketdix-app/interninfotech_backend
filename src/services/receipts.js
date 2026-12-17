// Generates a PDF receipt when a payment is marked PAID, then delivers it:
// always in the student portal, by email if enabled, and on WhatsApp if the student opted in.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { prisma } from '../lib/prisma.js';
import { notify } from './notify.js';
import { sendWhatsAppDocument } from './whatsapp.js';
import { sendEmail } from './email.js';
import { s3Configured, putFile, getFileTo, receiptPrefix } from './storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RECEIPT_DIR = path.resolve(__dirname, '../../receipts');
const LOGO = path.resolve(__dirname, '../../assets/logo.png');
fs.mkdirSync(RECEIPT_DIR, { recursive: true });

// Receipt PDFs live in S3 when it is configured (receipts/<number>.pdf). The local folder is
// only a cache: a missing file is fetched back from S3 before it is served or sent.
export async function receiptFile(pdfPath) {
  const name = path.basename(pdfPath);
  const file = path.join(RECEIPT_DIR, name);
  if (!fs.existsSync(file) && s3Configured()) {
    try { await getFileTo(`${receiptPrefix()}${name}`, file); } catch (e) { console.error('S3 receipt fetch failed', name, e.message); }
  }
  return file;
}

const inr = (n) => `Rs. ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function numberToWords(num) {
  const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n) => (n < 20 ? a[n] : `${b[Math.floor(n / 10)]}${n % 10 ? ` ${a[n % 10]}` : ''}`);
  const three = (n) => (n >= 100 ? `${a[Math.floor(n / 100)]} Hundred${n % 100 ? ` ${two(n % 100)}` : ''}` : two(n));
  let n = Math.floor(num);
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 1e7); n %= 1e7;
  const lakh = Math.floor(n / 1e5); n %= 1e5;
  const thousand = Math.floor(n / 1e3); n %= 1e3;
  if (crore) parts.push(`${three(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (n) parts.push(three(n));
  return parts.join(' ');
}

async function enrollmentBalance(enrollmentId) {
  const e = await prisma.enrollment.findUnique({ where: { id: enrollmentId } });
  const paid = await prisma.payment.aggregate({ where: { enrollmentId, status: 'PAID' }, _sum: { amount: true } });
  const net = Number(e.totalFee) - Number(e.discount);
  const totalPaid = Number(paid._sum.amount || 0);
  return { net, totalPaid, balance: Math.max(0, net - totalPaid) };
}

function writePdf(file, { receiptNumber, payment, student, course, batch, balance }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const out = fs.createWriteStream(file);
    doc.pipe(out);
    const navy = '#194256';
    const blue = '#4998e3';

    if (fs.existsSync(LOGO)) doc.image(LOGO, 50, 45, { width: 200 });
    doc.fontSize(9).fillColor('#444')
      .text(process.env.INSTITUTE_ADDRESS || '', 300, 50, { width: 245, align: 'right' })
      .text(`${process.env.INSTITUTE_PHONE || ''}  |  ${process.env.INSTITUTE_EMAIL || ''}`, { width: 245, align: 'right' });

    doc.moveTo(50, 110).lineTo(545, 110).lineWidth(2).strokeColor(navy).stroke();
    doc.fillColor(navy).fontSize(18).font('Helvetica-Bold').text('FEE RECEIPT', 50, 125);
    doc.font('Helvetica').fontSize(10).fillColor('#333')
      .text(`Receipt No: ${receiptNumber}`, 350, 128, { width: 195, align: 'right' })
      .text(`Date: ${new Date(payment.paidAt || Date.now()).toLocaleDateString('en-IN')}`, 350, 143, { width: 195, align: 'right' });

    let y = 180;
    const row = (label, value) => {
      doc.font('Helvetica-Bold').fillColor('#555').text(label, 50, y, { width: 150 });
      doc.font('Helvetica').fillColor('#111').text(value ?? '-', 200, y, { width: 345 });
      y += 20;
    };
    row('Received from', student.name);
    row('Enrollment no.', student.enrollmentNo || `IIT-STU-${String(student.id).padStart(5, '0')}`);
    row('Email / Phone', `${student.email}${student.phone ? ` / ${student.phone}` : ''}`);
    row('Course', course?.title);
    if (batch) row('Batch', batch.name);

    y += 10;
    doc.rect(50, y, 495, 28).fill(navy);
    doc.fillColor('#fff').font('Helvetica-Bold').text('Description', 60, y + 9).text('Amount', 400, y + 9, { width: 135, align: 'right' });
    y += 28;
    doc.rect(50, y, 495, 30).fillAndStroke('#f5f8fc', '#dde6f0');
    doc.fillColor('#111').font('Helvetica')
      .text(`Course fee payment (${payment.mode.replace('_', ' ')}${payment.reference ? `, Ref: ${payment.reference}` : ''})`, 60, y + 10, { width: 330 })
      .text(inr(payment.amount), 400, y + 10, { width: 135, align: 'right' });
    y += 45;

    doc.font('Helvetica-Oblique').fillColor('#333').text(`Amount in words: Rupees ${numberToWords(Number(payment.amount))} Only`, 50, y, { width: 495 });
    y += 30;
    row('Total course fee (net)', inr(balance.net));
    row('Total paid to date', inr(balance.totalPaid));
    doc.font('Helvetica-Bold').fillColor(blue).text('Balance due', 50, y, { width: 150 }).text(inr(balance.balance), 200, y);
    y += 50;

    doc.font('Helvetica').fontSize(8).fillColor('#777')
      .text('This is a computer generated receipt and does not require a signature. Fees once paid are subject to the institute refund policy.', 50, y, { width: 495, align: 'center' });
    doc.end();
    out.on('finish', resolve);
    out.on('error', reject);
  });
}

export async function issueReceipt(paymentId, { quiet = false } = {}) {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { receipt: true, student: { include: { studentProfile: true } }, enrollment: { include: { course: true, batch: true } } },
  });
  if (!payment || payment.status !== 'PAID') return null;
  if (payment.receipt) return payment.receipt;

  const year = new Date(payment.paidAt || Date.now()).getFullYear();
  const receiptNumber = `IIT-${year}-${String(payment.id).padStart(6, '0')}`;
  const fileName = `${receiptNumber}.pdf`;
  const file = path.join(RECEIPT_DIR, fileName);
  const balance = await enrollmentBalance(payment.enrollmentId);
  await writePdf(file, {
    receiptNumber, payment, student: payment.student,
    course: payment.enrollment.course, batch: payment.enrollment.batch, balance,
  });
  if (s3Configured()) {
    try { await putFile(`${receiptPrefix()}${fileName}`, file, 'application/pdf'); } catch (e) { console.error('S3 receipt upload failed', fileName, e.message); }
  }

  const receipt = await prisma.receipt.create({ data: { paymentId, receiptNumber, pdfPath: fileName } });
  const student = payment.student;
  const profile = student.studentProfile;
  // quiet: used by bulk uploads of old data; the receipt is created but nobody is messaged.
  if (quiet) return receipt;
  await notify(student.id, 'Fee receipt available', `Receipt ${receiptNumber} for ${inr(payment.amount)} is ready.`, '/portal/fees');

  // Deliveries run after the response; failures are logged, never block the payment.
  (async () => {
    if (profile?.whatsappOptIn && (profile.whatsappNumber || student.phone)) {
      try {
        await sendWhatsAppDocument(profile.whatsappNumber || student.phone, {
          filePath: file, fileName,
          caption: `Hi ${student.name}, thank you for your payment of ${inr(payment.amount)}. Receipt ${receiptNumber} is attached. - INTERNINFOTECH`,
          templateParams: [student.name, inr(payment.amount), receiptNumber],
        });
        await prisma.receipt.update({ where: { id: receipt.id }, data: { whatsappSentAt: new Date() } });
      } catch (e) { console.error('WhatsApp receipt failed', e.message); }
    }
    if (profile?.emailNotifications !== false) {
      try {
        await sendEmail({
          to: student.email,
          subject: `Fee receipt ${receiptNumber} - INTERNINFOTECH`,
          text: `Hi ${student.name},\n\nThank you for your payment of ${inr(payment.amount)}. Your receipt is attached and is also available in your student portal.\n\nINTERNINFOTECH`,
          attachments: [{ filename: fileName, path: file }],
        });
        await prisma.receipt.update({ where: { id: receipt.id }, data: { emailSentAt: new Date() } });
      } catch (e) { console.error('Email receipt failed', e.message); }
    }
  })();

  return receipt;
}
