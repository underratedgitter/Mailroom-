#!/usr/bin/env node
/**
 * Mailroom web server.
 *
 *   mailroom                  → http://127.0.0.1:4173
 *   mailroom --port 5000 --open
 *   GUI_HOST=0.0.0.0 MAILROOM_TLS_CERT=cert.pem MAILROOM_TLS_KEY=key.pem
 *   GUI_HOST=0.0.0.0 MAILROOM_ALLOW_INSECURE=1 (plain HTTP behind a TLS proxy)
 *
 * A single process serving one page and a small JSON API, driving the same
 * engine as the CLI (src/lib/core.mjs).
 */

import http from 'node:http';
import https from 'node:https';
import { createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { loadConfig, saveConfig, smtpFileValues } from './lib/config.mjs';
import { readFileSync, writeFileSync, copyFileSync, renameSync, rmSync, existsSync, readdirSync, statSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  recipientsFromFile,
  parseRecipients,
  parseRecipientsText,
  recipientsToCsv,
  render,
  renderSubject,
  htmlToText,
  inlineForPreview,
  attachmentsFor,
  inspectTemplate,
  templateNeedsUnsubscribeUrl,
  selectCampaignBatch,
  campaignDeliveryLists,
  formatReportCsv,
  readLog,
  sentAddresses,
  campaignSummaries,
  readSuppressions,
  suppressedAddresses,
  addSuppressions,
  removeSuppression,
  loadOrCreateUnsubSecret,
  verifyUnsubscribeToken,
  resolveUnsubscribeUrl,
  recordJobEvent,
  escapeHtml,
  createMailer,
  runCampaign,
  resolveSmtpConfig,
  emailRe,
} from './lib/core.mjs';
import { createScheduler } from './lib/scheduler.mjs';

// Read the product config before anything looks at process.env.
const configFile = loadConfig();

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const PUBLIC_DIR = join(ROOT, 'public');
const DATA_DIR = join(ROOT, 'data');
const TEMPLATE_DIR = join(ROOT, 'templates');
const LOG_PATH = resolve(process.env.SEND_LOG || join(ROOT, 'logs', 'sent.jsonl'));
const SUPPRESSIONS_PATH = resolve(process.env.SUPPRESSIONS_FILE || join(ROOT, 'logs', 'suppressions.jsonl'));
const SCHEDULE_PATH = resolve(process.env.SCHEDULE_FILE || join(ROOT, 'logs', 'schedule.json'));
const GRACE_MS = Number(process.env.SCHEDULE_GRACE_MS || 30 * 60 * 1000);
const TICK_MS = Number(process.env.SCHEDULER_INTERVAL_MS || 15000);

const PORT = Number(process.env.GUI_PORT || 4173);
const HOST = process.env.GUI_HOST || '127.0.0.1';

const TLS_CERT_PATH = String(process.env.MAILROOM_TLS_CERT || '').trim();
const TLS_KEY_PATH = String(process.env.MAILROOM_TLS_KEY || '').trim();
const TLS_ON = Boolean(TLS_CERT_PATH && TLS_KEY_PATH);
export const tlsEnabled = TLS_ON;

const ALLOW_INSECURE = /^(1|true|yes)$/i.test(String(process.env.MAILROOM_ALLOW_INSECURE || '').trim());

function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase();
  return value === '127.0.0.1' || value === '::1' || value === '[::1]' || value === 'localhost';
}

function tlsOptions() {
  if (!TLS_CERT_PATH && !TLS_KEY_PATH) return null;
  if (!TLS_CERT_PATH || !TLS_KEY_PATH) {
    throw new Error('HTTPS is half configured: set both MAILROOM_TLS_CERT and MAILROOM_TLS_KEY to PEM file paths, or neither.');
  }
  try {
    return { cert: readFileSync(TLS_CERT_PATH), key: readFileSync(TLS_KEY_PATH) };
  } catch (err) {
    throw new Error(`Cannot read the TLS certificate or key: ${err.message}`);
  }
}

function assertBindingIsSafe(host) {
  if (isLoopbackHost(host)) return;
  if (!TLS_ON && !ALLOW_INSECURE) {
    throw new Error([
      `Refusing to serve Mailroom over plain HTTP on ${host}.`,
      'SMTP passwords and session cookies would cross the network unencrypted.',
      'Set MAILROOM_TLS_CERT and MAILROOM_TLS_KEY (PEM file paths) to enable HTTPS,',
      'or set MAILROOM_ALLOW_INSECURE=1 to accept the risk behind a trusted TLS proxy.',
    ].join('\n  '));
  }
  if (!AUTH_ON) {
    throw new Error([
      `Refusing to serve Mailroom on ${host} without a password.`,
      'Anyone who can reach this port could send mail with your SMTP account.',
      'Set MAILROOM_PASSWORD to a long passphrase before binding beyond loopback.',
    ].join('\n  '));
  }
}

mkdirSync(dirname(LOG_PATH), { recursive: true });
mkdirSync(dirname(SUPPRESSIONS_PATH), { recursive: true });
mkdirSync(dirname(SCHEDULE_PATH), { recursive: true });

const LOOPBACK = isLoopbackHost(HOST);
const PUBLIC_URL = String(process.env.MAILROOM_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const PUBLIC_HOST = (() => {
  if (!PUBLIC_URL) return '';
  try { return new URL(PUBLIC_URL).host.toLowerCase(); } catch { return ''; }
})();
const PUBLIC_ORIGIN = (() => {
  if (!PUBLIC_URL) return '';
  try { return new URL(PUBLIC_URL).origin.toLowerCase(); } catch { return ''; }
})();
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
  ...(PUBLIC_HOST ? [PUBLIC_HOST] : []),
  ...(process.env.GUI_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
]);
const ALLOWED_ORIGINS = new Set([
  ...[...ALLOWED_HOSTS].flatMap((h) => [`http://${h}`, `https://${h}`]),
  ...(PUBLIC_ORIGIN ? [PUBLIC_ORIGIN] : []),
]);

const UNSUB_SECRET = loadOrCreateUnsubSecret(
  String(process.env.MAILROOM_UNSUBSCRIBE_SECRET || '').trim(),
  join(dirname(LOG_PATH), '.unsub-secret'),
);

function isOriginAllowed(origin, hostHeader) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (!LOOPBACK && hostHeader) {
    return origin === `http://${hostHeader}` || origin === `https://${hostHeader}`;
  }
  return false;
}

// ── Optional password gate ───────────────────────────────────────────
const PASSWORD = String(process.env.MAILROOM_PASSWORD || '');
const AUTH_ON = PASSWORD.length > 0;
const COOKIE = 'mr_session';
const COOKIE_SECURE = TLS_ON ? '; Secure' : '';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const sessions = new Map();

const sha256 = (value) => createHash('sha256').update(String(value)).digest();

function createSession() {
  const now = Date.now();
  for (const [token, expiry] of sessions) if (expiry < now) sessions.delete(token);
  const token = randomBytes(32).toString('hex');
  sessions.set(token, now + SESSION_TTL);
  return token;
}

