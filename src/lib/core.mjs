// Shared engine behind the CLI (src/send.mjs) and the local GUI (src/gui.mjs).
//
// Parsing, rendering, inline images, SMTP transport, the resumable send log
// and the send loop live here exactly once, so the two front-ends cannot
// drift apart. Anything fatal is thrown as an Error; the callers decide
// whether that means a non-zero exit or an HTTP 400.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, statSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import nodemailer from 'nodemailer';
import { resolveSmtpConfig } from './mailer.mjs';

// ── CSV ──────────────────────────────────────────────────────────────
/** Minimal CSV parser: quoted fields, embedded commas, CRLF, BOM. */
export function parseCsv(raw) {
  const text = String(raw).replace(/^\uFEFF/, '');
  const delimiter = text.includes('\t') && !text.includes(',')
    ? '\t'
    : (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length
      ? ';'
      : ',';

  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === delimiter) { row.push(field); field = ''; continue; }
    if (ch === '\n') {
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      continue;
    }
    if (ch !== '\r') field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);

  if (rows.length < 2) throw new Error('CSV has no data rows');

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((cells) => {
    const rec = {};
    headers.forEach((h, i) => { rec[h] = (cells[i] ?? '').trim(); });
    return rec;
  });
}

const EMAIL_KEYS = ['email', 'e-mail', 'email address', 'email_address', 'mail', 'email id'];
const NAME_KEYS = ['name', 'repname', 'representative', 'contact', 'contact name', 'full name'];
const COMPANY_KEYS = ['company', 'organisation', 'organization', 'firm'];

function pick(rec, keys) {
  for (const k of keys) if (rec[k]) return rec[k];
  return '';
}

export const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates, de-duplicates and limits a list of `{_email,_name,_company}` records. */
function finishRecords(records, limit) {
  const seen = new Set();
  const recipients = [];
  let invalid = 0;
  let duplicates = 0;

  for (const rec of records) {
    if (!emailRe.test(rec._email)) { invalid++; continue; }
    const key = rec._email.toLowerCase();
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    recipients.push(rec);
  }

  const usable = Number.isFinite(limit) ? recipients.slice(0, Math.max(1, limit)) : recipients;
  return {
    recipients: usable,
    total: records.length,
    invalid,
    duplicates,
    truncated: recipients.length - usable.length,
  };
}

/**
 * Rows → valid, de-duplicated recipients with the `_email` / `_name` /
 * `_company` aliases the template uses.
 */
export function parseRecipients(raw, { limit = Infinity } = {}) {
  const rows = parseCsv(raw);
  const records = rows.map((row) => ({
    ...row,
    _email: pick(row, EMAIL_KEYS),
    _name: pick(row, NAME_KEYS),
    _company: pick(row, COMPANY_KEYS),
  }));
  return finishRecords(records, limit);
}

/**
 * Hand-typed recipients, one per line. Accepts:
 *   priya@example.com
 *   priya@example.com, Priya Shah, Sunrise Chemicals
 *   Priya Shah <priya@example.com>
 *   priya@example.com\tPriya Shah\tSunrise Chemicals
 * `#` starts a comment line.
 */
