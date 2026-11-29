// Authenticated bounce & spam-complaint webhook receiver (/api/webhooks/bounces).
// Accepts Mailroom, AWS SES, Postmark, Resend and SendGrid payloads.
// Only confirmed permanent bounces and complaints update suppression.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { addSuppressed, emailRe, loadSuppressed } from '../lib/core.mjs';
import { httpError } from '../lib/errors.mjs';

/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('./index.mjs').RouteDef} RouteDef */

/**
 * Verifies Bearer token or `X-Mailroom-Signature: sha256=<hex>` over raw JSON bytes.
 * @param {IncomingMessage} req
 * @param {Buffer} rawBody
 * @param {string} secret
 * @returns {boolean}
 */
export function verifyWebhookSignature(req, rawBody, secret) {
  const expectedSecret = String(secret || '').trim();
  if (!expectedSecret) return false;

  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const actual = Buffer.from(auth.slice(7).trim(), 'utf8');
    const target = Buffer.from(expectedSecret, 'utf8');
    return actual.length === target.length && timingSafeEqual(actual, target);
  }

  const header = String(req.headers['x-mailroom-signature'] || req.headers['x-hub-signature-256'] || '').trim();
  const actualHex = header.replace(/^sha256=/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(actualHex)) return false;
  const expectedHex = createHmac('sha256', expectedSecret).update(rawBody).digest('hex');
  return timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

/** @param {unknown} value @returns {string[]} */
function emailList(value) {
  if (Array.isArray(value)) return value.flatMap((item) => emailList(item));
  if (value && typeof value === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (value);
    return emailList(obj.emailAddress ?? obj.email ?? obj.address ?? obj.recipient ?? []);
  }
  if (typeof value !== 'string') return [];
  const trimmed = value.trim().toLowerCase();
  return emailRe.test(trimmed) ? [trimmed] : [];
}

/** @typedef {'hard' | 'soft' | 'unknown'} BounceKind */
/** @typedef {{ kind: BounceKind | 'complaint', addresses: string[] }} WebhookSignal */

/** @param {unknown} value */
function record(value) {
  return value && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value) : {};
}

