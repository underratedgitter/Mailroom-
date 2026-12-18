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

import { createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { columnRoles, csvRowsToCsv, emailRe, parseRecipients } from './core.mjs';

export const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 100;
const PURPOSE = 'mailroom-signup-confirm-v1';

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
 * @param {unknown} email
 * @param {unknown} secret
 * @param {{ name?: string, now?: number, ttlMs?: number }} [options]
 * @returns {string} the token, or '' when the address or secret is unusable
 */
export function signConfirmToken(email, secret, { name = '', now = Date.now(), ttlMs = CONFIRM_TTL_MS } = {}) {
  const address = String(email ?? '').trim().toLowerCase();
  const key = String(secret ?? '').trim();
  if (!isSignupAddress(address) || !key) return '';
  const payload = Buffer.from(JSON.stringify({ e: address, n: cleanName(name), x: now + ttlMs }), 'utf8').toString('base64url');
  return `${payload}.${createHmac('sha256', keyFor(key)).update(payload).digest('base64url')}`;
}

/**
 * @param {unknown} token
 * @param {string[]} secrets the current secret first, then any previous ones
 * @param {number} [now]
 * @returns {{ email: string, name: string, expired: boolean } | null} null when the token is not ours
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
    return { email: body.e, name: cleanName(body.n), expired: now > body.x };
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
 * Appends a confirmed subscriber to a comma separated list, creating it when
 * missing. An existing list keeps its own columns; the address and name go
 * where the email and name columns are, and the rest stay blank.
 * @param {string} listPath
 * @param {string} email
 * @param {string} [name]
 * @param {Date} [at]
 * @returns {'added' | 'already'}
 */
export function addSubscriber(listPath, email, name = '', at = new Date()) {
  const address = email.trim().toLowerCase();
  const raw = existsSync(listPath) ? readFileSync(listPath, 'utf8') : '';
  const record = { _email: address, _name: cleanName(name), _company: '', subscribed: at.toISOString() };

  if (!raw.trim()) {
    mkdirSync(dirname(listPath), { recursive: true });
    writeFileSync(listPath, csvRowsToCsv(['email', 'name', 'subscribed'], [record]));
    return 'added';
  }

  const header = raw.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0];
  const columns = header.split(',').map((cell) => cell.trim().replace(/^"(.*)"$/, '$1').trim().toLowerCase());
  if (!columnRoles(columns).some((column) => column.role === 'email')) {
    throw new Error('The signup list has no email column; it must be a comma separated CSV with an email header');
  }
  if (hasMember(raw, address)) return 'already';

  const row = csvRowsToCsv(columns, [record]).split('\n')[1];
  appendFileSync(listPath, `${raw.endsWith('\n') ? '' : '\n'}${row}\n`);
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
