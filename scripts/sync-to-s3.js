// One-time move of files that are still on this server's disk into S3.
//   npm run storage:sync-s3            (uploads, then switches study-material rows to S3)
//   npm run storage:sync-s3 -- --dry   (only lists what it would do)
// Safe to run more than once. Local files are kept; delete uploads/ yourself once the portal
// works from S3. Needs S3_BUCKET and AWS_REGION in .env and S3 write access (EC2 role or keys).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { prisma } from '../src/lib/prisma.js';
import { UPLOAD_DIR, s3Configured, putFile, receiptPrefix } from '../src/services/storage.js';
import { RECEIPT_DIR } from '../src/services/receipts.js';

const dry = process.argv.includes('--dry');
if (!s3Configured()) {
  console.error('S3 is not configured: set S3_BUCKET and AWS_REGION in .env first.');
  process.exit(1);
}
const prefix = (process.env.S3_PREFIX || 'study-material/').replace(/^\/+/, '');

let moved = 0; let missing = 0; let failed = 0;
const rows = await prisma.content.findMany({ where: { storage: 'local', filePath: { not: null } } });
console.log(`${rows.length} study-material files on local disk`);
for (const c of rows) {
  const file = path.join(UPLOAD_DIR, path.basename(c.filePath));
  if (!fs.existsSync(file)) { missing++; console.warn(`  missing on disk: content #${c.id} ${c.filePath}`); continue; }
  const key = `${prefix}migrated/${crypto.randomUUID()}${path.extname(c.filePath).toLowerCase()}`;
  if (dry) { console.log(`  would upload content #${c.id} -> ${key}`); continue; }
  try {
    await putFile(key, file, c.mimeType);
    await prisma.content.update({ where: { id: c.id }, data: { storage: 's3', filePath: key } });
    moved++;
    console.log(`  content #${c.id} -> s3://${process.env.S3_BUCKET}/${key}`);
  } catch (e) { failed++; console.error(`  content #${c.id} failed: ${e.message}`); }
}

const receipts = fs.readdirSync(RECEIPT_DIR).filter((f) => f.toLowerCase().endsWith('.pdf'));
console.log(`${receipts.length} receipt PDFs on local disk`);
let rOk = 0;
for (const f of receipts) {
  const key = `${receiptPrefix()}${f}`;
  if (dry) { console.log(`  would upload ${f} -> ${key}`); continue; }
  try { await putFile(key, path.join(RECEIPT_DIR, f), 'application/pdf'); rOk++; } catch (e) { failed++; console.error(`  receipt ${f} failed: ${e.message}`); }
}

console.log(dry ? 'Dry run, nothing changed.' : `Done: ${moved} study-material files and ${rOk} receipts uploaded, ${missing} missing on disk, ${failed} failed.`);
await prisma.$disconnect();
process.exit(failed ? 1 : 0);
