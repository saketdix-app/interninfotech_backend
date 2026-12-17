// File storage for uploaded study material and receipt PDFs. Uses Amazon S3 when S3_BUCKET and
// AWS_REGION are set in .env; otherwise files stay on local disk (development / test mode).
// Credentials: AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY if set, otherwise the standard AWS
// credential chain (on EC2 that is the instance's IAM role, so no keys are needed in .env).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { S3Client, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { pipeline } from 'node:stream/promises';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const UPLOAD_DIR = path.resolve(__dirname, '../../uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const s3Configured = () => Boolean(process.env.S3_BUCKET && process.env.AWS_REGION);

let client;
function s3() {
  if (!client) {
    client = new S3Client({
      region: process.env.AWS_REGION,
      // No keys in .env: the SDK uses the EC2 instance role (or ~/.aws on a laptop).
      ...(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && {
        credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY },
      }),
      ...(process.env.S3_ENDPOINT && { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true }),
    });
  }
  return client;
}

const prefix = () => (process.env.S3_PREFIX || 'study-material/').replace(/^\/+/, '');
export const receiptPrefix = () => (process.env.S3_RECEIPT_PREFIX || 'receipts/').replace(/^\/+/, '');

// Uploads one local file to S3 under the given key (used for receipts and the one-time sync).
export async function putFile(key, filePath, contentType) {
  await new Upload({
    client: s3(),
    params: {
      Bucket: process.env.S3_BUCKET, Key: key, Body: fs.createReadStream(filePath),
      ContentType: contentType || 'application/octet-stream', ServerSideEncryption: 'AES256',
    },
    queueSize: 4, partSize: 10 * 1024 * 1024,
  }).done();
}

// Downloads an S3 object to a local file (cache), e.g. a receipt PDF before it is sent.
export async function getFileTo(key, filePath) {
  const obj = await s3().send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
  const tmp = `${filePath}.${process.pid}.part`;
  await pipeline(obj.Body, fs.createWriteStream(tmp));
  await fs.promises.rename(tmp, filePath);
}

// Moves a file multer saved in the temp upload folder to its final home.
// Returns { storage, key } to save on the Content row.
export async function storeUpload(file) {
  if (!s3Configured()) return { storage: 'local', key: file.filename };
  const key = `${prefix()}${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`;
  try {
    await new Upload({
      client: s3(),
      params: {
        Bucket: process.env.S3_BUCKET, Key: key, Body: fs.createReadStream(file.path), ContentType: file.mimetype,
        ServerSideEncryption: 'AES256',
      },
      queueSize: 4, partSize: 10 * 1024 * 1024,
    }).done();
  } finally {
    fs.promises.unlink(file.path).catch(() => {});
  }
  return { storage: 's3', key };
}

export async function removeStored(content) {
  if (!content.filePath) return;
  if (content.storage === 's3') {
    if (s3Configured()) await s3().send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: content.filePath })).catch((e) => console.error('S3 delete failed', e.message));
  } else {
    await fs.promises.unlink(path.join(UPLOAD_DIR, path.basename(content.filePath))).catch(() => {});
  }
}

// A short-lived link that a browser can use directly in <video>, <audio>, <img> or a new tab.
export async function signedS3Url(content, { download = false } = {}) {
  const ttl = Number(process.env.S3_SIGNED_URL_TTL || 3600);
  const disposition = `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(content.fileName || 'file')}"`;
  return getSignedUrl(s3(), new GetObjectCommand({
    Bucket: process.env.S3_BUCKET, Key: content.filePath,
    ResponseContentDisposition: disposition, ResponseContentType: content.mimeType || undefined,
  }), { expiresIn: ttl });
}

export const localPath = (content) => path.join(UPLOAD_DIR, path.basename(content.filePath));