function cookies(req) {
  const header = String(req.headers.cookie || '');
  const out = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    try {
      out[name] = decodeURIComponent(rawVal);
    } catch {
      out[name] = rawVal;
    }
  }
  return out;
}

function sessionOf(req) {
  return String(cookies(req)[COOKIE] || '');
}

function isAuthed(req) {
  if (!AUTH_ON) return true;
  const token = sessionOf(req);
  const expiry = sessions.get(token);
  if (!expiry) return false;
  if (expiry < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

const loginAttempts = new Map();

function pruneLoginAttempts(now) {
  if (loginAttempts.size <= 256) return;
  for (const [key, times] of loginAttempts) {
    const recent = times.filter((t) => now - t < 60_000);
    if (recent.length) loginAttempts.set(key, recent);
    else loginAttempts.delete(key);
  }
}

function tooManyAttempts(ip) {
  const now = Date.now();
  const recent = (loginAttempts.get(ip) || []).filter((t) => now - t < 60_000);
  if (recent.length) loginAttempts.set(ip, recent);
  else loginAttempts.delete(ip);
  return recent.length >= 8;
}

function noteAttempt(ip, ok) {
  if (ok) return loginAttempts.delete(ip);
  const now = Date.now();
  pruneLoginAttempts(now);
  const recent = (loginAttempts.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  loginAttempts.set(ip, recent);
}

// ── Helpers ──────────────────────────────────────────────────────────
const json = (res, code, body) => {
  const payload = JSON.stringify(body);
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
};

const fail = (res, code, message) => json(res, code, { error: message });

async function readJson(req, limit = 2 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON body');
  }
  return parsed;
}

function realRoot(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInside(candidate, roots) {
  return roots.some((root) => candidate === root || candidate.startsWith(root + sep));
}

function safePath(input, { roots = [DATA_DIR, TEMPLATE_DIR], ext = null } = {}) {
  const value = String(input || '').trim();
  if (!value) throw new Error('Missing file path');
  const absolute = resolve(ROOT, value);
  if (!isInside(absolute, roots)) throw new Error(`Not allowed: ${value}`);
  if (ext && !ext.includes(extname(absolute).toLowerCase())) {
    throw new Error(`Expected ${ext.join(' / ')}: ${value}`);
  }
  if (!existsSync(absolute) || lstatSync(absolute).isSymbolicLink() || !statSync(absolute).isFile()) {
    throw new Error(existsSync(absolute) && lstatSync(absolute).isSymbolicLink()
      ? `Not allowed: ${value}`
      : `File not found: ${value}`);
  }
  const real = realpathSync(absolute);
  if (!isInside(real, roots.map(realRoot))) {
    throw new Error(`Not allowed: ${value}`);
  }
  return real;
}

const rel = (absolute) => (absolute.startsWith(ROOT + sep)
  ? absolute.slice(ROOT.length + 1).split(sep).join('/')
  : absolute);

function assetsDirFor(templatePath) {
  const guess = templatePath.replace(/\.html?$/i, '') + '-assets';
  if (!existsSync(guess) || !statSync(guess).isDirectory()) return null;
  const real = realpathSync(guess);
  return isInside(real, [realRoot(TEMPLATE_DIR)]) ? real : null;
}

const csvInventoryCache = new Map();

function listCsvs() {
  if (!existsSync(DATA_DIR)) return [];
  return readdirSync(DATA_DIR)
    .filter((name) => name.toLowerCase().endsWith('.csv'))
    .filter((name) => !lstatSync(join(DATA_DIR, name)).isSymbolicLink())
    .sort()
    .map((name) => {
      const path = join(DATA_DIR, name);
      const item = { path: rel(path), name, recipients: 0, invalid: 0, duplicates: 0, error: null };
      try {
        const st = statSync(path);
        const hit = csvInventoryCache.get(path);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.item;
        const parsed = parseRecipients(readFileSync(path, 'utf8'));
        item.recipients = parsed.recipients.length;
        item.invalid = parsed.invalid;
        item.duplicates = parsed.duplicates;
        csvInventoryCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, item });
      } catch (err) {
        item.error = err.message;
      }
      return item;
    });
}

function listTemplates() {
  if (!existsSync(TEMPLATE_DIR)) return [];
  return readdirSync(TEMPLATE_DIR)
    .filter((name) => /\.html?$/i.test(name))
    .filter((name) => !lstatSync(join(TEMPLATE_DIR, name)).isSymbolicLink())
    .sort()
    .map((name) => {
      const path = join(TEMPLATE_DIR, name);
      const assets = assetsDirFor(path);
      return {
        path: rel(path),
        name,
        assetsDir: assets ? rel(assets) : null,
        assets: assets ? readdirSync(assets).filter((f) => !f.startsWith('.')).length : 0,
      };
    });
}

function delayFrom(value, fallback = 4000) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(10 * 60 * 1000, Math.floor(n)));
}

function rejectControlChars(value, label) {
  const text = String(value ?? '').trim();
  if (/[\r\n\0]/.test(text)) {
    throw new Error(`Invalid ${label}: newlines and null bytes are not allowed`);
  }
  return text;
}

function smtpConfigFrom(body) {
  const current = resolveSmtpConfig();
  const host = rejectControlChars(body.host ?? current.host, 'SMTP host');
  if (host && /[\s/\\]/.test(host)) {
    throw new Error('Invalid SMTP host');
  }
  const rawPort = body.port ?? current.port;
  const port = rawPort === '' || rawPort === undefined || rawPort === null ? 465 : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SMTP port');
  }
  const secure = body.secure === undefined ? port === 465 : Boolean(body.secure);
  const user = rejectControlChars(body.user ?? current.user, 'SMTP user');
  const supplied = body.pass === undefined || body.pass === '' ? current.pass : String(body.pass);
  const pass = supplied.replace(/\s+/g, '');
  const isLocal = host === 'localhost' || host === '127.0.0.1';
  const from = rejectControlChars(body.from !== undefined ? body.from : current.from, 'From address') || user;
  const replyTo = rejectControlChars(body.replyTo !== undefined ? body.replyTo : current.replyTo, 'Reply-To address');

  return {
    host,
    port,
    secure,
    requireTLS: !secure && !isLocal,
    user,
    pass,
    from,
    replyTo,
    isLocal,
    configured: Boolean((user && pass) || isLocal),
  };
}

function smtpState() {
  const cfg = resolveSmtpConfig();
  return {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    user: cfg.user,
    from: cfg.from,
    replyTo: cfg.replyTo,
    isLocal: cfg.isLocal,
    configured: cfg.configured,
    passwordSet: Boolean(cfg.pass),
  };
}

