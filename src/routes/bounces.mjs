// Authenticated bounce & spam-complaint webhook receiver (/api/webhooks/bounces).
// Accepts Mailroom, AWS SES (directly or through SNS), Postmark, Resend and SendGrid payloads.
// Only confirmed permanent bounces and complaints update suppression.
// SNS messages must also carry Amazon's own signature (see src/lib/sns.mjs).

import { createHmac, timingSafeEqual } from 'node:crypto';
import { addSuppressed, emailRe, loadSuppressed } from '../lib/core.mjs';
import { httpError } from '../lib/errors.mjs';
import { alreadyHandled, allowedTopics, confirmSnsSubscription, isSnsMessage, markHandled, verifySnsMessage } from '../lib/sns.mjs';

/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('./index.mjs').RouteDef} RouteDef */

/**
 * @param {string} given
 * @param {string} expected
 * @returns {boolean}
 */
function sameSecret(given, expected) {
  const actual = Buffer.from(given, 'utf8');
  const target = Buffer.from(expected, 'utf8');
  return actual.length === target.length && timingSafeEqual(actual, target);
}

/**
 * Verifies a Bearer token, the password of HTTP Basic credentials (how Amazon
 * SNS sends the user:password of its endpoint URL; the user name is ignored),
 * or `X-Mailroom-Signature: sha256=<hex>` over raw JSON bytes.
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
    return sameSecret(auth.slice(7).trim(), expectedSecret);
  }
  if (auth.toLowerCase().startsWith('basic ')) {
    const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
    return sameSecret(decoded.slice(decoded.indexOf(':') + 1), expectedSecret);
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

/** @param {string} text @returns {unknown} the event inside an SNS notification */
function snsEvent(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

// Each notice is logged once per run, so a campaign's bounces do not repeat it.
/** @type {Set<string>} */
const noticed = new Set();

/** @param {string} key @param {string} text */
function noticeOnce(key, text) {
  if (noticed.has(key) || noticed.size >= 100) return;
  noticed.add(key);
  console.warn(`[sns] ${text}`);
}

// One warning until a message passes again, not one per message.
let clockWarned = false;

/** @type {Map<string, Promise<boolean>>} */
const confirming = new Map();

/**
 * Identical messages that arrive together share one request and its result.
 * @param {import('../lib/sns.mjs').SnsMessage} sns @param {URL} url
 */
function confirmOnce(sns, url) {
  let pending = confirming.get(sns.id);
  if (!pending) {
    pending = confirmSnsSubscription(url).then((ok) => {
      confirming.delete(sns.id);
      if (ok) {
        markHandled(sns);
        console.log(`[sns] subscription to ${sns.topicArn} confirmed`);
      } else {
        console.warn(`[sns] Amazon did not confirm the subscription to ${sns.topicArn}`);
      }
      return ok;
    });
    confirming.set(sns.id, pending);
  }
  return pending;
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

      /** @type {import('../lib/sns.mjs').SnsMessage | null} */
      let sns = null;
      if (isSnsMessage(parsed)) {
        const result = await verifySnsMessage(parsed);
        if (!result.ok) {
          if (!result.clock || !clockWarned) console.warn(`[sns] message refused (${result.status}): ${result.error}`);
          if (result.clock) clockWarned = true;
          return fail(result.status, result.error);
        }
        clockWarned = false;
        sns = result.message;
        if (!allowedTopics().length) {
          noticeOnce(sns.topicArn, `accepting ${sns.topicArn}: any Amazon SNS topic is accepted until MAILROOM_SNS_TOPIC_ARNS lists the allowed ones`);
        }
        if (alreadyHandled(sns)) return json(200, { ok: true, duplicate: true });
        if (sns.type === 'SubscriptionConfirmation' && sns.subscribeUrl) {
          return await confirmOnce(sns, sns.subscribeUrl)
            ? json(200, { ok: true, subscribed: true })
            : fail(502, 'Amazon SNS did not confirm the subscription');
        }
        if (sns.type === 'UnsubscribeConfirmation') {
          console.warn(`[sns] this server was unsubscribed from ${sns.topicArn}: its bounces and complaints no longer arrive`);
        }
      } else if (String(req.headers['x-amz-sns-rawdelivery'] || '').toLowerCase() === 'true') {
        // Raw delivery drops the envelope, and with it the signature and the topic.
        if (allowedTopics().length) {
          console.warn('[sns] message refused (403): raw message delivery is on, so the topic cannot be checked');
          return fail(403, 'Turn off raw message delivery for this SNS subscription: raw messages carry no signature or topic to check');
        }
        noticeOnce('raw', 'raw message delivery is on for a subscription: its messages carry no Amazon signature and rely on the shared secret alone');
      }

      const batch = /** @type {Record<string, unknown>} */ (parsed).events;
      /** @type {unknown[]} */
      let items = Array.isArray(parsed) ? parsed : Array.isArray(batch) ? batch : [parsed];
      if (sns) items = [sns.type === 'Notification' ? snsEvent(sns.message) : {}];
      else if (items.some(isSnsMessage)) return fail(400, 'SNS messages must be sent one at a time, as Amazon sends them');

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

      const writing = { createParent: false, recipientLists: state.queuedLists() };
      const bounceRes = hardBounces.length
        ? addSuppressed(state.suppressionPath, hardBounces, 'hard-bounce', writing)
        : { added: [], already: [], invalid: [] };
      const complaintRes = complaints.length
        ? addSuppressed(state.suppressionPath, complaints, 'complaint', writing)
        : { added: [], already: [], invalid: [] };

      if (sns) markHandled(sns);
      return json(200, {
        ok: true,
        added: [...new Set([...bounceRes.added, ...complaintRes.added])],
        already: [...new Set([...bounceRes.already, ...complaintRes.already])],
        ignoredSoft,
        ignoredUnknown: ignoredUnknown + bounceRes.invalid.length + complaintRes.invalid.length,
        count: loadSuppressed(state.suppressionPath).size,
      });
    },
  },
];
