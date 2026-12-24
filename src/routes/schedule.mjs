import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { countAlreadySent, emailRe, readLog, resolveSmtpConfig, sentAddresses } from '../lib/core.mjs';
import { appendAudit } from '../lib/audit.mjs';
import { errCode, errMsg, httpError } from '../lib/errors.mjs';
import { inlineAssetsHash, resolveInput, snapshotInlineAssets } from './recipients.mjs';
import { delayFrom, mailedLists, runningJob, startCampaign } from './send.mjs';
import { complianceIssue } from './settings.mjs';
import { assetsDirFor, rel, safePath } from './templates.mjs';

/** @typedef {import('./index.mjs').RouteDef} RouteDef */
/** @typedef {import('./index.mjs').ServerState} ServerState */
/** @typedef {import('../lib/core.mjs').Recipient} Recipient */
/** @typedef {import('./send.mjs').JobSummary} JobSummary */
/** @typedef {{ email: string, name: string, company: string, fields: Record<string, string> }} ScheduledRecipient */
/**
 * @typedef {{
 *   id: string,
 *   at: string,
 *   createdAt?: string,
 *   createdBy?: string | null,
 *   campaign: string,
 *   subject: string,
 *   template: string,
 *   templateHash?: string,
 *   assetsHash?: string,
 *   delay: number,
 *   recipients: ScheduledRecipient[],
 *   lists?: string[],
 *   status: string,
 *   interrupted?: boolean,
 *   error: string | null,
 *   result: { sent: number, failed: number, skipped: number, uncertain?: number } | null,
 * }} ScheduleEntry
 */

// ── Scheduled campaigns ──────────────────────────────────────────────
// The queue lives in a JSON file next to the send log, so a restart keeps it.
// Each entry stores its recipients at the moment it was scheduled: editing a
// CSV later cannot change what a queued send will do.
// Set by the CSV reader from the email, name and company columns; every other column is a merge field.
const RECIPIENT_ALIASES = new Set(['_email', '_name', '_company']);
const scheduleStatuses = new Set(['pending', 'sending', 'sent', 'missed', 'cancelled', 'failed']);
/** @type {{ path: string, stamp: string | null, healthy: boolean, lists: string[] } | null} */
let lastQueueCheck = null;

/** @param {unknown} value */
function isScheduleEntry(value) {
  if (!value || typeof value !== 'object') return false;
  const entry = /** @type {Record<string, unknown>} */ (value);
  return typeof entry.id === 'string' && entry.id !== ''
    && typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at))
    && typeof entry.subject === 'string' && typeof entry.template === 'string'
    && typeof entry.status === 'string' && scheduleStatuses.has(entry.status)
    && (entry.lists === undefined || (Array.isArray(entry.lists) && entry.lists.every((/** @type {unknown} */ list) => typeof list === 'string')))
    && Array.isArray(entry.recipients)
    && entry.recipients.every((/** @type {unknown} */ recipient) => recipient && typeof recipient === 'object'
      && 'email' in recipient && typeof recipient.email === 'string' && emailRe.test(recipient.email));
}

/** @param {string} path */
function scheduleStamp(path) {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) throw new Error('Expected a schedule file');
    return `${stats.dev}:${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`;
  } catch (err) {
    if (errCode(err) === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false })) return null;
    throw err;
  }
}

/**
 * @param {ServerState} state
 * @returns {ScheduleEntry[]}
 */
function readSchedule(state) {
  const path = state.schedulePath;
  /** @type {string | null | undefined} */
  let stamp;
  try {
    stamp = scheduleStamp(path);
    const parsed = stamp === null ? [] : JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed) || !parsed.every(isScheduleEntry)) throw new Error('Invalid schedule data');
    lastQueueCheck = { path, stamp, healthy: true, lists: [...new Set(parsed.flatMap((entry) => entry.lists ?? []))] };
    return parsed;
  } catch (cause) {
    lastQueueCheck = stamp === undefined ? null : { path, stamp, healthy: false, lists: [] };
    const error = httpError(503, 'Cannot read the schedule. Check the schedule file before making changes.');
    throw Object.assign(error, { cause });
  }
}

