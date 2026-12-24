#!/usr/bin/env node
/**
 * Mailroom web server.
 *
 *   mailroom                  → http://127.0.0.1:4173
 *   mailroom --port 5000 --open
 *   GUI_HOST=0.0.0.0 MAILROOM_TLS_CERT=cert.pem MAILROOM_TLS_KEY=key.pem
 *   GUI_HOST=0.0.0.0 MAILROOM_ALLOW_INSECURE=1 MAILROOM_TRUST_PROXY=1 (plain HTTP behind a TLS proxy)
 *
 * A single process serving one page and a small JSON API, driving the same
 * engine as the CLI (src/lib/core.mjs). SMTP details live in a config file
 * (./.env or ~/.mailroom/config.env) that the setup screen can write — no
 * hand editing and no `--env-file` requirement. API endpoints live under
 * `src/routes/`, plus public `GET|POST /unsubscribe`; file paths are
 * restricted to `data/` and `templates/`.
 */

import './lib/require-node.mjs';
import http from 'node:http';
import https from 'node:https';
import { createLoginLimiter, createSessionStore, hashPassword, parseCookies, parsePasswordHash, verifyPassword } from './lib/auth.mjs';
import { defaultAuditPath } from './lib/audit.mjs';
import { createUserStore, defaultUsersPath, FIRST_ADMIN, MAX_PASSWORD_LENGTH, normalizeUsername } from './lib/users.mjs';
import { loadConfig, assertConfig, configProblems, workspaceRoot } from './lib/config.mjs';
import { allowedTopics } from './lib/sns.mjs';
import { errMsg, errCode, errStatus, httpError } from './lib/errors.mjs';
import { dispatchApi, fail, json, readJson } from './routes/index.mjs';
import { BUNDLED_TEMPLATES, rel as relInScope } from './routes/templates.mjs';
import { runningJob } from './routes/send.mjs';
import { startScheduler, stopScheduler, isTicking, isSchedulerRunning, isSchedulerPaused, isScheduleStorageHealthy, queuedLists } from './routes/schedule.mjs';
import { readFileSync, existsSync, cpSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMailer,
  escapeHtml,
  defaultLogPath,
  defaultSuppressionPath,
  loadOrCreateUnsubscribeSecret,
  signupListPath,
  verifyUnsubscribeToken,
  addSuppressed,
  isSuppressed,
  isSuppressionStorageHealthy,
  loadSuppressed,
  SuppressionReadError,
  resolveSmtpConfig,
  SIGNAL_EXIT,
  describeInterruption,
} from './lib/core.mjs';
import { missingSmtpFields, previousUnsubscribeSecrets } from './lib/mailer.mjs';
import { addSubscriber, consentTerms, isSignupAddress, isSubscribed, mailboxKey, signConfirmToken, verifyConfirmToken } from './lib/signup.mjs';

/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('node:http').ServerResponse} ServerResponse */
/** @typedef {import('node:http').Server | import('node:https').Server} WebServer */
/** @typedef {import('node:net').AddressInfo | string | null} ListenAddress */
/** @typedef {import('./lib/core.mjs').CampaignRunSummary} CampaignRunSummary */
/** @typedef {import('./routes/index.mjs').ServerState} ServerState */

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
const STATE_ROOT = workspaceRoot();
const DATA_DIR = join(STATE_ROOT, 'data');
const TEMPLATE_DIR = join(STATE_ROOT, 'templates');
const LOG_PATH = defaultLogPath();
const SUPPRESSION_PATH = defaultSuppressionPath();
// Public signup is off unless a list is named (config.mjs checks the name).
const SIGNUP_PATH = signupListPath();
const SIGNUP_LIST = basename(SIGNUP_PATH);
// Shown where people sign up and confirm, and saved with each new subscriber.
// The text is compared and recorded exactly as it is displayed.
const SIGNUP_NOTICE = String(process.env.MAILROOM_SIGNUP_NOTICE || '').replace(/\s+/g, ' ').trim();
const SIGNUP_NOTICE_HTML = SIGNUP_NOTICE ? `<p>${escapeHtml(SIGNUP_NOTICE)}</p>` : '';
const SCHEDULE_PATH = resolve(process.env.SCHEDULE_FILE || join(STATE_ROOT, 'logs', 'schedule.json'));
// A schedule that came due while the server was off is sent if it is at most
// this late; later than that it is parked as "missed" for a human to decide.
const GRACE_MS = Number(process.env.SCHEDULE_GRACE_MS || 30 * 60 * 1000);
const TICK_MS = Number(process.env.SCHEDULER_INTERVAL_MS || 15000);
const PAUSE_SCHEDULER = process.env.MAILROOM_PAUSE_SCHEDULER === '1';

const PORT = Number(process.env.GUI_PORT || 4173);
const HOST = process.env.GUI_HOST || '127.0.0.1';

// HTTPS is optional. Point both variables at PEM files to serve the app over
// TLS; sessions then get the Secure cookie flag. A lone variable is a
// misconfiguration and is refused at startup rather than silently downgraded.
const TLS_CERT_PATH = String(process.env.MAILROOM_TLS_CERT || '').trim();
const TLS_KEY_PATH = String(process.env.MAILROOM_TLS_KEY || '').trim();
const TLS_ON = Boolean(TLS_CERT_PATH && TLS_KEY_PATH);
export const tlsEnabled = TLS_ON;

