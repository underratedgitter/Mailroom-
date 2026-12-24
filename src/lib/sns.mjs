// Proves that an SNS message was signed by Amazon before anything acts on it.
//
// What is signed, and how, follows the SNS developer guide ("Verifying the
// signature of an Amazon SNS message"). The certificate names come from the
// message verifier in the AWS SDK for Java, because the guide only says that the
// certificate must be issued to Amazon SNS.

import { X509Certificate, verify } from 'node:crypto';
import { errCode, errMsg } from './errors.mjs';

const CERT_TIMEOUT_MS = 5_000;
// With the certificate fetch this stays inside the 15 seconds SNS waits.
const CONFIRM_TIMEOUT_MS = 8_000;
const CERT_MAX_BYTES = 64 * 1024;
const CERT_CACHE_SIZE = 10;
const CERT_MAX_FETCHES = 4;
// SNS retries an HTTPS endpoint for at most an hour of delays and keeps the
// original Timestamp and MessageId. Queued deliveries can take longer, so a day
// leaves room for every real retry.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000;
const SEEN_LIMIT = 10_000;

/** @typedef {{ region: RegExp, suffix: string, certNames: (region: string) => string[] }} Partition */

// Region patterns are the ones AWS publishes for each partition.
/** @type {Record<string, Partition>} */
const PARTITIONS = {
  aws: {
    region: /^(?:us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-\d{1,2}$/,
    suffix: 'amazonaws.com',
    certNames: (region) => ['sns.amazonaws.com', `sns-signing.${region}.amazonaws.com`],
  },
  'aws-cn': {
    region: /^cn-[a-z]+-\d{1,2}$/,
    suffix: 'amazonaws.com.cn',
    certNames: (region) => [`sns-${region}.amazonaws.com.cn`],
  },
  'aws-us-gov': {
    region: /^us-gov-[a-z]+-\d{1,2}$/,
    suffix: 'amazonaws.com',
    certNames: () => ['sns-us-gov-west-1.amazonaws.com'],
  },
};

/** The signed fields of each message type, in the order AWS signs them. */
const CONFIRMATION_FIELDS = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
/** @type {Record<string, string[]>} */
const SIGNED_FIELDS = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: CONFIRMATION_FIELDS,
  UnsubscribeConfirmation: CONFIRMATION_FIELDS,
};
/** @type {Record<string, string>} */
const DIGESTS = { 1: 'sha1', 2: 'sha256' };

/** @typedef {{ type: string, topicArn: string, message: string, subscribeUrl: URL | null, id: string }} SnsMessage */
/** @typedef {{ ok: false, status: number, error: string, clock?: boolean }} SnsRefusal `clock`: this computer's clock may be wrong */
/** @typedef {{ ok: true, message: SnsMessage } | SnsRefusal} SnsResult */

/** @param {number} status @param {string} error @returns {SnsRefusal} */
const refuse = (status, error) => ({ ok: false, status, error });

/** For what a wrong clock here can cause: SNS retries a 503. @param {string} error @returns {SnsRefusal} */
const refuseForNow = (error) => ({ ok: false, status: 503, error: `${error} (check this computer's clock)`, clock: true });

/** @param {unknown} value */
export function isSnsMessage(value) {
  const type = value && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value).Type : undefined;
  return typeof type === 'string' && Object.hasOwn(SIGNED_FIELDS, type);
}

/**
 * @param {string} arn
 * @returns {{ host: string, certNames: string[] } | null} where SNS serves this topic, or null when it is not a topic ARN
 */
function topicHome(arn) {
  const [, partitionId, region] = /^arn:(aws|aws-cn|aws-us-gov):sns:([a-z0-9-]+):\d{12}:[A-Za-z0-9_-]{1,256}(?:\.fifo)?$/.exec(arn) || [];
  const partition = PARTITIONS[partitionId];
  if (!partition?.region.test(region)) return null;
  return { host: `sns.${region}.${partition.suffix}`, certNames: partition.certNames(region) };
}

/**
 * The topics in MAILROOM_SNS_TOPIC_ARNS, separated by commas or spaces.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]} empty when any topic is accepted
 */
export const allowedTopics = (env = process.env) => String(env.MAILROOM_SNS_TOPIC_ARNS ?? '').split(/[\s,]+/).filter(Boolean);

