import { appendFileSync, existsSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { addressDomain } from '../mailer.mjs';
import { render, renderSubject } from './render.mjs';
import { logLimits, readCampaignLog, sentAddresses, uncertainAddresses, recipientSkipReason, appendLog, recordPendingSend } from './send-log.mjs';
import { lockCampaign } from './campaign-lock.mjs';
import { defaultSuppressionPath } from './paths.mjs';
import { isSuppressed, addSuppressed } from './suppression.mjs';
import { HOUR_MS, DAY_MS, rateLimitsFromEnv, createRateLimiter, createPacer } from './rate.mjs';
import { isTransient, isPolicyBlock, isMailboxFull, isHardBounce, failureDetails, isFatal } from './failures.mjs';

/** @typedef {import('../core.mjs').SendLogEntry} SendLogEntry */
/** @typedef {import('../core.mjs').FailedRecipient} FailedRecipient */
/** @typedef {import('../core.mjs').SendResult} SendResult */
/** @typedef {import('../core.mjs').CampaignRunSummary} CampaignRunSummary */
/** @typedef {import('../core.mjs').RunCampaignOptions} RunCampaignOptions */

/**
 * Exit codes for a run stopped by a signal (128 + signal number).
 * @type {Record<string, number>}
 */
export const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 };

/**
 * The message printed when a signal stopped a campaign part-way.
 * @param {string} signal
 * @param {CampaignRunSummary} summary
 * @param {{ campaign?: string, resume?: string }} [options]
 * @returns {string}
 */
export function describeInterruption(signal, summary, { campaign = '', resume = '' } = {}) {
  const done = summary.sent + summary.failed + summary.skipped + (summary.uncertain?.length || 0);
  const label = campaign ? `campaign "${campaign}"` : 'the campaign';
  return [
    `Interrupted by ${signal}: ${label} stopped after ${done} of ${summary.total} recipient(s); ${summary.remaining} recipient(s) were not attempted.`,
    `Progress is saved${summary.logPath ? ` in ${summary.logPath}` : ''}. ${resume}`,
  ].join('\n');
}

// ── Send loop ────────────────────────────────────────────────────────
/**
 * @param {RunCampaignOptions} opts
 * @returns {Promise<CampaignRunSummary>}
 */