// Plain HTTP is safe only on loopback. A non-loopback bind sends SMTP
// passwords and session cookies over the network, so it needs TLS or a
// deliberate acknowledgement (a trusted proxy terminating TLS in front).
const ALLOW_INSECURE = /^(1|true|yes)$/i.test(String(process.env.MAILROOM_ALLOW_INSECURE || '').trim());

/** @param {string} host */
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
    throw new Error(`Cannot read the TLS certificate or key: ${errMsg(err)}`, { cause: err });
  }
}

/** @param {string} host */
function assertBindingIsSafe(host) {
  if (hashError) throw hashError;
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
      'Set MAILROOM_PASSWORD_HASH (or MAILROOM_PASSWORD) to a long passphrase before binding beyond loopback.',
      'Create a hash with: node src/lib/auth.mjs',
    ].join('\n  '));
  }
}

// Loopback addresses the page is allowed to arrive through. Anything else is
// a DNS-rebinding attempt: a public hostname pointed at 127.0.0.1 would let a
// web page drive this server with the stored SMTP credentials.
const LOOPBACK = isLoopbackHost(HOST);
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
  ...(process.env.GUI_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
]);

// A page on another site can still POST here (a form or a no-cors fetch is
// not stopped by CORS), and the request would carry this install's SMTP
// credentials. Browsers always attach Origin to a cross-site POST, so any
// origin that is not one of our own names is refused. `Origin: null`
// (sandboxed iframe, file://) is refused too — it is not in the set.
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].flatMap((h) => [`http://${h}`, `https://${h}`]));

