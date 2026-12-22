// Shared engine behind the CLI (src/send.mjs) and the local GUI (src/gui.mjs).
//
// Parsing, rendering, inline images, SMTP transport, the resumable send log
// and the send loop live here exactly once, so the two front-ends cannot
// drift apart. Anything fatal is thrown as an Error; the callers decide
// whether that means a non-zero exit or an HTTP 400.

import { accessSync, constants, readFileSync, writeFileSync, appendFileSync, mkdirSync, chmodSync, existsSync, lstatSync, readdirSync, statSync, realpathSync, renameSync, rmSync, linkSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { workspaceRoot } from './config.mjs';
import nodemailer from 'nodemailer';
import { createSesTransport } from './ses.mjs';
import { resolveSmtpConfig, bulkFields, addressDomain, unsubscribeLink } from './mailer.mjs';
import { badRequest, errMsg, errCode } from './errors.mjs';

/** @typedef {import('./mailer.mjs').SmtpConfig} SmtpConfig */
/** @typedef {Record<string, string> & { _email: string, _name: string, _company: string }} Recipient */
/** @typedef {{ name: string, role: 'email' | 'name' | 'company' | 'field' }} ColumnRole */
/** @typedef {{ recipients: Recipient[], total: number, invalid: number, duplicates: number, truncated: number, columns: string[] }} ParsedRecipients */
/** @typedef {{ code: string, message: string }} LinkWarning */
/** @typedef {{ filename: string, path: string, cid: string }} InlineAttachment */
/** @typedef {{ email: string, status: string, campaign?: string | null, attemptId?: string, reason?: string, messageId?: string | null, error?: string, responseCode?: number, at: string }} SendLogEntry */
/** @typedef {{ email: string, reason: string, added: string }} SuppressionEntry */
/** @typedef {{ id: string, sent: number, skipped: number, failed: number, uncertain: number, last: string | null, lastError: string | null }} CampaignSummary */
/** @typedef {{ perHour: number, perDomainPerHour: number, perDay?: number }} RateLimits */
/** @typedef {{ at: number | string, domain: string }} RateHistoryEntry */
/** @typedef {{ at: number, domain: string }} RateSample */
/** @typedef {{ email: string, error: string }} FailedRecipient */
/** @typedef {{ success: true, messageId: string, inline: number } | { success: false, error: string, code?: string, command?: string, response?: string, responseCode?: number, uncertain: boolean }} SendResult */
/** @typedef {{ error?: string, code?: string, command?: string, response?: string, responseCode?: number }} FailureLike */
/** @typedef {{ cfg: SmtpConfig, getTransport: () => import('nodemailer').Transporter, verify: () => Promise<{ ok: boolean, error?: string }>, send: (opts: { to: string, name?: string, subject: string, html: string, assetsDir: string | null | undefined }) => Promise<SendResult>, close: () => void }} Mailer */
/** @typedef {{ sent: number, failed: number, skipped: number, suppressed: number, failures: FailedRecipient[], uncertain: FailedRecipient[], stopped: boolean, total: number, remaining: number, logPath: string | null }} CampaignRunSummary */
/** @typedef {{ type: 'progress', index: number, total: number, status: 'sent' | 'skip' | 'failed' | 'uncertain', email: string, error?: string, reason?: string } | { type: 'throttle', email: string, waitMs: number, scope: string | null } | { type: 'fatal', email: string, error: string } | { type: 'done', summary: CampaignRunSummary }} CampaignEvent */
/** @typedef {'already-sent' | 'uncertain' | 'suppressed'} RecipientSkipReason */
/**
 * @typedef {{
 *   recipients: Recipient[],
 *   templateHtml: string,
 *   subjectTemplate: string,
 *   assetsDir: string | null | undefined,
 *   campaignId?: string,
 *   alreadySent?: Set<string>,
 *   reviewHolds?: Map<string, RecipientSkipReason>,
 *   suppressionPath?: string,
 *   limits?: RateLimits,
 *   delayMs?: number,
 *   mailer: Mailer,
 *   logPath?: string | null,
 *   onEvent?: (event: CampaignEvent) => void,
 *   shouldStop?: () => boolean,
 *   retryDelay?: number,
 *   mailboxFullDelays?: number[],
 *   throttleDelays?: number[],
 * }} RunCampaignOptions
 */

/**
 * @param {unknown} err
 * @returns {{ error: string, code?: string, command?: string, response?: string, responseCode?: number }}
 */
function smtpErrFields(err) {
  const obj = err && typeof err === 'object' ? /** @type {Record<string, unknown>} */ (err) : {};
  return {
    error: errMsg(err),
    code: typeof obj.code === 'string' ? obj.code : undefined,
    command: typeof obj.command === 'string' ? obj.command : undefined,
    response: typeof obj.response === 'string' ? obj.response : undefined,
    responseCode: typeof obj.responseCode === 'number' ? obj.responseCode : undefined,
  };
}

// ── CSV ──────────────────────────────────────────────────────────────
/**
 * Minimal CSV parser: quoted fields, embedded commas, CRLF, BOM.
 * @param {string} raw
 * @returns {Record<string, string>[]}
 */
export function parseCsv(raw) {
  const text = String(raw).replace(/^\uFEFF/, '');
  const header = text.split('\n')[0];
  const count = (/** @type {string} */ ch) => header.split(ch).length - 1;
  const delimiter = count('\t') > count(',') && count('\t') >= count(';')
    ? '\t'
    : count(';') > count(',')
      ? ';'
      : ',';

  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let quoteLine = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') line++;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; quoteLine = line; continue; }
    if (ch === delimiter) { row.push(field); field = ''; continue; }
    if (ch === '\n') {
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      continue;
    }
    if (ch !== '\r') field += ch;
  }
  // An open quote would otherwise absorb every remaining row into one field.
  if (quoted) throw badRequest(`Unclosed quote starting on line ${quoteLine}`);
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);

  if (rows.length < 2) throw badRequest('CSV has no data rows');

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((cells) => {
    /** @type {Record<string, string>} */
    const rec = {};
    headers.forEach((h, i) => { rec[h] = (cells[i] ?? '').trim(); });
    return rec;
  });
}

const EMAIL_KEYS = ['email', 'e-mail', 'email address', 'email_address', 'mail', 'email id'];
const NAME_KEYS = ['name', 'repname', 'representative', 'contact', 'contact name', 'full name'];
const COMPANY_KEYS = ['company', 'organisation', 'organization', 'firm'];

/**
 * @param {Record<string, string>} rec
 * @param {string[]} keys
 * @returns {string}
 */
function pick(rec, keys) {
  for (const k of keys) if (rec[k]) return rec[k];
  return '';
}

// Characters that make a mailer split or rewrite the address (list separators,
// display-name brackets, quoting and comments) are refused outright.
export const emailRe = /^[^\s@,;:<>()[\]"\\]+@[^\s@,;:<>()[\]"\\]+\.[^\s@,;:<>()[\]"\\]+$/;

/**
 * What each header of a CSV does: the address, the name/company the template aliases, or a plain {{merge field}}.
 * @param {string[]} columns
 * @returns {ColumnRole[]}
 */
export function columnRoles(columns) {
  /** @param {string} name @returns {'email' | 'name' | 'company' | 'field'} */
  const roleOf = (name) => (EMAIL_KEYS.includes(name) ? 'email'
    : NAME_KEYS.includes(name) ? 'name'
      : COMPANY_KEYS.includes(name) ? 'company' : 'field');
  return columns.map((name) => ({ name, role: roleOf(name) }));
}

/**
 * Validates, de-duplicates and limits a list of `{_email,_name,_company}` records.
 * @param {Recipient[]} records
 * @param {number} limit
 * @returns {{ recipients: Recipient[], total: number, invalid: number, duplicates: number, truncated: number }}
 */
function finishRecords(records, limit) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Recipient[]} */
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
 * @param {string} raw
 * @param {{ limit?: number }} [options]
 * @returns {ParsedRecipients}
 */
export function parseRecipients(raw, { limit = Infinity } = {}) {
  const rows = parseCsv(raw);
  /** @type {Recipient[]} */
  const records = rows.map((row) => ({
    ...Object.fromEntries(Object.entries(row).map(([k, v]) => [k, restore(v)])),
    _email: restore(pick(row, EMAIL_KEYS)),
    _name: restore(pick(row, NAME_KEYS)),
    _company: restore(pick(row, COMPANY_KEYS)),
  }));
  return { ...finishRecords(records, limit), columns: Object.keys(rows[0]) };
}