/** @param {unknown} value */
function label(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** @param {unknown} value @returns {BounceKind} */
function bounceKind(value) {
  switch (label(value)) {
    case 'hard-bounce':
    case 'hard_bounce':
    case 'hardbounce':
    case 'permanent': return 'hard';
    case 'soft-bounce':
    case 'soft_bounce':
    case 'softbounce':
    case 'transient': return 'soft';
    default: return 'unknown';
  }
}

/** @param {BounceKind[]} kinds @returns {BounceKind} */
function agreeOnBounce(kinds) {
  const first = kinds[0] ?? 'unknown';
  return kinds.every((kind) => kind === first) ? first : 'unknown';
}

/** @param {Record<string, unknown>} event @returns {BounceKind} */
function postmarkBounce(event) {
  const type = label(event.Type);
  if (event.TypeCode === undefined) return bounceKind(type);

  const code = typeof event.TypeCode === 'string' ? event.TypeCode.trim() : event.TypeCode;
  const fromCode = code === 1 || code === '1' ? 'hard'
    : code === 2 || code === '2' || code === 4096 || code === '4096' ? 'soft'
      : 'unknown';
  return !type || bounceKind(type) === fromCode ? fromCode : 'unknown';
}

/** @param {unknown} raw @returns {WebhookSignal} */
function extractSignal(raw) {
  const ev = record(raw);
  const sesType = label(ev.notificationType ?? ev.eventType);
  if (sesType === 'bounce') {
    const bounce = record(ev.bounce);
    return { kind: bounceKind(bounce.bounceType), addresses: emailList(bounce.bouncedRecipients) };
  }
  if (sesType === 'complaint') {
    return { kind: 'complaint', addresses: emailList(record(ev.complaint).complainedRecipients) };
  }
  if (sesType) return { kind: 'unknown', addresses: [] };

  const data = record(ev.data);
  const addresses = emailList(ev.emails ?? ev.email ?? ev.Email ?? ev.recipient ?? ev.recipients ?? data.to ?? data.email);
  const postmarkType = label(ev.RecordType);
  if (postmarkType === 'bounce') return { kind: postmarkBounce(ev), addresses };
  if (postmarkType === 'spamcomplaint') return { kind: 'complaint', addresses };
  if (postmarkType) return { kind: 'unknown', addresses };

  const event = label(ev.event);
  const type = label(ev.type ?? ev.Type);
  const name = type || event;
  if (['complaint', 'spam-complaint', 'spamcomplaint', 'spamreport', 'spam report', 'email.complained'].includes(name)) {
    return { kind: 'complaint', addresses };
  }

  if (name === 'email.bounced') {
    const nested = record(data.bounce).type;
    const kinds = [nested, ev.bounceType].filter((value) => value !== undefined).map(bounceKind);
    return { kind: agreeOnBounce(kinds), addresses };
  }
  if (event === 'bounce' && type === 'bounce') return { kind: 'hard', addresses };
  if ((event === 'bounce' && type === 'blocked') || event === 'deferred') return { kind: 'soft', addresses };
  if (event === 'dropped') return { kind: 'unknown', addresses };

  const kind = bounceKind(name);
  if (name === 'bounce' || kind !== 'unknown') {
    /** @type {BounceKind[]} */
    const kinds = kind === 'unknown' ? [] : [kind];
    if (ev.bounceType !== undefined) kinds.push(bounceKind(ev.bounceType));
    if (typeof ev.permanent === 'boolean') kinds.push(ev.permanent ? 'hard' : 'soft');
    return { kind: agreeOnBounce(kinds), addresses };
  }

  return { kind: 'unknown', addresses };
}

/** @type {RouteDef[]} */
export const routes = [
  {
    method: 'POST',
    path: '/api/webhooks/bounces',
    handler: async ({ req, json, fail, state, authenticated }) => {
      let rawSize = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const chunk of req) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        rawSize += buf.length;
        if (rawSize > 256 * 1024) throw httpError(413, 'Request body too large');
        chunks.push(buf);
      }
      const rawBody = Buffer.concat(chunks);
      const secret = process.env.MAILROOM_WEBHOOK_SECRET || '';
      if (!authenticated && !verifyWebhookSignature(req, rawBody, secret)) {
        return fail(401, 'Invalid webhook credentials');
      }

      /** @type {unknown} */
      let parsed;
      try {
        parsed = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
      } catch {
        return fail(400, 'Invalid JSON body');
      }
      if (!parsed || typeof parsed !== 'object') {
        return fail(400, 'Invalid JSON body: expected an object or array');
      }

      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(/** @type {Record<string, unknown>} */ (parsed).events)
          ? /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (parsed).events)
          : [parsed];

      /** @type {string[]} */
      const hardBounces = [];
      /** @type {string[]} */
      const complaints = [];
      let ignoredSoft = 0;
      let ignoredUnknown = 0;
      for (const item of items) {
        const signal = extractSignal(item);
        if (signal.kind === 'soft') ignoredSoft += signal.addresses.length || 1;
        else if (!signal.addresses.length || signal.kind === 'unknown') ignoredUnknown++;
        else if (signal.kind === 'hard') hardBounces.push(...signal.addresses);
        else complaints.push(...signal.addresses);
      }

      const bounceRes = hardBounces.length
        ? addSuppressed(state.suppressionPath, hardBounces, 'hard-bounce', { createParent: false })
        : { added: [], already: [] };
      const complaintRes = complaints.length
        ? addSuppressed(state.suppressionPath, complaints, 'complaint', { createParent: false })
        : { added: [], already: [] };

      return json(200, {
        ok: true,
        added: [...new Set([...bounceRes.added, ...complaintRes.added])],
        already: [...new Set([...bounceRes.already, ...complaintRes.already])],
        ignoredSoft,
        ignoredUnknown,
        count: loadSuppressed(state.suppressionPath).size,
      });
    },
  },
];
