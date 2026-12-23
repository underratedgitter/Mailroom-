// Public signup with double opt-in.
//
// A visitor submits an address; Mailroom mails a signed link; only opening
// that link and pressing Confirm adds the address to the list. The token is
// stateless (an HMAC over the address and an expiry), so nothing is stored for
// an address that never confirms.
//
// Confirmation tokens are signed with a key derived from the unsubscribe
// secret for this one purpose, so an unsubscribe link cannot confirm a
// signup and a confirmation link cannot unsubscribe anyone.
//
// The mailed token only opens the confirmation page. The form on that page
// carries a second token, marked as shown and bound to the notice and list it
// was rendered with; only that one subscribes, so the consent record can never
// name a notice the person did not see.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { signupPathProblem } from './config.mjs';
import { columnRoles, csvRowsToCsv, emailRe, parseRecipients } from './core.mjs';
import { csvRow, csvTable } from './engine/recipients.mjs';
import { errMsg } from './errors.mjs';

export const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 100;
const PURPOSE = 'mailroom-signup-confirm-v1';
const NEW_LIST_COLUMNS = ['email', 'name', 'subscribed', 'consent_source', 'consent_notice'];

/** @param {unknown} value */
const cleanName = (value) => String(value ?? '').replace(/\p{Cc}+/gu, ' ').trim().slice(0, MAX_NAME_LENGTH);

/** @param {string} secret */
const keyFor = (secret) => createHmac('sha256', secret).update(PURPOSE).digest();

/**
 * The mailbox an address really delivers to, for limiting mail per inbox:
 * "+tag" suffixes are dropped everywhere and dots too at Gmail.
 * @param {string} email
 */
export function mailboxKey(email) {
  const [local, domain] = email.trim().toLowerCase().split('@');
  const gmail = domain === 'gmail.com' || domain === 'googlemail.com';
  const base = local.split('+')[0];
  return `${gmail ? base.replaceAll('.', '') : base}@${gmail ? 'gmail.com' : domain}`;
}

/**
 * Whether the text can be mailed and is short enough to be a real address.
 * @param {string} email
 */
export const isSignupAddress = (email) => email.length <= MAX_EMAIL_LENGTH && emailRe.test(email);

/**
 * What a person agrees to, as a short keyed digest for the token.
 * @param {string} list the signup list's file name
 * @param {string} notice
 * @param {string} secret
 */
export const consentTerms = (list, notice, secret) =>
  createHmac('sha256', keyFor(secret)).update(JSON.stringify([list, notice])).digest('base64url').slice(0, 22);

/**
 * @param {unknown} email
 * @param {unknown} secret
 * @param {{ name?: string, now?: number, ttlMs?: number, expires?: number, source?: string, terms?: string, shown?: boolean }} [options]
 *   `source` is the site the form was on, `terms` a consentTerms() digest, and
 *   `shown` marks the token of a confirmation page that displayed those terms
 * @returns {string} the token, or '' when the address or secret is unusable
 */
export function signConfirmToken(email, secret, { name = '', now = Date.now(), ttlMs = CONFIRM_TTL_MS, expires = now + ttlMs, source = '', terms = '', shown = false } = {}) {
  const address = String(email ?? '').trim().toLowerCase();
  const key = String(secret ?? '').trim();
  if (!isSignupAddress(address) || !key) return '';
  const payload = Buffer.from(JSON.stringify({ e: address, n: cleanName(name), x: expires, s: source, t: terms, p: shown }), 'utf8').toString('base64url');
  return `${payload}.${createHmac('sha256', keyFor(key)).update(payload).digest('base64url')}`;
}

/**
 * @param {unknown} token
 * @param {string[]} secrets the current secret first, then any previous ones
 * @param {number} [now]
 * @returns {{ email: string, name: string, expired: boolean, expires: number, source: string, terms: string, shown: boolean } | null}
 *   null when the token is not ours; links mailed by earlier versions have no source or terms
 */
