import { readFileSync, writeFileSync, statSync, rmSync, linkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { errCode } from '../errors.mjs';

// ── Campaign lock ────────────────────────────────────────────────────
// Two runs sharing a send log (the CLI and the browser, or two CLIs) would each
// read "not sent yet" and mail the same people. A lock file beside the log
// names the process that is sending; a lock whose process is gone is stale and
// is taken over.
/** @type {Set<string>} */
const heldLocks = new Set();

/**
 * @param {number} pid
 * @returns {boolean}
 */
const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) === 'EPERM';
  }
};

/**
 * @param {string} lockPath
 * @returns {{ pid: number, token: string, at?: string } | null}
 */
function lockHolder(lockPath) {
  try {
    const holder = JSON.parse(readFileSync(lockPath, 'utf8'));
    return Number.isInteger(holder?.pid) ? holder : null;
  } catch {
    return null;
  }
}

/**
 * True while the process that wrote the lock is still sending.
 * @param {{ pid: number, token: string } | null} holder
 * @returns {boolean}
 */
function lockIsLive(holder) {
  if (!holder) return false;
  if (heldLocks.has(holder.token)) return true;
  // The same pid without a lock of ours is an earlier run of this program
  // (a container's node is always pid 1), not a concurrent one.
  return holder.pid !== process.pid && processAlive(holder.pid);
}

// Two processes can find the same lock stale. Removing it is not safe on its
// own: the slower one would delete the lock the faster one just took. Removal
// is therefore serialised by a marker file and the lock is judged again under
// it. A takeover takes microseconds, so an older marker was left by a process
// that died partway.
const TAKEOVER_STALE_MS = 10000;

/**
 * @param {{ pid: number }} holder
 * @param {string} logPath
 * @param {string} lockPath
 * @returns {Error}
 */
const lockBusyError = (holder, logPath, lockPath) => new Error(`Another Mailroom campaign (process ${holder.pid}) is already sending with ${logPath}. Wait for it to finish; if that process is gone, delete ${lockPath}.`);

/**
 * Removes a lock whose holder is gone, unless another process took it meanwhile.
 * @param {string} logPath
 * @param {string} lockPath
 */
function removeStaleLock(logPath, lockPath) {
  const marker = `${lockPath}.takeover`;
  try {
    writeFileSync(marker, String(process.pid), { flag: 'wx' });
  } catch (err) {
    if (errCode(err) !== 'EEXIST') throw err;
    const held = statSync(marker, { throwIfNoEntry: false });
    if (!held) return; // released just now: look at the lock again
    if (Date.now() - held.mtimeMs <= TAKEOVER_STALE_MS) {
      throw new Error(`Another Mailroom process is taking over ${lockPath}. Try again in a moment.`, { cause: err });
    }
    rmSync(marker, { force: true });
    return;
  }
  try {
    const current = lockHolder(lockPath);
    if (current && lockIsLive(current)) throw lockBusyError(current, logPath, lockPath);
    rmSync(lockPath, { force: true });
  } finally {
    rmSync(marker, { force: true });
  }
}

/**
 * Claims the right to send with this log; returns the function that gives it up.
 * @param {string} logPath
 * @returns {() => void}
 */
export function lockCampaign(logPath) {
  const lockPath = `${logPath}.lock`;
  const token = randomUUID();
  // Linking a finished file makes the lock appear whole or not at all.
  const staging = `${lockPath}.${process.pid}.${token}`;
  try {
    try {
      writeFileSync(staging, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
    } catch (err) {
      // No log folder: there is nothing to share, and appendLog reports it.
      if (errCode(err) === 'ENOENT') return () => {};
      throw err;
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        linkSync(staging, lockPath);
        heldLocks.add(token);
        return () => {
          heldLocks.delete(token);
          if (lockHolder(lockPath)?.token === token) rmSync(lockPath, { force: true });
        };
      } catch (err) {
        if (errCode(err) !== 'EEXIST') throw err;
      }
      const holder = lockHolder(lockPath);
      if (holder && lockIsLive(holder)) throw lockBusyError(holder, logPath, lockPath);
      removeStaleLock(logPath, lockPath);
    }
    throw new Error(`Cannot lock ${lockPath}: another process keeps taking it`);
  } finally {
    rmSync(staging, { force: true });
  }
}
