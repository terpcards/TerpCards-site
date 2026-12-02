// "Sell me your cards" form: checks the upload and turns it into an email with the files attached.
// Used by src/worker.js. No outside packages, so it runs the same in Workers and Node.

import { ContactError, isEmail, encodeWord } from './contact.js';

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;   // per file
export const MAX_TOTAL_BYTES = 15 * 1024 * 1024; // all files together. Email is capped at 25 MB and base64 adds a third.
const LIMITS = { name: 100, email: 200, message: 4000 };
const MIN_FILL_MS = 2500;

// What people may attach. Checked by file extension and by the first bytes of the file,
// so a renamed file doesn't get through.
const TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', csv: 'text/csv',
};

const startsWith = (b, ...bytes) => bytes.every((v, i) => b[i] === v);
const ascii = (b, from, text) => [...text].every((c, i) => b[from + i] === c.charCodeAt(0));

function looksRight(ext, b) {
  if (!b.length) return false;
  switch (ext) {
    case 'jpg': case 'jpeg': return startsWith(b, 0xff, 0xd8, 0xff);
    case 'png': return startsWith(b, 0x89, 0x50, 0x4e, 0x47);
    case 'gif': return ascii(b, 0, 'GIF8');
    case 'webp': return ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP');
    case 'heic': case 'heif': return ascii(b, 4, 'ftyp');
    case 'csv': return !b.subarray(0, 4096).includes(0); // plain text has no zero bytes
    default: return false;
  }
}

function cleanFilename(name, index) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, ' ').trim().slice(-80);
  return base && base !== '.' ? base : `file-${index + 1}`;
}

const WHAT_ALLOWED = 'Photos (JPG, PNG, HEIC, WEBP, GIF) and CSV files only.';
const mb = (n) => `${n / 1024 / 1024} MB`;

// formData is the parsed upload from the browser.
export async function readSell(formData) {
  const clean = (value, max) => String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
  const name = clean(formData.get('name'), LIMITS.name).replace(/\s+/g, ' ');
  const email = clean(formData.get('email'), LIMITS.email).replace(/\s+/g, ' ');
  const message = clean(formData.get('message'), LIMITS.message);

  const elapsed = Number(formData.get('elapsedMs'));
  const isBot = String(formData.get('website') ?? '').trim() !== '' || !Number.isFinite(elapsed) || elapsed < MIN_FILL_MS;
  if (isBot) return { isBot: true };

  if (!isEmail(email)) throw new ContactError('Add a valid email address so I can reply to you.');

  const uploads = formData.getAll('files').filter((f) => f && typeof f === 'object' && f.size > 0);
  if (uploads.length > MAX_FILES) throw new ContactError(`You can send up to ${MAX_FILES} files at a time.`);
  if (!uploads.length && message.length < 2) throw new ContactError('Add a message or attach at least one file.');

  let total = 0;
  const files = [];
  for (const [i, f] of uploads.entries()) {
    const filename = cleanFilename(f.name, i);
    const ext = (filename.split('.').pop() || '').toLowerCase();
    if (!Object.hasOwn(TYPES, ext)) throw new ContactError(`"${filename}" can't be sent. ${WHAT_ALLOWED}`);
    if (f.size > MAX_FILE_BYTES) throw new ContactError(`"${filename}" is over ${mb(MAX_FILE_BYTES)}. Please send a smaller file.`);
    total += f.size;
    if (total > MAX_TOTAL_BYTES) throw new ContactError(`Those files add up to more than ${mb(MAX_TOTAL_BYTES)}. Send fewer or smaller files.`);
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (!looksRight(ext, bytes)) throw new ContactError(`"${filename}" doesn't look like a real ${ext.toUpperCase()} file. ${WHAT_ALLOWED}`);
    files.push({ filename, type: TYPES[ext], bytes });
  }
  return { isBot: false, name, email, message, files };
}

function base64Bytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/.{1,76}/g, '$&\r\n');
}

export function buildSellEmail({ name, email, message, files }, { siteHost, now = new Date() }) {
  const when = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }).format(now);
  const text = [
    'Cards for sale (from the "Sell me your cards" page)',
    '',
    `Name: ${name || '(not given)'}`,
    `Email: ${email}`,
    `Files attached: ${files.length}${files.length ? ` (${files.map((f) => f.filename).join(', ')})` : ''}`,
    '',
    'Message:',
    message || '(none)',
    '',
    '--',
    `Sent from ${siteHost}/sell, ${when} ET. Reply to this email to answer them.`,
  ].join('\n');
  return { subject: `Cards for sale: ${name || email} (TerpCards site)`, text };
}

// A multipart email: the text first, then each file as an attachment.
export function toSellMime({ from, fromName, to, replyTo, subject, text, files, date = new Date() }) {
  const domain = from.split('@')[1] || 'localhost';
  const boundary = `=_terp_${crypto.randomUUID()}`;
  const headers = [
    `From: ${encodeWord(fromName)} <${from}>`,
    `To: <${to}>`,
    isEmail(replyTo) ? `Reply-To: <${replyTo}>` : null,
    `Subject: ${encodeWord(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].filter(Boolean);

  const parts = [
    `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Bytes(new TextEncoder().encode(text))}`,
    ...files.map((f) =>
      `--${boundary}\r\nContent-Type: ${f.type}; name="${f.filename}"\r\n` +
      `Content-Disposition: attachment; filename="${f.filename}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Bytes(f.bytes)}`),
  ];
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n--${boundary}--\r\n`;
}