export function parseRecipientsText(text, { limit = Infinity } = {}) {
  const records = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let email = '';
    let name = '';
    let company = '';

    const angled = line.match(/^(.*?)<([^>]+)>\s*$/);
    if (angled) {
      name = angled[1].replace(/^["']|["']$/g, '').trim();
      email = angled[2].trim();
    } else {
      const parts = line.split(/\s*[,;\t]\s*/).filter((part) => part !== '');
      email = parts[0] || '';
      name = parts[1] || '';
      company = parts[2] || '';
    }

    records.push({ _email: email, _name: name, _company: company });
  }
  return finishRecords(records, limit);
}

export function recipientsFromFile(csvPath, options = {}) {
  return parseRecipients(readFileSync(csvPath, 'utf8'), options);
}

/** Writes recipients back out as a CSV the sender (and Excel) can read. */
export function recipientsToCsv(recipients) {
  const cell = (value) => {
    const text = String(value ?? '');
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = ['email,name,company'];
  for (const rec of recipients) {
    lines.push([rec._email, rec._name, rec._company].map(cell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

// ── Rendering ────────────────────────────────────────────────────────
export const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** `{{column}}` or `{{column | fallback}}` substitution helpers. */
const MERGE_RE = /\{\{\s*([\w.-]+)(?:\s*\|\s*([^}]*?))?\s*\}\}/g;

function resolveMergeValue(rec, key, fallback) {
  const k = key.toLowerCase();
  let raw;
  if (k === 'name') raw = rec._name;
  else if (k === 'company') raw = rec._company;
  else if (k === 'email') raw = rec._email;
  else if (k === 'unsubscribe_url') raw = rec._unsubscribe_url ?? rec.unsubscribe_url;
  else raw = rec[k];
  const text = raw === undefined || raw === null ? '' : String(raw);
  if (text.trim() === '' && fallback !== undefined) return fallback.trim();
  return text;
}

/** `{{column}}` substitution for HTML bodies, escaped so a name cannot inject markup. */
export const render = (tpl, rec) => String(tpl).replace(MERGE_RE, (_, key, fallback) =>
  escapeHtml(resolveMergeValue(rec, key, fallback)));

/**
 * `{{column}}` substitution for the subject line.
 *
 * A subject is a plain-text header, not HTML: escaping it would deliver
 * `Shah &amp; Sons` and `O&#39;Brien` to every recipient. Newlines are
 * flattened because a line break in a header is an injection primitive.
 */
export const renderSubject = (tpl, rec) => String(tpl)
  .replace(MERGE_RE, (_, key, fallback) => resolveMergeValue(rec, key, fallback))
  .replace(/[\r\n]+/g, ' ')
  .trim();

/** Every `{{column}}` the template actually uses, in first-seen order. */
export function templateVariables(tpl) {
  return [...new Set([...String(tpl).matchAll(MERGE_RE)].map((m) => m[1]))];
}

const ENTITY_MAP = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  mdash: '—',
  ndash: '–',
  rarr: '→',
  middot: '·',
  bull: '•',
  copy: '©',
};

function decodeEntities(text) {
  return text.replace(/&([a-z0-9#]+);/gi, (match, name) => {
    const low = name.toLowerCase();
    if (ENTITY_MAP[low] !== undefined) return ENTITY_MAP[low];
    if (low.startsWith('#x')) {
      const code = Number.parseInt(low.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match;
    }
    if (low.startsWith('#')) {
      const code = Number.parseInt(low.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

/** Generates a readable plain-text alternative from an HTML email body. */
export function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(head|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<([a-z0-9]+)\b[^>]*style\s*=\s*["'][^"']*display\s*:\s*none[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
    const cleanLabel = decodeEntities(label.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const url = href.trim();
    if (!/^https?:\/\//i.test(url)) return cleanLabel;
    if (!cleanLabel || cleanLabel === url) return url;
    return `${cleanLabel} (${url})`;
  });
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<\/(?:td|th)>/gi, ' ');
  s = s.replace(/<br\s*\/?>|<\/(?:p|div|tr|h[1-6]|li|section|table)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return s
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Selects the next unsent, unsuppressed batch up to `limit`, so daily caps
 * advance across resumes instead of re-checking already-sent rows at the top.
 */
export function selectCampaignBatch(
  recipients,
  { alreadySent = new Set(), suppressed = new Set(), limit = Infinity } = {},
) {
  let alreadySentCount = 0;
  let suppressedCount = 0;
  const unsent = [];

  for (const rec of recipients) {
    const key = String(rec._email || '').toLowerCase();
    if (alreadySent.has(key)) {
      alreadySentCount++;
    } else if (suppressed.has(key)) {
      suppressedCount++;
    } else {
      unsent.push(rec);
    }
  }

  const maxSend = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity;
  const batch = Number.isFinite(maxSend) ? unsent.slice(0, maxSend) : unsent;
  const truncated = Math.max(0, unsent.length - batch.length);

  return {
    batch,
    unsentTotal: unsent.length,
    alreadySentCount,
    suppressedCount,
    truncated,
  };
}

const GMAIL_CLIP_BYTES = 102 * 1024;
const PLACEHOLDER_HREF_RE = /^(?:#|#preview-only-unsubscribe|\/unsubscribe_from_list)$/i;

/** True when template or subject references {{unsubscribe_url}} without a fallback. */
export function templateNeedsUnsubscribeUrl(templateHtml, subjectTemplate = '') {
  const combined = `${subjectTemplate}\n${templateHtml}`;
  for (const m of combined.matchAll(MERGE_RE)) {
    if (m[1].toLowerCase() === 'unsubscribe_url' && m[2] === undefined) return true;
  }
  return false;
}

/** Preflight diagnostics for template assets, links, size and recipient merge coverage. */
export function inspectTemplate({
  templateHtml,
  subjectTemplate = '',
  assetsDir = null,
  recipients = [],
  hasUnsubscribeLink = false,
}) {
  const combined = `${subjectTemplate}\n${templateHtml}`;
  const variables = templateVariables(combined);

  const withoutFallback = new Set();
  for (const m of combined.matchAll(MERGE_RE)) {
    if (m[2] === undefined) withoutFallback.add(m[1]);
  }

  const blankVariables = [];
  if (recipients.length) {
    for (const name of variables) {
      if (!withoutFallback.has(name)) continue;
      const low = name.toLowerCase();
      if (low === 'email' || low === 'unsubscribe_url') continue;
      let missingCount = 0;
      for (const rec of recipients) {
        if (resolveMergeValue(rec, name).trim() === '') missingCount++;
      }
      if (missingCount > 0) blankVariables.push({ name, missingCount });
    }
  }

  const files = assetFiles(assetsDir);
  const cids = [...new Set([...String(templateHtml).matchAll(/cid:([^"'\s>)]+)/g)].map((m) => m[1]))];
  const missingAssets = [];
  let assetsBytes = 0;
  for (const cid of cids) {
    const file = files.find((name) => name.replace(/\.[^.]+$/, '') === cid);
    if (!file) {
      missingAssets.push(cid);
    } else if (assetsDir) {
      try { assetsBytes += statSync(join(assetsDir, file)).size; } catch { /* ignore */ }
    }
  }

  const placeholderLinks = [];
  const seenLinks = new Set();
  for (const m of String(templateHtml).matchAll(/<a\b[^>]*href\s*=\s*["']([^"']*)["']/gi)) {
    const href = m[1].trim();
    if (PLACEHOLDER_HREF_RE.test(href) && !seenLinks.has(href)) {
      seenLinks.add(href);
      placeholderLinks.push(href);
    }
  }

  const htmlBytes = Buffer.byteLength(String(templateHtml || ''), 'utf8');
  return {
    variables,
    missingAssets,
    htmlBytes,
    assetsBytes,
    gmailClipRisk: htmlBytes > GMAIL_CLIP_BYTES,
    placeholderLinks,
    blankVariables,
    missingUnsubscribeConfig: templateNeedsUnsubscribeUrl(templateHtml, subjectTemplate) && !hasUnsubscribeLink,
  };
}

// ── Inline images ────────────────────────────────────────────────────
// Gmail blocks data: URIs, so the template's `cid:NAME` references are
// attached inline from <template>-assets/NAME.*.
// Keyed by directory and invalidated on mtime, so renaming or adding an image
// while the server is running takes effect on the next send instead of
// silently attaching nothing.
const assetCache = new Map();

export function assetFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  let stamp;
  try {
    stamp = statSync(dir).mtimeMs;
  } catch {
    return [];
  }
  const hit = assetCache.get(dir);
  if (hit && hit.stamp === stamp) return hit.files;
  const files = readdirSync(dir).filter((f) => !f.startsWith('.')).sort();
  assetCache.set(dir, { stamp, files });
  return files;
}

export function attachmentsFor(html, dir) {
  const files = assetFiles(dir);
  if (!files.length) return [];
  const cids = [...new Set([...String(html).matchAll(/cid:([^"'\s>)]+)/g)].map((m) => m[1]))];
  return cids
    .map((cid) => {
      const file = files.find((name) => name.replace(/\.[^.]+$/, '') === cid);
      return file ? { filename: file, path: `${dir}/${file}`, cid } : null;
    })
    .filter(Boolean);
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

/** Preview-only: swap `cid:` refs for data URIs so a browser iframe can show them. */
export function inlineForPreview(html, dir) {
  const files = assetFiles(dir);
  if (!files.length) return String(html);
  return String(html).replace(/cid:([^"'\s>)]+)/g, (match, cid) => {
    const file = files.find((name) => name.replace(/\.[^.]+$/, '') === cid);
    if (!file) return match;
    const mime = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
    const data = readFileSync(`${dir}/${file}`).toString('base64');
    return `data:${mime};base64,${data}`;
  });
}

// ── Send log (resumability) & suppressions ───────────────────────────
const logCache = new Map();

export function readLog(logPath) {
  if (!existsSync(logPath)) return [];
  let st;
  try {
    st = statSync(logPath);
  } catch {
    return [];
  }
  const hit = logCache.get(logPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entries;

  const entries = [];
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* ignore malformed line */ }
  }
  logCache.set(logPath, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

/**
 * Addresses already sent for this campaign. A campaign is the unit of
 * resumability; without one, any prior send to the address counts.
 */
export function sentAddresses(entries, campaignId = '') {
  const id = String(campaignId || '').trim();
  const set = new Set();
  for (const entry of entries) {
    if (entry.status !== 'sent') continue;
    if (id && entry.campaign !== id) continue;
    set.add(String(entry.email).toLowerCase());
  }
  return set;
}

export function campaignSummaries(entries) {
  const byId = new Map();
  for (const entry of entries) {
    const id = entry.campaign || '(untagged)';
    if (!byId.has(id)) byId.set(id, { id, sent: 0, skipped: 0, failed: 0, bounced: 0, last: null, lastError: null });
    const c = byId.get(id);
    if (entry.status === 'sent') c.sent++;
    else if (entry.status === 'skipped') c.skipped++;
    else if (entry.status === 'failed') {
      c.failed++;
      if (entry.bounce === 'hard') c.bounced++;
      if (entry.error) c.lastError = entry.error;
    }
    if (!c.last || String(entry.at) > String(c.last)) c.last = entry.at;
  }
  return [...byId.values()].sort((a, b) => String(b.last).localeCompare(String(a.last)));
}

/**
 * Computes deduplicated sent, latest-failed, and remaining-unsent recipient lists
 * for a campaign so retries that later succeed do not linger as failed and
 * suppressed addresses stay excluded from unsent follow-up lists.
 */
export function campaignDeliveryLists(entries, allRecipients = [], campaignId = '', suppressed = new Set()) {
  const target = String(campaignId || '').trim();
  const metaByEmail = new Map();
  for (const rec of allRecipients) {
    const key = String(rec._email || '').toLowerCase();
    if (key && !metaByEmail.has(key)) metaByEmail.set(key, rec);
  }

  const latest = new Map();
  for (const entry of entries) {
    if (entry.status !== 'sent' && entry.status !== 'failed') continue;
    const entryCampaign = entry.campaign || '(untagged)';
    if (target) {
      if (target === '(untagged)') {
        if (entry.campaign) continue;
      } else if (entryCampaign !== target) {
        continue;
      }
    }
    const key = String(entry.email || '').toLowerCase();
    if (!key) continue;
    const prev = latest.get(key);
    if (!prev || String(entry.at || '') >= String(prev.at || '')) {
      latest.set(key, entry);
    }
  }

  const sent = [];
  const failed = [];
  const sentSet = new Set();

  for (const [key, entry] of latest) {
    const meta = metaByEmail.get(key);
    const row = {
      email: meta?._email || entry.email,
      name: meta?._name || '',
      company: meta?._company || '',
      error: entry.error || '',
      bounce: entry.bounce || '',
      at: entry.at || '',
    };
    if (entry.status === 'sent') {
      sentSet.add(key);
      sent.push(row);
    } else {
      failed.push(row);
    }
  }

  const unsent = allRecipients.filter((rec) => {
    const key = String(rec._email || '').toLowerCase();
    return !sentSet.has(key) && !suppressed.has(key);
  });
  return { sent, failed, unsent };
}

/** Formats arbitrary rows and column specs as RFC-4180 CSV with formula neutralization. */
export function formatReportCsv(rows, columns) {
  const cell = (value) => {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const header = columns.map((c) => cell(c.label)).join(',');
  const lines = rows.map((row) => columns.map((c) => cell(row[c.key])).join(','));
  return `${[header, ...lines].join('\n')}\n`;
}

export const appendLog = (logPath, entry) => {
  logCache.delete(logPath);
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const staging = `${filePath}.tmp`;
  try {
    writeFileSync(staging, content, 'utf8');
    renameSync(staging, filePath);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}

const suppressionsCache = new Map();

export function readSuppressions(supPath) {
  if (!supPath || !existsSync(supPath)) return [];
  let st;
  try {
    st = statSync(supPath);
  } catch {
    return [];
  }
  const hit = suppressionsCache.get(supPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entries;

  const byEmail = new Map();
  for (const line of readFileSync(supPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      const email = String(entry.email || '').trim();
      if (!emailRe.test(email)) continue;
      byEmail.set(email.toLowerCase(), {
        email,
        reason: String(entry.reason || 'manual'),
        note: String(entry.note || ''),
        at: entry.at || new Date(0).toISOString(),
      });
    } catch { /* ignore malformed line */ }
  }
  const entries = [...byEmail.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  suppressionsCache.set(supPath, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

export function suppressedAddresses(entries) {
  return new Set((entries || []).map((e) => String(e.email || '').toLowerCase()).filter(Boolean));
}

export function saveSuppressions(supPath, entries) {
  suppressionsCache.delete(supPath);
  const lines = entries.map((e) => JSON.stringify(e)).join('\n');
  writeAtomic(supPath, lines ? `${lines}\n` : '');
}

export function addSuppressions(supPath, input, { reason = 'manual', note = '' } = {}) {
  const existing = readSuppressions(supPath);
  const byEmail = new Map(existing.map((e) => [e.email.toLowerCase(), e]));

  const candidates = Array.isArray(input)
    ? input.map((v) => String(v || '').trim()).filter(Boolean)
    : String(input || '').split(/[\r\n,;]+/).map((v) => v.trim()).filter(Boolean);

  let added = 0;
  let updated = 0;
  let invalid = 0;
  const now = new Date().toISOString();

  for (const raw of candidates) {
    if (raw.startsWith('#')) continue;
    const angled = raw.match(/<([^>]+)>\s*$/);
    const email = (angled ? angled[1] : raw).trim();
    if (!emailRe.test(email)) {
      invalid++;
      continue;
    }
    const key = email.toLowerCase();
    if (byEmail.has(key)) updated++;
    else added++;
    byEmail.set(key, { email, reason: String(reason || 'manual'), note: String(note || ''), at: now });
  }

  const entries = [...byEmail.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  saveSuppressions(supPath, entries);
  return { added, updated, invalid, total: entries.length, entries };
}

export function removeSuppression(supPath, email) {
  const target = String(email || '').trim().toLowerCase();
  const existing = readSuppressions(supPath);
  const next = existing.filter((e) => e.email.toLowerCase() !== target);
  if (next.length === existing.length) return { removed: false, total: existing.length };
  saveSuppressions(supPath, next);
  return { removed: true, total: next.length };
}

// ── SMTP ─────────────────────────────────────────────────────────────
export function createMailer(cfg = resolveSmtpConfig()) {
  let transport = null;

  function getTransport() {
    if (transport) return transport;
    transport = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: cfg.requireTLS,
      ...(cfg.user && cfg.pass ? { auth: { user: cfg.user, pass: cfg.pass } } : {}),
      tls: {
        minVersion: 'TLSv1.2',
        ...(process.env.SMTP_ALLOW_SELF_SIGNED === 'true' ? { rejectUnauthorized: false } : {}),
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
      pool: true,
      maxConnections: 3,
    });
    return transport;
  }

  function close() {
    try { transport?.close?.(); } catch { /* already gone */ }
    transport = null;
  }

  async function verify() {
    try {
      await getTransport().verify();
      return { ok: true };
    } catch (err) {
      close();
      return { ok: false, error: err.message };
    }
  }

  async function send({ to, subject, html, text, assetsDir, replyTo, unsubscribeMailto, unsubscribeUrl, headers }) {
    const attachments = attachmentsFor(html, assetsDir);
    const mailHeaders = { ...(headers || {}) };
    const unsubLinks = [];
    if (unsubscribeUrl) unsubLinks.push(`<${unsubscribeUrl}>`);
    if (unsubscribeMailto) unsubLinks.push(`<mailto:${unsubscribeMailto}?subject=Unsubscribe>`);
    if (unsubLinks.length) {
      mailHeaders['List-Unsubscribe'] = unsubLinks.join(', ');
      if (unsubscribeUrl) mailHeaders['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }

    const effectiveReplyTo = replyTo || cfg.replyTo || undefined;

    try {
      const info = await getTransport().sendMail({
        from: cfg.from,
        ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
        to,
        subject,
        html,
        text: text ?? htmlToText(html),
        attachments,
        ...(Object.keys(mailHeaders).length ? { headers: mailHeaders } : {}),
      });
      return { success: true, messageId: info.messageId, inline: attachments.length };
    } catch (err) {
      // Fresh socket on the next attempt — pooled connections can go stale.
      close();
      return {
        success: false,
        error: err.message,
        code: err.code || '',
        command: err.command || '',
        responseCode: Number.isInteger(err.responseCode)
          ? err.responseCode
          : (Number.isInteger(err.rejectedErrors?.[0]?.responseCode) ? err.rejectedErrors[0].responseCode : null),
        response: err.response || err.rejectedErrors?.[0]?.response || '',
      };
    }
  }

  return { cfg, getTransport, verify, send, close };
}

function errorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return [err.response, err.message, err.error].filter(Boolean).join(' ');
}

// ── Error classification ─────────────────────────────────────────────
export const isTransient = (err) =>
  /timeout|timed out|ECONN|ETIMEDOUT|EAI_AGAIN|ESOCKET|EPIPE|socket hang up|connection closed|connection lost|421|450|451|452|try again|rate/i.test(errorText(err));

export const isFatal = (err) => {
  if (typeof err === 'object' && err) {
    if (String(err.code || '').toUpperCase() === 'EAUTH') return true;
    if (Number(err.responseCode) === 535) return true;
  }
  return /\b535\b|5\.7\.8|relay(?:ing)?\s*(?:access\s*)?(?:denied|not permitted|disallowed|rejected)|daily user sending limit|5\.4\.5|quota|account.*disabled|authentication/i.test(errorText(err));
};

const CONNECTION_OR_AUTH_RE = /authentication|not authenticated|bad credentials|invalid credentials|EAUTH|5\.7\.8|relay(?:ing)?\s*(?:access\s*)?(?:denied|not permitted|disallowed|rejected)|sender.*(?:rejected|blocked|denied)|from address|daily user sending limit|quota exceeded|rate limit|too many|5\.4\.5|5\.7\./i;
const RECIPIENT_HARD_CODE_RE = /\b5\.(?:1\.\d+|2\.[12])\b/;
const HARD_RECIPIENT_TEXT_RE = /user unknown|no such user|unknown user|mailbox unavailable|mailbox not found|mailbox disabled|invalid recipient|recipient.*(?:rejected|unknown|not found|does not exist)|address rejected|account.*(?:does not exist|unavailable|disabled|inactive)/i;

/**
 * Classifies a send failure as `'hard'` (permanent recipient 5xx bounce) or
 * `'soft'` (4xx, network/timeout, auth, sender, or connection-wide rejection).
 */
export function classifyFailure(err) {
  if (!err) return 'soft';
  const text = errorText(err);
  const codeProp = typeof err === 'object' ? Number(err.responseCode) : NaN;
  const parsedCode = Number.isInteger(codeProp) && codeProp >= 100
    ? codeProp
    : (() => {
        const m = text.match(/(?:^|\s)([245]\d{2})(?:[\s-]|$)/);
        return m ? Number(m[1]) : null;
      })();
  const command = typeof err === 'object' ? String(err.command || '').toUpperCase() : '';
  const errCode = typeof err === 'object' ? String(err.code || '').toUpperCase() : '';

  if (errCode === 'EAUTH' || command.startsWith('AUTH') || command.startsWith('MAIL') || command === 'EHLO' || command === 'HELO' || command === 'STARTTLS') {
    return 'soft';
  }
  if (!parsedCode || parsedCode < 500 || parsedCode >= 600) {
    return 'soft';
  }
  if ((parsedCode >= 500 && parsedCode <= 505) || (parsedCode >= 530 && parsedCode <= 539) || parsedCode === 555) {
    return 'soft';
  }
  if (CONNECTION_OR_AUTH_RE.test(text)) {
    return 'soft';
  }
  if (parsedCode === 550 || parsedCode === 551 || parsedCode === 553) {
    return 'hard';
  }
  if (RECIPIENT_HARD_CODE_RE.test(text) || HARD_RECIPIENT_TEXT_RE.test(text)) {
    return 'hard';
  }
  return 'soft';
}

export function autoSuppressBouncesEnabled(env = process.env) {
  const raw = String(env.MAILROOM_AUTO_SUPPRESS_BOUNCES ?? '').trim();
  if (!raw) return true;
  return !/^(0|false|no|off)$/i.test(raw);
}

// ── Send loop ────────────────────────────────────────────────────────
/**
 * Sends the campaign sequentially, logging every outcome. Shared by the CLI
 * and the GUI so resume, retry and kill-switch rules are identical.
 *
 * onEvent receives:
 *   { type: 'progress', index, total, status: 'sent'|'skip'|'failed', email, error? }
 *   { type: 'fatal', email, error }
 *   { type: 'done', summary }
 */
export function signUnsubscribeToken({ email, campaign = '' }, secret) {
  const payload = Buffer.from(JSON.stringify({
    e: String(email || '').trim().toLowerCase(),
    c: String(campaign || ''),
  }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', String(secret)).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyUnsubscribeToken(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1] || !secret) return null;
  const [payload, sig] = parts;
  const expected = createHmac('sha256', String(secret)).update(payload).digest('base64url');
  const actualBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const email = String(data?.e || '').trim().toLowerCase();
    if (!emailRe.test(email)) return null;
    return { email, campaign: String(data?.c || '') };
  } catch {
    return null;
  }
}

export function resolveUnsubscribeUrl({ email, campaign = '', publicUrl = '', secret = '', mailto = '' }) {
  const base = String(publicUrl || '').trim().replace(/\/+$/, '');
  if (base && secret) {
    return `${base}/unsubscribe?token=${encodeURIComponent(signUnsubscribeToken({ email, campaign }, secret))}`;
  }
  if (mailto) {
    return `mailto:${String(mailto).trim()}?subject=Unsubscribe`;
  }
  return '';
}

export function loadOrCreateUnsubSecret(explicit, secretPath) {
  if (explicit) return explicit;
  if (secretPath && existsSync(secretPath)) {
    const saved = readFileSync(secretPath, 'utf8').trim();
    if (saved) return saved;
  }
  const generated = randomBytes(32).toString('hex');
  if (secretPath) {
    mkdirSync(dirname(secretPath), { recursive: true });
    writeFileSync(secretPath, `${generated}\n`, { mode: 0o600 });
  }
  return generated;
}

/**
 * Appends a job event with a strictly monotonic `seq` while keeping the replay
 * buffer bounded, so campaigns exceeding `maxBuffer` events keep streaming.
 */
export function recordJobEvent(job, event, maxBuffer = 20000) {
  const seq = (job.nextSeq = (job.nextSeq || 0) + 1);
  const record = { ...event, seq };
  if (job.events.length >= maxBuffer) {
    if (job.events.length > 1 && job.events[0]?.type === 'start') job.events.splice(1, 1);
    else job.events.shift();
  }
  job.events.push(record);
  return record;
}

export async function runCampaign({
  recipients,
  templateHtml,
  subjectTemplate,
  assetsDir,
  campaignId = '',
  alreadySent = new Set(),
  suppressed = new Set(),
  suppressionsPath = '',
  autoSuppressBounces = autoSuppressBouncesEnabled(),
  logSkips = true,
  delayMs = 4000,
  jitterRatio = 0,
  replyTo = '',
  unsubscribeMailto = '',
  unsubscribeUrl = '',
  publicUrl = '',
  unsubscribeSecret = '',
  mailer,
  logPath,
  onEvent = () => {},
  shouldStop = () => false,
  retryDelay = 5000,
}) {
  const hasUnsubConfig = Boolean((publicUrl && unsubscribeSecret) || unsubscribeMailto || unsubscribeUrl);
  if (templateNeedsUnsubscribeUrl(templateHtml, subjectTemplate) && !hasUnsubConfig) {
    throw new Error('Template uses {{unsubscribe_url}}, but neither MAILROOM_PUBLIC_URL nor MAILROOM_UNSUBSCRIBE_MAILTO is configured');
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Waiting in small slices keeps "stop" responsive during the gap between
  // messages and during retry backoff, however long they are.
  const pause = async (ms) => {
    let left = ms;
    while (left > 0) {
      if (shouldStop()) return;
      const slice = Math.min(250, left);
      await sleep(slice);
      left -= slice;
    }
  };

  const nextGap = () => {
    if (!delayMs) return 0;
    if (!jitterRatio || delayMs < 1000) return delayMs;
    const spread = Math.round(delayMs * jitterRatio);
    const offset = Math.round((Math.random() * 2 - 1) * spread);
    return Math.max(250, delayMs + offset);
  };

  const total = recipients.length;

  let sent = 0, failed = 0, hardBounced = 0, skipped = 0, stopped = false;
  // A broken link (network down, provider blocking the IP) fails every
  // recipient. Retrying each of them three times over a long list hammers the
  // server and delays the real fix, so stop the run after a run of these.
  let transportFailures = 0;
  const MAX_TRANSPORT_FAILURES = 10;
  const failures = [];

  for (let i = 0; i < total && !stopped; i++) {
    if (shouldStop()) { stopped = true; break; }

    const rec = recipients[i];
    const addr = rec._email;
    const key = addr.toLowerCase();

    const liveSuppressed = suppressionsPath
      ? suppressedAddresses(readSuppressions(suppressionsPath))
      : null;
    const isSuppressed = suppressed.has(key) || Boolean(liveSuppressed?.has(key));

    if (alreadySent.has(key) || isSuppressed) {
      const reason = isSuppressed ? 'suppressed' : 'already sent';
      skipped++;
      if (logPath && logSkips) {
        appendLog(logPath, { email: addr, status: 'skipped', reason, at: new Date().toISOString(), campaign: campaignId || null });
      }
      onEvent({ type: 'progress', index: i + 1, total, status: 'skip', email: addr, reason });
      continue;
    }

    const recipientPublicUnsubUrl = publicUrl && unsubscribeSecret
      ? resolveUnsubscribeUrl({ email: addr, campaign: campaignId, publicUrl, secret: unsubscribeSecret })
      : unsubscribeUrl;
    const mergedUnsubUrl = recipientPublicUnsubUrl
      || (unsubscribeMailto ? `mailto:${unsubscribeMailto}?subject=Unsubscribe` : '');
    const renderRec = mergedUnsubUrl ? { ...rec, _unsubscribe_url: mergedUnsubUrl } : rec;

    const subject = renderSubject(subjectTemplate, renderRec);
    const html = render(templateHtml, renderRec);

    let result;
    let failureKind = 'soft';
    for (let attempt = 1; attempt <= 3; attempt++) {
      result = await mailer.send({
        to: addr,
        subject,
        html,
        assetsDir,
        replyTo,
        unsubscribeMailto,
        unsubscribeUrl: recipientPublicUnsubUrl,
      });
      if (result.success) break;
      if (isFatal(result)) {
        if (logPath) appendLog(logPath, { email: addr, status: 'failed', error: result.error, at: new Date().toISOString(), campaign: campaignId || null });
        failed++;
        stopped = true;
        onEvent({ type: 'fatal', email: addr, error: result.error });
        break;
      }
      failureKind = classifyFailure(result);
      if (failureKind === 'hard') break;
      if (!isTransient(result) || attempt === 3) break;
      await pause(attempt * retryDelay);
      if (shouldStop()) break;
    }

    if (!result || stopped) continue;

    if (result.success) {
      transportFailures = 0;
      sent++;
      if (logPath) appendLog(logPath, { email: addr, status: 'sent', at: new Date().toISOString(), campaign: campaignId || null });
      onEvent({ type: 'progress', index: i + 1, total, status: 'sent', email: addr });
    } else if (failureKind === 'hard') {
      transportFailures = 0;
      failed++;
      hardBounced++;
      failures.push({ email: addr, error: result.error, bounce: 'hard' });
      const suppressedNow = Boolean(suppressionsPath && autoSuppressBounces);
      if (suppressedNow) {
        addSuppressions(suppressionsPath, [addr], {
          reason: 'hard-bounce',
          note: String(result.response || result.error || '').trim(),
        });
      }
      if (logPath) {
        appendLog(logPath, {
          email: addr,
          status: 'failed',
          bounce: 'hard',
          error: result.error,
          at: new Date().toISOString(),
          campaign: campaignId || null,
        });
      }
      onEvent({
        type: 'progress',
        index: i + 1,
        total,
        status: 'failed',
        bounce: 'hard',
        suppressed: suppressedNow,
        email: addr,
        error: result.error,
      });
    } else {
      failed++;
      failures.push({ email: addr, error: result.error });
      if (logPath) appendLog(logPath, { email: addr, status: 'failed', error: result.error, at: new Date().toISOString(), campaign: campaignId || null });
      onEvent({ type: 'progress', index: i + 1, total, status: 'failed', email: addr, error: result.error });

      if (isTransient(result)) {
        transportFailures++;
        if (transportFailures >= MAX_TRANSPORT_FAILURES) {
          stopped = true;
          onEvent({
            type: 'fatal',
            email: addr,
            error: `The mail server failed ${transportFailures} times in a row — stopped the run instead of retrying the rest: ${result.error}`,
          });
          break;
        }
      } else {
        transportFailures = 0;
      }
    }

    if (i < total - 1 && delayMs) await pause(nextGap());
  }

  const summary = { sent, failed, hardBounced, skipped, failures, stopped, total, logPath: logPath || null };
  onEvent({ type: 'done', summary });
  return summary;
}

export { resolveSmtpConfig };