/**
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function snsTopicsProblem(env) {
  const raw = String(env.MAILROOM_SNS_TOPIC_ARNS ?? '');
  if (!raw.trim()) return null;
  const topics = allowedTopics(env);
  const bad = topics.findIndex((arn) => !topicHome(arn));
  if (topics.length && bad === -1) return null;
  // Never the value itself: it could be a secret pasted into the wrong setting.
  return 'MAILROOM_SNS_TOPIC_ARNS must list topic ARNs such as arn:aws:sns:eu-west-1:123456789012:bounces; '
    + (topics.length ? `entry ${bad + 1} is not one` : 'it has no entries');
}

/**
 * These addresses come from the request, so the raw text has to match: https, a
 * regional SNS host, and no credentials, port or fragment.
 * @param {unknown} value
 * @returns {URL | null} the URL when it is one SNS would send, else null
 */
export function snsUrl(value) {
  if (typeof value !== 'string') return null;
  const [, region, suffix] = /^https:\/\/sns\.([a-z0-9-]+)\.(amazonaws\.com(?:\.cn)?)\/[^\s\\#]*$/.exec(value) || [];
  const real = Object.values(PARTITIONS).some((partition) => partition.suffix === suffix && partition.region.test(region));
  return real ? new URL(value) : null;
}

/**
 * Confirms an SNS subscription. Never follows redirects.
 * @param {URL} url
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<boolean>}
 */
export async function confirmSnsSubscription(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/** Drops the oldest entries. @param {Map<string, unknown> | Set<string>} entries @param {number} limit */
function trim(entries, limit) {
  for (const key of entries.keys()) {
    if (entries.size <= limit) return;
    entries.delete(key);
  }
}

/** @type {Map<string, X509Certificate>} */
const certificates = new Map();
/** @type {Map<string, Promise<X509Certificate>>} */
const fetching = new Map();

/** @param {string} href @returns {Promise<X509Certificate>} */
async function downloadCertificate(href) {
  const res = await fetch(href, { redirect: 'error', signal: AbortSignal.timeout(CERT_TIMEOUT_MS) });
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > CERT_MAX_BYTES) throw new Error('the answer is too large');
    chunks.push(chunk);
  }
  const pem = Buffer.concat(chunks).toString('latin1');
  if (!/^\s*-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*$/.test(pem)) {
    throw new Error('the answer is not one PEM certificate');
  }
  return new X509Certificate(pem);
}

/** @param {string} href @returns {Promise<X509Certificate>} */
async function signingCertificate(href) {
  const cached = certificates.get(href);
  if (cached) {
    certificates.delete(href);
    certificates.set(href, cached);
    return cached;
  }
  let download = fetching.get(href);
  if (!download) {
    if (fetching.size >= CERT_MAX_FETCHES) throw new Error('too many certificate downloads at once');
    download = downloadCertificate(href).finally(() => fetching.delete(href));
    fetching.set(href, download);
  }
  const certificate = await download;
  certificates.set(href, certificate);
  trim(certificates, CERT_CACHE_SIZE);
  return certificate;
}

/**
 * What no retry can fix; the dates are checked apart.
 * SNS serves the certificate without its intermediates, so its chain cannot be
 * checked here. That it came from Amazon rests on the https connection to the SNS host.
 * @param {X509Certificate} certificate
 * @param {string[]} names
 * @returns {string | null}
 */
function certificateProblem(certificate, names) {
  const key = certificate.publicKey;
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    return 'does not hold an RSA key of at least 2048 bits';
  }
  if (!names.some((name) => certificate.checkHost(name, { wildcards: false }))) return 'was not issued to Amazon SNS';
  return null;
}

/**
 * Checks everything about an SNS message except whether it was seen before.
 * Refusals carry the status SNS should get: it retries 5xx and drops 4xx.
 * @param {unknown} raw
 * @returns {Promise<SnsResult>}
 */
