// Sending through the Amazon SES API (MAILROOM_SEND_PROVIDER=ses): a nodemailer
// transport that posts the finished message to SES v2 with a hand-signed
// (Signature Version 4) request, so no AWS SDK is needed. Bounces and
// complaints come back through the webhook in routes/bounces.mjs.

import { createHash, createHmac } from 'node:crypto';

/**
 * @typedef {{
 *   region: string,
 *   accessKeyId: string,
 *   secretAccessKey: string,
 *   sessionToken: string,
 *   configurationSet: string,
 *   endpoint: string,
 * }} SesConfig
 */

const REQUEST_TIMEOUT_MS = 30000;

/** @param {string | Buffer} data */
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** @param {string | Buffer} key @param {string} data */
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * The headers that authenticate a request (SigV4): everything in `headers`
 * plus `host` and `x-amz-date` is signed. Query strings are not supported.
 * @param {{
 *   method: string, url: URL, headers?: Record<string, string>, body?: string,
 *   region: string, service: string, accessKeyId: string, secretAccessKey: string,
 *   sessionToken?: string, now?: Date,
 * }} request
 * @returns {Record<string, string>} the headers to send, `host` excluded
 */
export function signRequest({ method, url, headers = {}, body = '', region, service, accessKeyId, secretAccessKey, sessionToken = '', now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  /** @type {Record<string, string>} */
  const out = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), 'x-amz-date': amzDate };
  if (sessionToken) out['x-amz-security-token'] = sessionToken;
  /** @type {Record<string, string>} */
  const signed = { ...out, host: url.host };
  const names = Object.keys(signed).sort();
  const canonical = [
    method,
    url.pathname,
    '',
    `${names.map((name) => `${name}:${signed[name].trim().replace(/\s+/g, ' ')}`).join('\n')}\n`,
    names.join(';'),
    sha256(body),
  ].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonical)}`;
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = hmac(key, toSign).toString('hex');
  out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return out;
}

/** The base URL of the SES API for a configuration. @param {SesConfig} ses */
export const sesEndpoint = (ses) => (ses.endpoint || `https://email.${ses.region}.amazonaws.com`).replace(/\/+$/, '');

// A refusal that is about the account or its credentials, not the recipient:
// the same call would fail for every address, so a campaign must stop.
const ACCOUNT_ERRORS = /^(UnrecognizedClientException|InvalidSignatureException|SignatureDoesNotMatch|IncompleteSignature|AccessDeniedException|ExpiredTokenException|InvalidClientTokenId|MissingAuthenticationToken|AccountSuspendedException|SendingPausedException|MailFromDomainNotVerifiedException|NotFoundException)$/;

/**
 * An Error carrying the fields the send loop classifies on (see smtpErrFields
 * in engine/smtp.mjs): 450/451 are retried, 5xx is final, EAUTH stops the campaign.
 * @param {number} status
 * @param {string} type  the AWS error name, if any
 * @param {string} message
 * @returns {Error & { code?: string, responseCode?: number, command?: string, response?: string }}
 */
function apiError(status, type, message) {
  /** @type {Error & { code?: string, responseCode?: number, command?: string, response?: string }} */
  const err = new Error(`SES ${type || status}: ${message}`);
  if (/quota/i.test(message)) return err; // fatal by its wording, whatever the status
  // An unverified sender (or, in the sandbox, recipient) fails every message alike.
  if (ACCOUNT_ERRORS.test(type) || status === 401 || status === 403 || /not verified|identities failed/i.test(message)) {
    err.code = 'EAUTH';
  } else if (/suppression list/i.test(message)) {
    // SES refuses an address it already holds as a past hard bounce or complaint.
    err.command = 'RCPT TO';
    err.responseCode = 550;
    err.response = `550 5.1.1 ${message}`;
  } else if (status === 429 || /^(TooManyRequestsException|ThrottlingException|Throttling)$/.test(type)) {
    err.responseCode = 450;
  } else if (status >= 500) {
    err.responseCode = 451;
  } else {
    err.responseCode = 554;
  }
  return err;
}

/**
 * @param {Response} res
 * @returns {Promise<Record<string, unknown>>} the JSON body of a successful call
 */