function resolveInput(body) {
  const templatePath = safePath(body.html, { roots: [TEMPLATE_DIR], ext: ['.html', '.htm'] });
  const assetsDir = assetsDirFor(templatePath);
  const subject = String(body.subject ?? '').trim();
  if (!subject) throw new Error('Subject is required');

  const rawLimit = Number(body.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : Infinity;

  const raw = typeof body.raw === 'string' ? body.raw.trim() : '';
  const csvPath = raw ? null : safePath(body.csv, { roots: [DATA_DIR], ext: ['.csv'] });
  const parsed = raw ? parseRecipientsText(raw) : recipientsFromFile(csvPath);
  if (!parsed.recipients.length) {
    throw new Error(raw ? 'No valid email addresses in the pasted list' : 'No valid email addresses found in this CSV');
  }

  const campaignId = String(body.campaign ?? '').trim();
  if (subject.length > 300) throw new Error('Subject is too long (300 characters max)');
  if (campaignId.length > 120) throw new Error('Campaign name is too long (120 characters max)');
  const alreadySent = sentAddresses(readLog(LOG_PATH), campaignId);
  const suppressed = suppressedAddresses(readSuppressions(SUPPRESSIONS_PATH));
  const selected = selectCampaignBatch(parsed.recipients, { alreadySent, suppressed, limit });

  return {
    csvPath,
    source: raw ? 'pasted' : csvPath,
    templatePath,
    assetsDir,
    subject,
    campaignId,
    limit,
    parsed,
    alreadySent,
    suppressed,
    selected,
    templateHtml: readFileSync(templatePath, 'utf8'),
  };
}

function nextCsvPath(name) {
  const rawSlug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  const slug = rawSlug && !rawSlug.includes('..') && /^[a-z0-9]/.test(rawSlug)
    ? rawSlug
    : `recipients-${Date.now()}`;
  const stem = slug.replace(/\.csv$/, '') || `recipients-${Date.now()}`;
  let candidate = join(DATA_DIR, `${stem}.csv`);
  let n = 2;
  while (existsSync(candidate)) {
    candidate = join(DATA_DIR, `${stem}-${n}.csv`);
    n++;
  }
  return candidate;
}

function previewFor(input, requestedIndex) {
  const all = input.parsed.recipients;
  let i;
  if (requestedIndex !== undefined && requestedIndex !== null && requestedIndex !== '') {
    i = Math.max(0, Math.min(all.length - 1, Number(requestedIndex) || 0));
  } else if (input.selected.batch.length) {
    const firstEmail = input.selected.batch[0]._email.toLowerCase();
    const found = all.findIndex((r) => r._email.toLowerCase() === firstEmail);
    i = found >= 0 ? found : 0;
  } else {
    i = 0;
  }

  const rec = all[i];
  const cfg = resolveSmtpConfig();
  const unsubUrl = resolveUnsubscribeUrl({
    email: rec._email,
    campaign: input.campaignId,
    publicUrl: PUBLIC_URL,
    secret: UNSUB_SECRET,
    mailto: process.env.MAILROOM_UNSUBSCRIBE_MAILTO || '',
  });
  const renderRec = unsubUrl ? { ...rec, _unsubscribe_url: unsubUrl } : rec;
  const raw = render(input.templateHtml, renderRec);
  const key = rec._email.toLowerCase();
  const preflight = inspectTemplate({
    templateHtml: input.templateHtml,
    subjectTemplate: input.subject,
    assetsDir: input.assetsDir,
    recipients: input.selected.batch.length ? input.selected.batch : all,
    hasUnsubscribeLink: Boolean((PUBLIC_URL && UNSUB_SECRET) || process.env.MAILROOM_UNSUBSCRIBE_MAILTO),
  });

  return {
    index: i,
    total: all.length,
    to: rec._email,
    name: rec._name,
    company: rec._company,
    from: cfg.from,
    replyTo: cfg.replyTo || '',
    subject: renderSubject(input.subject, renderRec),
    inline: attachmentsFor(raw, input.assetsDir).length,
    alreadySent: input.alreadySent.has(key),
    suppressed: input.suppressed.has(key),
    source: input.source,
    html: inlineForPreview(raw, input.assetsDir),
    text: htmlToText(raw),
    willSend: input.selected.batch.length,
    skipped: input.selected.alreadySentCount,
    suppressedCount: input.selected.suppressedCount,
    truncated: input.selected.truncated,
    invalid: input.parsed.invalid,
    duplicates: input.parsed.duplicates,
    variables: preflight.variables,
    preflight,
  };
}

// ── Jobs (campaign progress streams) ─────────────────────────────────
const jobs = new Map();
let activeJobId = null;

function runningJob() {
  const job = activeJobId ? jobs.get(activeJobId) : null;
  return job && !job.done ? job : null;
}

function createJob() {
  if (runningJob()) {
    const err = new Error('A campaign is already running — wait for it to finish');
    err.status = 409;
    throw err;
  }

  const job = {
    id: randomUUID(),
    events: [],
    clients: new Set(),
    cancelled: false,
    done: false,
    summary: null,
    startedAt: new Date().toISOString(),
  };
  job.finished = new Promise((resolveDone) => { job.resolveFinished = resolveDone; });
  jobs.set(job.id, job);
  activeJobId = job.id;

  if (jobs.size > 20) {
    for (const [id, old] of jobs) {
      if (jobs.size <= 20) break;
      if (!old.done) continue;
      jobs.delete(id);
    }
  }
  return job;
}

function formatSse(seq, event) {
  return `id: ${seq}\ndata: ${JSON.stringify({ ...event, seq })}\n\n`;
}

function emit(job, event) {
  const record = recordJobEvent(job, event);
  const frame = formatSse(record.seq, event);
  for (const client of [...job.clients]) {
    try {
      client.write(frame);
    } catch {
      job.clients.delete(client);
    }
  }
  if (event.type === 'done') {
    for (const client of job.clients) {
      try { client.end(); } catch { /* already closed */ }
    }
    job.clients.clear();
    job.done = true;
    job.summary = event.summary;
    job.resolveFinished?.(event.summary);
    if (activeJobId === job.id) activeJobId = null;
  }
}

function startCampaign(input, { delay = 0 } = {}) {
  const cfg = resolveSmtpConfig();
  const job = createJob();
  const batch = input.recipients ?? input.selected?.batch ?? input.parsed.recipients;

  (async () => {
    const mailer = createMailer(cfg);
    try {
      const verify = await mailer.verify();
      if (!verify.ok) {
        emit(job, { type: 'error', error: `Connection failed: ${verify.error}` });
        emit(job, { type: 'done', summary: { sent: 0, failed: 0, hardBounced: 0, skipped: 0, failures: [], stopped: true, error: verify.error } });
        return;
      }
      emit(job, {
        type: 'start',
        total: batch.length,
        skipped: input.selected?.alreadySentCount ?? input.alreadySent.size,
        suppressed: input.selected?.suppressedCount ?? 0,
        delay,
        campaign: input.campaignId || null,
      });
      await runCampaign({
        recipients: batch,
        templateHtml: input.templateHtml,
        subjectTemplate: input.subject,
        assetsDir: input.assetsDir,
        campaignId: input.campaignId,
        alreadySent: input.alreadySent,
        suppressed: input.suppressed || new Set(),
        suppressionsPath: SUPPRESSIONS_PATH,
        logSkips: false,
        delayMs: delay,
        jitterRatio: delay >= 1000 ? 0.15 : 0,
        replyTo: cfg.replyTo || '',
        unsubscribeMailto: process.env.MAILROOM_UNSUBSCRIBE_MAILTO || '',
        publicUrl: PUBLIC_URL,
        unsubscribeSecret: UNSUB_SECRET,
        mailer,
        logPath: LOG_PATH,
        shouldStop: () => job.cancelled,
        onEvent: (event) => emit(job, event),
      });
    } catch (err) {
      emit(job, { type: 'error', error: err.message });
      emit(job, { type: 'done', summary: { sent: 0, failed: 0, hardBounced: 0, skipped: 0, failures: [], stopped: true, error: err.message } });
    } finally {
      mailer.close();
    }
  })();

  return job;
}

const scheduler = createScheduler({
  schedulePath: SCHEDULE_PATH,
  templateDir: TEMPLATE_DIR,
  logPath: LOG_PATH,
  suppressionsPath: SUPPRESSIONS_PATH,
  graceMs: GRACE_MS,
  tickMs: TICK_MS,
  startCampaign,
  runningJob,
  delayFrom,
  safePath,
  assetsDirFor,
  rel,
  isShuttingDown: () => shuttingDown,
});

export function startScheduler() {
  return scheduler.start();
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function writeAtomicFile(target, content, encoding = 'utf8') {
  mkdirSync(dirname(target), { recursive: true });
  const staging = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(staging, content, Buffer.isBuffer(content) ? { flag: 'wx' } : { encoding, flag: 'wx' });
    renameSync(staging, target);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}

function safeTemplateWritePath({ path: rawPath, name: rawName }) {
  if (rawPath) {
    const value = String(rawPath).trim();
    const absolute = resolve(ROOT, value);
    if (!isInside(absolute, [TEMPLATE_DIR]) || !['.html', '.htm'].includes(extname(absolute).toLowerCase())) {
      throw new Error(`Not allowed: ${value}`);
    }
    if (realRoot(dirname(absolute)) !== realRoot(TEMPLATE_DIR)) {
      throw new Error(`Not allowed: ${value}`);
    }
    if (existsSync(absolute) && (lstatSync(absolute).isSymbolicLink() || !isInside(realpathSync(absolute), [realRoot(TEMPLATE_DIR)]))) {
      throw new Error(`Not allowed: ${value}`);
    }
    return absolute;
  }

  const raw = String(rawName || '').trim();
  if (!raw || raw.startsWith('.') || raw.includes('/') || raw.includes('\\') || raw.includes('..')) {
    throw new Error('Not allowed: invalid template name');
  }
  const slug = raw
    .replace(/\.html?$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (!slug || !/^[a-z0-9]/.test(slug)) throw new Error('Not allowed: invalid template name');
  return join(TEMPLATE_DIR, `${slug}.html`);
}

function renderHtmlResponse(res, code, title, heading, message, extra = '') {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:#ded9cb;color:#1c1b16}.card{width:min(420px,100%);background:#fbf8f0;border:1px solid #1c1b16;box-shadow:6px 6px 0 rgba(28,27,22,.12);padding:22px}h1{font-size:18px;margin:0 0 10px}p{margin:0 0 16px;font-size:14px;line-height:1.5;color:#4a463c}button{padding:10px 14px;font:inherit;font-weight:600;color:#fbf8f0;background:#1c1b16;border:1px solid #1c1b16;cursor:pointer}code{font-family:ui-monospace,monospace;font-size:13px}</style></head><body><div class="card"><h1>${escapeHtml(heading)}</h1><p>${message}</p>${extra}</div></body></html>`;
  res.statusCode = code;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(html));
  res.end(html);
}

const DEFAULT_TEMPLATE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Newsletter</title>
</head>
<body style="margin:0;padding:24px;background:#f4f1ea;font-family:Georgia,serif;color:#1c1b16;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #ded8cb;">
    <tr><td style="padding:28px;">
      <p style="margin:0 0 16px;font-size:16px;line-height:1.5;">Hello {{name | Member}},</p>
      <p style="margin:0 0 16px;font-size:16px;line-height:1.6;">Write your message here.</p>
      <p style="margin:24px 0 0;font-size:12px;color:#6f6a5e;">
        <a href="{{unsubscribe_url}}" style="color:#6f6a5e;">Unsubscribe</a>
      </p>
    </td></tr>
  </table>
</body>
</html>
`;

// ── Static page ──────────────────────────────────────────────────────
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/login.html': ['login.html', 'text/html; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

function serveStatic(res, pathname) {
  const entry = STATIC[pathname];
  if (!entry) return false;
  const [file, type] = entry;
  const full = join(PUBLIC_DIR, file);
  if (!existsSync(full)) return false;
  const body = readFileSync(full);
  res.statusCode = 200;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(body);
  return true;
}

// ── Routes ───────────────────────────────────────────────────────────
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "frame-src 'self'",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

async function route(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);

  const host = String(req.headers.host || '').toLowerCase();
  if (host && !/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(host)) {
    return fail(res, 400, 'Invalid Host header');
  }
  if (LOOPBACK && PORT !== 0 && host && !ALLOWED_HOSTS.has(host)) {
    return fail(res, 403, 'Unexpected Host header');
  }

  const origin = String(req.headers.origin || '').toLowerCase();
  if (!isOriginAllowed(origin, host)) {
    return fail(res, 403, 'Cross-origin request refused');
  }

  const rawReqUrl = req.url || '/';
  if (!rawReqUrl.startsWith('/') || rawReqUrl.startsWith('//')) {
    return fail(res, 400, 'Invalid request target');
  }
  let url;
  try {
    url = new URL(rawReqUrl, 'http://localhost');
  } catch {
    return fail(res, 400, 'Invalid request target');
  }
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/favicon.ico') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, version: APP_VERSION });
  }

  // ── Public one-click unsubscribe (scanner-safe GET, RFC 8058 POST) ─
  if (pathname === '/unsubscribe' && (req.method === 'GET' || req.method === 'POST')) {
    let token = url.searchParams.get('token') || '';
    if (!token && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) break;
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (rawBody.startsWith('{')) {
        try { token = JSON.parse(rawBody).token || ''; } catch { /* ignore */ }
      } else {
        token = new URLSearchParams(rawBody).get('token') || '';
      }
    }

    const verified = verifyUnsubscribeToken(token, UNSUB_SECRET);
    if (!verified) {
      return renderHtmlResponse(res, 400, 'Invalid link — Mailroom', 'Invalid unsubscribe link', 'This unsubscribe link is invalid or malformed.');
    }

    if (req.method === 'GET') {
      const action = `/unsubscribe?token=${encodeURIComponent(token)}`;
      const form = `<form method="POST" action="${escapeHtml(action)}"><button type="submit">Confirm unsubscribe</button></form>`;
      return renderHtmlResponse(
        res,
        200,
        'Unsubscribe — Mailroom',
        'Unsubscribe from future emails?',
        `Confirm removal for <code>${escapeHtml(verified.email)}</code>.`,
        form,
      );
    }

    addSuppressions(SUPPRESSIONS_PATH, [verified.email], {
      reason: 'unsubscribed',
      note: verified.campaign ? `campaign:${verified.campaign}` : 'one-click',
    });
    return renderHtmlResponse(
      res,
      200,
      'Unsubscribed — Mailroom',
      'You have been unsubscribed',
      `<code>${escapeHtml(verified.email)}</code> will no longer receive campaigns from this Mailroom.`,
    );
  }

  // ── Password gate ──────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/login') {
    const body = await readJson(req);
    if (!AUTH_ON) return json(res, 200, { ok: true });

    const ip = req.socket.remoteAddress || 'local';
    if (tooManyAttempts(ip)) return fail(res, 429, 'Too many attempts — wait a minute');

    const candidate = typeof body.password === 'string' ? body.password : '';
    const ok = timingSafeEqual(sha256(candidate), sha256(PASSWORD));
    noteAttempt(ip, ok);
    if (!ok) return fail(res, 401, 'Wrong password');

    const token = createSession();
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${COOKIE_SECURE}`);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/logout') {
    sessions.delete(sessionOf(req));
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${COOKIE_SECURE}`);
    return json(res, 200, { ok: true });
  }

  const publicPath = pathname === '/login.html' || pathname === '/login.js' || pathname === '/favicon.svg';
  if (AUTH_ON && !publicPath && !isAuthed(req)) {
    if (pathname.startsWith('/api/')) return fail(res, 401, 'Sign in required');
    res.statusCode = 302;
    res.setHeader('Location', '/login.html');
    res.end();
    return;
  }

  if (req.method === 'GET' && serveStatic(res, pathname)) return;

  if (req.method === 'GET' && pathname === '/api/state') {
    const entries = readLog(LOG_PATH);
    const suppressions = readSuppressions(SUPPRESSIONS_PATH);
    const cfg = resolveSmtpConfig();
    return json(res, 200, {
      app: { name: 'Mailroom', version: APP_VERSION },
      smtp: smtpState(),
      setup: {
        configured: cfg.configured,
        configPath: rel(configFile.path),
        authRequired: AUTH_ON,
      },
      csvs: listCsvs(),
      templates: listTemplates(),
      log: {
        path: rel(LOG_PATH),
        entries: entries.length,
        campaigns: campaignSummaries(entries).slice(0, 20),
      },
      suppressions: { count: suppressions.length },
      defaults: { delay: 4000, campaign: suggestedCampaign() },
      platform: process.platform,
    });
  }

  // ── Settings (setup screen) ────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/settings') {
    const cfg = resolveSmtpConfig();
    return json(res, 200, {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      user: cfg.user,
      from: cfg.from,
      replyTo: cfg.replyTo,
      isLocal: cfg.isLocal,
      passwordSet: Boolean(cfg.pass),
      configured: cfg.configured,
      configPath: rel(configFile.path),
      authRequired: AUTH_ON,
    });
  }

  if (req.method === 'POST' && pathname === '/api/settings/test') {
    const body = await readJson(req);
    const cfg = smtpConfigFrom(body);
    if (!cfg.configured) return fail(res, 400, 'Fill in the server and the mailbox first');
    if (cfg.replyTo && !emailRe.test(cfg.replyTo)) return fail(res, 400, 'Enter a valid Reply-To email address');
    const mailer = createMailer(cfg);
    const result = await mailer.verify();
    mailer.close();
    return json(res, 200, { ...result, smtp: { host: cfg.host, port: cfg.port, user: cfg.user, from: cfg.from, replyTo: cfg.replyTo, secure: cfg.secure } });
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    const body = await readJson(req);
    const cfg = smtpConfigFrom(body);

    if (!cfg.host) return fail(res, 400, 'SMTP host is required');
    if (!cfg.isLocal && !cfg.user) return fail(res, 400, 'Mailbox address is required');
    if (!cfg.isLocal && !cfg.pass) return fail(res, 400, 'An app password is required');
    if (cfg.replyTo && !emailRe.test(cfg.replyTo)) return fail(res, 400, 'Enter a valid Reply-To email address');
    if (!cfg.configured) return fail(res, 400, 'Those settings are incomplete');

    let verified = false;
    let verifyError = null;
    if (body.test !== false) {
      const mailer = createMailer(cfg);
      const result = await mailer.verify();
      mailer.close();
      verified = result.ok;
      verifyError = result.error || null;
    }

    if (body.test !== false && !verified) {
      return json(res, 200, { ok: false, saved: false, error: verifyError || 'Could not sign in to the mail server' });
    }

    saveConfig(smtpFileValues(cfg), configFile.path);
    return json(res, 200, { ok: true, saved: true, verified, smtp: smtpState() });
  }

  if (req.method === 'POST' && pathname === '/api/preview') {
    const body = await readJson(req);
    const input = resolveInput(body);
    return json(res, 200, previewFor(input, body.index));
  }

  if (req.method === 'POST' && pathname === '/api/roster') {
    const body = await readJson(req);
    const csvPath = safePath(body.csv, { roots: [DATA_DIR], ext: ['.csv'] });
    const rawLimit = Number(body.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : Infinity;
    const parsed = recipientsFromFile(csvPath);
    const campaignId = String(body.campaign ?? '').trim();
    const alreadySent = sentAddresses(readLog(LOG_PATH), campaignId);
    const suppressed = suppressedAddresses(readSuppressions(SUPPRESSIONS_PATH));
    const selected = selectCampaignBatch(parsed.recipients, { alreadySent, suppressed, limit });
    const batchSet = new Set(selected.batch.map((r) => r._email.toLowerCase()));
    const shown = parsed.recipients.slice(0, 1000);

    return json(res, 200, {
      path: rel(csvPath),
      total: parsed.recipients.length,
      shown: shown.length,
      capped: parsed.recipients.length > shown.length,
      invalid: parsed.invalid,
      duplicates: parsed.duplicates,
      truncated: selected.truncated,
      willSend: selected.batch.length,
      sentCount: selected.alreadySentCount,
      suppressedCount: selected.suppressedCount,
      recipients: shown.map((rec) => {
        const key = rec._email.toLowerCase();
        return {
          email: rec._email,
          name: rec._name,
          company: rec._company,
          sent: alreadySent.has(key),
          suppressed: suppressed.has(key),
          inBatch: batchSet.has(key),
        };
      }),
    });
  }

  if (req.method === 'POST' && pathname === '/api/recipients') {
    const body = await readJson(req);
    const text = String(body.text ?? '').trim();
    if (!text) return fail(res, 400, 'Nothing to save');
    const parsed = parseRecipientsText(text);
    if (!parsed.recipients.length) return fail(res, 400, 'No valid email addresses to save');

    const target = nextCsvPath(body.name || parsed.recipients[0]._email.replace(/@.*$/, '') + '-list');
    writeAtomicFile(target, recipientsToCsv(parsed.recipients));
    csvInventoryCache.delete(target);
    return json(res, 201, {
      path: rel(target),
      name: target.split(sep).pop(),
      recipients: parsed.recipients.length,
      duplicates: parsed.duplicates,
      invalid: parsed.invalid,
    });
  }

  // ── CSV upload & delete ────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/csv/upload') {
    const body = await readJson(req, 8 * 1024 * 1024);
    const content = String(body.content ?? '').replace(/^\uFEFF/, '');
    if (!content.trim()) return fail(res, 400, 'CSV file is empty');
    const parsed = parseRecipients(content);
    if (!parsed.recipients.length) return fail(res, 400, 'No valid email addresses found in CSV');

    const baseName = String(body.name || 'recipients').replace(/\.csv$/i, '');
    const target = nextCsvPath(baseName);
    writeAtomicFile(target, content.endsWith('\n') ? content : `${content}\n`);
    csvInventoryCache.delete(target);
    return json(res, 201, {
      path: rel(target),
      name: basename(target),
      recipients: parsed.recipients.length,
      invalid: parsed.invalid,
      duplicates: parsed.duplicates,
    });
  }

  if (req.method === 'POST' && pathname === '/api/csv/delete') {
    const body = await readJson(req);
    const csvPath = safePath(body.path, { roots: [DATA_DIR], ext: ['.csv'] });
    rmSync(csvPath, { force: true });
    csvInventoryCache.delete(csvPath);
    return json(res, 200, { ok: true });
  }

  // ── Template studio & inline assets ────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/templates/read') {
    const templatePath = safePath(url.searchParams.get('path'), { roots: [TEMPLATE_DIR], ext: ['.html', '.htm'] });
    const assetsDir = assetsDirFor(templatePath);
    const assets = assetsDir
      ? readdirSync(assetsDir)
          .filter((name) => !name.startsWith('.'))
          .filter((name) => !lstatSync(join(assetsDir, name)).isSymbolicLink())
          .sort()
          .map((name) => ({
            name,
            cid: name.replace(/\.[^.]+$/, ''),
            size: statSync(join(assetsDir, name)).size,
          }))
      : [];
    return json(res, 200, {
      path: rel(templatePath),
      name: basename(templatePath),
      html: readFileSync(templatePath, 'utf8'),
      assetsDir: assetsDir ? rel(assetsDir) : null,
      assets,
    });
  }

  if (req.method === 'POST' && pathname === '/api/templates/save') {
    const body = await readJson(req, 4 * 1024 * 1024);
    const target = safeTemplateWritePath({ path: body.path, name: body.name });
    const existed = existsSync(target);
    const html = body.html !== undefined ? String(body.html) : DEFAULT_TEMPLATE_HTML;
    if (!html.trim()) return fail(res, 400, 'Template HTML cannot be empty');
    writeAtomicFile(target, html);
    const assetsDir = assetsDirFor(target);
    return json(res, existed ? 200 : 201, {
      path: rel(target),
      name: basename(target),
      assetsDir: assetsDir ? rel(assetsDir) : null,
    });
  }

  if (req.method === 'POST' && pathname === '/api/templates/duplicate') {
    const body = await readJson(req);
    const srcPath = safePath(body.path, { roots: [TEMPLATE_DIR], ext: ['.html', '.htm'] });
    const target = safeTemplateWritePath({ name: body.name || `${basename(srcPath).replace(/\.html?$/i, '')}-copy` });
    if (existsSync(target)) return fail(res, 409, 'A template with that name already exists');

    writeAtomicFile(target, readFileSync(srcPath, 'utf8'));
    const srcAssets = assetsDirFor(srcPath);
    const dstAssets = target.replace(/\.html?$/i, '') + '-assets';
    if (srcAssets) {
      if (existsSync(dstAssets)) {
        if (lstatSync(dstAssets).isSymbolicLink() || !isInside(realpathSync(dstAssets), [realRoot(TEMPLATE_DIR)])) {
          throw new Error('Not allowed: invalid asset directory');
        }
      } else {
        mkdirSync(dstAssets, { recursive: true });
      }
      for (const file of readdirSync(srcAssets)) {
        if (file.startsWith('.')) continue;
        const full = join(srcAssets, file);
        if (lstatSync(full).isSymbolicLink() || !statSync(full).isFile()) continue;
        copyFileSync(full, join(dstAssets, file));
      }
    }
    return json(res, 201, { path: rel(target), name: basename(target) });
  }

  if (req.method === 'POST' && pathname === '/api/templates/delete') {
    const body = await readJson(req);
    const templatePath = safePath(body.path, { roots: [TEMPLATE_DIR], ext: ['.html', '.htm'] });
    const assetsDir = assetsDirFor(templatePath);
    rmSync(templatePath, { force: true });
    if (assetsDir) rmSync(assetsDir, { recursive: true, force: true });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/templates/assets') {
    const body = await readJson(req, 8 * 1024 * 1024);
    const templatePath = safePath(body.template, { roots: [TEMPLATE_DIR], ext: ['.html', '.htm'] });
    const rawName = String(body.filename || '').trim();
    if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
      return fail(res, 400, 'Invalid image filename');
    }
    const ext = extname(rawName).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) {
      return fail(res, 400, 'Unsupported image type (use .png, .jpg, .gif, or .webp)');
    }
    if (rawName.trim().startsWith('.')) return fail(res, 400, 'Invalid image filename');
    const stem = rawName.slice(0, -ext.length).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
    if (!stem || stem.includes('..') || !/^[a-zA-Z0-9]/.test(stem)) return fail(res, 400, 'Invalid image filename');

    const b64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
    if (!b64) return fail(res, 400, 'Missing image data');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > 5 * 1024 * 1024) {
      return fail(res, 400, 'Image must be between 1 byte and 5 MB');
    }

    const assetsDir = templatePath.replace(/\.html?$/i, '') + '-assets';
    const tplRootReal = realRoot(TEMPLATE_DIR);
    if (existsSync(assetsDir)) {
      if (lstatSync(assetsDir).isSymbolicLink() || !isInside(realpathSync(assetsDir), [tplRootReal])) {
        return fail(res, 400, 'Not allowed: asset folder cannot point outside templates/');
      }
    } else {
      mkdirSync(assetsDir, { recursive: true });
    }
    const file = `${stem}${ext}`;
    const dest = join(assetsDir, file);
    if (existsSync(dest) && (lstatSync(dest).isSymbolicLink() || !isInside(realpathSync(dest), [tplRootReal]))) {
      return fail(res, 400, 'Not allowed: destination symlink outside templates/');
    }
    writeAtomicFile(dest, buf);
    return json(res, 201, {
      filename: file,
      cid: stem,
      size: buf.length,
      assetsDir: rel(assetsDir),
    });
  }

  if (req.method === 'POST' && pathname === '/api/templates/assets/delete') {
    const body = await readJson(req);
    const templatePath = safePath(body.template, { roots: [TEMPLATE_DIR], ext: ['.html', '.htm'] });
    const assetsDir = assetsDirFor(templatePath);
    if (!assetsDir) return fail(res, 404, 'No asset folder for this template');
    const rawName = String(body.filename || '').trim();
    if (!rawName || rawName.startsWith('.') || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
      return fail(res, 400, 'Invalid filename');
    }
    const full = safePath(join(rel(assetsDir), rawName), { roots: [assetsDir] });
    rmSync(full, { force: true });
    return json(res, 200, { ok: true });
  }

  // ── Suppressions ───────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/suppressions') {
    const entries = readSuppressions(SUPPRESSIONS_PATH);
    return json(res, 200, { entries, total: entries.length });
  }

  if (req.method === 'POST' && pathname === '/api/suppressions') {
    const body = await readJson(req);
    const raw = body.text ?? body.emails ?? body.email ?? '';
    if (!String(raw).trim() && !Array.isArray(raw)) return fail(res, 400, 'Enter at least one email address');
    const result = addSuppressions(SUPPRESSIONS_PATH, raw, {
      reason: body.reason || 'manual',
      note: body.note || '',
    });
    if (!result.added && !result.updated) return fail(res, 400, 'No valid email addresses found');
    return json(res, 200, result);
  }

  if (req.method === 'POST' && pathname === '/api/suppressions/remove') {
    const body = await readJson(req);
    const email = String(body.email || '').trim();
    if (!email) return fail(res, 400, 'Email is required');
    return json(res, 200, removeSuppression(SUPPRESSIONS_PATH, email));
  }

  // ── Campaign reports & CSV exports ─────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/campaigns') {
    const entries = readLog(LOG_PATH);
    return json(res, 200, { campaigns: campaignSummaries(entries) });
  }

  const exportMatch = pathname.match(/^\/api\/campaigns\/([^/]+)\/export$/);
  if (req.method === 'GET' && exportMatch) {
    let campaignId;
    try {
      campaignId = decodeURIComponent(exportMatch[1]);
    } catch {
      return fail(res, 400, 'Invalid campaign name');
    }
    const kind = url.searchParams.get('kind') || 'sent';
    if (!['sent', 'failed', 'unsent'].includes(kind)) {
      return fail(res, 400, 'Invalid export kind (expected sent, failed, or unsent)');
    }
    const csvParam = url.searchParams.get('csv') || '';
    const csvRecipients = csvParam
      ? recipientsFromFile(safePath(csvParam, { roots: [DATA_DIR], ext: ['.csv'] })).recipients
      : [];
    if (kind === 'unsent' && !csvParam) {
      return fail(res, 400, 'Select a recipient CSV to compute unsent addresses');
    }

    const entries = readLog(LOG_PATH);
    const suppressed = suppressedAddresses(readSuppressions(SUPPRESSIONS_PATH));
    const lists = campaignDeliveryLists(entries, csvRecipients, campaignId, suppressed);

    let csvText;
    if (kind === 'sent') {
      csvText = formatReportCsv(lists.sent, [
        { key: 'email', label: 'email' },
        { key: 'name', label: 'name' },
        { key: 'company', label: 'company' },
        { key: 'at', label: 'sent_at' },
      ]);
    } else if (kind === 'failed') {
      csvText = formatReportCsv(lists.failed, [
        { key: 'email', label: 'email' },
        { key: 'name', label: 'name' },
        { key: 'company', label: 'company' },
        { key: 'bounce', label: 'bounce' },
        { key: 'error', label: 'error' },
        { key: 'at', label: 'failed_at' },
      ]);
    } else {
      csvText = formatReportCsv(
        lists.unsent.map((r) => ({ email: r._email, name: r._name, company: r._company })),
        [
          { key: 'email', label: 'email' },
          { key: 'name', label: 'name' },
          { key: 'company', label: 'company' },
        ],
      );
    }

    const safeName = campaignId.replace(/[^a-zA-Z0-9._-]+/g, '-') || 'campaign';
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}-${kind}.csv"`);
    res.setHeader('Content-Length', Buffer.byteLength(csvText));
    res.end(csvText);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/verify') {
    const cfg = resolveSmtpConfig();
    if (!cfg.configured) {
      return json(res, 200, { ok: false, error: 'SMTP credentials are not set', smtp: smtpState() });
    }
    const mailer = createMailer(cfg);
    const result = await mailer.verify();
    mailer.close();
    return json(res, 200, { ...result, smtp: smtpState() });
  }

  if (req.method === 'POST' && pathname === '/api/test') {
    if (runningJob()) return fail(res, 409, 'A campaign is running — send the test when it finishes');
    const body = await readJson(req);
    const input = resolveInput(body);
    const to = String(body.to || '').trim();
    if (!emailRe.test(to)) return fail(res, 400, 'Enter a valid test address');
    const cfg = resolveSmtpConfig();
    if (!cfg.configured) return fail(res, 400, 'SMTP credentials are not set');

    const baseRec = input.selected.batch[0] || input.parsed.recipients[0];
    const unsubUrl = resolveUnsubscribeUrl({
      email: to,
      campaign: input.campaignId,
      publicUrl: PUBLIC_URL,
      secret: UNSUB_SECRET,
      mailto: process.env.MAILROOM_UNSUBSCRIBE_MAILTO || '',
    });
    const rec = { ...baseRec, _email: to, ...(unsubUrl ? { _unsubscribe_url: unsubUrl } : {}) };
    const mailer = createMailer(cfg);
    const verify = await mailer.verify();
    if (!verify.ok) {
      mailer.close();
      return json(res, 200, { ok: false, error: verify.error });
    }
    const result = await mailer.send({
      to,
      subject: renderSubject(input.subject, rec),
      html: render(input.templateHtml, rec),
      assetsDir: input.assetsDir,
      replyTo: cfg.replyTo || '',
      unsubscribeMailto: process.env.MAILROOM_UNSUBSCRIBE_MAILTO || '',
      unsubscribeUrl: PUBLIC_URL && UNSUB_SECRET
        ? resolveUnsubscribeUrl({ email: to, campaign: input.campaignId, publicUrl: PUBLIC_URL, secret: UNSUB_SECRET })
        : '',
    });
    mailer.close();
    return json(res, 200, {
      ok: result.success,
      error: result.error || null,
      messageId: result.messageId || null,
      inline: result.inline || 0,
      from: cfg.from,
    });
  }

  if (req.method === 'POST' && pathname === '/api/send') {
    const body = await readJson(req);
    if (body.confirm !== true) return fail(res, 400, 'Send was not confirmed');
    const input = resolveInput(body);
    const cfg = resolveSmtpConfig();
    if (!cfg.configured) return fail(res, 400, 'SMTP credentials are not set');
    const hasUnsubLink = Boolean((PUBLIC_URL && UNSUB_SECRET) || process.env.MAILROOM_UNSUBSCRIBE_MAILTO);
    if (templateNeedsUnsubscribeUrl(input.templateHtml, input.subject) && !hasUnsubLink) {
      return fail(res, 400, 'Template uses {{unsubscribe_url}}, but neither MAILROOM_PUBLIC_URL nor MAILROOM_UNSUBSCRIBE_MAILTO is configured');
    }
    if (!input.selected.batch.length) {
      return fail(res, 400, 'Nothing left to send in this selection');
    }

    const delay = delayFrom(body.delay);
    let job;
    try {
      job = startCampaign(input, { delay });
    } catch (err) {
      return fail(res, err.status || 409, err.message);
    }
    return json(res, 202, {
      jobId: job.id,
      total: input.selected.batch.length,
      skipped: input.selected.alreadySentCount + input.selected.suppressedCount,
      truncated: input.selected.truncated,
    });
  }

  // ── Scheduled campaigns ───────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/schedule') {
    return json(res, 200, {
      entries: scheduler.view(),
      now: new Date().toISOString(),
      graceMs: GRACE_MS,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  if (req.method === 'POST' && pathname === '/api/schedule') {
    const body = await readJson(req);
    const input = resolveInput(body);
    const hasUnsubLink = Boolean((PUBLIC_URL && UNSUB_SECRET) || process.env.MAILROOM_UNSUBSCRIBE_MAILTO);
    if (templateNeedsUnsubscribeUrl(input.templateHtml, input.subject) && !hasUnsubLink) {
      return fail(res, 400, 'Template uses {{unsubscribe_url}}, but neither MAILROOM_PUBLIC_URL nor MAILROOM_UNSUBSCRIBE_MAILTO is configured');
    }

    const at = Date.parse(String(body.at || ''));
    if (!Number.isFinite(at)) return fail(res, 400, 'Pick a date and time');
    if (at < Date.now() + 1000) return fail(res, 400, 'Pick a time in the future');

    const snapshotRecipients = Number.isFinite(input.limit)
      ? input.selected.batch
      : input.parsed.recipients;
    if (!snapshotRecipients.length) {
      return fail(res, 400, 'Nothing left to schedule in this selection');
    }

    const entry = await scheduler.add({
      input: { ...input, parsed: { recipients: snapshotRecipients } },
      atMs: at,
      delay: body.delay,
    });

    return json(res, 201, {
      entry,
      total: snapshotRecipients.length,
      skipped: input.selected.alreadySentCount + input.selected.suppressedCount,
    });
  }

  const scheduleMatch = pathname.match(/^\/api\/schedule\/([\w-]+)\/(cancel|run|reschedule)$/);
  if (req.method === 'POST' && scheduleMatch) {
    const action = scheduleMatch[2];
    if (action === 'reschedule') {
      const body = await readJson(req);
      const at = Date.parse(String(body.at || ''));
      if (!Number.isFinite(at)) return fail(res, 400, 'Pick a date and time');
      if (at < Date.now() + 1000) return fail(res, 400, 'Pick a time in the future');
      const outcome = await scheduler.reschedule(scheduleMatch[1], at);
      if (!outcome.found) return fail(res, 404, 'Unknown scheduled campaign');
      if (outcome.conflict) return fail(res, 409, outcome.conflict);
      return json(res, 200, { ok: true, entry: outcome.entry });
    }

    const outcome = action === 'cancel'
      ? await scheduler.cancel(scheduleMatch[1])
      : await scheduler.runNow(scheduleMatch[1]);

    if (!outcome.found) return fail(res, 404, 'Unknown scheduled campaign');
    if (outcome.conflict) return fail(res, 409, outcome.conflict);
    return json(res, action === 'run' ? 202 : 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/jobs/active') {
    const job = runningJob();
    if (!job) return json(res, 200, { jobId: null });
    const start = job.events.find((event) => event.type === 'start') || {};
    return json(res, 200, {
      jobId: job.id,
      total: start.total ?? null,
      campaign: start.campaign ?? null,
      startedAt: job.startedAt,
      cancelled: job.cancelled,
    });
  }

  const eventsMatch = pathname.match(/^\/api\/jobs\/([\w-]+)\/events$/);
  if (req.method === 'GET' && eventsMatch) {
    const job = jobs.get(eventsMatch[1]);
    if (!job) return fail(res, 404, 'Unknown job');

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.write(': connected\n\n');

    const lastId = Number(req.headers['last-event-id'] || 0) || 0;
    for (const event of job.events) {
      if (event.seq > lastId) res.write(formatSse(event.seq, event));
    }
    if (job.done) return res.end();

    job.clients.add(res);

    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { job.clients.delete(res); }
    }, 15000);
    req.on('close', () => {
      clearInterval(ping);
      job.clients.delete(res);
    });
    return;
  }

  const cancelMatch = pathname.match(/^\/api\/jobs\/([\w-]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    const job = jobs.get(cancelMatch[1]);
    if (!job) return fail(res, 404, 'Unknown job');
    job.cancelled = true;
    return json(res, 200, { ok: true });
  }

  if (pathname.startsWith('/api/')) return fail(res, 404, 'Unknown endpoint');
  fail(res, 404, 'Not found');
}

function suggestedCampaign() {
  const stamp = new Date().toISOString().slice(0, 7);
  return `campaign-${stamp}`;
}

function handleRequest(req, res) {
  route(req, res).catch((err) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const code = err.status || (/not allowed|not found|required|invalid|no valid|no data rows|expected|too long/i.test(err.message) ? 400 : 500);
    if (code >= 500) console.error('[gui] request failed:', err.message);
    fail(res, code, err.message);
  });
}

