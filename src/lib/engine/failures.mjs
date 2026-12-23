/** @typedef {import('../core.mjs').FailureLike} FailureLike */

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
export const failureDetails = ({ error, responseCode }) => ({ error, ...(Number.isInteger(responseCode) ? { responseCode } : {}) });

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