function publicUrlConfig() {
  const raw = (process.env.MAILROOM_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  try {
    if (!raw) return { host: '', origin: '', unsubPath: '', basePath: '' };
    const u = new URL(raw);
    const base = u.pathname.replace(/\/+$/, '');
    return {
      host: u.host.toLowerCase(),
      origin: u.origin.toLowerCase(),
      unsubPath: base ? `${base}/unsubscribe` : '',
      basePath: base,
    };
  } catch {
    return { host: '', origin: '', unsubPath: '', basePath: '' };
  }
}

/**
 * Which public signup page a path is (also under the public URL's own path),
 * or '' when signup is off or the path is something else.
 * @param {string} pathname
 * @returns {'form' | 'confirm' | ''}
 */
function signupRoute(pathname) {
  if (!SIGNUP_PATH) return '';
  const { basePath } = publicUrlConfig();
  const local = basePath && pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : pathname;
  return local === '/subscribe' ? 'form' : local === '/subscribe/confirm' ? 'confirm' : '';
}

/** @param {string} pathname */
const isUnsubscribePath = (pathname) => {
  const { unsubPath } = publicUrlConfig();
  return pathname === '/unsubscribe' || (unsubPath !== '' && pathname === unsubPath);
};

/** @param {IncomingMessage} req @param {string} pathname */
const hasWebhookCredentials = (req, pathname) => {
  if (req.method !== 'POST' || pathname !== '/api/webhooks/bounces') return false;
  if (!String(process.env.MAILROOM_WEBHOOK_SECRET || '').trim()) return false;
  return Boolean(req.headers.authorization || req.headers['x-mailroom-signature'] || req.headers['x-hub-signature-256']);
};

// ── Accounts and the password gate ───────────────────────────────────
// Loopback-only installs need none. A Docker or LAN install must set a
// password or anyone on the network can send with these credentials.
// Accounts (admin or editor) live in users.json next to the send log. The
// first start with MAILROOM_PASSWORD_HASH (see src/lib/auth.mjs) or a
// plaintext MAILROOM_PASSWORD turns that password into the first admin
// account ("admin"); once any account exists the variable is no longer used.
const PASSWORD = String(process.env.MAILROOM_PASSWORD || '');
const PASSWORD_HASH = String(process.env.MAILROOM_PASSWORD_HASH || '').trim();
const USERS_PATH = defaultUsersPath();
const AUDIT_PATH = defaultAuditPath();

// A damaged user file refuses to start, like a damaged hash: guessing could
// open the app or lock everyone out. The configured hash only matters while it
// still has to seed the first account.
const users = createUserStore(USERS_PATH);
/** @type {unknown} */
let hashError = users.problem ? new Error(users.problem) : null;
if (PASSWORD_HASH && users.size() === 0) {
  try { parsePasswordHash(PASSWORD_HASH); } catch (err) { hashError ??= err; }
}
const AUTH_ON = PASSWORD_HASH.length > 0 || PASSWORD.length > 0 || users.size() > 0;

/** Turns the configured password into the first admin when no account exists yet. */
async function seedFirstAdmin() {
  if (users.size() > 0 || !(PASSWORD_HASH || PASSWORD)) return;
  await users.add({ username: FIRST_ADMIN, role: 'admin', hash: PASSWORD_HASH || await hashPassword(PASSWORD) });
}

// Checked for names that do not exist, so a wrong name costs the same time as a wrong password.
/** @type {Promise<string> | null} */
let unknownUserHash = null;

// Behind a reverse proxy that terminates TLS, the proxy's X-Forwarded-* headers
// say how the browser really connected. They are honoured only when asked for:
// otherwise any client could claim to be on HTTPS or spoof its address.
const TRUST_PROXY = /^(1|true|yes)$/i.test(String(process.env.MAILROOM_TRUST_PROXY || '').trim());
/** @param {IncomingMessage} req @param {string} name */
const lastForwarded = (req, name) => (String(req.headers[name] || '').split(',').pop() ?? '').trim();
/** @param {IncomingMessage} req @param {string} name */
const firstForwarded = (req, name) => (String(req.headers[name] || '').split(',')[0] ?? '').trim();

/** @param {IncomingMessage} req */
const isSecureRequest = (req) => TLS_ON || (TRUST_PROXY && firstForwarded(req, 'x-forwarded-proto').toLowerCase() === 'https');
/** @param {IncomingMessage} req */
const clientIp = (req) => (TRUST_PROXY && lastForwarded(req, 'x-forwarded-for')) || req.socket.remoteAddress || 'local';

const COOKIE = 'mr_session';
const DEFAULT_SESSION_SECONDS = 12 * 60 * 60;
const configuredTtl = Number(process.env.MAILROOM_SESSION_TTL_SECONDS);
const SESSION_SECONDS = Number.isFinite(configuredTtl) && configuredTtl > 0 ? Math.floor(configuredTtl) : DEFAULT_SESSION_SECONDS;
// Sessions live in memory only: restarting the server signs everyone out.
const sessions = createSessionStore({ ttlMs: SESSION_SECONDS * 1000, maxSessions: 100 });
const loginLimiter = createLoginLimiter({ windowMs: 60_000, maxAttempts: 8 });
// Caps failed logins across all addresses, so many sources cannot multiply the
// per-address allowance. While it is exceeded, every login waits, even a correct one.
const ALL_CLIENTS = '*';
const globalLoginLimiter = createLoginLimiter({ windowMs: 60_000, maxAttempts: 60 });
// Public signups send mail to whatever address is typed in, so every
// submission counts per client; mail sent counts in total and per inbox (which
// stops the form being used to flood one person's inbox).
const signupClientLimiter = createLoginLimiter({ windowMs: 10 * 60_000, maxAttempts: 5 });
const signupTotalLimiter = createLoginLimiter({ windowMs: 60 * 60_000, maxAttempts: 200 });
const signupAddressLimiter = createLoginLimiter({ windowMs: 60 * 60_000, maxAttempts: 2 });
const signupConfirmLimiter = createLoginLimiter({ windowMs: 10 * 60_000, maxAttempts: 20 });

/** @param {IncomingMessage} req @param {string} token @param {number} maxAgeSeconds */
function sessionCookie(req, token, maxAgeSeconds) {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

/** @param {IncomingMessage} req */
const sessionOf = (req) => String(parseCookies(req.headers.cookie)[COOKIE] || '');

// Scripts and styles come from our own files only. Styles also allow inline
// rules because the preview iframe is a srcdoc frame, which inherits this
// policy and shows an email whose own <style> blocks and inlined images must
// render; its sandbox attribute (no allow-scripts) is what keeps it inert.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data: https:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

/** @param {IncomingMessage} req @param {ServerResponse} res */
function setSecurityHeaders(req, res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  if (isSecureRequest(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

// SameSite=Strict already keeps the session cookie off cross-site requests;
// these checks stop a forged request from reaching the handlers at all.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** @param {IncomingMessage} req @param {string} [rawPath] @returns {string | null} */
function crossSiteReason(req, rawPath = '') {
  const origin = String(req.headers.origin || '').toLowerCase();
  if (origin) {
    let originHost = null;
    try { originHost = new URL(origin).host; } catch { /* "null" and junk are foreign */ }
    const ownHost = String((TRUST_PROXY && firstForwarded(req, 'x-forwarded-host')) || req.headers.host || '').toLowerCase();
    const { origin: publicOrigin } = publicUrlConfig();
    const publicPageOrigin = (isUnsubscribePath(rawPath) || signupRoute(rawPath) !== '') && publicOrigin && origin === publicOrigin;
    if (!ALLOWED_ORIGINS.has(origin) && !publicPageOrigin && !(originHost && originHost === ownHost)) return 'Cross-origin request refused';
  }
  // Modern browsers label every request; same-site (a sibling subdomain) is
  // still not us.
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (req.method && !SAFE_METHODS.has(req.method) && site && site !== 'same-origin' && site !== 'none') {
    return 'Cross-site request refused';
  }
  return null;
}

/**
 * @param {IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<string>}
 */
async function readSmallBody(req, limit = 8192) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * @param {string} actionPath
 * @param {string} token
 * @param {string} label
 */
const tokenForm = (actionPath, token, label) => (token
  ? `<form method="POST" action="${escapeHtml(actionPath)}"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">${escapeHtml(label)}</button></form>`
  : '');

/**
 * @param {ServerResponse} res
 * @param {number} code
 * @param {{ title: string, heading: string, message: string, token?: string, actionPath?: string }} opts
 */
function renderUnsubscribePage(res, code, { title, heading, message, token = '', actionPath = '/unsubscribe' }) {
  renderPage(res, code, { title, heading, message, form: tokenForm(actionPath, token, 'Unsubscribe') });
}

/**
 * A small standalone page for the public endpoints. `message` and `form` are HTML: callers escape what they put in.
 * @param {ServerResponse} res
 * @param {number} code
 * @param {{ title: string, heading: string, message: string, form?: string }} opts
 */
function renderPage(res, code, { title, heading, message, form = '' }) {
  const body = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: Canvas; color: CanvasText; }
  main { max-width: 440px; width: 100%; padding: 28px; border: 1px solid color-mix(in srgb, CanvasText 15%, transparent); border-radius: 12px; }
  h1 { margin: 0 0 12px; font-size: 20px; }
  p { margin: 0 0 18px; line-height: 1.5; }
  label { display: block; }
  input[type=email], input[type=text] { font: inherit; width: 100%; box-sizing: border-box; padding: 8px; margin-top: 4px; }
  button { font: inherit; font-weight: 600; padding: 10px 18px; border-radius: 8px; border: 0; background: #1d4ed8; color: #fff; cursor: pointer; }
  code { font-family: ui-monospace, monospace; word-break: break-all; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(heading)}</h1>
  <p>${message}</p>
  ${form}
</main>
</body>
</html>`;
  res.statusCode = code;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  // Under no-referrer a browser posts this page's own form with "Origin: null",
  // which crossSiteReason refuses. Other sites still get no referrer.
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

const SIGNUP_FORM = (/** @type {string} */ action) => `<form method="POST" action="${escapeHtml(action)}">
  <p><label>Email address<input type="email" name="email" required maxlength="254" autocomplete="email"></label></p>
  <p><label>Name (optional)<input type="text" name="name" maxlength="100" autocomplete="name"></label></p>
  <p style="position:absolute;left:-9999px" aria-hidden="true"><label>Leave this empty<input type="text" name="website" tabindex="-1" autocomplete="off"></label></p>
  ${SIGNUP_NOTICE_HTML}
  <button type="submit">Subscribe</button>
</form>`;

/** The digest of what a visitor agrees to now. */
const currentTerms = () => consentTerms(SIGNUP_LIST, SIGNUP_NOTICE, loadOrCreateUnsubscribeSecret());

/**
 * The site a signup form was on, as the request reported it. Only the origin
 * is known: browsers do not name the page to another site. It is not proof,
 * since anything other than a browser can send any origin, ours included.
 * @param {IncomingMessage} req
 */
function formSite(req) {
  try {
    const { protocol, origin } = new URL(String(req.headers.origin || ''));
    if (/^https?:$/.test(protocol) && origin.length <= 255) return `${origin} (unverified)`;
  } catch { /* missing or "null" */ }
  return 'unknown';
}

/**
 * Mails the confirmation link. Nothing is added to the list until it is used.
 * @param {string} email
 * @param {string} name
 * @param {string} source
 */
async function sendConfirmation(email, name, source) {
  const cfg = resolveSmtpConfig();
  const token = signConfirmToken(email, loadOrCreateUnsubscribeSecret(), { name, source, terms: currentTerms() });
  const link = `${cfg.publicUrl}/subscribe/confirm?token=${encodeURIComponent(token)}`;
  const mailer = createMailer(cfg);
  try {
    // Checked before the reply too, but an opt-out may have come in since.
    if (isSuppressed(SUPPRESSION_PATH, email)) return;
    const result = await mailer.send({
      to: email,
      subject: 'Confirm your subscription',
      html: `<p>Open this link to confirm your subscription:</p><p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>If you did not ask for this, ignore this email and nothing will happen. The link works for 24 hours.</p>`,
      assetsDir: null,
    });
    if (!result.success) console.error('[signup] confirmation mail not sent:', result.error);
  } finally {
    mailer.close();
  }
}

/**
 * The public signup pages. The answer to a submission is the same whether the
 * address is new, already on the list or suppressed, and the mail goes out
 * after the reply, so neither the words nor the timing give an address away.
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @param {URL} url
 * @param {'form' | 'confirm'} kind
 */
async function handleSignup(req, res, url, kind) {
  const { pathname } = url;
  if (kind === 'form') {
    if (req.method === 'GET') {
      return renderPage(res, 200, { title: 'Subscribe', heading: 'Subscribe', message: 'Enter your address and we will email you a link to confirm.', form: SIGNUP_FORM(pathname) });
    }
    const ip = clientIp(req);
    if (signupClientLimiter.isBlocked(ip) || signupTotalLimiter.isBlocked(ALL_CLIENTS)) {
      return renderPage(res, 429, { title: 'Subscribe', heading: 'Too many requests', message: 'Please try again later.' });
    }
    signupClientLimiter.note(ip, false);

    const form = new URLSearchParams(await readSmallBody(req));
    const email = (form.get('email') || '').trim().toLowerCase();
    if (!isSignupAddress(email)) {
      return renderPage(res, 400, { title: 'Subscribe', heading: 'Check the address', message: 'That does not look like an email address.', form: SIGNUP_FORM(pathname) });
    }
    // Every lookup runs whatever the others found, so the work done before
    // replying is the same for every address. A filled third field (hidden
    // from real visitors) means a script.
    const mailbox = mailboxKey(email);
    const known = [
      isSuppressed(SUPPRESSION_PATH, email),
      isSubscribed(SIGNUP_PATH, email),
      signupAddressLimiter.isBlocked(mailbox),
      Boolean(form.get('website')),
    ].some(Boolean);
    if (!known) {
      signupAddressLimiter.note(mailbox, false);
      // Only mail that goes out counts toward the hourly total, so junk posts
      // cannot use it up and lock real visitors out.
      signupTotalLimiter.note(ALL_CLIENTS, false);
    }
    renderPage(res, 200, {
      title: 'Check your email',
      heading: 'Check your email',
      message: 'If that address can be subscribed, a confirmation link is on its way. Nothing is added until you open it and confirm.',
    });
    // After the reply, so the time it took does not depend on the address.
    if (!known) {
      const name = form.get('name') || '';
      const source = formSite(req);
      setImmediate(() => sendConfirmation(email, name, source).catch((err) => console.error('[signup] confirmation failed:', errMsg(err))));
    }
    return;
  }

  if (req.method === 'POST') {
    const ip = clientIp(req);
    if (signupConfirmLimiter.isBlocked(ip)) {
      return renderPage(res, 429, { title: 'Confirm', heading: 'Too many requests', message: 'Please try again later.' });
    }
    signupConfirmLimiter.note(ip, false);
  }
  let token = url.searchParams.get('token') || '';
  if (req.method === 'POST') token ||= new URLSearchParams(await readSmallBody(req)).get('token') || '';
  const verified = verifyConfirmToken(token, [loadOrCreateUnsubscribeSecret(), ...previousUnsubscribeSecrets()]);
  if (!verified) {
    return renderPage(res, 400, { title: 'Invalid link', heading: 'Invalid link', message: 'This confirmation link is invalid or has been modified.' });
  }
  if (verified.expired) {
    const formPath = pathname.replace(/\/confirm$/, '');
    return renderPage(res, 410, { title: 'Link expired', heading: 'Link expired', message: `This confirmation link has expired. <a href="${escapeHtml(formPath)}">Sign up again</a> to get a new one.` });
  }
  const terms = currentTerms();
  const { email, name, expires, source } = verified;
  // A mail scanner may open the link; only the button subscribes. And only the
  // button of a page that showed the current notice for the current list: the
  // form may have been on another site, and a restart can change either.
  if (req.method === 'GET' || !verified.shown || verified.terms !== terms) {
    const changed = verified.terms && verified.terms !== terms
      ? ' The signup details have changed since you last saw them, so please check them before you confirm.' : '';
    const shownToken = signConfirmToken(email, loadOrCreateUnsubscribeSecret(), { name, expires, source, terms, shown: true });
    return renderPage(res, 200, {
      title: 'Confirm your subscription',
      heading: 'Confirm your subscription?',
      message: `Subscribe <code>${escapeHtml(email)}</code>.${changed}`,
      form: SIGNUP_NOTICE_HTML + tokenForm(pathname, shownToken, 'Confirm subscription'),
    });
  }
  // Suppression is checked again: the address may have opted out since it signed up.
  if (isSuppressed(SUPPRESSION_PATH, verified.email)) {
    return renderPage(res, 200, { title: 'Not added', heading: 'Not added', message: `<code>${escapeHtml(verified.email)}</code> is on the unsubscribe list, so it was not added.` });
  }
  addSubscriber(SIGNUP_PATH, email, name, new Date(), {
    source: source || 'unknown',
    notice: SIGNUP_NOTICE,
    suppressionPath: SUPPRESSION_PATH,
  });
  return renderPage(res, 200, {
    title: 'Subscribed',
    heading: 'You are subscribed',
    message: `Your subscription is confirmed for <code>${escapeHtml(verified.email)}</code>.`,
  });
}

/** @param {string} absolute */
const rel = (absolute) => relInScope(absolute, serverState);

/** Set by the signal handler; no new campaign may start once it is true. */
let shuttingDown = false;

/** @type {ServerState} */
const serverState = {
  root: STATE_ROOT,
  dataDir: DATA_DIR,
  templateDir: TEMPLATE_DIR,
  logPath: LOG_PATH,
  suppressionPath: SUPPRESSION_PATH,
  schedulePath: SCHEDULE_PATH,
  graceMs: GRACE_MS,
  tickMs: TICK_MS,
  appVersion: APP_VERSION,
  authOn: AUTH_ON,
  users,
  auditPath: AUDIT_PATH,
  endSessions: (username) => sessions.deleteOwnedBy(username),
  configFilePath: configFile.path,
  isShuttingDown: () => shuttingDown,
  queuedLists: () => queuedLists(serverState),
};

// ── Static page ──────────────────────────────────────────────────────
/** @type {Record<string, [string, string]>} */
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/login.html': ['login.html', 'text/html; charset=utf-8'],
  '/login.css': ['login.css', 'text/css; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

const JS_MODULE_PATH_RE = /^\/js\/([a-z0-9-]+\.mjs)$/;

/** @param {string} pathname @returns {[string, string] | null} */
function staticEntry(pathname) {
  if (STATIC[pathname]) return STATIC[pathname];
  const match = pathname.match(JS_MODULE_PATH_RE);
  return match ? [`js/${match[1]}`, 'text/javascript; charset=utf-8'] : null;
}

/** @param {ServerResponse} res @param {string} pathname */
function serveStatic(res, pathname) {
  const entry = staticEntry(pathname);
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
/** @param {IncomingMessage} req @param {ServerResponse} res */
async function route(req, res) {
  setSecurityHeaders(req, res);

  // Reject requests that did not arrive on a loopback name. Without this a
  // public DNS entry pointing at 127.0.0.1 could drive this server from a
  // browser and use the stored SMTP credentials.
  const host = String(req.headers.host || '').toLowerCase();
  const rawPath = String(req.url || '/').split(/[?#]/)[0];
  const { host: publicHost } = publicUrlConfig();
  const signupKind = signupRoute(rawPath);
  const publicEndpoint = isUnsubscribePath(rawPath) || rawPath === '/api/webhooks/bounces' || signupKind !== '';
  const allowedHost = ALLOWED_HOSTS.has(host) || (publicEndpoint && publicHost && host === publicHost);
  if (LOOPBACK && PORT !== 0 && host && !allowedHost) {
    return fail(res, 403, 'Unexpected Host header');
  }

  const crossSite = crossSiteReason(req, rawPath);
  const webhookCredentials = hasWebhookCredentials(req, rawPath);
  // The signup form is the one page meant to be posted to from other sites.
  const embeddedSignup = req.method === 'POST' && signupKind === 'form';
  if (crossSite && !webhookCredentials && !embeddedSignup) return fail(res, 403, crossSite);

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/favicon.ico') {
    res.statusCode = 204;
    res.end();
    return;
  }

  // Liveness only, and deliberately unauthenticated so a container health
  // check keeps working when MAILROOM_PASSWORD is set. Carries no settings.
  if (req.method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, version: APP_VERSION });
  }

  // Readiness check: unauthenticated (returns only booleans & version) so
  // orchestrators stop routing traffic during shutdown or storage failures.
  if (req.method === 'GET' && pathname === '/api/ready') {
    const problems = configProblems(process.env, { ...configPaths, createDirectories: false });
    const schedulerPaused = isSchedulerPaused();
    const checks = {
      templates: !problems.some((p) => /template/i.test(p)),
      logs: !problems.some((p) => /(?:log|schedule) folder/i.test(p)),
      storage: !problems.some((p) => /(?:recipients|suppression) folder/i.test(p)) && isSuppressionStorageHealthy(SUPPRESSION_PATH),
      scheduler: !shuttingDown && (schedulerPaused || isSchedulerRunning()) && isScheduleStorageHealthy(serverState),
    };
    const ready = problems.length === 0 && checks.storage && checks.scheduler;
    return json(res, ready ? 200 : 503, { ok: ready, ready, version: APP_VERSION, checks, schedulerPaused });
  }

  // Signed public unsubscribe endpoint (RFC 8058 one-click POST & scanner-safe GET form).
  if (isUnsubscribePath(pathname) && (req.method === 'GET' || req.method === 'POST')) {
    let token = url.searchParams.get('token') || '';
    if (req.method === 'POST') {
      const rawBody = await readSmallBody(req);
      if (!token && rawBody) {
        if (rawBody.trimStart().startsWith('{')) {
          try { token = String(JSON.parse(rawBody)?.token || ''); } catch { /* treated as missing/invalid token */ }
        } else {
          token = new URLSearchParams(rawBody).get('token') || '';
        }
      }
    }
    const verified = verifyUnsubscribeToken(token, loadOrCreateUnsubscribeSecret(), previousUnsubscribeSecrets());
    if (!verified) {
      return renderUnsubscribePage(res, 400, {
        title: 'Invalid link — Mailroom',
        heading: 'Invalid unsubscribe link',
        message: 'This unsubscribe link is invalid or has been modified.',
        actionPath: pathname,
      });
    }
    if (req.method === 'GET') {
      return renderUnsubscribePage(res, 200, {
        title: 'Unsubscribe — Mailroom',
        heading: 'Unsubscribe from future emails?',
        message: `Confirm removal for <code>${escapeHtml(verified.email)}</code>.`,
        token,
        actionPath: pathname,
      });
    }
    try {
      const { invalid } = addSuppressed(SUPPRESSION_PATH, [verified.email], 'unsubscribe', { createParent: false, recipientLists: serverState.queuedLists() });
      if (invalid.length) throw new Error('the address in the link is damaged');
    } catch (err) {
      // Never say it worked: mail programs try again after an error, and people need to know.
      console.error('[unsubscribe] request not recorded:', errMsg(err));
      return renderUnsubscribePage(res, 500, {
        title: 'Not unsubscribed — Mailroom',
        heading: 'You have not been unsubscribed',
        message: 'Your request could not be saved because of a problem on our side. Please try again later, or reply to the email and ask to be removed.',
        token,
        actionPath: pathname,
      });
    }
    return renderUnsubscribePage(res, 200, {
      title: 'Unsubscribed — Mailroom',
      heading: 'You have been unsubscribed',
      message: `<code>${escapeHtml(verified.email)}</code> will no longer receive campaigns from this Mailroom.`,
      actionPath: pathname,
    });
  }

  // Public signup with double opt-in (only when MAILROOM_SIGNUP_LIST is set).
  const signupPage = signupRoute(pathname);
  if (signupPage && (req.method === 'GET' || req.method === 'POST')) return handleSignup(req, res, url, signupPage);

  // ── Password gate ──────────────────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/login') {
    const body = await readJson(req);
    if (!AUTH_ON) return json(res, 200, { ok: true });

    const ip = clientIp(req);
    if (loginLimiter.isBlocked(ip) || globalLoginLimiter.isBlocked(ALL_CLIENTS)) return fail(res, 429, 'Too many attempts — wait a minute');

    // Count the attempt before the slow password check: requests that arrive
    // together would otherwise all pass the checks above.
    const releaseClient = loginLimiter.reserve(ip);
    const releaseAll = globalLoginLimiter.reserve(ALL_CLIENTS);
    const given = typeof body.password === 'string' ? body.password : '';
    // Clients that send only a password sign in as the first admin.
    const account = users.get(normalizeUsername(body.username) || FIRST_ADMIN);
    const hashChecked = account?.hash;
    /** @type {boolean} */
    let ok;
    try {
      ok = given.length > 0 && given.length <= MAX_PASSWORD_LENGTH
        && await verifyPassword(given, hashChecked ?? await (unknownUserHash ??= hashPassword('no such account')))
        && Boolean(account);
    } catch (err) {
      releaseClient();
      releaseAll();
      throw err;
    }
    if (!ok || !account) return fail(res, 401, 'Wrong username or password');
    loginLimiter.note(ip, true);
    releaseAll();
    // The password check takes a while; a reset or removal that landed meanwhile wins.
    if (users.get(account.username)?.hash !== hashChecked) return fail(res, 401, 'Wrong username or password');

    // A new login replaces the session it was made from.
    sessions.delete(sessionOf(req));
    res.setHeader('Set-Cookie', sessionCookie(req, sessions.create(account.username), SESSION_SECONDS));
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/logout') {
    sessions.delete(sessionOf(req));
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    return json(res, 200, { ok: true });
  }

  const publicPath = ['/login.html', '/login.css', '/login.js', '/favicon.svg'].includes(pathname);
  const account = AUTH_ON && !crossSite ? users.get(sessions.owner(sessionOf(req)) ?? '') : undefined;
  const authenticated = Boolean(account);
  const user = account ? { username: account.username, role: account.role } : null;
  if (AUTH_ON && !publicPath && !webhookCredentials && !authenticated) {
    if (pathname.startsWith('/api/')) return fail(res, 401, 'Sign in required');
    res.statusCode = 302;
    res.setHeader('Location', '/login.html');
    res.end();
    return;
  }

  if (req.method === 'GET' && serveStatic(res, pathname)) return;

  try {
    if (await dispatchApi(req, res, url, serverState, authenticated, user)) return;
  } catch (err) {
    // The dashboard needs the reason; a webhook sender must not see server paths.
    if (err instanceof SuppressionReadError && !webhookCredentials) throw httpError(500, err.message);
    throw err;
  }

  if (pathname.startsWith('/api/')) return fail(res, 404, 'Unknown endpoint');
  fail(res, 404, 'Not found');
}

/** @param {IncomingMessage} req @param {ServerResponse} res */
function handleRequest(req, res) {
  route(req, res).catch((err) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const status = errStatus(err);
    // Typed errors (httpError) carry a message meant for the client. Anything
    // else is unexpected and may name paths or internals: log it, say nothing.
    if (status) {
      if (status >= 500) console.error('[gui] request failed:', errMsg(err));
      return fail(res, status, errMsg(err));
    }
    console.error('[gui] request failed:', errMsg(err));
    fail(res, 500, 'Internal server error');
  });
}

/**
 * HTTPS when a certificate/key pair is configured, plain HTTP otherwise.
 * @returns {WebServer}
 */
function createServer() {
  const tls = tlsOptions();
  const created = tls
    ? https.createServer(tls, handleRequest)
    : http.createServer(handleRequest);

  // A stuck client must not pin the process; SSE responses are unaffected
  // because these limits cover receiving the request only.
  created.requestTimeout = 30000;
  created.headersTimeout = 15000;
  created.keepAliveTimeout = 5000;
  created.on('error', onListenError);
  return created;
}

/** @type {WebServer | null} */
let server = null;
/** @type {Promise<ListenAddress> | null} */
let started = null;

const configPaths = {
  templatesDir: TEMPLATE_DIR,
  writableDirs: [
    { label: 'log folder', path: dirname(LOG_PATH) },
    { label: 'schedule folder', path: dirname(SCHEDULE_PATH) },
    { label: 'recipients folder', path: DATA_DIR },
    { label: 'suppression folder', path: dirname(SUPPRESSION_PATH) },
  ],
  signupPath: SIGNUP_PATH,
  suppressionPath: SUPPRESSION_PATH,
};

/** @param {string} host */
function prepareServer(host) {
  assertBindingIsSafe(host);
  if (STATE_ROOT !== ROOT) {
    mkdirSync(STATE_ROOT, { recursive: true, mode: 0o700 });
    const firstStart = !existsSync(TEMPLATE_DIR);
    mkdirSync(TEMPLATE_DIR, { recursive: true });
    // Only the bundled files: any others belong to a Mailroom running in the
    // install folder, which may save or delete them during the copy.
    const installed = readdirSync(join(ROOT, 'templates'));
    for (const name of installed.filter((file) => BUNDLED_TEMPLATES.has(file))) {
      cpSync(join(ROOT, 'templates', name), join(TEMPLATE_DIR, name), { force: false });
    }
    if (firstStart && installed.some((file) => /\.html?$/i.test(file) && !BUNDLED_TEMPLATES.has(file))) {
      console.log('\n  The install folder has templates besides the bundled examples. They were not copied; if they are yours, copy them into the templates folder of the state directory.');
    }
  }
  assertConfig(process.env, configPaths);
}

/** Check startup without listening, contacting SMTP, or generating signing keys. */
export function checkServerSetup() {
  prepareServer(HOST);
  loadSuppressed(SUPPRESSION_PATH);
  if (!isScheduleStorageHealthy(serverState)) throw new Error(`Cannot read the schedule ${SCHEDULE_PATH}`);
  createServer();
  return { stateRoot: STATE_ROOT, smtpConfigured: resolveSmtpConfig().configured };
}

/**
 * Starts the HTTPS/HTTP server once; safe to await more than once.
 * @param {{ port?: number, host?: string }} [options]
 * @returns {Promise<ListenAddress>}
 */
export function startServer({ port = PORT, host = HOST } = {}) {
  if (started) return Promise.resolve(started);
  try {
    prepareServer(host);
    loadOrCreateUnsubscribeSecret();
    server = createServer();
  } catch (err) {
    return Promise.reject(err);
  }
  const activeServer = server;
  started = seedFirstAdmin().then(() => new Promise((resolveListen) => {
    activeServer.listen(port, host, () => {
      activeServer.off('error', onListenError);
      startScheduler(serverState, { paused: PAUSE_SCHEDULER });
      resolveListen(activeServer.address());
    });
  }));
  return started;
}

/** @param {unknown} err */
function onListenError(err) {
  if (errCode(err) === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use.`);
    console.error(`  Stop the other process, or run: mailroom --port 4300\n`);
  } else {
    console.error(`\n  Server error: ${errMsg(err)}\n`);
  }
  process.exit(1);
}

function banner() {
  const cfg = resolveSmtpConfig();
  console.log(`\n  Mailroom ${APP_VERSION}`);
  console.log(`  ─────────────`);
  console.log(`  url       ${TLS_ON ? 'https' : 'http'}://${HOST}:${PORT}`);
  const missing = missingSmtpFields(cfg);
  const sender = cfg.provider === 'ses' ? `ses       ${cfg.ses.region || '(no region)'}` : `smtp      ${cfg.host}:${cfg.port}`;
  console.log(`  ${sender} ${cfg.configured ? '(configured)' : `(missing ${missing.join(', ')}${cfg.provider === 'ses' ? '' : '; set it up in the browser'})`}`);
  console.log(`  config    ${rel(configFile.path)}`);
  if (users.size() > 0 && (PASSWORD || PASSWORD_HASH)) {
    console.log(`  accounts  ${rel(USERS_PATH)} is in use; MAILROOM_PASSWORD(_HASH) only seeded the first admin and is now ignored`);
  } else if (PASSWORD && !PASSWORD_HASH) {
    console.log('  password  stored in plaintext (MAILROOM_PASSWORD); switch to MAILROOM_PASSWORD_HASH: node src/lib/auth.mjs');
  }
  console.log(`  log       ${rel(LOG_PATH)}`);
  if (String(process.env.MAILROOM_WEBHOOK_SECRET || '').trim()) {
    const topics = allowedTopics().length;
    console.log(`  webhook   on; Amazon SNS topics allowed: ${topics || 'any (list yours in MAILROOM_SNS_TOPIC_ARNS)'}`);
  }
  if (!LOOPBACK) {
    if (!TLS_ON) console.log('  transport plain HTTP (MAILROOM_ALLOW_INSECURE=1)');
    console.log(AUTH_ON
      ? '  access    sign-in required'
      : '  access    NO PASSWORD — anyone who can reach this port can send mail');
  }
  console.log('\n  Ctrl+C to stop.\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer()
    .then(banner)
    .catch((err) => {
      console.error(`\n  ${errMsg(err)}\n`);
      process.exit(1);
    });
}

const SHUTDOWN_WAIT_MS = 8000;

/**
 * Stops the running campaign cleanly, reports it, and returns the exit code.
 * @param {string} signal
 * @returns {Promise<number>}
 */
async function shutDown(signal) {
  stopScheduler();

  // The message in flight finishes and is logged; the rest are never started.
  // A scheduled entry goes back to "pending" and resumes on the next start.
  const job = runningJob();
  if (job) job.cancelled = true;

  const deadline = Date.now() + SHUTDOWN_WAIT_MS;
  while ((runningJob() || isTicking()) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  if (!job) return 0;

  const start = job.events.find((event) => event.type === 'start');
  const campaign = start && 'campaign' in start && start.campaign ? start.campaign : '';
  const resume = job.scheduleId
    ? 'The scheduled entry is back in the queue and resumes when Mailroom starts again (or use Run now).'
    : 'Start the same campaign again to resume; addresses already sent are skipped.';

  if (!job.done) {
    console.error(`\n  Interrupted by ${signal}: ${campaign ? `campaign "${campaign}"` : 'the campaign'} did not stop within ${SHUTDOWN_WAIT_MS / 1000}s.`);
    console.error('  The message in flight may or may not have been delivered; check the send log before running it again.\n');
    return SIGNAL_EXIT[signal];
  }
  const doneSummary = job.summary;
  if (doneSummary && 'total' in doneSummary && typeof doneSummary.total === 'number'
    && typeof doneSummary.remaining === 'number' && doneSummary.remaining > 0) {
    console.error(`\n  ${describeInterruption(signal, /** @type {CampaignRunSummary} */ (doneSummary), { campaign, resume }).replace(/\n/g, '\n  ')}\n`);
    return SIGNAL_EXIT[signal];
  }
  return 0;
}

for (const signal of Object.keys(SIGNAL_EXIT)) {
  process.on(signal, async () => {
    if (shuttingDown) {
      console.error('\n  Second signal: exiting now. A message in flight may not have been recorded.\n');
      process.exit(SIGNAL_EXIT[signal]);
    }
    shuttingDown = true;

    const code = await shutDown(signal);
    server?.close(() => process.exit(code));
    if (!server) process.exit(code);
    setTimeout(() => process.exit(code), 500).unref();
  });
}

process.on('unhandledRejection', (err) => {
  console.error('[gui] unhandled rejection:', err instanceof Error ? err.message : err);
});