/**
 * Hand-typed recipients, one per line. Accepts:
 *   priya@example.com
 *   priya@example.com, Priya Shah, Sunrise Chemicals
 *   Priya Shah <priya@example.com>
 *   priya@example.com\tPriya Shah\tSunrise Chemicals
 * `#` starts a comment line.
 * @param {string} text
 * @param {{ limit?: number }} [options]
 * @returns {ParsedRecipients}
 */
export function parseRecipientsText(text, { limit = Infinity } = {}) {
  /** @type {Recipient[]} */
  const records = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    // A name part that holds another <address> means several entries share the line.
    const single = line.match(/^(.*?)<([^>]+)>\s*$/);
    const angled = single && !single[1].includes('<') ? single : null;
    const parts = angled
      ? [angled[2].trim(), angled[1].trim().replace(/^(["'])(.*)\1$/, '$2').trim(), '']
      : line.split(/\s*[,;\t]\s*/).filter((part) => part !== '');

    records.push({ _email: parts[0] || '', _name: parts[1] || '', _company: parts[2] || '' });
  }
  return { ...finishRecords(records, limit), columns: ['email', 'name', 'company'] };
}

// Tags live in an optional `tags` (or `tag`) column, so a list without one is
// a list with no tags and nothing about existing files has to change.
export const MAX_TAG_LENGTH = 40;
const TAG_KEYS = ['tags', 'tag'];

/**
 * Splits a tag cell on ; , or |, lower-cases it and drops blanks and repeats.
 * @param {string} text
 * @returns {string[]}
 */
export function normalizeTags(text) {
  return [...new Set(String(text ?? '').split(/[;,|]/).map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
}

/** @param {Record<string, string>} rec @returns {string[]} */
export function recipientTags(rec) {
  return normalizeTags(TAG_KEYS.map((key) => rec[key] || '').join(';'));
}

/**
 * One audience from several lists: a recipient on more than one list is mailed
 * once and keeps the union of their tags. With `tags`, only recipients carrying
 * at least one of them stay. The limit applies last.
 * @param {ParsedRecipients[]} lists
 * @param {{ tags?: string[], limit?: number }} [options]
 * @returns {ParsedRecipients}
 */
export function mergeLists(lists, { tags = [], limit = Infinity } = {}) {
  /** @type {Map<string, Recipient>} */
  const byEmail = new Map();
  /** @type {Set<string>} */
  const columns = new Set();
  let total = 0;
  let invalid = 0;
  let duplicates = 0;
  for (const list of lists) {
    total += list.total;
    invalid += list.invalid;
    duplicates += list.duplicates;
    for (const column of list.columns) columns.add(column);
    for (const rec of list.recipients) {
      const key = rec._email.toLowerCase();
      const first = byEmail.get(key);
      if (!first) { byEmail.set(key, { ...rec }); continue; }
      duplicates++;
      const union = normalizeTags([...recipientTags(first), ...recipientTags(rec)].join(';'));
      if (union.length) first.tags = union.join(';');
    }
  }
  const wanted = new Set(normalizeTags(tags.join(';')));
  const kept = [...byEmail.values()].filter((rec) => !wanted.size || recipientTags(rec).some((tag) => wanted.has(tag)));
  const recipients = Number.isFinite(limit) ? kept.slice(0, Math.max(1, limit)) : kept;
  return { recipients, total, invalid, duplicates, truncated: kept.length - recipients.length, columns: [...columns] };
}

/**
 * @param {string} csvPath
 * @param {{ limit?: number }} [options]
 * @returns {ParsedRecipients}
 */
export function recipientsFromFile(csvPath, options = {}) {
  return parseRecipients(readFileSync(csvPath, 'utf8'), options);
}

// A cell that starts with = + - @ (even after spaces/tabs) is run as a
// formula when opened in a spreadsheet. Saved lists mark such cells with a
// leading apostrophe, which spreadsheets render as plain text, and reading back
// takes that apostrophe off.
const FORMULA_START = /^'*[ \t]*[=+\-@]|^'*[\t\r]/;
/** @param {string} value */
const neutralise = (value) => {
  const text = String(value ?? '');
  return FORMULA_START.test(text) ? `'${text}` : text;
};
/** @param {string} value */
const restore = (value) => (value.startsWith("'") && FORMULA_START.test(value.slice(1)) ? value.slice(1) : value);

/** @param {unknown} value */
const csvCell = (value) => {
  const text = neutralise(String(value ?? ''));
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * Writes recipients back out as an RFC 4180 CSV with explicit columns and formula neutralisation.
 * @param {string[]} columns
 * @param {Recipient[]} recipients
 * @returns {string}
 */
export function csvRowsToCsv(columns, recipients) {
  const cols = columns.length ? columns : ['email', 'name', 'company'];
  const lines = [cols.map(csvCell).join(',')];
  for (const rec of recipients) {
    const row = cols.map((col) => {
      const key = col.toLowerCase();
      if (Object.hasOwn(rec, key)) return rec[key];
      if (EMAIL_KEYS.includes(key)) return rec._email;
      if (NAME_KEYS.includes(key)) return rec._name;
      if (COMPANY_KEYS.includes(key)) return rec._company;
      return '';
    });
    lines.push(row.map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Writes recipients back out as a CSV the sender (and Excel) can read.
 * @param {Recipient[]} recipients
 * @returns {string}
 */
export function recipientsToCsv(recipients) {
  return csvRowsToCsv(['email', 'name', 'company'], recipients);
}

/**
 * Formats arbitrary rows and `{ key, label }` specs as RFC 4180 CSV with formula neutralisation.
 * @param {Record<string, unknown>[]} rows
 * @param {Array<{ key: string, label: string }>} columns
 * @returns {string}
 */
export function formatReportCsv(rows, columns) {
  const header = columns.map((c) => csvCell(c.label)).join(',');
  const body = rows.map((row) => columns.map((c) => csvCell(row[c.key])).join(','));
  return `${[header, ...body].join('\n')}\n`;
}

// ── Rendering ────────────────────────────────────────────────────────
/**
 * @param {string} s
 * @returns {string}
 */
export const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * A recipient's own column; `{{constructor}}` must not reach Object.prototype.
 * @param {Recipient} rec
 * @param {string} key
 * @returns {string}
 */
const field = (rec, key) => (Object.hasOwn(rec, key) ? String(rec[key] ?? '') : '');

/**
 * `{{column}}` substitution for HTML bodies, escaped so a name cannot inject
 * markup. `{{unsubscribe_url}}` is built from the SMTP settings `cfg` (the
 * same link the List-Unsubscribe header carries) and is empty without them.
 * @param {string} tpl
 * @param {Recipient} rec
 * @param {SmtpConfig | null} [cfg]
 * @returns {string}
 */
export const render = (tpl, rec, cfg = null) => String(tpl).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key) => {
  const k = key.toLowerCase();
  if (k === 'name') return escapeHtml(rec._name);
  if (k === 'company') return escapeHtml(rec._company);
  if (k === 'email') return escapeHtml(rec._email);
  if (k === 'unsubscribe_url') return escapeHtml(cfg ? unsubscribeLink(cfg, rec._email) : '');
  return escapeHtml(field(rec, k));
});

/**
 * `{{column}}` substitution for the subject line.
 *
 * A subject is a plain-text header, not HTML: escaping it would deliver
 * `Shah &amp; Sons` and `O&#39;Brien` to every recipient. Newlines are
 * flattened because a line break in a header is an injection primitive.
 * @param {string} tpl
 * @param {Recipient} rec
 * @returns {string}
 */
export const renderSubject = (tpl, rec) => String(tpl).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key) => {
  const k = key.toLowerCase();
  if (k === 'name') return String(rec._name ?? '');
  if (k === 'company') return String(rec._company ?? '');
  if (k === 'email') return String(rec._email ?? '');
  return field(rec, k);
}).replace(/[\r\n]+/g, ' ').trim();

/**
 * Every `{{column}}` the template actually uses, in first-seen order.
 * @param {string} tpl
 * @returns {string[]}
 */
export function templateVariables(tpl) {
  return [...new Set([...String(tpl).matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]))];
}

/** @type {Record<string, string>} */
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '\u00A9', reg: '\u00AE', trade: '\u2122',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C',
  rdquo: '\u201D', bull: '\u2022', middot: '\u00B7', euro: '\u20AC', pound: '\u00A3', rupee: '\u20B9',
};

/**
 * One pass, so an escaped `&amp;lt;` becomes `&lt;` and not `<`.
 * @param {string} text
 * @returns {string}
 */
function decodeEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (match, dec, hex, name) => {
    const code = dec !== undefined ? Number(dec) : hex !== undefined ? parseInt(hex, 16) : null;
    if (code === null) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    return code > 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF) ? String.fromCodePoint(code) : match;
  });
}

