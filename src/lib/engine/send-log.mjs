import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, statSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { errMsg, errCode } from '../errors.mjs';

/** @typedef {import('../core.mjs').Recipient} Recipient */
/** @typedef {import('../core.mjs').SendLogEntry} SendLogEntry */
/** @typedef {import('../core.mjs').CampaignSummary} CampaignSummary */
/** @typedef {import('../core.mjs').RecipientSkipReason} RecipientSkipReason */

// ── Send log (resumability) ──────────────────────────────────────────
// The log is the resume state, so it is never truncated: a full file is
// renamed to <log>.1 (older archives shift up, the oldest past the retention
// count is deleted) and reads span the live file and every archive.
const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_LOG_KEEP = 5;

/**
 * Rotation limits from SEND_LOG_MAX_BYTES (0 disables rotation) and SEND_LOG_KEEP.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ maxBytes: number, keep: number }}
 */
export function logLimits(env = process.env) {
  /**
   * @param {string | undefined} text
   * @param {number} fallback
   * @param {number} min
   * @returns {number}
   */
  const whole = (text, fallback, min) => (/^\d+$/.test(String(text ?? '').trim()) && Number(text) >= min ? Number(text) : fallback);
  return {
    maxBytes: whole(env.SEND_LOG_MAX_BYTES, DEFAULT_LOG_MAX_BYTES, 0),
    keep: whole(env.SEND_LOG_KEEP, DEFAULT_LOG_KEEP, 1),
  };
}

/**
 * Archives of a log as `{ n, path }`, oldest (highest n) first.
 * @param {string} logPath
 * @returns {{ n: number, path: string }[]}
 */
export function logArchives(logPath) {
  const prefix = `${basename(logPath)}.`;
  /** @type {string[]} */
  let names;
  try {
    names = readdirSync(dirname(logPath));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .map((name) => ({ n: Number(name.slice(prefix.length)), path: join(dirname(logPath), name) }))
    .sort((a, b) => b.n - a.n);
}

/**
 * @param {string} path
 * @param {SendLogEntry[]} entries
 */
function parseLogFile(path, entries) {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* ignore malformed line */ }
  }
}

/** @param {string} logPath */
export function readCampaignLog(logPath) {
  /** @type {SendLogEntry | null} */
  let attempt = null;
  const pendingPath = `${logPath}.pending`;
  try {
    attempt = JSON.parse(readFileSync(pendingPath, 'utf8'));
  } catch (err) {
    if (errCode(err) !== 'ENOENT') throw err;
  }

  /** @type {SendLogEntry[]} */
  const entries = [];
  for (const { path } of logArchives(logPath)) parseLogFile(path, entries);
  if (existsSync(logPath)) parseLogFile(logPath, entries);
  const unresolved = attempt && !entries.some((entry) => entry.attemptId === attempt.attemptId) ? attempt : null;
  if (unresolved) entries.push(unresolved);
  return { entries, pendingPath, hasPending: Boolean(attempt), unresolved };
}

/**
 * Every outcome, oldest first, including an attempt with no recorded result.
 * @param {string} logPath
 * @returns {SendLogEntry[]}
 */
export function readLog(logPath) {
  return readCampaignLog(logPath).entries;
}

/**
 * @param {string} logPath
 * @param {number} keep
 */
function rotateLog(logPath, keep) {
  for (const { n, path } of logArchives(logPath)) {
    if (n >= keep) rmSync(path, { force: true });
    else renameSync(path, `${logPath}.${n + 1}`);
  }
  renameSync(logPath, `${logPath}.1`);
}

/**
 * Addresses already sent for this campaign. A campaign is the unit of
 * resumability; without one, any prior send to the address counts.
 * @param {SendLogEntry[]} entries
 * @param {string} [campaignId]
 * @returns {Set<string>}
 */
export function sentAddresses(entries, campaignId = '') {
  const id = String(campaignId || '').trim();
  /** @type {Set<string>} */
  const set = new Set();
  for (const entry of entries) {
    if (entry.status !== 'sent') continue;
    if (id && entry.campaign !== id) continue;
    set.add(String(entry.email).toLowerCase());
  }
  return set;
}

/**
 * Addresses whose last attempt ended with an unknown outcome; they are not mailed again.
 * @param {SendLogEntry[]} entries
 * @param {string} [campaignId]
 * @returns {Set<string>}
 */
export function uncertainAddresses(entries, campaignId = '') {
  const id = String(campaignId || '').trim();
  /** @type {Set<string>} */
  const set = new Set();
  for (const entry of entries) {
    if (entry.status !== 'uncertain') continue;
    if (id && entry.campaign !== id) continue;
    set.add(String(entry.email).toLowerCase());
  }
  return set;
}

/**
 * @param {string} email
 * @param {ReadonlySet<string>} alreadySent
 * @param {ReadonlySet<string>} unresolved
 * @param {(normalizedEmail: string) => boolean} isBlocked
 * @returns {RecipientSkipReason | null}
 */
export function recipientSkipReason(email, alreadySent, unresolved, isBlocked) {
  const address = email.toLowerCase();
  if (alreadySent.has(address)) return 'already-sent';
  if (unresolved.has(address)) return 'uncertain';
  return isBlocked(address) ? 'suppressed' : null;
}

