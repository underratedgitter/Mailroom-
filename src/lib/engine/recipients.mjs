import { readFileSync } from 'node:fs';
import { badRequest } from '../errors.mjs';

/** @typedef {import('../core.mjs').Recipient} Recipient */
/** @typedef {import('../core.mjs').ColumnRole} ColumnRole */
/** @typedef {import('../core.mjs').ParsedRecipients} ParsedRecipients */

// ── CSV ──────────────────────────────────────────────────────────────
/**
 * Minimal CSV reader: quoted fields, embedded delimiters, LF, CRLF or CR line
 * endings, BOM. The first row holds the lower-cased column names; blank rows
 * are dropped. `mixed` marks a file with lone CRs among its LF line endings:
 * they are ignored as before, although each may have been meant to end a row.
 * @param {string} raw
 * @returns {{ delimiter: string, newline: string, mixed: boolean, rows: string[][] }}
 */
export function csvTable(raw) {
  const text = String(raw).replace(/^\uFEFF/, '');
  // Without the quoted text, only real separators and line breaks are left.
  const bare = text.replace(/"[^"]*(?:"|$)/g, '""');
  const newline = bare.includes('\r') && !bare.includes('\n') ? '\r' : '\n';
  const mixed = newline === '\n' && /\r(?![\r\n]|$)/.test(bare);
  const header = bare.split(newline, 1)[0];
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
    if (ch === newline) line++;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; quoteLine = line; continue; }
    if (ch === delimiter) { row.push(field); field = ''; continue; }
    if (ch === newline) {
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

  if (rows.length) rows[0] = rows[0].map((h) => h.trim().toLowerCase());
  return { delimiter, newline, mixed, rows };
}

/**
 * CSV text → one record per data row, keyed by column name.
 * @param {string} raw
 * @returns {Record<string, string>[]}
 */
export function parseCsv(raw) {
  const { rows } = csvTable(raw);
  if (rows.length < 2) throw badRequest('CSV has no data rows');

  const headers = rows[0];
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
/** NUL, or the mark a failed text conversion leaves behind: the real address is not known. */
export const damagedRe = /[\0\ufffd]/;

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
    if (!emailRe.test(rec._email) || damagedRe.test(rec._email)) { invalid++; continue; }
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

/** @param {unknown} value @param {string} [delimiter] */
const csvCell = (value, delimiter = ',') => {
  const text = neutralise(String(value ?? ''));
  return /["\n\r]/.test(text) || text.includes(delimiter) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * One recipient as a CSV line (no line break) under the given columns.
 * @param {string[]} columns
 * @param {Recipient} rec
 * @param {string} [delimiter]
 * @returns {string}
 */
export function csvRow(columns, rec, delimiter = ',') {
  return columns.map((col) => {
    const key = col.toLowerCase();
    if (Object.hasOwn(rec, key)) return rec[key];
    if (EMAIL_KEYS.includes(key)) return rec._email;
    if (NAME_KEYS.includes(key)) return rec._name;
    if (COMPANY_KEYS.includes(key)) return rec._company;
    return '';
  }).map((value) => csvCell(value, delimiter)).join(delimiter);
}

/**
 * Writes recipients back out as an RFC 4180 CSV with explicit columns and formula neutralisation.
 * @param {string[]} columns
 * @param {Recipient[]} recipients
 * @returns {string}
 */
export function csvRowsToCsv(columns, recipients) {
  const cols = columns.length ? columns : ['email', 'name', 'company'];
  const lines = [cols.map((col) => csvCell(col)).join(',')];
  for (const rec of recipients) lines.push(csvRow(cols, rec));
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