async function readReply(res) {
  const text = await res.text();
  /** @type {Record<string, unknown>} */
  let body = {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') body = parsed;
  } catch { /* not JSON: a proxy error page, say */ }
  if (res.ok) return body;
  const header = res.headers.get('x-amzn-errortype') || String(body.__type || '');
  const type = header.split(':')[0].split('#').pop() || '';
  throw apiError(res.status, type, String(body.message ?? body.Message ?? `HTTP ${res.status}`).slice(0, 300));
}

/**
 * A network failure, tagged for the send loop. Refusing or failing to resolve
 * the host means the message never left; anything else might have arrived.
 * @param {unknown} err
 * @param {(() => void) | undefined} onMaybeSent  tells the mailer the message may be on its way
 */
function networkError(err, onMaybeSent) {
  const cause = /** @type {{ code?: unknown }} */ (err && typeof err === 'object' && 'cause' in err && err.cause) || {};
  const raw = err instanceof Error && err.name === 'TimeoutError' ? 'ETIMEDOUT' : String(cause.code || '');
  const never = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN)$/.test(raw);
  if (!never) onMaybeSent?.();
  const out = /** @type {Error & { code?: string }} */ (new Error(`SES request failed: ${err instanceof Error ? err.message : String(err)}${raw ? ` (${raw})` : ''}`));
  out.code = raw === 'ENOTFOUND' ? 'EAI_AGAIN' : /^E[A-Z]+$/.test(raw) ? raw : 'ECONNRESET';
  return out;
}

/**
 * A nodemailer transport object for the SES v2 API.
 * @param {SesConfig} ses
 * @returns {import('nodemailer').Transport}
 */
export function createSesTransport(ses) {
  const base = sesEndpoint(ses);

  /**
   * @param {string} method
   * @param {string} path
   * @param {string} body
   * @param {() => void} [onMaybeSent]  called when a network failure leaves it unknown whether SES got the request
   */
  async function call(method, path, body, onMaybeSent) {
    const url = new URL(path, base);
    const headers = signRequest({
      method, url, body, region: ses.region, service: 'ses',
      accessKeyId: ses.accessKeyId, secretAccessKey: ses.secretAccessKey, sessionToken: ses.sessionToken,
      headers: body ? { 'content-type': 'application/json' } : {},
    });
    let res;
    try {
      res = await fetch(url, { method, headers, ...(body ? { body } : {}), redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      throw networkError(err, onMaybeSent);
    }
    try {
      return await readReply(res);
    } catch (err) {
      // SES answered 200 but the reply was cut off: it has the message.
      if (res.ok) throw networkError(err, onMaybeSent);
      throw err;
    }
  }

  return {
    name: 'mailroom-ses',
    version: '1',

    send(mail, done) {
      const envelope = mail.message.getEnvelope();
      const recipients = envelope.to;
      mail.message.build((buildErr, raw) => {
        if (buildErr) return done(buildErr);
        const payload = JSON.stringify({
          Content: { Raw: { Data: raw.toString('base64') } },
          Destination: { ToAddresses: recipients },
          ...(ses.configurationSet ? { ConfigurationSetName: ses.configurationSet } : {}),
        });
        // Lets the mailer call the outcome unknown when the link fails mid-request.
        const hook = /** @type {{ onDataStart?: () => void }} */ (/** @type {unknown} */ (mail.data)).onDataStart;
        const onMaybeSent = typeof hook === 'function' ? hook : undefined;
        call('POST', '/v2/email/outbound-emails', payload, onMaybeSent).then(
          (reply) => done(null, {
            messageId: String(reply.MessageId || mail.message.messageId()),
            envelope,
            accepted: recipients,
            rejected: [],
            pending: [],
            response: 'sent through the Amazon SES API',
          }),
          (err) => done(err, undefined),
        );
      });
    },

    /** @param {(err: Error | null, ok?: boolean) => void} [done] */
    verify(done) {
      const check = call('GET', '/v2/email/account', '').then((account) => {
        if (account.SendingEnabled === false) {
          throw Object.assign(new Error('SES sending is paused for this account'), { code: 'EAUTH' });
        }
        return true;
      });
      if (!done) return check;
      check.then(() => done(null, true), (err) => done(err));
      return undefined;
    },

    close() {},
  };
}
