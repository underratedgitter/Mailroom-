// SMTP configuration and the headers every message carries.
//
// EMAIL_FROM is preferred, then SMTP_FROM, then the authenticated account.
// Port 465 is implicit TLS; 587 and 25 require STARTTLS. A local MTA on
// localhost needs no credentials.
//
// Bulk-sender headers (Gmail/Yahoo rules, RFC 8058):
//   EMAIL_REPLY_TO       Reply-To address; also the default unsubscribe mailbox
//   UNSUBSCRIBE_MAILTO   unsubscribe mailbox if it should differ from the above
//                        (default: Reply-To, else the From address)
//   MAILROOM_PUBLIC_URL  https:// origin of this Mailroom server for signed
//                        per-recipient /unsubscribe?token=... links
//   UNSUBSCRIBE_URL      external https:// endpoint you host that accepts a
//                        one-click POST; {email} is replaced with the recipient

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** Signs an HMAC-SHA256 unsubscribe token binding a normalized email address.
 * @param {unknown} email
 * @param {unknown} secret
 * @returns {string}
 */
export function signUnsubscribeToken(email, secret) {
  const normalized = String(email ?? '').trim().toLowerCase();
  const key = String(secret ?? '').trim();
  if (!SIMPLE_EMAIL_RE.test(normalized) || !key) return '';
  const payload = Buffer.from(JSON.stringify({ e: normalized }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/** Verifies an unsubscribe token against the current secret and optional previous secrets, returning `{ email }` or `null`.
 * @param {unknown} token
 * @param {unknown} secret
 * @param {string | string[]} [previousSecrets]
 * @returns {{ email: string } | null}
 */
export function verifyUnsubscribeToken(token, secret, previousSecrets = []) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payload, sig] = parts;
  const actualBuf = Buffer.from(sig);
  const extra = Array.isArray(previousSecrets) ? previousSecrets : [previousSecrets];
  // The current secret is used whole, exactly as signing uses it; only the
  // previous-secret list is comma or line separated.
  const keys = [
    String(secret ?? '').trim(),
    ...extra.flatMap((entry) => String(entry ?? '').split(/[\r\n,]+/)).map((entry) => entry.trim()),
  ].filter(Boolean);
  if (!keys.length) return null;

  const matched = keys.some((key) => {
    const expected = createHmac('sha256', key).update(payload).digest('base64url');
    const expectedBuf = Buffer.from(expected);
    return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  });
  if (!matched) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const email = String(data?.e || '').trim().toLowerCase();
    return SIMPLE_EMAIL_RE.test(email) ? { email } : null;
  } catch {
    return null;
  }
}

/**
 * @typedef {{
 *   host: string,
 *   port: number,
 *   secure: boolean,
 *   requireTLS: boolean,
 *   user: string,
 *   pass: string,
 *   from: string,
 *   replyTo: string,
 *   unsubscribeMailto?: string,
 *   unsubscribeUrl: string,
 *   publicUrl?: string,
 *   unsubscribeSecret?: string,
 *   isLocal: boolean,
 *   configured: boolean,
 *   provider: 'smtp' | 'ses',
 *   ses: import('./ses.mjs').SesConfig,
 *   socketTimeout?: number,
 *   maxPerHour?: string,
 *   maxPerDomainPerHour?: string,
 *   maxPerDay?: string,
 * }} SmtpConfig
 */

/** @typedef {{ 'List-Unsubscribe'?: string, 'List-Unsubscribe-Post'?: string }} MailHeaders */
/** @typedef {{ messageId: string, date: Date, replyTo?: string, headers: MailHeaders }} BulkFields */

/**
 * `Desk <desk@example.com>` -> `desk@example.com`.
 * @param {unknown} value
 * @returns {string}
 */
export function bareAddress(value) {
  const text = String(value ?? '').trim();
  const angled = text.match(/<([^<>]+)>\s*$/);
  return (angled ? angled[1] : text).trim();
}

/**
 * The part after the last at-sign, lower-cased; empty when there is none.
 * @param {unknown} value
 * @returns {string}
 */
export function addressDomain(value) {
  const address = bareAddress(value);
  const at = address.lastIndexOf('@');
  return at > 0 ? address.slice(at + 1).toLowerCase() : '';
}

/**
 * The settings a send still needs; a local relay needs none.
 * @param {SmtpConfig} cfg
 * @returns {string[]}
 */
