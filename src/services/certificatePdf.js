// Draws the Intern Infotech certificate (A4 landscape) for a passed exam and streams it to the response.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO = path.resolve(__dirname, '../../assets/logo.png');

const NAVY = '#0a0a0a';
const BLUE = '#4998e3';
const GREY = '#555555';

const fmtDate = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: process.env.TZ_DISPLAY || 'Asia/Kolkata' });

export function verifyUrl(code) {
  return `${(process.env.FRONTEND_URL || 'http://localhost:3000').split(',')[0]}/verify/${code}`;
}

export function writeCertificate(out, { cert, student, exam, attempt }) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 0, info: { Title: `Certificate ${cert.certNo}`, Author: 'INTERNINFOTECH' } });
  doc.pipe(out);
  const W = doc.page.width; const H = doc.page.height; // 842 x 595

  // Frame: thin black outer line, blue inner band.
  doc.rect(18, 18, W - 36, H - 36).lineWidth(1.2).strokeColor(NAVY).stroke();
  doc.rect(26, 26, W - 52, H - 52).lineWidth(4).strokeColor(BLUE).stroke();
  doc.rect(34, 34, W - 68, H - 68).lineWidth(0.6).strokeColor(NAVY).stroke();
  // Corner blocks
  for (const [x, y] of [[26, 26], [W - 66, 26], [26, H - 66], [W - 66, H - 66]]) doc.rect(x, y, 40, 40).fill(BLUE);

  if (fs.existsSync(LOGO)) doc.image(LOGO, W / 2 - 110, 62, { width: 220 });

  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(30).text('CERTIFICATE OF ACHIEVEMENT', 0, 132, { width: W, align: 'center', characterSpacing: 2 });
  doc.moveTo(W / 2 - 60, 172).lineTo(W / 2 + 60, 172).lineWidth(3).strokeColor(BLUE).stroke();

  doc.fillColor(GREY).font('Helvetica').fontSize(13).text('This is to certify that', 0, 192, { width: W, align: 'center' });
  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(32).text(student.name, 60, 214, { width: W - 120, align: 'center' });
  doc.fillColor(GREY).font('Helvetica').fontSize(11).text(`Enrollment No. ${student.enrollmentNo || '-'}`, 0, 256, { width: W, align: 'center' });

  doc.fillColor(GREY).fontSize(13).text('has successfully passed the examination', 0, 288, { width: W, align: 'center' });
  doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(22).text(exam.title, 80, 310, { width: W - 160, align: 'center' });
  const course = exam.course?.title ? ` for the course ${exam.course.title}` : '';
  doc.fillColor(GREY).font('Helvetica').fontSize(12)
    .text(`conducted by INTERNINFOTECH${course}, with a score of ${Number(attempt.percent)}% (pass mark ${exam.passPercent}%).`, 90, 346, { width: W - 180, align: 'center' });

  // Bottom row: date | signature | certificate details
  const y = H - 150;
  doc.font('Helvetica-Bold').fontSize(12).fillColor(NAVY).text(fmtDate(cert.issuedAt), 90, y, { width: 200, align: 'center' });
  doc.moveTo(110, y + 20).lineTo(270, y + 20).lineWidth(0.8).strokeColor(NAVY).stroke();
  doc.font('Helvetica').fontSize(10).fillColor(GREY).text('Date of issue', 90, y + 26, { width: 200, align: 'center' });

  doc.moveTo(W / 2 - 80, y + 20).lineTo(W / 2 + 80, y + 20).lineWidth(0.8).strokeColor(NAVY).stroke();
  doc.font('Helvetica').fontSize(10).fillColor(GREY).text(process.env.CERTIFICATE_SIGNATORY || 'Director, INTERNINFOTECH', W / 2 - 120, y + 26, { width: 240, align: 'center' });

  doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text(`Certificate No. ${cert.certNo}`, W - 300, y, { width: 210, align: 'center' });
  doc.font('Helvetica').fontSize(9).fillColor(GREY)
    .text(`Verification code: ${cert.verifyCode}`, W - 300, y + 16, { width: 210, align: 'center' })
    .text(`Verify at ${verifyUrl(cert.verifyCode)}`, W - 330, y + 30, { width: 270, align: 'center', link: verifyUrl(cert.verifyCode), underline: false });

  doc.end();
}
