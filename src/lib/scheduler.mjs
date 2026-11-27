// Persistent campaign schedule queue.
//
// Each entry snapshots its full recipient rows at schedule time so later CSV
// edits cannot alter an approved run. Mutations serialize through an in-process
// lock and re-read from disk before writing, preventing a long-running send
// from clobbering schedules created or cancelled in the meantime.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  readLog,
  readSuppressions,
  selectCampaignBatch,
  sentAddresses,
  suppressedAddresses,
} from './core.mjs';

export function readSchedule(schedulePath) {
  if (!existsSync(schedulePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(schedulePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[schedule] unreadable file:', err.message);
    return [];
  }
}

export function writeSchedule(schedulePath, entries) {
  mkdirSync(dirname(schedulePath), { recursive: true });
  const staging = `${schedulePath}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(entries, null, 2));
    renameSync(staging, schedulePath);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}

function serializeRecipient(rec) {
  const out = {};
  for (const [k, v] of Object.entries(rec || {})) {
    if (!k.startsWith('_') && v !== undefined && v !== '') out[k] = v;
  }
  out.email = rec._email ?? rec.email ?? '';
  out.name = rec._name ?? rec.name ?? '';
  out.company = rec._company ?? rec.company ?? '';
  return out;
}

function hydrateRecipient(r) {
  const out = {};
  for (const [k, v] of Object.entries(r || {})) {
    out[k.toLowerCase()] = String(v ?? '');
  }
  out._email = String(r?._email ?? r?.email ?? '');
  out._name = String(r?._name ?? r?.name ?? '');
  out._company = String(r?._company ?? r?.company ?? '');
  return out;
}

export function createScheduler({
  schedulePath,
  templateDir,
  logPath,
  suppressionsPath,
  graceMs,
  tickMs,
  startCampaign,
  runningJob,
  delayFrom,
  safePath,
  assetsDirFor,
  rel,
  isShuttingDown = () => false,
}) {
  let timer = null;
  let ticking = false;
  let activeFire = null;
  let writeChain = Promise.resolve();

  function withScheduleLock(fn) {
    const run = writeChain.then(() => fn());
    writeChain = run.catch(() => {});
    return run;
  }

  function templateFor(entry) {
    const path = safePath(entry.template, { roots: [templateDir], ext: ['.html', '.htm'] });
    return { path, html: readFileSync(path, 'utf8'), assetsDir: assetsDirFor(path) };
  }

  async function fireScheduled(entrySnapshot) {
    let status = 'failed';
    let error = null;
    let result = null;
    let stoppedAt = null;
    try {
      const template = templateFor(entrySnapshot);
      const campaignId = String(entrySnapshot.campaign || '');
      const rawRecipients = (entrySnapshot.recipients || []).map(hydrateRecipient);
      if (!rawRecipients.length) throw new Error('The scheduled list has no recipients');

      const alreadySent = sentAddresses(readLog(logPath), campaignId);
      const suppressed = suppressedAddresses(readSuppressions(suppressionsPath));
      const { batch } = selectCampaignBatch(rawRecipients, { alreadySent, suppressed });

      const job = startCampaign({
        recipients: batch,
        parsed: { recipients: batch },
        templateHtml: template.html,
        assetsDir: template.assetsDir,
        subject: entrySnapshot.subject,
        campaignId,
        alreadySent,
        suppressed,
        logSkips: false,
      }, { delay: delayFrom(entrySnapshot.delay) });

      const summary = await job.finished;
      result = {
        sent: summary?.sent || 0,
        failed: summary?.failed || 0,
        ...(summary?.hardBounced ? { hardBounced: summary.hardBounced } : {}),
        skipped: summary?.skipped || 0,
      };
      if (summary?.stopped) {
        if (isShuttingDown()) {
          status = 'pending';
          error = null;
          stoppedAt = new Date().toISOString();
        } else {
          status = 'failed';
          error = summary.error || 'Stopped before finishing — retry to send remaining recipients';
        }
      } else if (summary?.error || (!summary?.sent && summary?.failed)) {
        status = 'failed';
        error = summary?.error || null;
      } else {
        status = 'sent';
      }
    } catch (err) {
      status = 'failed';
      error = err.message;
    }

    await withScheduleLock(() => {
      const current = readSchedule(schedulePath);
      const target = current.find((e) => e.id === entrySnapshot.id);
      if (!target) return;
      target.status = status;
      target.error = error;
      target.result = result;
      if (stoppedAt) target.stoppedAt = stoppedAt;
      else delete target.stoppedAt;
      writeSchedule(schedulePath, current);
    });
  }

  async function tick() {
    if (ticking || isShuttingDown()) return;
    ticking = true;
    try {
      const due = await withScheduleLock(() => {
        const list = readSchedule(schedulePath);
        const now = Date.now();
        let changed = false;

        const cutoff = now - 60 * 24 * 60 * 60 * 1000;
        for (let i = list.length - 1; i >= 0; i--) {
          const entry = list[i];
          const finished = entry.status !== 'pending' && entry.status !== 'sending';
          if (finished && Date.parse(entry.at) < cutoff) {
            list.splice(i, 1);
            changed = true;
          }
        }

        for (const entry of list) {
          if (entry.status !== 'pending') continue;
          const stoppedMs = entry.stoppedAt ? Date.parse(entry.stoppedAt) : NaN;
          // Measure missed-grace from shutdown time for interrupted sends so
          // a long campaign doesn't expire while it was actively running.
          const deadlineBase = Number.isFinite(stoppedMs) ? stoppedMs : Date.parse(entry.at);
          if (deadlineBase < now - graceMs) {
            entry.status = 'missed';
            entry.error = 'The server was not running at the scheduled time';
            delete entry.stoppedAt;
            changed = true;
          }
        }

        if (isShuttingDown() || runningJob()) {
          if (changed) writeSchedule(schedulePath, list);
          return null;
        }

        const pendingDue = list
          .filter((entry) => entry.status === 'pending' && Date.parse(entry.at) <= Date.now())
          .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

        const next = pendingDue[0] || null;
        if (!next) {
          if (changed) writeSchedule(schedulePath, list);
          return null;
        }

        next.status = 'sending';
        delete next.stoppedAt;
        writeSchedule(schedulePath, list);
        return structuredClone(next);
      });

      if (due) {
        activeFire = fireScheduled(due).finally(() => { activeFire = null; });
        await activeFire;
      }
    } catch (err) {
      console.error('[schedule] tick failed:', err.message);
    } finally {
      ticking = false;
    }
  }

  function recover() {
    const list = readSchedule(schedulePath);
    const schedMtime = existsSync(schedulePath) ? statSync(schedulePath).mtimeMs : 0;
    const logMtime = existsSync(logPath) ? statSync(logPath).mtimeMs : 0;
    const activityIso = new Date(Math.max(schedMtime, logMtime) || Date.now()).toISOString();
    let changed = false;
    for (const entry of list) {
      if (entry.status !== 'sending') continue;
      entry.status = 'pending';
      entry.error = null;
      entry.stoppedAt = entry.stoppedAt || activityIso;
      changed = true;
    }
    if (changed) writeSchedule(schedulePath, list);
  }

  function start() {
    if (timer) return timer;
    recover();
    timer = setInterval(() => { tick().catch(() => {}); }, Math.max(100, tickMs));
    setTimeout(() => tick().catch(() => {}), 250).unref();
    return timer;
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function view() {
    return readSchedule(schedulePath)
      .slice()
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))
      .map((entry) => ({
        id: entry.id,
        at: entry.at,
        campaign: entry.campaign || '',
        subject: entry.subject,
        recipients: (entry.recipients || []).length,
        template: entry.template,
        delay: entry.delay ?? 4000,
        status: entry.status,
        error: entry.error || null,
        result: entry.result || null,
        createdAt: entry.createdAt || null,
      }));
  }

  async function add({ input, atMs, delay }) {
    return withScheduleLock(() => {
      const list = readSchedule(schedulePath);
      const active = list.filter((e) => e.status === 'pending' || e.status === 'sending').length;
      if (active >= 100) {
        const err = new Error('Too many scheduled campaigns — finish or cancel some first');
        err.status = 400;
        throw err;
      }

      const entry = {
        id: randomUUID(),
        at: new Date(atMs).toISOString(),
        createdAt: new Date().toISOString(),
        campaign: input.campaignId,
        subject: input.subject,
        template: rel(input.templatePath),
        delay: delayFrom(delay),
        recipients: input.parsed.recipients.map(serializeRecipient),
        status: 'pending',
        error: null,
        result: null,
      };
      list.push(entry);
      writeSchedule(schedulePath, list);
      return view().find((e) => e.id === entry.id);
    });
  }

  async function cancel(id) {
    return withScheduleLock(() => {
      const list = readSchedule(schedulePath);
      const entry = list.find((e) => e.id === id);
      if (!entry) return { found: false };
      if (entry.status !== 'pending' && entry.status !== 'missed') {
        return { found: true, conflict: `Cannot cancel a campaign that is ${entry.status}` };
      }
      entry.status = 'cancelled';
      writeSchedule(schedulePath, list);
      return { found: true, ok: true };
    });
  }

  async function runNow(id) {
    const res = await withScheduleLock(() => {
      const list = readSchedule(schedulePath);
      const entry = list.find((e) => e.id === id);
      if (!entry) return { found: false };
      if (entry.status === 'sending') return { found: true, conflict: 'That campaign is sending already' };
      if (runningJob()) return { found: true, conflict: 'A campaign is already running' };
      entry.at = new Date().toISOString();
      entry.status = 'pending';
      entry.error = null;
      delete entry.stoppedAt;
      writeSchedule(schedulePath, list);
      return { found: true, ok: true };
    });
    if (res.ok) tick().catch(() => {});
    return res;
  }

  async function reschedule(id, atMs) {
    return withScheduleLock(() => {
      const list = readSchedule(schedulePath);
      const entry = list.find((e) => e.id === id);
      if (!entry) return { found: false };
      if (entry.status === 'sending') {
        return { found: true, conflict: 'Cannot reschedule a campaign that is currently sending' };
      }
      entry.at = new Date(atMs).toISOString();
      entry.status = 'pending';
      entry.error = null;
      delete entry.stoppedAt;
      writeSchedule(schedulePath, list);
      return { found: true, ok: true, entry: view().find((e) => e.id === entry.id) };
    });
  }

  async function drain() {
    if (activeFire) await activeFire;
    await writeChain;
  }

  return { start, stop, tick, drain, view, add, cancel, runNow, reschedule };
}