/** @param {ServerState} state */
export function isScheduleStorageHealthy(state) {
  try {
    const stamp = scheduleStamp(state.schedulePath);
    if (lastQueueCheck?.path === state.schedulePath && lastQueueCheck.stamp === stamp) {
      return lastQueueCheck.healthy;
    }
    readSchedule(state);
    return true;
  } catch {
    return false;
  }
}

/**
 * The recipient files the server has mailed or queued: nothing may be written
 * to one of them as if it were the do-not-email list. A queue that cannot be
 * read adds none, so people can still opt out.
 * @param {ServerState} state
 * @returns {string[]}
 */
export function listsInUse(state) {
  const queued = isScheduleStorageHealthy(state) ? lastQueueCheck?.lists ?? [] : [];
  return [...mailedLists(), ...queued.map((list) => resolve(state.root, list))];
}

/**
 * @param {ScheduleEntry[]} entries
 * @param {ServerState} state
 */
function writeSchedule(entries, state) {
  const staging = `${state.schedulePath}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(entries, null, 2));
    renameSync(staging, state.schedulePath);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}

/** @param {ServerState} state */
function scheduleView(state) {
  return readSchedule(state)
    .slice()
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .map((entry) => ({
      id: entry.id,
      at: entry.at,
      campaign: entry.campaign || '',
      subject: entry.subject,
      recipients: (entry.recipients || []).length,
      template: entry.template,
      status: entry.status,
      interrupted: Boolean(entry.interrupted),
      error: entry.error || null,
      result: entry.result || null,
      createdAt: entry.createdAt || null,
    }));
}

/** @param {string} text */
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * @param {ScheduleEntry} entry
 * @param {ServerState} state
 */
function templateFor(entry, state) {
  const path = safePath(entry.template, state, { roots: [state.templateDir], ext: ['.html', '.htm'] });
  const html = readFileSync(path, 'utf8');
  // The recipients and subject were fixed when this was scheduled; so was what
  // the person approved in the preview. Entries from before the hash existed
  // have nothing to compare with.
  if (entry.templateHash && sha256(html) !== entry.templateHash) {
    throw new Error(`Template changed since scheduling: ${entry.template} is no longer what was approved. Check it, then schedule the campaign again.`);
  }
  return { path, html, assetsDir: assetsDirFor(path, state) };
}

/**
 * Runs one due entry; the caller has already marked it "sending".
 * @param {ScheduleEntry} entry
 * @param {ServerState} state
 */
async function fireScheduled(entry, state) {
  // Set again below if this run is cut short too.
  entry.interrupted = false;
  try {
    // Without them nothing can tell whether the do-not-email list is now one of the lists being mailed.
    if (!entry.lists) {
      throw new Error('An older version of Mailroom queued this campaign without recording which lists it mails. Review it on the Send page, then send or schedule it again under the same campaign name; people already mailed are skipped.');
    }
    const template = templateFor(entry, state);
    const campaignId = String(entry.campaign || '');
    /** @type {Recipient[]} */
    const recipients = (entry.recipients || []).map((r) => ({
      ...r.fields,
      _email: r.email,
      _name: r.name || '',
      _company: r.company || '',
    }));
    if (!recipients.length) throw new Error('The scheduled list has no recipients');

    // Sending from this snapshot keeps an image replaced during the run out of it.
    const cfg = resolveSmtpConfig();
    const inlineAssets = snapshotInlineAssets({ assetsDir: template.assetsDir, templateHtml: template.html, parsed: { recipients } }, cfg);
    if (entry.assetsHash && inlineAssetsHash(inlineAssets) !== entry.assetsHash) {
      throw new Error(`Images changed since scheduling: the images in ${entry.template} are no longer what was approved. Check them, then schedule the campaign again.`);
    }

    const alreadySent = sentAddresses(readLog(state.logPath), campaignId);
    const job = startCampaign({
      parsed: { recipients },
      csvPaths: entry.lists.map((list) => resolve(state.root, list)),
      templateHtml: template.html,
      templatePath: template.path,
      assetsDir: template.assetsDir,
      subject: entry.subject,
      campaignId,
      alreadySent,
    }, state, { delay: delayFrom(entry.delay), cfg, inlineAssets, actor: entry.createdBy ?? null, scheduleId: entry.id });
    job.scheduleId = entry.id;

    const summary = /** @type {JobSummary | null} */ (await job.finished);
    entry.result = {
      sent: summary?.sent || 0,
      failed: summary?.failed || 0,
      skipped: summary?.skipped || 0,
      ...(summary?.uncertain?.length ? { uncertain: summary.uncertain.length } : {}),
    };
    const stopping = state.isShuttingDown();
    if (job.cancelled && (summary?.remaining || 0) > 0) {
      // Stopped part-way. A shutdown puts the entry back in line so the next
      // start resumes it (the log skips whoever was already mailed); a person
      // pressing Stop means it is over.
      entry.status = stopping ? 'pending' : 'cancelled';
      if (stopping) {
        entry.result = null;
        entry.interrupted = true;
      }
    } else {
      // The run ended early on its own (a fatal SMTP reply, or too many
      // transport failures in a row) with recipients never attempted.
      const haltedEarly = Boolean(summary?.stopped) && (summary?.remaining || 0) > 0;
      const { sent, failed, uncertain = 0 } = entry.result;
      const nobodyMailed = !sent && !failed && !uncertain && !countAlreadySent(recipients, alreadySent);
      entry.status = summary?.error || haltedEarly || nobodyMailed || (!sent && (failed || uncertain)) ? 'failed' : 'sent';
      if (nobodyMailed) entry.error = 'Nobody was mailed: every recipient is suppressed or has an unconfirmed earlier attempt';
      if (haltedEarly && !summary?.error) {
        const fatal = [...job.events].reverse().find((event) => event.type === 'fatal');
        entry.error = fatal && 'error' in fatal ? String(fatal.error) : 'The run stopped before every recipient was attempted';
      }
    }
    if (summary?.error) entry.error = summary.error;
  } catch (err) {
    entry.status = 'failed';
    entry.error = errMsg(err);
  } finally {
    // A send can run for hours, during which schedules are added and
    // cancelled. Write this entry's outcome into the file as it is now rather
    // than overwriting it with the copy read before the send began.
    const current = readSchedule(state);
    const stored = current.find((e) => e.id === entry.id);
    if (stored) {
      stored.status = entry.status;
      if (entry.interrupted) stored.interrupted = true;
      else delete stored.interrupted;
      stored.error = entry.error ?? null;
      stored.result = entry.result ?? null;
      writeSchedule(current, state);
    }
  }
}

/** @type {ReturnType<typeof setInterval> | null} */
let schedulerTimer = null;
let ticking = false;
let schedulerPaused = false;
let needsRecovery = false;
let startupCutoff = -Infinity;

export const isTicking = () => ticking;
export const isSchedulerRunning = () => Boolean(schedulerTimer);
export const isSchedulerPaused = () => schedulerPaused;

/** @param {ServerState} state */
async function tick(state) {
  if (schedulerPaused || ticking || state.isShuttingDown()) return;
  ticking = true;
  try {
    recoverIfNeeded(state);
    const list = readSchedule(state);
    const now = Date.now();
    let changed = false;

    // Keep the queue file from growing forever: finished entries are history,
    // not state, and 60 days of it is plenty. A missed one still waits for
    // someone to send, reschedule or discard it.
    const cutoff = now - 60 * 24 * 60 * 60 * 1000;
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i];
      const finished = entry.status !== 'pending' && entry.status !== 'sending' && entry.status !== 'missed';
      if (finished && Date.parse(entry.at) < cutoff) {
        list.splice(i, 1);
        changed = true;
      }
    }

    // Anything that came due long before the server was up is not sent late. A
    // send that was cut short is not "late": it started on time and the log
    // keeps it from mailing anyone twice, so it always carries on.
    for (const entry of list) {
      if (entry.status === 'pending' && !entry.interrupted && Date.parse(entry.at) < startupCutoff) {
        entry.status = 'missed';
        entry.error = 'The server was not running at the scheduled time';
        changed = true;
      }
    }
    if (changed) writeSchedule(list, state);

    if (runningJob()) return;
    const due = list.find((entry) => entry.status === 'pending' && Date.parse(entry.at) <= Date.now());
    if (!due) return;

    due.status = 'sending';
    writeSchedule(list, state);
    await fireScheduled(due, state);
  } catch (err) {
    console.error('[schedule] tick failed:', errMsg(err));
  } finally {
    ticking = false;
  }
}

/**
 * A crash or restart can leave an entry marked "sending" with no job behind
 * it. Nothing is running this early in the process, so put it back in line,
 * flagged as interrupted so it resumes whatever the grace window says.
 * @param {ServerState} state
 */
function recoverSchedule(state) {
  const list = readSchedule(state);
  let changed = false;
  for (const entry of list) {
    if (entry.status !== 'sending') continue;
    entry.status = 'pending';
    entry.interrupted = true;
    entry.error = null;
    changed = true;
  }
  if (changed) writeSchedule(list, state);
}

/** @param {ServerState} state */
function recoverIfNeeded(state) {
  if (!needsRecovery) return;
  recoverSchedule(state);
  needsRecovery = false;
}

/** Starts the queue timer; safe to call twice. @param {ServerState} state @param {{ paused?: boolean }} [options] */
export function startScheduler(state, { paused = false } = {}) {
  if (schedulerTimer) return;
  schedulerPaused = paused;
  needsRecovery = true;
  if (schedulerPaused) return;
  startupCutoff = Date.now() - state.graceMs;
  try {
    recoverIfNeeded(state);
  } catch (err) {
    console.error('[schedule] startup could not recover the queue:', errMsg(err));
  }
  schedulerTimer = setInterval(() => { tick(state).catch(() => {}); }, Math.max(100, state.tickMs));
  setTimeout(() => tick(state).catch(() => {}), 250).unref();
  return schedulerTimer;
}

export function stopScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

/** @param {unknown} raw @returns {{ at: number } | { error: string }} */
function parseFutureAt(raw) {
  const at = Date.parse(String(raw || ''));
  if (!Number.isFinite(at)) return { error: 'Pick a date and time' };
  if (at < Date.now() + 1000) return { error: 'Pick a time in the future' };
  return { at };
}

/** @type {RouteDef[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/schedule',
    handler: ({ json, state }) => json(200, {
      entries: scheduleView(state),
      now: new Date().toISOString(),
      graceMs: state.graceMs,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      paused: schedulerPaused,
    }),
  },
  {
    method: 'POST',
    path: '/api/schedule',
    handler: async ({ readJson, json, fail, state, user }) => {
      const body = await readJson();
      const input = resolveInput(body, state);
      // Queueing before SMTP is set up is allowed; the run re-checks when it fires.
      const smtp = resolveSmtpConfig();
      const issue = smtp.configured ? complianceIssue(smtp) : null;
      if (issue) return fail(400, issue);

      const parsedAt = parseFutureAt(body.at);
      if ('error' in parsedAt) return fail(400, parsedAt.error);
      const at = parsedAt.at;

      const list = readSchedule(state);
      const active = list.filter((e) => e.status === 'pending' || e.status === 'sending').length;
      if (active >= 100) return fail(400, 'Too many scheduled campaigns — finish or cancel some first');

      /** @type {ScheduleEntry} */
      const entry = {
        id: randomUUID(),
        at: new Date(at).toISOString(),
        createdAt: new Date().toISOString(),
        createdBy: user?.username ?? null,
        campaign: input.campaignId,
        subject: input.subject,
        template: rel(input.templatePath, state),
        templateHash: sha256(input.templateHtml),
        assetsHash: inlineAssetsHash(snapshotInlineAssets(input, smtp)),
        delay: delayFrom(body.delay),
        // The files these people came from, which the suppression list must not be.
        lists: input.csvPaths.map((path) => rel(path, state)),
        recipients: input.parsed.recipients.map((r) => ({
          email: r._email,
          name: r._name,
          company: r._company,
          // The other CSV columns, so {{column}} in the template and subject
          // renders the same when the entry fires as it did in the preview.
          fields: Object.fromEntries(Object.entries(r).filter(([key]) => !RECIPIENT_ALIASES.has(key))),
        })),
        status: 'pending',
        error: null,
        result: null,
      };
      list.push(entry);
      writeSchedule(list, state);
      appendAudit(state.auditPath, entry.createdBy ?? null, 'schedule.created', {
        scheduleId: entry.id, campaign: entry.campaign, at: entry.at, recipients: entry.recipients.length,
      });

      return json(201, {
        entry: scheduleView(state).find((e) => e.id === entry.id),
        total: entry.recipients.length,
        skipped: countAlreadySent(input.parsed.recipients, input.alreadySent),
      });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/schedule\/([\w-]+)\/(cancel|run|reschedule)$/,
    handler: async ({ match, readJson, json, fail, state, user }) => {
      const body = match?.[2] === 'reschedule' ? await readJson() : null;
      const list = readSchedule(state);
      const entry = match ? list.find((e) => e.id === match[1]) : null;
      if (!entry || !match) return fail(404, 'Unknown scheduled campaign');

      if (match[2] === 'cancel') {
        if (entry.status !== 'pending' && entry.status !== 'missed') {
          return fail(409, `Cannot cancel a campaign that is ${entry.status}`);
        }
        entry.status = 'cancelled';
        writeSchedule(list, state);
        appendAudit(state.auditPath, user?.username ?? null, 'schedule.cancelled', { scheduleId: entry.id, campaign: entry.campaign });
        return json(200, { ok: true });
      }

      if (match[2] === 'reschedule') {
        if (entry.status !== 'pending' && entry.status !== 'missed') {
          return fail(409, `Cannot reschedule a campaign that is ${entry.status}`);
        }
        const parsedAt = parseFutureAt(body?.at);
        if ('error' in parsedAt) return fail(400, parsedAt.error);
        entry.at = new Date(parsedAt.at).toISOString();
        entry.status = 'pending';
        entry.error = null;
        delete entry.interrupted;
        writeSchedule(list, state);
        return json(200, { ok: true, entry: scheduleView(state).find((e) => e.id === entry.id) });
      }

      if (schedulerPaused) return fail(409, 'The scheduler is paused. Restart with scheduling enabled to send.');
      if (entry.status === 'sending') return fail(409, 'That campaign is sending already');
      if (entry.status !== 'pending' && entry.status !== 'missed') {
        return fail(409, `Cannot send a campaign that is ${entry.status}`);
      }
      if (runningJob()) return fail(409, 'A campaign is already running');
      entry.at = new Date().toISOString();
      entry.status = 'pending';
      entry.error = null;
      writeSchedule(list, state);
      appendAudit(state.auditPath, user?.username ?? null, 'schedule.run_now', { scheduleId: entry.id, campaign: entry.campaign });
      tick(state).catch(() => {});
      return json(202, { ok: true });
    },
  },
];