function createServer() {
  const tls = tlsOptions();
  const created = tls
    ? https.createServer(tls, handleRequest)
    : http.createServer(handleRequest);

  created.requestTimeout = 30000;
  created.headersTimeout = 15000;
  created.keepAliveTimeout = 5000;
  created.on('error', onListenError);
  return created;
}

let server = null;
let started = null;

export function startServer({ port = PORT, host = HOST } = {}) {
  if (started) return Promise.resolve(started);
  try {
    assertBindingIsSafe(host);
    server = createServer();
  } catch (err) {
    return Promise.reject(err);
  }
  started = new Promise((resolveListen) => {
    server.listen(port, host, () => {
      server.off('error', onListenError);
      startScheduler();
      resolveListen(server.address());
    });
  });
  return started;
}

function onListenError(err) {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use.`);
    console.error(`  Stop the other process, or run: mailroom --port 4300\n`);
  } else {
    console.error(`\n  Server error: ${err.message}\n`);
  }
  process.exit(1);
}

function banner() {
  const cfg = resolveSmtpConfig();
  console.log(`\n  Mailroom ${APP_VERSION}`);
  console.log(`  ─────────────`);
  console.log(`  url       ${TLS_ON ? 'https' : 'http'}://${HOST}:${PORT}`);
  console.log(`  smtp      ${cfg.host}:${cfg.port} ${cfg.configured ? '(configured)' : '(set it up in the browser)'}`);
  console.log(`  config    ${rel(configFile.path)}`);
  console.log(`  log       ${rel(LOG_PATH)}`);
  if (!LOOPBACK) {
    if (!TLS_ON) console.log('  transport plain HTTP (MAILROOM_ALLOW_INSECURE=1)');
    console.log(AUTH_ON
      ? '  access    password required'
      : '  access    NO PASSWORD — anyone who can reach this port can send mail');
  }
  console.log('\n  Ctrl+C to stop.\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer()
    .then(banner)
    .catch((err) => {
      console.error(`\n  ${err.message}\n`);
      process.exit(1);
    });
}

let shuttingDown = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;

    scheduler.stop();

    for (const job of jobs.values()) job.cancelled = true;

    const deadline = Date.now() + 8000;
    while (runningJob() && Date.now() < deadline) {
      await new Promise((resolveDone) => setTimeout(resolveDone, 100));
    }
    const remaining = Math.max(0, deadline - Date.now());
    await Promise.race([
      scheduler.drain(),
      new Promise((resolveDone) => setTimeout(resolveDone, remaining)),
    ]);

    server?.close(() => process.exit(0));
    if (!server) process.exit(0);
    setTimeout(() => process.exit(0), 500).unref();
  });
}

process.on('unhandledRejection', (err) => {
  console.error('[gui] unhandled rejection:', err?.message || err);
});