export function verifyConfirmToken(token, secrets, now = Date.now()) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payload, sig] = parts;
  const given = Buffer.from(sig);
  const signed = secrets.map((s) => String(s ?? '').trim()).filter(Boolean).some((secret) => {
    const expected = Buffer.from(createHmac('sha256', keyFor(secret)).update(payload).digest('base64url'));
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!signed) return null;
  try {
    const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof body?.e !== 'string' || !isSignupAddress(body.e) || !Number.isFinite(body.x)) return null;
    return {
      email: body.e,
      name: cleanName(body.n),
      expired: now > body.x,
      expires: body.x,
      source: String(body.s ?? ''),
      terms: String(body.t ?? ''),
      shown: body.p === true,
    };
  } catch {
    return null;
  }
}

/**
 * @param {string} raw the list file's text
 * @param {string} address lower-cased
 */
function hasMember(raw, address) {
  try {
    return parseRecipients(raw).recipients.some((member) => member._email.toLowerCase() === address);
  } catch {
    return false; // a header and nothing else
  }
}

/**
 * @param {string} raw
 * @returns {ReturnType<typeof csvTable>}
 */
function readTable(raw) {
  let table;
  try {
    table = csvTable(raw);
  } catch (err) {
    // Not the visitor's mistake: keep it a server error, so it is logged and not shown to them.
    throw new Error(`Cannot read the signup list: ${errMsg(err)}`, { cause: err });
  }
  // Rows hidden behind a lone CR would be missed when looking for the address.
  if (table.mixed) throw new Error('Cannot read the signup list: it mixes line endings (lone CR and LF). Save it again as CSV');
  return table;
}

/**
 * Replaces the list in one step, so a process that stops midway leaves either
 * the old list or the new one, never half a row. Links are followed and the
 * file keeps its permissions. The temporary file is always a new one with a
 * random name, so a file or link planted in a shared folder is never written to.
 * @param {string} listPath
 * @param {string | Buffer} content
 */
function replaceList(listPath, content) {
  const exists = existsSync(listPath);
  const target = exists ? realpathSync(listPath) : listPath;
  const mode = exists ? statSync(target).mode & 0o777 : undefined;
  const staging = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(staging, 'wx', mode ?? 0o666);
  try {
    try {
      if (mode !== undefined) fchmodSync(fd, mode); // the umask may have narrowed it
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(staging, target);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}

/**
 * Adds a confirmed subscriber to a list, creating it when missing. An existing
 * list keeps its own columns and delimiter; the address and name go where the
 * email and name columns are, and columns it does not share with a new list
 * stay blank. Nothing here awaits, so confirmations handled by one server
 * cannot interleave between the membership check and the write.
 * @param {string} listPath
 * @param {string} email
 * @param {string} [name]
 * @param {Date} [at]
 * @param {{ source?: string, notice?: string, suppressionPath?: string }} [options] the site the form was on, the
 *   notice shown on the confirmation page, and the do-not-email list this must not be
 * @returns {'added' | 'already'}
 */
export function addSubscriber(listPath, email, name = '', at = new Date(), { source = '', notice = '', suppressionPath = '' } = {}) {
  // Checked at startup too, but links can change while the server runs.
  const problem = suppressionPath && signupPathProblem(listPath, suppressionPath);
  if (problem) throw new Error(problem);
  const address = email.trim().toLowerCase();
  const bytes = existsSync(listPath) ? readFileSync(listPath) : Buffer.alloc(0);
  const raw = bytes.toString('utf8');
  const record = { _email: address, _name: cleanName(name), _company: '', subscribed: at.toISOString(), consent_source: source, consent_notice: notice };

  if (!raw.trim()) {
    mkdirSync(dirname(listPath), { recursive: true });
    replaceList(listPath, csvRowsToCsv(NEW_LIST_COLUMNS, [record]));
    return 'added';
  }

  const { delimiter, newline, rows: [columns = []] } = readTable(raw);
  if (!columnRoles(columns).some((column) => column.role === 'email')) {
    throw new Error('The signup list has no email column; it must be a CSV with an email header');
  }
  if (hasMember(raw, address)) return 'already';

  // The existing bytes are kept as they are, whatever encoding they are in.
  const row = csvRow(columns, record, delimiter);
  replaceList(listPath, Buffer.concat([bytes, Buffer.from(`${raw.endsWith(newline) ? '' : newline}${row}${newline}`)]));
  return 'added';
}

/**
 * Whether the address is already on the list.
 * @param {string} listPath
 * @param {string} email
 */
export function isSubscribed(listPath, email) {
  return existsSync(listPath) && hasMember(readFileSync(listPath, 'utf8'), email.trim().toLowerCase());
}