/**
 * Problems a recipient would meet in a rendered message's links: anchors that
 * go nowhere (`href="#…"`, empty), relative links that only make sense on a
 * website, and no unsubscribe link at all. `unsubscribe` is this message's own
 * unsubscribe link, for a hosted URL that does not say "unsubscribe".
 * @param {string} html
 * @param {{ unsubscribe?: string }} [options]
 * @returns {LinkWarning[]}
 */
export function linkWarnings(html, { unsubscribe = '' } = {}) {
  const hrefs = [...String(html).matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((m) => decodeEntities((m[1] ?? m[2]).trim()));
  const unsafe = hrefs.filter((href) => /^(?:javascript|vbscript|data):/i.test(href));
  const placeholders = hrefs.filter((href) => href === '' || href.startsWith('#'));
  const relative = hrefs.filter((href) => href !== '' && !href.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(href));
  const hasUnsubscribe = hrefs.some((href) => (unsubscribe && href === unsubscribe) || /unsubscri|opt[-_ ]?out/i.test(href));

  /** @param {string[]} list */
  const shown = (list) => list.slice(0, 2).map((href) => `“${href || '(empty)'}”`).join(', ');
  /** @type {LinkWarning[]} */
  const warnings = [];
  if (unsafe.length) {
    warnings.push({ code: 'unsafe-link', message: `${unsafe.length} unsafe link(s) (${shown(unsafe)}) are blocked or flagged by mail clients.` });
  }
  if (placeholders.length) {
    warnings.push({ code: 'placeholder-link', message: `${placeholders.length} link(s) go nowhere in an inbox (${shown(placeholders)}).` });
  }
  if (relative.length) {
    warnings.push({ code: 'relative-link', message: `${relative.length} relative link(s) (${shown(relative)}) will not work in an email; use full https:// addresses.` });
  }
  if (!hasUnsubscribe) {
    warnings.push({ code: 'no-unsubscribe', message: 'No unsubscribe link: add {{unsubscribe_url}} to the footer.' });
  }
  return warnings;
}

/**
 * Plain-text alternative for an HTML body. Mail with no text part is a spam
 * signal and unreadable in text-only clients; links keep their address so the
 * text part is still usable.
 * @param {string} html
 * @returns {string}
 */
export function htmlToText(html) {
  /** @param {string} s */
  const stripTags = (s) => s.replace(/<[^>]*>/g, '');
  const text = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi, (_, dq, sq, bare, label) => {
      const href = decodeEntities((dq ?? sq ?? bare).trim());
      const shown = decodeEntities(stripTags(label)).trim();
      return /^(https?:|mailto:)/i.test(href) && shown && shown !== href && shown !== href.replace(/^mailto:/i, '')
        ? `${label} (${href})`
        : label;
    })
    .replace(/<img\b[^>]*?\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (_, dq, sq) => ` ${dq ?? sq} `)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/(p|h[1-6])\s*>/gi, '\n\n')
    .replace(/<\/(div|tr|table|li|ul|ol|blockquote)\s*>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, ' ');

  return decodeEntities(stripTags(text))
    .split('\n')
    .map((line) => line.replace(/[ \t\u00A0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── Inline images ────────────────────────────────────────────────────
// Gmail blocks data: URIs, so the template's `cid:NAME` references are
// attached inline from <template>-assets/NAME.*.
// Keyed by directory and invalidated on mtime, so renaming or adding an image
// while the server is running takes effect on the next send instead of
// silently attaching nothing.
/** @type {Map<string, { stamp: number, files: string[] }>} */
const assetCache = new Map();

/**
 * @param {string} root
 * @param {string} path
 * @returns {boolean}
 */
function staysInside(root, path) {
  try {
    return realpathSync(path).startsWith(root + sep);
  } catch {
    return false; // dangling link
  }
}

/**
 * @param {string | null | undefined} dir
 * @returns {string[]}
 */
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
  // A symlink must not turn an asset name into any file the process can read.
  const root = realpathSync(dir);
  const files = readdirSync(dir).filter((f) => !f.startsWith('.') && staysInside(root, `${dir}/${f}`)).sort();
  assetCache.set(dir, { stamp, files });
  return files;
}

/**
 * @param {string} html
 * @param {string | null | undefined} dir
 * @returns {InlineAttachment[]}
 */
export function attachmentsFor(html, dir) {
  const files = assetFiles(dir);
  if (!files.length) return [];
  const cids = [...new Set([...String(html).matchAll(/cid:([^"'\s>)]+)/g)].map((m) => m[1]))];
  /** @type {InlineAttachment[]} */
  const list = [];
  for (const cid of cids) {
    const file = files.find((name) => name.replace(/\.[^.]+$/, '') === cid);
    if (file) list.push({ filename: file, path: `${dir}/${file}`, cid });
  }
  return list;
}

/** @type {Record<string, string>} */
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

/**
 * Preview-only: swap `cid:` refs for data URIs so a browser iframe can show them.
 * @param {string} html
 * @param {string | null | undefined} dir
 * @returns {string}
 */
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

// ── Send log (resumability) ──────────────────────────────────────────
// The log is the resume state, so it is never truncated: a full file is
// renamed to <log>.1 (older archives shift up, the oldest past the retention
// count is deleted) and reads span the live file and every archive.
const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_LOG_KEEP = 5;

/**
 * Rotation limits from SEND_LOG_MAX_BYTES (0 disables rotation) and SEND_LOG_KEEP.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ maxBytes: number, keep: number }}
 */
export function logLimits(env = process.env) {
  /**
   * @param {string | undefined} text
   * @param {number} fallback
   * @param {number} min
   * @returns {number}
   */
  const whole = (text, fallback, min) => (/^\d+$/.test(String(text ?? '').trim()) && Number(text) >= min ? Number(text) : fallback);
  return {
    maxBytes: whole(env.SEND_LOG_MAX_BYTES, DEFAULT_LOG_MAX_BYTES, 0),
    keep: whole(env.SEND_LOG_KEEP, DEFAULT_LOG_KEEP, 1),
  };
}

/**
 * Archives of a log as `{ n, path }`, oldest (highest n) first.
 * @param {string} logPath
 * @returns {{ n: number, path: string }[]}
 */
export function logArchives(logPath) {
  const prefix = `${basename(logPath)}.`;
  /** @type {string[]} */
  let names;
  try {
    names = readdirSync(dirname(logPath));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .map((name) => ({ n: Number(name.slice(prefix.length)), path: join(dirname(logPath), name) }))
    .sort((a, b) => b.n - a.n);
}

/**
 * @param {string} path
 * @param {SendLogEntry[]} entries
 */
function parseLogFile(path, entries) {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* ignore malformed line */ }
  }
}

/** @param {string} logPath */
function readCampaignLog(logPath) {
  /** @type {SendLogEntry | null} */
  let attempt = null;
  const pendingPath = `${logPath}.pending`;
  try {
    attempt = JSON.parse(readFileSync(pendingPath, 'utf8'));
  } catch (err) {
    if (errCode(err) !== 'ENOENT') throw err;
  }

  /** @type {SendLogEntry[]} */
  const entries = [];
  for (const { path } of logArchives(logPath)) parseLogFile(path, entries);
  if (existsSync(logPath)) parseLogFile(logPath, entries);
  const unresolved = attempt && !entries.some((entry) => entry.attemptId === attempt.attemptId) ? attempt : null;
  if (unresolved) entries.push(unresolved);
  return { entries, pendingPath, hasPending: Boolean(attempt), unresolved };
}

/**
 * Every outcome, oldest first, including an attempt with no recorded result.
 * @param {string} logPath
 * @returns {SendLogEntry[]}
 */
export function readLog(logPath) {
  return readCampaignLog(logPath).entries;
}

/**
 * @param {string} logPath
 * @param {number} keep
 */
function rotateLog(logPath, keep) {
  for (const { n, path } of logArchives(logPath)) {
    if (n >= keep) rmSync(path, { force: true });
    else renameSync(path, `${logPath}.${n + 1}`);
  }
  renameSync(logPath, `${logPath}.1`);
}

/**
 * Addresses already sent for this campaign. A campaign is the unit of
 * resumability; without one, any prior send to the address counts.
 * @param {SendLogEntry[]} entries
 * @param {string} [campaignId]
 * @returns {Set<string>}
 */
export function sentAddresses(entries, campaignId = '') {
  const id = String(campaignId || '').trim();
  /** @type {Set<string>} */
  const set = new Set();
  for (const entry of entries) {
    if (entry.status !== 'sent') continue;
    if (id && entry.campaign !== id) continue;
    set.add(String(entry.email).toLowerCase());
  }
  return set;
}

/**
 * Addresses whose last attempt ended with an unknown outcome; they are not mailed again.
 * @param {SendLogEntry[]} entries
 * @param {string} [campaignId]
 * @returns {Set<string>}
 */
export function uncertainAddresses(entries, campaignId = '') {
  const id = String(campaignId || '').trim();
  /** @type {Set<string>} */
  const set = new Set();
  for (const entry of entries) {
    if (entry.status !== 'uncertain') continue;
    if (id && entry.campaign !== id) continue;
    set.add(String(entry.email).toLowerCase());
  }
  return set;
}

/**
 * @param {string} email
 * @param {ReadonlySet<string>} alreadySent
 * @param {ReadonlySet<string>} unresolved
 * @param {(normalizedEmail: string) => boolean} isBlocked
 * @returns {RecipientSkipReason | null}
 */
export function recipientSkipReason(email, alreadySent, unresolved, isBlocked) {
  const address = email.toLowerCase();
  if (alreadySent.has(address)) return 'already-sent';
  if (unresolved.has(address)) return 'uncertain';
  return isBlocked(address) ? 'suppressed' : null;
}

/**
 * How many of these recipients are already in `alreadySent`; the set also holds addresses of other lists.
 * @param {Recipient[]} recipients
 * @param {Set<string>} alreadySent
 * @returns {number}
 */
export function countAlreadySent(recipients, alreadySent) {
  return recipients.filter((rec) => alreadySent.has(rec._email.toLowerCase())).length;
}

/**
 * @param {SendLogEntry[]} entries
 * @returns {CampaignSummary[]}
 */
export function campaignSummaries(entries) {
  /** @type {Map<string, CampaignSummary>} */
  const byId = new Map();
  for (const entry of entries) {
    const id = entry.campaign || '(untagged)';
    let c = byId.get(id);
    if (!c) {
      c = { id, sent: 0, skipped: 0, failed: 0, uncertain: 0, last: null, lastError: null };
      byId.set(id, c);
    }
    if (entry.status === 'sent') c.sent++;
    else if (entry.status === 'skipped') c.skipped++;
    else if (entry.status === 'uncertain') c.uncertain++;
    else if (entry.status === 'failed') {
      c.failed++;
      if (entry.error) c.lastError = entry.error;
    }
    if (!c.last || String(entry.at) > String(c.last)) c.last = entry.at;
  }
  return [...byId.values()].sort((a, b) => String(b.last).localeCompare(String(a.last)));
}

/**
 * Resolves the latest outcome per address for `campaignId` into `{ sent, failed, unsent }`.
 * `unsent` lists addresses in `allRecipients` not yet sent/uncertain and not suppressed.
 * @param {SendLogEntry[]} entries
 * @param {Recipient[]} [allRecipients]
 * @param {string} [campaignId]
 * @param {Set<string>} [suppressed]
 */
export function campaignDeliveryLists(entries, allRecipients = [], campaignId = '', suppressed = new Set()) {
  const target = String(campaignId || '').trim();
  /** @type {Map<string, Recipient>} */
  const metaByEmail = new Map();
  for (const rec of allRecipients) {
    const key = String(rec._email || '').toLowerCase();
    if (key && !metaByEmail.has(key)) metaByEmail.set(key, rec);
  }

  /** @type {Map<string, SendLogEntry>} */
  const latest = new Map();
  for (const entry of entries) {
    if (entry.status !== 'sent' && entry.status !== 'failed' && entry.status !== 'uncertain') continue;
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

  /** @type {Array<{ email: string, name: string, company: string, responseCode: number | string, error: string, at: string }>} */
  const sent = [];
  /** @type {Array<{ email: string, name: string, company: string, responseCode: number | string, error: string, at: string }>} */
  const failed = [];
  /** @type {Set<string>} */
  const sentSet = new Set();
  /** @type {Set<string>} */
  const uncertainSet = new Set();

  for (const [key, entry] of latest) {
    const meta = metaByEmail.get(key);
    const row = {
      email: meta?._email || entry.email,
      name: meta?._name || '',
      company: meta?._company || '',
      responseCode: entry.responseCode ?? '',
      error: entry.error || '',
      at: entry.at || '',
    };
    if (entry.status === 'sent') {
      sentSet.add(key);
      sent.push(row);
    } else if (entry.status === 'uncertain') {
      uncertainSet.add(key);
    } else {
      failed.push(row);
    }
  }

  const unsent = allRecipients.filter((rec) => {
    const key = String(rec._email || '').toLowerCase();
    return !sentSet.has(key) && !uncertainSet.has(key) && !suppressed.has(key);
  });
  return { sent, failed, unsent };
}

/**
 * @param {string} logPath
 * @param {SendLogEntry} entry
 * @param {{ maxBytes: number, keep: number, afterPartialWrite?: boolean }} [limits]
 */
export function appendLog(logPath, entry, { maxBytes, keep, afterPartialWrite = false } = logLimits()) {
  try {
    if (maxBytes > 0 && existsSync(logPath) && statSync(logPath).size >= maxBytes) rotateLog(logPath, keep);
    const boundary = afterPartialWrite ? '\n' : '';
    appendFileSync(logPath, `${boundary}${JSON.stringify(entry)}\n`);
  } catch (err) {
    throw sendLogWriteError(logPath, err);
  }
}

/** @param {string} logPath @param {unknown} err */
function sendLogWriteError(logPath, err) {
  return new Error(
    `Cannot write the send log ${logPath}: ${errMsg(err)}. Fix the log storage before resuming. An attempt without a recorded outcome will be held as unconfirmed.`,
    { cause: err },
  );
}

/** @param {string} logPath @param {SendLogEntry} entry */
function recordPendingSend(logPath, entry) {
  const pendingPath = `${logPath}.pending`;
  const staging = `${pendingPath}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(entry), { mode: 0o600 });
    renameSync(staging, pendingPath);
  } catch (err) {
    throw sendLogWriteError(logPath, err);
  }
}

// ── Campaign lock ────────────────────────────────────────────────────
// Two runs sharing a send log (the CLI and the browser, or two CLIs) would each
// read "not sent yet" and mail the same people. A lock file beside the log
// names the process that is sending; a lock whose process is gone is stale and
// is taken over.
/** @type {Set<string>} */
const heldLocks = new Set();

/**
 * @param {number} pid
 * @returns {boolean}
 */
const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) === 'EPERM';
  }
};

/**
 * @param {string} lockPath
 * @returns {{ pid: number, token: string, at?: string } | null}
 */
function lockHolder(lockPath) {
  try {
    const holder = JSON.parse(readFileSync(lockPath, 'utf8'));
    return Number.isInteger(holder?.pid) ? holder : null;
  } catch {
    return null;
  }
}

/**
 * True while the process that wrote the lock is still sending.
 * @param {{ pid: number, token: string } | null} holder
 * @returns {boolean}
 */
function lockIsLive(holder) {
  if (!holder) return false;
  if (heldLocks.has(holder.token)) return true;
  // The same pid without a lock of ours is an earlier run of this program
  // (a container's node is always pid 1), not a concurrent one.
  return holder.pid !== process.pid && processAlive(holder.pid);
}

// Two processes can find the same lock stale. Removing it is not safe on its
// own: the slower one would delete the lock the faster one just took. Removal
// is therefore serialised by a marker file and the lock is judged again under
// it. A takeover takes microseconds, so an older marker was left by a process
// that died partway.
const TAKEOVER_STALE_MS = 10000;

/**
 * @param {{ pid: number }} holder
 * @param {string} logPath
 * @param {string} lockPath
 * @returns {Error}
 */
const lockBusyError = (holder, logPath, lockPath) => new Error(`Another Mailroom campaign (process ${holder.pid}) is already sending with ${logPath}. Wait for it to finish; if that process is gone, delete ${lockPath}.`);

/**
 * Removes a lock whose holder is gone, unless another process took it meanwhile.
 * @param {string} logPath
 * @param {string} lockPath
 */
function removeStaleLock(logPath, lockPath) {
  const marker = `${lockPath}.takeover`;
  try {
    writeFileSync(marker, String(process.pid), { flag: 'wx' });
  } catch (err) {
    if (errCode(err) !== 'EEXIST') throw err;
    const held = statSync(marker, { throwIfNoEntry: false });
    if (!held) return; // released just now: look at the lock again
    if (Date.now() - held.mtimeMs <= TAKEOVER_STALE_MS) {
      throw new Error(`Another Mailroom process is taking over ${lockPath}. Try again in a moment.`, { cause: err });
    }
    rmSync(marker, { force: true });
    return;
  }
  try {
    const current = lockHolder(lockPath);
    if (current && lockIsLive(current)) throw lockBusyError(current, logPath, lockPath);
    rmSync(lockPath, { force: true });
  } finally {
    rmSync(marker, { force: true });
  }
}

/**
 * Claims the right to send with this log; returns the function that gives it up.
 * @param {string} logPath
 * @returns {() => void}
 */
export function lockCampaign(logPath) {
  const lockPath = `${logPath}.lock`;
  const token = randomUUID();
  // Linking a finished file makes the lock appear whole or not at all.
  const staging = `${lockPath}.${process.pid}.${token}`;
  try {
    try {
      writeFileSync(staging, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
    } catch (err) {
      // No log folder: there is nothing to share, and appendLog reports it.
      if (errCode(err) === 'ENOENT') return () => {};
      throw err;
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        linkSync(staging, lockPath);
        heldLocks.add(token);
        return () => {
          heldLocks.delete(token);
          if (lockHolder(lockPath)?.token === token) rmSync(lockPath, { force: true });
        };
      } catch (err) {
        if (errCode(err) !== 'EEXIST') throw err;
      }
      const holder = lockHolder(lockPath);
      if (holder && lockIsLive(holder)) throw lockBusyError(holder, logPath, lockPath);
      removeStaleLock(logPath, lockPath);
    }
    throw new Error(`Cannot lock ${lockPath}: another process keeps taking it`);
  } finally {
    rmSync(staging, { force: true });
  }
}

/**
 * Exit codes for a run stopped by a signal (128 + signal number).
 * @type {Record<string, number>}
 */
export const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 };

/**
 * The message printed when a signal stopped a campaign part-way.
 * @param {string} signal
 * @param {CampaignRunSummary} summary
 * @param {{ campaign?: string, resume?: string }} [options]
 * @returns {string}
 */
export function describeInterruption(signal, summary, { campaign = '', resume = '' } = {}) {
  const done = summary.sent + summary.failed + summary.skipped + (summary.uncertain?.length || 0);
  const label = campaign ? `campaign "${campaign}"` : 'the campaign';
  return [
    `Interrupted by ${signal}: ${label} stopped after ${done} of ${summary.total} recipient(s); ${summary.remaining} recipient(s) were not attempted.`,
    `Progress is saved${summary.logPath ? ` in ${summary.logPath}` : ''}. ${resume}`,
  ].join('\n');
}

// ── Suppression list ─────────────────────────────────────────────────
// Addresses that must never be mailed again (unsubscribes, complaints, hard
// bounces). One CSV, `email,reason,added`; a plain list of addresses also
// works so an export from another tool can be dropped in. The file is checked
// before every message, so an address added while a campaign runs is honoured
// by the very next send.

// The CLI and browser share state even when launched from different directories.
/** @param {Record<string, string | undefined>} [env] */
export const defaultLogPath = (env = process.env) => resolve(env.SEND_LOG || join(workspaceRoot(env), 'logs', 'sent.jsonl'));

/** @param {Record<string, string | undefined>} [env] */
export const defaultSuppressionPath = (env = process.env) => resolve(env.SUPPRESSION_FILE || join(workspaceRoot(env), 'data', 'suppressed.csv'));

/** @param {Record<string, string | undefined>} [env] */
export const defaultUnsubscribeSecretPath = (env = process.env) =>
  resolve(env.UNSUBSCRIBE_SECRET_FILE || join(dirname(defaultLogPath(env)), '.unsubscribe-secret'));

/**
 * Loads or creates the persisted 0600 HMAC secret used to sign /unsubscribe links.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function loadOrCreateUnsubscribeSecret(env = process.env) {
  const explicit = String(env.MAILROOM_UNSUBSCRIBE_SECRET || '').trim();
  if (explicit) return explicit;
  const secretPath = defaultUnsubscribeSecretPath(env);
  if (existsSync(secretPath)) {
    const saved = readFileSync(secretPath, 'utf8').trim();
    if (saved) {
      env.MAILROOM_UNSUBSCRIBE_SECRET = saved;
      return saved;
    }
  }
  const generated = randomBytes(32).toString('hex');
  mkdirSync(dirname(secretPath), { recursive: true });
  const staging = `${secretPath}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, `${generated}\n`, { mode: 0o600 });
    renameSync(staging, secretPath);
    chmodSync(secretPath, 0o600);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
  env.MAILROOM_UNSUBSCRIBE_SECRET = generated;
  return generated;
}

/** @type {Map<string, { stamp: string, set: Set<string>, entries: SuppressionEntry[] }>} */
const suppressionCache = new Map();

/**
 * @param {unknown} value
 * @returns {string}
 */
const unquoteField = (value) => String(value ?? '').trim().replace(/^"|"$/g, '').trim();

/**
 * @param {string} line
 * @returns {SuppressionEntry | null}
 */
function parseSuppressionLine(line) {
  const parts = String(line).split(/[,;\t]/);
  const email = unquoteField(parts[0]).toLowerCase();
  if (!emailRe.test(email)) return null;
  return {
    email,
    reason: unquoteField(parts[1]),
    added: unquoteField(parts[2]),
  };
}

/**
 * @param {string} path
 * @param {{ allowMissingParent?: boolean }} [options]
 * @returns {{ stamp: string, set: Set<string>, entries: SuppressionEntry[] }}
 */
function readSuppressionSnapshot(path, { allowMissingParent = false } = {}) {
  let stamp;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) throw new Error('Expected a file');
    stamp = `${stats.dev}:${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`;
  } catch (err) {
    if (errCode(err) !== 'ENOENT') throw suppressionReadError(path, err);
    if (suppressionCache.has(path)) throw suppressionReadError(path, err);
    let pathExists;
    try {
      pathExists = lstatSync(path, { throwIfNoEntry: false });
    } catch (missing) {
      throw suppressionReadError(path, missing);
    }
    if (pathExists) throw suppressionReadError(path, err);
    try {
      accessSync(dirname(path), constants.R_OK | constants.X_OK);
    } catch (parentError) {
      if (!allowMissingParent || errCode(parentError) !== 'ENOENT') throw suppressionReadError(path, parentError);
    }
    return { stamp: '', set: new Set(), entries: [] };
  }
  const hit = suppressionCache.get(path);
  if (hit && hit.stamp === stamp) return hit;

  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw suppressionReadError(path, err);
  }
  /** @type {Map<string, SuppressionEntry>} */
  const byEmail = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const entry = parseSuppressionLine(line);
    if (!entry) continue;
    const prev = byEmail.get(entry.email);
    byEmail.set(entry.email, {
      email: entry.email,
      reason: entry.reason || prev?.reason || '',
      added: entry.added || prev?.added || '',
    });
  }
  const entries = [...byEmail.values()].sort((a, b) => a.email.localeCompare(b.email));
  const snapshot = { stamp, set: new Set(entries.map((e) => e.email)), entries };
  suppressionCache.set(path, snapshot);
  return snapshot;
}

/** @param {string} path @param {unknown} err */
function suppressionReadError(path, err) {
  return new Error(`Cannot read the suppression list ${path}: ${errMsg(err)}`, { cause: err });
}

/** @param {string} path */
export function isSuppressionStorageHealthy(path) {
  try {
    readSuppressionSnapshot(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} path
 * @returns {Set<string>}
 */
export function loadSuppressed(path) {
  return readSuppressionSnapshot(path).set;
}

/**
 * Returns suppression rows `{ email, reason, added }` sorted by email, backward compatible with plain files.
 * @param {string} path
 * @returns {SuppressionEntry[]}
 */
export function loadSuppressionEntries(path) {
  return readSuppressionSnapshot(path).entries.map((entry) => ({ ...entry }));
}

/**
 * @param {string} path
 * @param {string} email
 * @returns {boolean}
 */
export const isSuppressed = (path, email) => loadSuppressed(path).has(String(email).trim().toLowerCase());

/**
 * Adds addresses to the list; reports which were new, already there, or not addresses.
 * @param {string} path
 * @param {string[]} emails
 * @param {string} [reason]
 * @param {{ createParent?: boolean }} [options]
 * @returns {{ added: string[], already: string[], invalid: string[] }}
 */
export function addSuppressed(path, emails, reason = 'manual', { createParent = true } = {}) {
  const known = readSuppressionSnapshot(path, { allowMissingParent: createParent }).set;
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const already = [];
  /** @type {string[]} */
  const invalid = [];
  for (const raw of emails) {
    const email = String(raw).trim().toLowerCase();
    if (!emailRe.test(email)) invalid.push(String(raw).trim());
    else if (known.has(email)) already.push(email);
    else if (!added.includes(email)) added.push(email);
  }
  if (!added.length) return { added, already, invalid };

  if (createParent) mkdirSync(dirname(path), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const label = String(reason || 'manual').replace(/[\r\n,;"]+/g, ' ').trim().slice(0, 80) || 'manual';
  const at = new Date().toISOString();
  const rows = added.map((email) => `${email},${label},${at}\n`).join('');
  const lead = !existing ? 'email,reason,added\n' : existing.endsWith('\n') ? '' : '\n';
  appendFileSync(path, lead + rows);
  suppressionCache.delete(path);
  return { added, already, invalid };
}

/**
 * Removes addresses from the suppression file atomically while keeping header and untouched rows intact.
 * @param {string} path
 * @param {string[] | string} emails
 * @returns {{ removed: string[], notFound: string[], invalid: string[] }}
 */
export function removeSuppressed(path, emails) {
  /** @type {string[]} */
  const targets = [];
  /** @type {string[]} */
  const invalid = [];
  for (const raw of (Array.isArray(emails) ? emails : [emails])) {
    const trimmed = String(raw ?? '').trim();
    const email = trimmed.toLowerCase();
    if (!emailRe.test(email)) invalid.push(trimmed);
    else if (!targets.includes(email)) targets.push(email);
  }
  if (!targets.length || !existsSync(path)) {
    return { removed: [], notFound: targets, invalid };
  }

  const wanted = new Set(targets);
  /** @type {Set<string>} */
  const removedSet = new Set();
  const rawText = readFileSync(path, 'utf8').replace(/\r?\n$/, '');
  /** @type {string[]} */
  const kept = [];
  for (const line of rawText.split(/\r?\n/)) {
    const entry = parseSuppressionLine(line);
    if (entry && wanted.has(entry.email)) {
      removedSet.add(entry.email);
      continue;
    }
    kept.push(line);
  }

  const removed = targets.filter((email) => removedSet.has(email));
  const notFound = targets.filter((email) => !removedSet.has(email));
  if (!removed.length) return { removed, notFound, invalid };

  const next = kept.length ? kept.join('\n') + '\n' : '';
  const staging = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, next);
    renameSync(staging, path);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
  suppressionCache.delete(path);
  return { removed, notFound, invalid };
}

// ── Rate ceiling ─────────────────────────────────────────────────────
// Rolling hourly and daily windows, rebuilt from the send log so restarts
// cannot reset them.
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

/**
 * MAX_PER_HOUR (default 500, 0 = off), MAX_PER_DOMAIN_PER_HOUR (default off), and MAX_PER_DAY (default off).
 * @param {Record<string, string | undefined>} [env]
 * @returns {RateLimits}
 */
export function rateLimitsFromEnv(env = process.env) {
  /**
   * @param {string} name
   * @param {number} fallback
   * @returns {number}
   */
  const read = (name, fallback) => {
    const text = env[name];
    if (text === undefined || text === '') return fallback;
    if (!/^\d+$/.test(text)) throw new Error(`${name} must be a whole number of messages (0 turns it off), got "${text}"`);
    return Number(text);
  };
  const limits = /** @type {RateLimits} */ ({
    perHour: read('MAX_PER_HOUR', 500),
    perDomainPerHour: read('MAX_PER_DOMAIN_PER_HOUR', 0),
  });
  if (env.MAX_PER_DAY !== undefined && env.MAX_PER_DAY !== '') {
    limits.perDay = read('MAX_PER_DAY', 0);
  }
  return limits;
}

/**
 * `check(domain)` says how long to wait before the next send is within the
 * ceilings (`scope` is `'hour'`, `'day'`, or the throttled domain); `record` notes a send.
 * `history` is `[{ at, domain }]`, oldest first.
 * @param {{ perHour?: number, perDomainPerHour?: number, perDay?: number, history?: RateHistoryEntry[], now?: () => number }} options
 * @returns {{ check: (domain: string) => { waitMs: number, scope: string | null }, record: (domain: string) => void }}
 */
export function createRateLimiter({ perHour = 0, perDomainPerHour = 0, perDay = 0, history = [], now = Date.now }) {
  /** @type {RateSample[]} */
  const daySends = history.map(({ at, domain }) => ({ at: typeof at === 'number' ? at : Date.parse(at), domain }));
  /** @type {RateSample[]} */
  const hourSends = [];
  /** @type {Map<string, number>} */
  const domainCounts = new Map();
  const initialCutoff = now() - HOUR_MS;
  for (const sample of daySends) {
    if (sample.at > initialCutoff) {
      hourSends.push(sample);
      domainCounts.set(sample.domain, (domainCounts.get(sample.domain) || 0) + 1);
    }
  }

  /** @param {number} at @param {number} windowMs */
  const waitUntil = (at, windowMs) => at + windowMs;

  return {
    check(domain) {
      const t = now();
      while (daySends.length && daySends[0].at <= t - DAY_MS) daySends.shift();
      while (hourSends.length && hourSends[0].at <= t - HOUR_MS) {
        const dropped = hourSends.shift();
        if (dropped) {
          const left = (domainCounts.get(dropped.domain) || 1) - 1;
          if (left > 0) domainCounts.set(dropped.domain, left);
          else domainCounts.delete(dropped.domain);
        }
      }

      const globalHour = perHour && hourSends.length >= perHour ? waitUntil(hourSends[hourSends.length - perHour].at, HOUR_MS) : 0;
      const globalDay = perDay && daySends.length >= perDay ? waitUntil(daySends[daySends.length - perDay].at, DAY_MS) : 0;
      let domainHour = 0;
      if (perDomainPerHour && (domainCounts.get(domain) || 0) >= perDomainPerHour) {
        const domainSamples = hourSends.filter((s) => s.domain === domain);
        if (domainSamples.length >= perDomainPerHour) {
          domainHour = waitUntil(domainSamples[domainSamples.length - perDomainPerHour].at, HOUR_MS);
        }
      }

      const target = Math.max(globalHour, globalDay, domainHour);
      if (!target) return { waitMs: 0, scope: null };
      if (target === globalDay) return { waitMs: target - t, scope: 'day' };
      if (target === globalHour) return { waitMs: target - t, scope: 'hour' };
      return { waitMs: target - t, scope: domain };
    },
    record(domain) {
      const sample = { at: now(), domain };
      daySends.push(sample);
      hourSends.push(sample);
      domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1);
    },
  };
}

// ── SMTP ─────────────────────────────────────────────────────────────
// A server can take minutes to answer the end of DATA while it scans the
// message; a shorter limit abandons a message it is about to accept.
const SOCKET_TIMEOUT_MS = 120000;

/**
 * @param {{ code?: string, responseCode?: number }} err
 * @returns {boolean}
 */
const isConnectionLevel = (err) => err.responseCode === 421 || /^(ECONN\w*|ESOCKET|ETIMEDOUT|EAI_AGAIN|EPIPE)$/.test(err.code || '');

/**
 * @param {SmtpConfig} [cfg]
 * @param {{inlineAssets?: ReadonlyMap<string, {filename: string, content: Buffer}>}} [options]
 * @returns {Mailer}
 */
export function createMailer(cfg = resolveSmtpConfig(), { inlineAssets } = {}) {
  /** @type {import('nodemailer').Transporter | null} */
  let transport = null;

  function getTransport() {
    if (transport) return transport;
    if (cfg.provider === 'ses') {
      transport = nodemailer.createTransport(createSesTransport(cfg.ses));
      return transport;
    }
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
      socketTimeout: cfg.socketTimeout ?? SOCKET_TIMEOUT_MS,
      pool: true,
      maxConnections: 3,
    });
    // Tells send() the moment the message body starts to stream, which is when
    // the server can no longer be assumed not to have it.
    transport.use('stream', (mail, done) => {
      const dataWithHook = /** @type {{ onDataStart?: () => void }} */ (/** @type {unknown} */ (mail.data));
      const onDataStart = dataWithHook.onDataStart;
      if (typeof onDataStart === 'function') {
        const open = mail.message.createReadStream.bind(mail.message);
        mail.message.createReadStream = () => {
          const stream = open();
          stream.once('resume', onDataStart);
          return stream;
        };
      }
      done();
    });
    return transport;
  }

  async function verify() {
    try {
      await getTransport().verify();
      return { ok: true };
    } catch (err) {
      close();
      return { ok: false, error: errMsg(err) };
    }
  }

  /**
   * @param {{ to: string, name?: string, subject: string, html: string, assetsDir: string | null | undefined }} opts
   * @returns {Promise<SendResult>}
   */
  async function send({ to, name = '', subject, html, assetsDir }) {
    const attachments = inlineAssets
      ? [...new Set([...html.matchAll(/cid:([^"'\s>)]+)/g)].map((match) => match[1]))].flatMap((cid) => {
          const asset = inlineAssets.get(cid);
          return asset ? [{ ...asset, cid }] : [];
        })
      : attachmentsFor(html, assetsDir);
    let dataStarted = false;
    try {
      /** @type {import('nodemailer').SendMailOptions & { onDataStart?: () => void }} */
      const mailOptions = {
        from: cfg.from,
        to: name ? { name, address: to } : to,
        subject,
        html,
        text: htmlToText(html),
        attachments,
        ...bulkFields(cfg, to),
        onDataStart: () => { dataStarted = true; },
      };
      const info = await getTransport().sendMail(mailOptions);
      return { success: true, messageId: info.messageId, inline: attachments.length };
    } catch (err) {
      const fields = smtpErrFields(err);
      // A dead link gets a fresh pool on the next attempt (the old one is closed,
      // not leaked); a refusal of one recipient says nothing about the pool.
      if (isConnectionLevel(fields)) close();
      // Without a reply after the body went out (timeout, dropped link) the
      // server may well have accepted the message: the outcome is unknown.
      const uncertain = dataStarted && !Number.isInteger(fields.responseCode);
      return { success: false, ...fields, uncertain };
    }
  }

  function close() {
    try { transport?.close?.(); } catch { /* already gone */ }
    transport = null;
  }

  return { cfg, getTransport, verify, send, close };
}

/**
 * Token bucket for the gap between messages: a small list goes out at the
 * chosen delay, a long one settles just under the hourly ceiling instead of
 * racing to it and then stalling. The burst (a tenth of the ceiling, at least
 * 10) and the refill (the rest) add up to at most `perHour` in an hour; a
 * ceiling of 10 or less is left to the rate limiter.
 * Gaps vary by up to a quarter so that messages do not leave in lockstep.
 * @param {{ perHour?: number, delayMs: number, sentLastHour?: number, now?: () => number, random?: () => number }} options
 * @returns {{ gap: () => number }} `gap` spends one message and returns the wait before the next
 */
export function createPacer({ perHour = 0, delayMs, sentLastHour = 0, now = Date.now, random = Math.random }) {
  const burst = Math.max(10, Math.floor(perHour / 10));
  const msPerToken = perHour > burst ? HOUR_MS / (perHour - burst) : 0;
  let tokens = Math.max(0, burst - sentLastHour);
  let refilledAt = now();
  /** @param {number} ms */
  const jitter = (ms) => ms * (0.75 + random() / 2);

  return {
    gap() {
      if (!msPerToken) return jitter(delayMs);
      const t = now();
      tokens = Math.min(burst, tokens + (t - refilledAt) / msPerToken) - 1;
      refilledAt = t;
      // The next message needs one whole token.
      const untilToken = tokens < 1 ? (1 - tokens) * msPerToken : 0;
      return Math.max(jitter(delayMs), untilToken);
    },
  };
}

// ── Error classification ─────────────────────────────────────────────
// Both take a send result `{ error, code?, responseCode? }` (or just the error
// text). nodemailer's structured fields win: matching words in the message
// would retry a permanent rejection that merely echoes an address such as
// "rate421@example.com". The text heuristic is the fallback for errors that
// carry neither field.
const TRANSIENT_CODES = /^(ECONN\w*|ETIMEDOUT|EAI_AGAIN|ESOCKET|EPIPE)$/;

/**
 * @param {FailureLike | string} failure
 * @returns {boolean}
 */
export function isTransient(failure) {
  /** @type {FailureLike} */
  const { error, code, responseCode } = typeof failure === 'object' && failure ? failure : { error: failure };
  if (responseCode !== undefined && Number.isInteger(responseCode)) return responseCode >= 400 && responseCode < 500;
  if (code) return TRANSIENT_CODES.test(code);
  return /timeout|timed out|ECONN|ETIMEDOUT|EAI_AGAIN|ESOCKET|EPIPE|socket hang up|connection closed|connection lost|421|450|451|452|try again|rate/i.test(error || '');
}

/**
 * A refusal of one recipient says nothing about the account sending it.
 * @param {FailureLike} info
 * @returns {boolean}
 */
const isRecipientStage = ({ code, command }) => command === 'RCPT TO' || (code === 'EENVELOPE' && command !== 'MAIL FROM');

/**
 * The RFC 3463 enhanced status that opens an SMTP reply ("5.7.1"), or ''.
 * @param {FailureLike} failure
 * @returns {string}
 */
const enhancedStatus = ({ response }) => /^[245]\d\d[ -]\s*([245]\.\d{1,3}\.\d{1,3})\b/.exec(String(response ?? ''))?.[1] ?? '';

/**
 * 5.7.x: the server refused the mail on policy (sender reputation, failed
 * authentication, content), not because of the address.
 * @param {FailureLike} failure
 * @returns {boolean}
 */
export const isPolicyBlock = (failure) => enhancedStatus(failure).startsWith('5.7.');

/**
 * 4.2.2: the mailbox is over quota for now. It clears in hours, not seconds.
 * @param {FailureLike} failure
 * @returns {boolean}
 */
export const isMailboxFull = (failure) => enhancedStatus(failure) === '4.2.2';

/**
 * The recipient's own server said the address cannot receive mail: 5.1.x (bad
 * destination) or 5.2.1 (mailbox disabled) in a permanent RCPT-stage reply.
 * @param {FailureLike} failure
 * @returns {boolean}
 */
export function isHardBounce({ code, command, response, responseCode }) {
  return isRecipientStage({ code, command })
    && responseCode !== undefined && Number.isInteger(responseCode) && responseCode >= 500
    && /^5\d\d[ -]\s*(?:5\.1\.\d+|5\.2\.1)\b/.test(String(response ?? ''));
}

/**
 * What the send log keeps of a failed send.
 * @param {{ error: string, responseCode?: number }} info
 * @returns {{ error: string, responseCode?: number }}
 */
const failureDetails = ({ error, responseCode }) => ({ error, ...(Number.isInteger(responseCode) ? { responseCode } : {}) });

/**
 * @param {FailureLike | string} failure
 * @returns {boolean}
 */
export function isFatal(failure) {
  /** @type {FailureLike} */
  const { error, code, command, response } = typeof failure === 'object' && failure ? failure : { error: failure };
  if (code === 'EAUTH') return true;
  // "over quota" or "account disabled" in a RCPT reply (or in the address it
  // echoes) is about that recipient: halting would stop every resume on them.
  if (isRecipientStage({ code, command })) return false;
  if (isPolicyBlock({ response })) return true;
  return /daily user sending limit|5\.4\.5|quota|account.*disabled|authentication/i.test(error || '');
}

// ── Send loop ────────────────────────────────────────────────────────
/**
 * @param {RunCampaignOptions} opts
 * @returns {Promise<CampaignRunSummary>}
 */
async function sendCampaign({
  recipients,
  templateHtml,
  subjectTemplate,
  assetsDir,
  campaignId = '',
  alreadySent,
  reviewHolds,
  suppressionPath = defaultSuppressionPath(),
  limits = rateLimitsFromEnv(),
  delayMs = 4000,
  mailer,
  logPath,
  onEvent = () => {},
  shouldStop = () => false,
  retryDelay = 5000,
  mailboxFullDelays = [HOUR_MS / 2, 2 * HOUR_MS],
  throttleDelays = [60000, 300000],
}) {
  /** @param {number} ms */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Waiting in small slices keeps "stop" responsive during the gap between
  // messages and during retry backoff, however long they are.
  /** @param {number} ms */
  const pause = async (ms) => {
    let left = ms;
    while (left > 0) {
      if (shouldStop()) return;
      const slice = Math.min(250, left);
      await sleep(slice);
      left -= slice;
    }
  };

  const total = recipients.length;

  // This runs under the campaign lock. Preserve any interrupted attempt before
  // reusing the pending file for another recipient.
  const history = logPath ? readCampaignLog(logPath) : null;
  if (logPath && history?.hasPending) {
    if (history.unresolved) {
      appendLog(logPath, history.unresolved, { ...logLimits(), afterPartialWrite: true });
    } else if (existsSync(logPath)) {
      // A complete JSON record may have survived an interrupted final newline.
      appendFileSync(logPath, '\n');
    }
    rmSync(history.pendingPath);
  }
  const priorEntries = history?.entries ?? [];
  // An explicit snapshot opts into resume checks. Combine it with outcomes
  // recorded since preflight while retaining older entries from the snapshot.
  const sentAtStart = alreadySent ? sentAddresses(priorEntries, campaignId) : new Set();
  if (alreadySent) for (const email of alreadySent) sentAtStart.add(email);
  const unresolved = uncertainAddresses(priorEntries, campaignId);

  // Sends from earlier runs in the last 24 hours count against hourly/daily ceilings too.
  const historySince = Date.now() - DAY_MS;
  const limiter = createRateLimiter({
    ...limits,
    history: priorEntries
      .filter((e) => e.status === 'sent' && Date.parse(e.at) > historySince)
      .map((e) => ({ at: e.at, domain: addressDomain(e.email) })),
  });

  const hourAgo = Date.now() - HOUR_MS;
  const pacer = createPacer({
    perHour: limits.perHour,
    delayMs,
    sentLastHour: priorEntries.filter((e) => e.status === 'sent' && Date.parse(e.at) > hourAgo).length,
  });

  let sent = 0, failed = 0, skipped = 0, suppressed = 0, stopped = false;
  // A broken link (network down, provider blocking the IP) fails every
  // recipient. Retrying each of them three times over a long list hammers the
  // server and delays the real fix, so stop the run after a run of these.
  let transportFailures = 0;
  const MAX_TRANSPORT_FAILURES = 10;
  // One recipient domain refusing on policy may be that domain's own rule.
  // Several in a row, with nothing accepted in between, is about the sender.
  /** @type {Set<string>} */
  const policyBlockDomains = new Set();
  const MAX_POLICY_BLOCK_DOMAINS = 3;
  /** @type {FailedRecipient[]} */
  const failures = [];
  /** @type {FailedRecipient[]} */
  const uncertain = [];

  // A full mailbox goes to the back of the queue and is tried again later.
  const queue = recipients.map((rec, i) => ({ rec, i, deferrals: 0, notBefore: 0 }));

  /** @param {string} email */
  const paceNext = async (email) => {
    const waitMs = pacer.gap();
    // A low ceiling means minutes between messages: say so, or the run looks stuck.
    if (waitMs >= 60000) onEvent({ type: 'throttle', email, waitMs, scope: 'pace' });
    await pause(waitMs);
  };

  recipientsLoop: for (let next = 0; next < queue.length && !stopped; next++) {
    if (shouldStop()) { stopped = true; break; }

    const { rec, i, deferrals, notBefore } = queue[next];
    const addr = rec._email;
    const deferredMs = notBefore - Date.now();
    if (deferredMs > 0) {
      onEvent({ type: 'throttle', email: addr, waitMs: deferredMs, scope: 'mailbox-full' });
      await pause(deferredMs);
      if (shouldStop()) { stopped = true; break; }
    }

    /** @param {string} reason */
    const skip = (reason) => {
      skipped++;
      if (reason === 'suppressed') suppressed++;
      if (logPath) appendLog(logPath, { email: addr, status: 'skipped', ...(reason === 'already-sent' ? {} : { reason }), at: new Date().toISOString(), campaign: campaignId || null });
      onEvent({ type: 'progress', index: i + 1, total, status: 'skip', email: addr, reason });
    };

    const reason = recipientSkipReason(addr, sentAtStart, unresolved, (email) => isSuppressed(suppressionPath, email))
      ?? reviewHolds?.get(addr.toLowerCase());
    if (reason) { skip(reason); continue; }

    const domain = addressDomain(addr);
    const gate = limiter.check(domain);
    if (gate.waitMs > 0) {
      onEvent({ type: 'throttle', email: addr, waitMs: gate.waitMs, scope: gate.scope });
      await pause(gate.waitMs);
      if (shouldStop()) { stopped = true; break; }
    }

    const subject = renderSubject(subjectTemplate, rec);
    const html = render(templateHtml, rec, mailer.cfg);

    /** @type {SendResult | undefined} */
    let result;
    /** @type {string | undefined} */
    let attemptId;
    /** @param {Pick<SendLogEntry, 'status' | 'error' | 'responseCode' | 'messageId'>} outcome */
    const finishAttempt = (outcome) => {
      if (!logPath) return;
      appendLog(logPath, { email: addr, campaign: campaignId || null, at: new Date().toISOString(), attemptId, ...outcome });
      rmSync(`${logPath}.pending`, { force: true });
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (isSuppressed(suppressionPath, addr)) {
        skip('suppressed');
        continue recipientsLoop;
      }
      if (logPath) {
        attemptId = randomUUID();
        recordPendingSend(logPath, {
          email: addr,
          campaign: campaignId || null,
          at: new Date().toISOString(),
          status: 'uncertain',
          attemptId,
          error: 'The send was interrupted before its SMTP outcome could be recorded.',
        });
      }
      result = await mailer.send({ to: addr, name: rec._name, subject, html, assetsDir });
      if (result.success) break;
      if (result.uncertain) break;
      if (isFatal(result)) {
        finishAttempt({ status: 'failed', ...failureDetails(result) });
        failed++;
        failures.push({ email: addr, error: result.error });
        stopped = true;
        onEvent({ type: 'fatal', email: addr, error: result.error });
        break;
      }
      if (isMailboxFull(result)) {
        if (deferrals >= mailboxFullDelays.length) break;
        if (logPath) rmSync(`${logPath}.pending`);
        transportFailures = 0;
        queue.push({ rec, i, deferrals: deferrals + 1, notBefore: Date.now() + mailboxFullDelays[deferrals] });
        await paceNext(addr);
        continue recipientsLoop;
      }
      if (!isTransient(result) || attempt === 3) break;
      if (logPath) rmSync(`${logPath}.pending`);
      // 421: the server is shedding load or rate limiting this sender. Asking
      // again within seconds makes that worse.
      if (result.responseCode === 421) {
        const waitMs = throttleDelays[attempt - 1];
        onEvent({ type: 'throttle', email: addr, waitMs, scope: 'server' });
        await pause(waitMs);
      } else {
        await pause(attempt * retryDelay);
      }
      if (shouldStop()) break;
    }

    if (!result || stopped) continue;

    if (result.success) {
      transportFailures = 0;
      policyBlockDomains.clear();
      sent++;
      limiter.record(domain);
      finishAttempt({ status: 'sent', messageId: result.messageId || null });
      onEvent({ type: 'progress', index: i + 1, total, status: 'sent', email: addr });
    } else {
      const status = result.uncertain ? 'uncertain' : 'failed';
      if (result.uncertain) uncertain.push({ email: addr, error: result.error });
      else { failed++; failures.push({ email: addr, error: result.error }); }
      // The server said this mailbox does not exist: never write to it again.
      const bounced = !result.uncertain && isHardBounce(result);
      if (bounced) addSuppressed(suppressionPath, [addr], 'hard-bounce', { createParent: false });
      finishAttempt({ status, ...failureDetails(result) });
      onEvent({ type: 'progress', index: i + 1, total, status, email: addr, error: result.error, ...(bounced ? { reason: 'hard-bounce' } : {}) });

      if (isPolicyBlock(result)) policyBlockDomains.add(domain);
      if (policyBlockDomains.size >= MAX_POLICY_BLOCK_DOMAINS) {
        stopped = true;
        onEvent({
          type: 'fatal',
          email: addr,
          error: `${policyBlockDomains.size} recipient domains refused this mail on policy and none accepted it — stopped the run; check the sender's reputation, SPF, DKIM and DMARC before resuming: ${result.error}`,
        });
        break;
      }

      if (result.uncertain || (isTransient(result) && !isMailboxFull(result))) {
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

    if (next < queue.length - 1) await paceNext(addr);
  }

  const remaining = total - sent - failed - skipped - uncertain.length;
  const summary = { sent, failed, skipped, suppressed, failures, uncertain, stopped, total, remaining, logPath: logPath || null };
  onEvent({ type: 'done', summary });
  return summary;
}

/**
 * Sends the campaign sequentially, logging every outcome. Shared by the CLI
 * and the GUI so resume, retry and kill-switch rules are identical.
 *
 * Holds the lock on the send log for the whole run, so a second process cannot
 * send from the same log at the same time.
 *
 * onEvent receives:
 *   { type: 'progress', index, total, status: 'sent'|'skip'|'failed'|'uncertain', email, error?, reason? }
 *       (a skip's reason is 'already-sent', 'suppressed' or 'uncertain'; 'uncertain'
 *       means the server may have accepted the message, so it is neither retried
 *       nor mailed again on resume)
 *   { type: 'throttle', email, waitMs, scope }   waiting for a rate ceiling, or, by
 *       scope: 'pace' spreads messages under the hourly ceiling, 'server' backs off after
 *       a 421 reply, 'mailbox-full' retries an address whose mailbox was over quota
 *   { type: 'fatal', email, error }
 *   { type: 'done', summary }
 * @param {RunCampaignOptions} options
 * @returns {Promise<CampaignRunSummary>}
 */
export async function runCampaign(options) {
  const unlock = options.logPath ? lockCampaign(options.logPath) : () => {};
  try {
    return await sendCampaign(options);
  } finally {
    unlock();
  }
}

export { resolveSmtpConfig };
export { signUnsubscribeToken, verifyUnsubscribeToken } from './mailer.mjs';
