// Shared engine behind the CLI (src/send.mjs) and the local GUI (src/gui.mjs):
// its public surface and types. The code lives in ./engine, one module per
// concern and exactly once, so the two front-ends cannot drift apart. Anything
// fatal is thrown as an Error; the callers decide whether that means a non-zero
// exit or an HTTP 400.

/** @typedef {import('./mailer.mjs').SmtpConfig} SmtpConfig */
/** @typedef {Record<string, string> & { _email: string, _name: string, _company: string }} Recipient */
/** @typedef {{ name: string, role: 'email' | 'name' | 'company' | 'field' }} ColumnRole */
/** @typedef {{ recipients: Recipient[], total: number, invalid: number, duplicates: number, truncated: number, columns: string[] }} ParsedRecipients */
/** @typedef {{ code: string, message: string }} LinkWarning */
/** @typedef {{ filename: string, path: string, cid: string }} InlineAttachment */
/** @typedef {{ email: string, status: string, campaign?: string | null, attemptId?: string, reason?: string, messageId?: string | null, error?: string, responseCode?: number, at: string }} SendLogEntry */
/** @typedef {{ email: string, reason: string, added: string }} SuppressionEntry */
/** @typedef {{ id: string, untagged: boolean, sent: number, skipped: number, failed: number, uncertain: number, last: string | null, lastError: string | null }} CampaignSummary */
/** @typedef {{ perHour: number, perDomainPerHour: number, perDay?: number }} RateLimits */
/** @typedef {{ at: number | string, domain: string }} RateHistoryEntry */
/** @typedef {{ at: number, domain: string }} RateSample */
/** @typedef {{ email: string, error: string }} FailedRecipient */
/** @typedef {{ success: true, messageId: string, inline: number } | { success: false, error: string, code?: string, command?: string, response?: string, responseCode?: number, uncertain: boolean }} SendResult */
/** @typedef {{ error?: string, code?: string, command?: string, response?: string, responseCode?: number }} FailureLike */
/** @typedef {{ cfg: SmtpConfig, getTransport: () => import('nodemailer').Transporter, verify: () => Promise<{ ok: boolean, error?: string }>, send: (opts: { to: string, name?: string, subject: string, html: string, assetsDir: string | null | undefined }) => Promise<SendResult>, close: () => void }} Mailer */
/** @typedef {{ sent: number, failed: number, skipped: number, suppressed: number, failures: FailedRecipient[], uncertain: FailedRecipient[], stopped: boolean, total: number, remaining: number, logPath: string | null }} CampaignRunSummary */
/** @typedef {{ type: 'progress', index: number, total: number, status: 'sent' | 'skip' | 'failed' | 'uncertain', email: string, error?: string, reason?: string } | { type: 'throttle', email: string, waitMs: number, scope: string | null } | { type: 'fatal', email: string, error: string } | { type: 'done', summary: CampaignRunSummary }} CampaignEvent */
/** @typedef {'already-sent' | 'uncertain' | 'suppressed'} RecipientSkipReason */
/**
 * @typedef {{
 *   recipients: Recipient[],
 *   templateHtml: string,
 *   subjectTemplate: string,
 *   assetsDir: string | null | undefined,
 *   campaignId?: string,
 *   alreadySent?: Set<string>,
 *   reviewHolds?: Map<string, RecipientSkipReason>,
 *   suppressionPath?: string,
 *   recipientLists?: string[],
 *   limits?: RateLimits,
 *   delayMs?: number,
 *   mailer: Mailer,
 *   logPath?: string | null,
 *   onEvent?: (event: CampaignEvent) => void,
 *   shouldStop?: () => boolean,
 *   retryDelay?: number,
 *   mailboxFullDelays?: number[],
 *   throttleDelays?: number[],
 * }} RunCampaignOptions
 */

export {
  parseCsv,
  emailRe,
  columnRoles,
  parseRecipients,
  parseRecipientsText,
  MAX_TAG_LENGTH,
  normalizeTags,
  recipientTags,
  mergeLists,
  recipientsFromFile,
  csvRowsToCsv,
  recipientsToCsv,
  formatReportCsv,
} from './engine/recipients.mjs';
export { escapeHtml, render, renderSubject, templateVariables, linkWarnings, htmlToText } from './engine/render.mjs';
export { assetFiles, attachmentsFor, inlineForPreview } from './engine/inline-images.mjs';
export {
  logLimits,
  logArchives,
  readLog,
  sentAddresses,
  uncertainAddresses,
  recipientSkipReason,
  countAlreadySent,
  campaignSummaries,
  campaignDeliveryLists,
  appendLog,
} from './engine/send-log.mjs';
export { lockCampaign } from './engine/campaign-lock.mjs';
export {
  defaultLogPath,
  defaultSuppressionPath,
  defaultUnsubscribeSecretPath,
  loadOrCreateUnsubscribeSecret,
  signupListPath,
} from './engine/paths.mjs';
export {
  isSuppressionStorageHealthy,
  SuppressionReadError,
  loadSuppressed,
  loadSuppressionEntries,
  isSuppressed,
  addSuppressed,
  removeSuppressed,
} from './engine/suppression.mjs';
export { rateLimitsFromEnv, createRateLimiter, createPacer } from './engine/rate.mjs';
export { createMailer } from './engine/smtp.mjs';
export { isTransient, isPolicyBlock, isMailboxFull, isHardBounce, isFatal } from './engine/failures.mjs';
export { SIGNAL_EXIT, describeInterruption, runCampaign } from './engine/campaign.mjs';
export { resolveSmtpConfig, signUnsubscribeToken, verifyUnsubscribeToken } from './mailer.mjs';