export function missingSmtpFields(cfg) {
  if (cfg.provider === 'ses') {
    return [
      ['SES_REGION', cfg.ses.region],
      ['AWS_ACCESS_KEY_ID', cfg.ses.accessKeyId],
      ['AWS_SECRET_ACCESS_KEY', cfg.ses.secretAccessKey],
    ].filter(([, value]) => !value).map(([name]) => name);
  }
  if (cfg.isLocal) return [];
  /** @type {string[]} */
  const missing = [];
  if (!cfg.user) missing.push('SMTP_USER');
  if (!cfg.pass) missing.push('SMTP_PASS');
  return missing;
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {SmtpConfig}
 */
export function resolveSmtpConfig(env = process.env) {
  const user = (env.SMTP_USER || env.GMAIL_USER || '').trim();
  // Strip internal/surrounding whitespace (Google shows App Passwords in
  // 4-character groups, which are easy to paste with spaces).
  const pass = (env.SMTP_PASS || env.GMAIL_PASS || '').replace(/\s+/g, '');
  const host = env.SMTP_HOST || 'smtp.gmail.com';
  const port = parseInt(env.SMTP_PORT || '465', 10);

  const secure = env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : port === 465;
  const isLocal = host === 'localhost' || host === '127.0.0.1';
  const requireTLS = !secure && !isLocal;
  const from = env.EMAIL_FROM || env.SMTP_FROM || user;
  const replyTo = (env.EMAIL_REPLY_TO || '').trim();
  const provider = (env.MAILROOM_SEND_PROVIDER || '').trim().toLowerCase() === 'ses' ? 'ses' : 'smtp';
  const ses = {
    region: (env.SES_REGION || env.AWS_REGION || '').trim(),
    accessKeyId: (env.AWS_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: (env.AWS_SECRET_ACCESS_KEY || '').trim(),
    sessionToken: (env.AWS_SESSION_TOKEN || '').trim(),
    configurationSet: (env.SES_CONFIGURATION_SET || '').trim(),
    endpoint: (env.SES_ENDPOINT || '').trim(),
  };

  return {
    host,
    port,
    secure,
    requireTLS,
    user,
    pass,
    from,
    replyTo,
    unsubscribeMailto: (env.UNSUBSCRIBE_MAILTO || '').trim(),
    unsubscribeUrl: (env.UNSUBSCRIBE_URL || '').trim(),
    publicUrl: (env.MAILROOM_PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    unsubscribeSecret: String(env.MAILROOM_UNSUBSCRIBE_SECRET || '').trim(),
    isLocal,
    provider,
    ses,
    configured: provider === 'ses'
      ? Boolean(ses.region && ses.accessKeyId && ses.secretAccessKey)
      : Boolean((user && pass) || isLocal),
  };
}

/**
 * Splits MAILROOM_UNSUBSCRIBE_PREVIOUS_SECRET for key rotation grace windows.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function previousUnsubscribeSecrets(env = process.env) {
  return String(env.MAILROOM_UNSUBSCRIBE_PREVIOUS_SECRET || '')
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Why an UNSUBSCRIBE_URL cannot be used, or null (empty means none).
 * @param {string} url
 * @returns {string | null}
 */
export function unsubscribeUrlIssue(url) {
  if (!url) return null;
  if (!/^https:\/\/[^\s<>]+$/i.test(url) || !URL.canParse(url)) {
    return 'UNSUBSCRIBE_URL must be an https:// URL with no spaces (RFC 8058 one-click needs HTTPS).';
  }
  const { username, password } = new URL(url);
  return username || password ? 'UNSUBSCRIBE_URL must not contain credentials.' : null;
}

/**
 * Why MAILROOM_PUBLIC_URL cannot be used, or null (empty means none).
 * @param {string} url
 * @returns {string | null}
 */
export function publicUrlIssue(url) {
  if (!url) return null;
  if (!/^https:\/\/[^\s<>?#]+$/i.test(url)) {
    return 'MAILROOM_PUBLIC_URL must be an https:// URL with no spaces, query, or hash (RFC 8058 one-click needs HTTPS).';
  }
  try {
    const { username, password } = new URL(url);
    return username || password ? 'MAILROOM_PUBLIC_URL must not contain credentials.' : null;
  } catch {
    return 'MAILROOM_PUBLIC_URL is not a valid https:// URL.';
  }
}

/**
 * Why this configuration cannot send compliant mail, or null when it can.
 * @param {SmtpConfig} cfg
 * @returns {string | null}
 */
export function configIssue(cfg) {
  if (!addressDomain(cfg.from)) {
    return 'EMAIL_FROM must be a full address such as news@example.com: Message-ID and unsubscribe headers are built from its domain.';
  }
  return unsubscribeUrlIssue(cfg.unsubscribeUrl) || publicUrlIssue(cfg.publicUrl || '');
}

const SECOND_LEVEL_SUFFIX = /^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/;

/**
 * The domain DMARC's relaxed alignment compares ("mail.example.co.uk" →
 * "example.co.uk"). Covers the common two-part suffixes, not the whole public
 * suffix list: this only decides whether to show a warning.
 * @param {string} domain
 * @returns {string}
 */
function organizationalDomain(domain) {
  const labels = domain.toLowerCase().split('.');
  return labels.slice(SECOND_LEVEL_SUFFIX.test(labels.slice(-2).join('.')) ? -3 : -2).join('.');
}

const MAILBOX_PROVIDERS = new Set([
  'aol.com', 'gmail.com', 'googlemail.com', 'hotmail.com', 'icloud.com', 'live.com', 'me.com', 'msn.com', 'outlook.com', 'yahoo.com',
]);

// Gmail and Yahoo ask bulk senders, from about this many messages a day, for
// one-click unsubscribe.
const BULK_SENDER_MESSAGES = 5000;

/**
 * Problems with the sender setup that make large providers reject or junk
 * bulk mail although the SMTP server accepts it.
 * @param {SmtpConfig} cfg
 * @param {number} recipients how many messages the campaign would send
 * @returns {{ code: string, message: string }[]}
 */
export function senderWarnings(cfg, recipients) {
  const from = addressDomain(cfg.from);
  if (cfg.isLocal || !from) return [];
  /** @type {{ code: string, message: string }[]} */
  const warnings = [];
  const login = cfg.provider === 'smtp' ? addressDomain(cfg.user) : '';
  if (login && organizationalDomain(login) !== organizationalDomain(from)) {
    warnings.push({
      code: 'sender-alignment',
      message: `From uses ${from} but you sign in as ${login}. Unless your provider signs with DKIM for ${from}, DMARC fails and Gmail and Yahoo may reject the mail.`,
    });
  } else if (!login && MAILBOX_PROVIDERS.has(from)) {
    warnings.push({
      code: 'sender-alignment',
      message: `From uses ${from}, which only that provider can sign for, so DMARC fails through another mail service. Send from a domain you control.`,
    });
  }
  if (recipients >= BULK_SENDER_MESSAGES && !cfg.unsubscribeUrl && !(cfg.publicUrl && cfg.unsubscribeSecret)) {
    warnings.push({
      code: 'no-one-click',
      message: `No one-click unsubscribe: Gmail and Yahoo require it from senders of about ${BULK_SENDER_MESSAGES.toLocaleString('en-US')} messages a day. Set MAILROOM_PUBLIC_URL or UNSUBSCRIBE_URL.`,
    });
  }
  return warnings;
}

/**
 * `mailto:` link to the unsubscribe mailbox (UNSUBSCRIBE_MAILTO, else Reply-To, else From), or ''.
 * @param {SmtpConfig} cfg
 * @returns {string}
 */
function unsubscribeMailtoLink(cfg) {
  const mailbox = bareAddress(cfg.unsubscribeMailto || cfg.replyTo || cfg.from);
  if (!mailbox) return '';
  const at = mailbox.lastIndexOf('@');
  return `mailto:${encodeURIComponent(mailbox.slice(0, at))}${mailbox.slice(at)}?subject=unsubscribe`;
}

/**
 * @param {SmtpConfig} cfg
 * @param {string} to
 * @returns {string}
 */
const unsubscribeUrlFor = (cfg, to) => cfg.unsubscribeUrl.replaceAll('{email}', encodeURIComponent(to));

/**
 * @param {SmtpConfig} cfg
 * @param {string} to
 * @returns {string}
 */
function signedUnsubscribeUrlFor(cfg, to) {
  if (!cfg.publicUrl || !cfg.unsubscribeSecret) return '';
  const token = signUnsubscribeToken(to, cfg.unsubscribeSecret);
  return token ? `${cfg.publicUrl}/unsubscribe?token=${encodeURIComponent(token)}` : '';
}

/**
 * @param {SmtpConfig} cfg
 * @param {string} to
 * @returns {string}
 */
function httpUnsubscribeTarget(cfg, to) {
  return cfg.unsubscribeUrl ? unsubscribeUrlFor(cfg, to) : signedUnsubscribeUrlFor(cfg, to);
}

/**
 * What `{{unsubscribe_url}}` stands for: the hosted URL for this recipient, else the mailto link; '' when neither exists.
 * @param {SmtpConfig} cfg
 * @param {string} to
 * @returns {string}
 */
export function unsubscribeLink(cfg, to) {
  return httpUnsubscribeTarget(cfg, to) || unsubscribeMailtoLink(cfg);
}

/**
 * Message-ID, Date, Reply-To and List-Unsubscribe fields for one recipient.
 * The Message-ID is unique per message and on the sender's own domain.
 * @param {SmtpConfig} cfg
 * @param {string} to
 * @returns {BulkFields}
 */
export function bulkFields(cfg, to) {
  /** @type {string[]} */
  const targets = [];
  /** @type {MailHeaders} */
  const headers = {};
  const httpsTarget = httpUnsubscribeTarget(cfg, to);
  if (httpsTarget) {
    targets.push(`<${httpsTarget}>`);
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  const mailto = unsubscribeMailtoLink(cfg);
  if (mailto) targets.push(`<${mailto}>`);
  if (targets.length) headers['List-Unsubscribe'] = targets.join(', ');

  return {
    messageId: `<${randomUUID()}@${addressDomain(cfg.from)}>`,
    date: new Date(),
    ...(cfg.replyTo ? { replyTo: cfg.replyTo } : {}),
    headers,
  };
}