/**
 * How many of these recipients are already in `alreadySent`; the set also holds addresses of other lists.
 * @param {Recipient[]} recipients
 * @param {Set<string>} alreadySent
 * @returns {number}
 */
export function countAlreadySent(recipients, alreadySent) {
  return recipients.filter((rec) => alreadySent.has(rec._email.toLowerCase())).length;
}

/**
 * @param {SendLogEntry[]} entries
 * @returns {CampaignSummary[]}
 */
export function campaignSummaries(entries) {
  // Keyed by null for sends without a name: a campaign may be called "(untagged)".
  /** @type {Map<string | null, CampaignSummary>} */
  const byName = new Map();
  for (const entry of entries) {
    const name = entry.campaign || null;
    let c = byName.get(name);
    if (!c) {
      c = { id: name ?? '(untagged)', untagged: name === null, sent: 0, skipped: 0, failed: 0, uncertain: 0, last: null, lastError: null };
      byName.set(name, c);
    }
    if (entry.status === 'sent') c.sent++;
    else if (entry.status === 'skipped') c.skipped++;
    else if (entry.status === 'uncertain') c.uncertain++;
    else if (entry.status === 'failed') {
      c.failed++;
      if (entry.error) c.lastError = entry.error;
    }
    if (!c.last || String(entry.at) > String(c.last)) c.last = entry.at;
  }
  return [...byName.values()].sort((a, b) => String(b.last).localeCompare(String(a.last)));
}

/**
 * Resolves the latest outcome per address for `campaignId` into `{ sent, failed, unsent }`.
 * An empty `campaignId` covers every entry; null covers only sends without a campaign name.
 * `unsent` lists addresses in `allRecipients` not yet sent/uncertain and not suppressed.
 * @param {SendLogEntry[]} entries
 * @param {Recipient[]} [allRecipients]
 * @param {string | null} [campaignId]
 * @param {Set<string>} [suppressed]
 */
export function campaignDeliveryLists(entries, allRecipients = [], campaignId = '', suppressed = new Set()) {
  const target = campaignId === null ? null : campaignId.trim();
  /** @type {Map<string, Recipient>} */
  const metaByEmail = new Map();
  for (const rec of allRecipients) {
    const key = String(rec._email || '').toLowerCase();
    if (key && !metaByEmail.has(key)) metaByEmail.set(key, rec);
  }

  /** @type {Map<string, SendLogEntry>} */
  const latest = new Map();
  for (const entry of entries) {
    if (entry.status !== 'sent' && entry.status !== 'failed' && entry.status !== 'uncertain') continue;
    if (target === null ? entry.campaign : target && entry.campaign !== target) continue;
    const key = String(entry.email || '').toLowerCase();
    if (!key) continue;
    const prev = latest.get(key);
    if (!prev || String(entry.at || '') >= String(prev.at || '')) {
      latest.set(key, entry);
    }
  }

  /** @type {Array<{ email: string, name: string, company: string, responseCode: number | string, error: string, at: string }>} */
  const sent = [];
  /** @type {Array<{ email: string, name: string, company: string, responseCode: number | string, error: string, at: string }>} */
  const failed = [];
  /** @type {Set<string>} */
  const sentSet = new Set();
  /** @type {Set<string>} */
  const uncertainSet = new Set();

  for (const [key, entry] of latest) {
    const meta = metaByEmail.get(key);
    const row = {
      email: meta?._email || entry.email,
      name: meta?._name || '',
      company: meta?._company || '',
      responseCode: entry.responseCode ?? '',
      error: entry.error || '',
      at: entry.at || '',
    };
    if (entry.status === 'sent') {
      sentSet.add(key);
      sent.push(row);
    } else if (entry.status === 'uncertain') {
      uncertainSet.add(key);
    } else {
      failed.push(row);
    }
  }

  const unsent = allRecipients.filter((rec) => {
    const key = String(rec._email || '').toLowerCase();
    return !sentSet.has(key) && !uncertainSet.has(key) && !suppressed.has(key);
  });
  return { sent, failed, unsent };
}

/**
 * @param {string} logPath
 * @param {SendLogEntry} entry
 * @param {{ maxBytes: number, keep: number, afterPartialWrite?: boolean }} [limits]
 */
export function appendLog(logPath, entry, { maxBytes, keep, afterPartialWrite = false } = logLimits()) {
  try {
    if (maxBytes > 0 && existsSync(logPath) && statSync(logPath).size >= maxBytes) rotateLog(logPath, keep);
    const boundary = afterPartialWrite ? '\n' : '';
    appendFileSync(logPath, `${boundary}${JSON.stringify(entry)}\n`);
  } catch (err) {
    throw sendLogWriteError(logPath, err);
  }
}

/** @param {string} logPath @param {unknown} err */
function sendLogWriteError(logPath, err) {
  return new Error(
    `Cannot write the send log ${logPath}: ${errMsg(err)}. Fix the log storage before resuming. An attempt without a recorded outcome will be held as unconfirmed.`,
    { cause: err },
  );
}

/** @param {string} logPath @param {SendLogEntry} entry */
export function recordPendingSend(logPath, entry) {
  const pendingPath = `${logPath}.pending`;
  const staging = `${pendingPath}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(entry), { mode: 0o600 });
    renameSync(staging, pendingPath);
  } catch (err) {
    throw sendLogWriteError(logPath, err);
  }
}