async function sendCampaign({
  recipients,
  templateHtml,
  subjectTemplate,
  assetsDir,
  campaignId = '',
  alreadySent,
  reviewHolds,
  suppressionPath = defaultSuppressionPath(),
  recipientLists,
  limits = rateLimitsFromEnv(),
  delayMs = 4000,
  mailer,
  logPath,
  onEvent = () => {},
  shouldStop = () => false,
  retryDelay = 5000,
  mailboxFullDelays = [HOUR_MS / 2, 2 * HOUR_MS],
  throttleDelays = [60000, 300000],
}) {
  /** @param {number} ms */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Waiting in small slices keeps "stop" responsive during the gap between
  // messages and during retry backoff, however long they are.
  /** @param {number} ms */
  const pause = async (ms) => {
    let left = ms;
    while (left > 0) {
      if (shouldStop()) return;
      const slice = Math.min(250, left);
      await sleep(slice);
      left -= slice;
    }
  };

  const total = recipients.length;

  // This runs under the campaign lock. Preserve any interrupted attempt before
  // reusing the pending file for another recipient.
  const history = logPath ? readCampaignLog(logPath) : null;
  if (logPath && history?.hasPending) {
    if (history.unresolved) {
      appendLog(logPath, history.unresolved, { ...logLimits(), afterPartialWrite: true });
    } else if (existsSync(logPath)) {
      // A complete JSON record may have survived an interrupted final newline.
      appendFileSync(logPath, '\n');
    }
    rmSync(history.pendingPath);
  }
  const priorEntries = history?.entries ?? [];
  // An explicit snapshot opts into resume checks. Combine it with outcomes
  // recorded since preflight while retaining older entries from the snapshot.
  const sentAtStart = alreadySent ? sentAddresses(priorEntries, campaignId) : new Set();
  if (alreadySent) for (const email of alreadySent) sentAtStart.add(email);
  const unresolved = uncertainAddresses(priorEntries, campaignId);

  // Sends from earlier runs in the last 24 hours count against hourly/daily ceilings too.
  const historySince = Date.now() - DAY_MS;
  const limiter = createRateLimiter({
    ...limits,
    history: priorEntries
      .filter((e) => e.status === 'sent' && Date.parse(e.at) > historySince)
      .map((e) => ({ at: e.at, domain: addressDomain(e.email) })),
  });

  const hourAgo = Date.now() - HOUR_MS;
  const pacer = createPacer({
    perHour: limits.perHour,
    delayMs,
    sentLastHour: priorEntries.filter((e) => e.status === 'sent' && Date.parse(e.at) > hourAgo).length,
  });

  let sent = 0, failed = 0, skipped = 0, suppressed = 0, stopped = false;
  // A broken link (network down, provider blocking the IP) fails every
  // recipient. Retrying each of them three times over a long list hammers the
  // server and delays the real fix, so stop the run after a run of these.
  let transportFailures = 0;
  const MAX_TRANSPORT_FAILURES = 10;
  // One recipient domain refusing on policy may be that domain's own rule.
  // Several in a row, with nothing accepted in between, is about the sender.
  /** @type {Set<string>} */
  const policyBlockDomains = new Set();
  const MAX_POLICY_BLOCK_DOMAINS = 3;
  /** @type {FailedRecipient[]} */
  const failures = [];
  /** @type {FailedRecipient[]} */
  const uncertain = [];

  // A full mailbox goes to the back of the queue and is tried again later.
  const queue = recipients.map((rec, i) => ({ rec, i, deferrals: 0, notBefore: 0 }));

  /** @param {string} email */
  const paceNext = async (email) => {
    const waitMs = pacer.gap();
    // A low ceiling means minutes between messages: say so, or the run looks stuck.
    if (waitMs >= 60000) onEvent({ type: 'throttle', email, waitMs, scope: 'pace' });
    await pause(waitMs);
  };

  recipientsLoop: for (let next = 0; next < queue.length && !stopped; next++) {
    if (shouldStop()) { stopped = true; break; }

    const { rec, i, deferrals, notBefore } = queue[next];
    const addr = rec._email;
    const deferredMs = notBefore - Date.now();
    if (deferredMs > 0) {
      onEvent({ type: 'throttle', email: addr, waitMs: deferredMs, scope: 'mailbox-full' });
      await pause(deferredMs);
      if (shouldStop()) { stopped = true; break; }
    }

    /** @param {string} reason */
    const skip = (reason) => {
      skipped++;
      if (reason === 'suppressed') suppressed++;
      if (logPath) appendLog(logPath, { email: addr, status: 'skipped', ...(reason === 'already-sent' ? {} : { reason }), at: new Date().toISOString(), campaign: campaignId || null });
      onEvent({ type: 'progress', index: i + 1, total, status: 'skip', email: addr, reason });
    };

    const reason = recipientSkipReason(addr, sentAtStart, unresolved, (email) => isSuppressed(suppressionPath, email, recipientLists))
      ?? reviewHolds?.get(addr.toLowerCase());
    if (reason) { skip(reason); continue; }

    const domain = addressDomain(addr);
    const gate = limiter.check(domain);
    if (gate.waitMs > 0) {
      onEvent({ type: 'throttle', email: addr, waitMs: gate.waitMs, scope: gate.scope });
      await pause(gate.waitMs);
      if (shouldStop()) { stopped = true; break; }
    }

    const subject = renderSubject(subjectTemplate, rec);
    const html = render(templateHtml, rec, mailer.cfg);

    /** @type {SendResult | undefined} */
    let result;
    /** @type {string | undefined} */
    let attemptId;
    /** @param {Pick<SendLogEntry, 'status' | 'error' | 'responseCode' | 'messageId'>} outcome */
    const finishAttempt = (outcome) => {
      if (!logPath) return;
      appendLog(logPath, { email: addr, campaign: campaignId || null, at: new Date().toISOString(), attemptId, ...outcome });
      rmSync(`${logPath}.pending`, { force: true });
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (isSuppressed(suppressionPath, addr, recipientLists)) {
        skip('suppressed');
        continue recipientsLoop;
      }
      if (logPath) {
        attemptId = randomUUID();
        recordPendingSend(logPath, {
          email: addr,
          campaign: campaignId || null,
          at: new Date().toISOString(),
          status: 'uncertain',
          attemptId,
          error: 'The send was interrupted before its SMTP outcome could be recorded.',
        });
      }
      result = await mailer.send({ to: addr, name: rec._name, subject, html, assetsDir });
      if (result.success) break;
      if (result.uncertain) break;
      if (isFatal(result)) {
        finishAttempt({ status: 'failed', ...failureDetails(result) });
        failed++;
        failures.push({ email: addr, error: result.error });
        stopped = true;
        onEvent({ type: 'fatal', email: addr, error: result.error });
        break;
      }
      if (isMailboxFull(result)) {
        if (deferrals >= mailboxFullDelays.length) break;
        if (logPath) rmSync(`${logPath}.pending`);
        transportFailures = 0;
        queue.push({ rec, i, deferrals: deferrals + 1, notBefore: Date.now() + mailboxFullDelays[deferrals] });
        await paceNext(addr);
        continue recipientsLoop;
      }
      if (!isTransient(result) || attempt === 3) break;
      if (logPath) rmSync(`${logPath}.pending`);
      // 421: the server is shedding load or rate limiting this sender. Asking
      // again within seconds makes that worse.
      if (result.responseCode === 421) {
        const waitMs = throttleDelays[attempt - 1];
        onEvent({ type: 'throttle', email: addr, waitMs, scope: 'server' });
        await pause(waitMs);
      } else {
        await pause(attempt * retryDelay);
      }
      if (shouldStop()) break;
    }

    if (!result || stopped) continue;

    if (result.success) {
      transportFailures = 0;
      policyBlockDomains.clear();
      sent++;
      limiter.record(domain);
      finishAttempt({ status: 'sent', messageId: result.messageId || null });
      onEvent({ type: 'progress', index: i + 1, total, status: 'sent', email: addr });
    } else {
      const status = result.uncertain ? 'uncertain' : 'failed';
      if (result.uncertain) uncertain.push({ email: addr, error: result.error });
      else { failed++; failures.push({ email: addr, error: result.error }); }
      // The server said this mailbox does not exist: never write to it again.
      const bounced = !result.uncertain && isHardBounce(result);
      if (bounced) addSuppressed(suppressionPath, [addr], 'hard-bounce', { createParent: false });
      finishAttempt({ status, ...failureDetails(result) });
      onEvent({ type: 'progress', index: i + 1, total, status, email: addr, error: result.error, ...(bounced ? { reason: 'hard-bounce' } : {}) });

      if (isPolicyBlock(result)) policyBlockDomains.add(domain);
      if (policyBlockDomains.size >= MAX_POLICY_BLOCK_DOMAINS) {
        stopped = true;
        onEvent({
          type: 'fatal',
          email: addr,
          error: `${policyBlockDomains.size} recipient domains refused this mail on policy and none accepted it — stopped the run; check the sender's reputation, SPF, DKIM and DMARC before resuming: ${result.error}`,
        });
        break;
      }

      if (result.uncertain || (isTransient(result) && !isMailboxFull(result))) {
        transportFailures++;
        if (transportFailures >= MAX_TRANSPORT_FAILURES) {
          stopped = true;
          onEvent({
            type: 'fatal',
            email: addr,
            error: `The mail server failed ${transportFailures} times in a row — stopped the run instead of retrying the rest: ${result.error}`,
          });
          break;
        }
      } else {
        transportFailures = 0;
      }
    }

    if (next < queue.length - 1) await paceNext(addr);
  }

  const remaining = total - sent - failed - skipped - uncertain.length;
  const summary = { sent, failed, skipped, suppressed, failures, uncertain, stopped, total, remaining, logPath: logPath || null };
  onEvent({ type: 'done', summary });
  return summary;
}

/**
 * Sends the campaign sequentially, logging every outcome. Shared by the CLI
 * and the GUI so resume, retry and kill-switch rules are identical.
 *
 * Holds the lock on the send log for the whole run, so a second process cannot
 * send from the same log at the same time.
 *
 * onEvent receives:
 *   { type: 'progress', index, total, status: 'sent'|'skip'|'failed'|'uncertain', email, error?, reason? }
 *       (a skip's reason is 'already-sent', 'suppressed' or 'uncertain'; 'uncertain'
 *       means the server may have accepted the message, so it is neither retried
 *       nor mailed again on resume)
 *   { type: 'throttle', email, waitMs, scope }   waiting for a rate ceiling, or, by
 *       scope: 'pace' spreads messages under the hourly ceiling, 'server' backs off after
 *       a 421 reply, 'mailbox-full' retries an address whose mailbox was over quota
 *   { type: 'fatal', email, error }
 *   { type: 'done', summary }
 * @param {RunCampaignOptions} options
 * @returns {Promise<CampaignRunSummary>}
 */
export async function runCampaign(options) {
  const unlock = options.logPath ? lockCampaign(options.logPath) : () => {};
  try {
    return await sendCampaign(options);
  } finally {
    unlock();
  }
}