export async function verifySnsMessage(raw) {
  const envelope = /** @type {Record<string, unknown>} */ (raw);
  const type = String(envelope.Type);

  /** @type {Record<string, string>} */
  const signed = {};
  for (const name of SIGNED_FIELDS[type]) {
    const value = envelope[name];
    if (value === undefined && name === 'Subject') continue;
    if (typeof value !== 'string') return refuse(400, `SNS message has no valid ${name}`);
    // The signed text has no escaping: a line break in a shorter field could
    // pass one field's text off as another's.
    if (name !== 'Message' && /[\r\n]/.test(value)) return refuse(400, `SNS ${name} must be a single line`);
    signed[name] = value;
  }

  const home = topicHome(signed.TopicArn);
  if (!home) return refuse(400, 'SNS TopicArn is not a topic ARN');

  /** @type {URL | null} */
  let subscribeUrl = null;
  if (signed.SubscribeURL !== undefined) {
    subscribeUrl = snsUrl(signed.SubscribeURL);
    if (subscribeUrl?.hostname !== home.host || subscribeUrl.pathname !== '/'
      || subscribeUrl.searchParams.get('Action') !== 'ConfirmSubscription') {
      return refuse(400, "SubscribeURL must be a confirmation link at the topic's own https Amazon SNS address");
    }
  }
  // Other paths and queries on an SNS host can return text its callers chose.
  const certUrl = snsUrl(envelope.SigningCertURL);
  if (certUrl?.hostname !== home.host || certUrl.href !== envelope.SigningCertURL
    || certUrl.href.includes('?') || !/^\/SimpleNotificationService-[A-Za-z0-9]{1,128}\.pem$/.test(certUrl.pathname)) {
    return refuse(400, "SigningCertURL must be a certificate at the topic's own https Amazon SNS address");
  }
  const digest = typeof envelope.SignatureVersion === 'string' && Object.hasOwn(DIGESTS, envelope.SignatureVersion)
    ? DIGESTS[envelope.SignatureVersion] : '';
  if (!digest) return refuse(400, 'SNS SignatureVersion must be "1" or "2"');
  if (typeof envelope.Signature !== 'string') return refuse(400, 'SNS message has no valid Signature');

  const topics = allowedTopics();
  if (topics.length && !topics.includes(signed.TopicArn)) {
    return refuse(403, 'SNS topic is not listed in MAILROOM_SNS_TOPIC_ARNS');
  }

  const sentAt = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(signed.Timestamp) ? Date.parse(signed.Timestamp) : NaN;
  if (Number.isNaN(sentAt)) return refuse(400, 'SNS message has no valid Timestamp');
  const age = Date.now() - sentAt;
  if (age > MAX_AGE_MS) return refuse(403, 'SNS message is more than 24 hours old');
  if (age < -MAX_CLOCK_SKEW_MS) return refuseForNow('SNS message is dated in the future');

  let certificate;
  try {
    certificate = await signingCertificate(certUrl.href);
  } catch (err) {
    const cause = err instanceof Error && err.cause ? err.cause : err;
    return refuse(503, `Amazon SNS signing certificate could not be fetched: ${errCode(cause) || errMsg(cause)}`);
  }
  const problem = certificateProblem(certificate, home.certNames);
  const tooEarly = Date.now() < Date.parse(certificate.validFrom);
  const tooLate = Date.now() > Date.parse(certificate.validTo);
  if (problem || tooEarly || tooLate) certificates.delete(certUrl.href);
  if (problem) return refuse(403, `Amazon SNS signing certificate ${problem}`);
  if (tooEarly || tooLate) return refuseForNow(`Amazon SNS signing certificate ${tooEarly ? 'is not valid yet' : 'has expired'}`);

  const text = SIGNED_FIELDS[type].filter((name) => name in signed).map((name) => `${name}\n${signed[name]}\n`).join('');
  if (!verify(digest, Buffer.from(text, 'utf8'), certificate.publicKey, Buffer.from(envelope.Signature, 'base64'))) {
    return refuse(403, 'SNS signature does not match the message');
  }
  return {
    ok: true,
    message: { type, topicArn: signed.TopicArn, message: signed.Message, subscribeUrl, id: `${signed.TopicArn} ${signed.MessageId}` },
  };
}

// Kept in memory only: after a restart a repeat could at most add an address
// again that the same Amazon message had already added.
/** @type {Set<string>} */
const seen = new Set();

/** @param {SnsMessage} message */
export const alreadyHandled = (message) => seen.has(message.id);

/**
 * Call only once the message has taken full effect, so that a failed attempt is
 * handled when Amazon sends it again.
 * @param {SnsMessage} message
 */
export function markHandled(message) {
  seen.add(message.id);
  trim(seen, SEEN_LIMIT);
}
