import { accessSync, constants, readFileSync, appendFileSync, mkdirSync, existsSync, lstatSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { realPath, sameFile, signupPathProblem } from '../config.mjs';
import { errMsg, errCode } from '../errors.mjs';
import { signupListPath } from './paths.mjs';
import { emailRe } from './recipients.mjs';
import { replaceFile } from './replace-file.mjs';

/** @typedef {import('../core.mjs').SuppressionEntry} SuppressionEntry */

// ── Suppression list ─────────────────────────────────────────────────
// Addresses that must never be mailed again (unsubscribes, complaints, hard
// bounces). One CSV, `email,reason,added`; a plain list of addresses also
// works so an export from another tool can be dropped in. The file is checked
// before every message, so an address added while a campaign runs is honoured
// by the very next send.

/** @type {Map<string, { stamp: string, set: Set<string>, entries: SuppressionEntry[] }>} */
const suppressionCache = new Map();

/**
 * @param {unknown} value
 * @returns {string}
 */
const unquoteField = (value) => String(value ?? '').trim().replace(/^"|"$/g, '').trim();

/**
 * @param {string} line
 * @returns {SuppressionEntry | null}
 */
function parseSuppressionLine(line) {
  const parts = String(line).split(/[,;\t]/);
  const email = unquoteField(parts[0]).toLowerCase();
  if (!emailRe.test(email)) return null;
  return {
    email,
    reason: unquoteField(parts[1]),
    added: unquoteField(parts[2]),
  };
}

/** Some programs double the carriage return of a Windows line ending. */
const LINE_END = /\r*\n/;
/** NUL, other control characters and the mark a failed conversion leaves behind. */
const DAMAGED = /[\p{Cc}\ufffd]/u;

/**
 * Why text cannot be used as the list, or null. Skipping what cannot be read
 * would mail people who opted out, so every line with something on it has to be
 * a comment, the header, or a row that starts with an address.
 * @param {string} text
 * @returns {string | null}
 */
function contentProblem(text) {
  if (text.includes('\0')) return 'it is not UTF-8 text';
  if (/\r(?!\r*\n)/.test(text)) return 'it has a carriage return inside a line. Save it again as CSV with ordinary line endings';
  let listed = false;
  /** @type {string[] | null} */
  let header = null;
  for (const [index, line] of text.split(LINE_END).entries()) {
    const fields = line.split(/[,;\t]/).map(unquoteField);
    if (!fields.some(Boolean) || fields[0].startsWith('#')) continue;
    if (emailRe.test(fields[0]) && !DAMAGED.test(fields[0])) {
      listed = true;
      // An address may be the reason, but only under a header that says there is one.
      if (fields.slice(header?.length ?? 1).some((field) => emailRe.test(field))) return `line ${index + 1} has more than one address`;
    } else if (!listed && !header && fields[0] && !/[@<>{}[\]]/.test(line)) header = fields;
    else return `line ${index + 1} does not start with an address`;
  }
  // With nobody below it, the first line has to say that it is this kind of list.
  return header && !listed && !/mail|addr|adres/i.test(header[0]) ? 'it holds no address and has no email header' : null;
}

/**
 * The one place the list is read. It throws rather than return a list that
 * cannot be trusted; only a path with nothing at it, not even a link, that
 * this process has never read is a new install with nobody on the list.
 * @param {string} path
 * @param {{ allowMissingParent?: boolean, recipientLists?: string[] }} [options] recipientLists are the files being mailed
 * @returns {{ stamp: string, set: Set<string>, entries: SuppressionEntry[] }}
 */
function readSuppressionSnapshot(path, { allowMissingParent = false, recipientLists = [] } = {}) {
  // Checked on every read: a link can change without the file it led to changing.
  let shared;
  try {
    const signupPath = signupListPath();
    shared = signupPath && signupPathProblem(signupPath, path);
    const mailed = recipientLists.find((list) => sameFile(list, path));
    if (mailed) shared ||= `it is the same file as the recipient list ${mailed}`;
  } catch (err) {
    throw suppressionReadError(path, err);
  }
  if (shared) throw suppressionReadError(path, new Error(shared));

  let stamp;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) throw new Error('Expected a file');
    stamp = `${stats.dev}:${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`;
  } catch (err) {
    if (errCode(err) !== 'ENOENT') throw suppressionReadError(path, err);
    if (suppressionCache.has(path)) throw suppressionReadError(path, err);
    let pathExists;
    try {
      pathExists = lstatSync(path, { throwIfNoEntry: false });
    } catch (missing) {
      throw suppressionReadError(path, missing);
    }
    if (pathExists) throw suppressionReadError(path, err);
    try {
      accessSync(dirname(path), constants.R_OK | constants.X_OK);
    } catch (parentError) {
      if (!allowMissingParent || errCode(parentError) !== 'ENOENT') throw suppressionReadError(path, parentError);
    }
    return { stamp: '', set: new Set(), entries: [] };
  }
  const hit = suppressionCache.get(path);
  if (hit && hit.stamp === stamp) return hit;

  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (err) {
    throw suppressionReadError(path, errCode(err) === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? new Error('it is not UTF-8 text') : err);
  }
  const problem = contentProblem(raw);
  if (problem) throw suppressionReadError(path, new Error(problem));
  /** @type {Map<string, SuppressionEntry>} */
  const byEmail = new Map();
  for (const line of raw.split(LINE_END)) {
    const entry = parseSuppressionLine(line);
    if (!entry) continue;
    const prev = byEmail.get(entry.email);
    byEmail.set(entry.email, {
      email: entry.email,
      reason: entry.reason || prev?.reason || '',
      added: entry.added || prev?.added || '',
    });
  }
  const entries = [...byEmail.values()].sort((a, b) => a.email.localeCompare(b.email));
  const snapshot = { stamp, set: new Set(entries.map((e) => e.email)), entries };
  suppressionCache.set(path, snapshot);
  return snapshot;
}

/** The message names files on the server, so only signed-in people may see it. */
export class SuppressionReadError extends Error {}

/** @param {string} path @param {unknown} err */
function suppressionReadError(path, err) {
  return new SuppressionReadError(`Cannot read the suppression list ${path}: ${errMsg(err)}`, { cause: err });
}

/** @param {string} path */
export function isSuppressionStorageHealthy(path) {
  try {
    readSuppressionSnapshot(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} path
 * @param {string[]} [recipientLists] files being mailed, none of which may be the suppression list
 * @returns {Set<string>}
 */
export function loadSuppressed(path, recipientLists) {
  return readSuppressionSnapshot(path, { recipientLists }).set;
}

/**
 * Returns suppression rows `{ email, reason, added }` sorted by email, backward compatible with plain files.
 * @param {string} path
 * @returns {SuppressionEntry[]}
 */
export function loadSuppressionEntries(path) {
  return readSuppressionSnapshot(path).entries.map((entry) => ({ ...entry }));
}

/**
 * @param {string} path
 * @param {string} email
 * @param {string[]} [recipientLists] files being mailed, none of which may be the suppression list
 * @returns {boolean}
 */
export const isSuppressed = (path, email, recipientLists) => loadSuppressed(path, recipientLists).has(String(email).trim().toLowerCase());

/**
 * Every change to the list starts here. Startup refuses a do-not-email list
 * that is also the signup list, but links can change while Mailroom runs: an
 * opt-out would then be saved among the subscribers and lost. The same goes for
 * a list of recipients.
 * @param {string} path
 * @param {string[]} recipientLists
 */
function assertOwnFile(path, recipientLists) {
  const signupPath = signupListPath();
  const mailed = recipientLists.find((list) => sameFile(list, path));
  const problem = (signupPath && signupPathProblem(signupPath, path))
    || (mailed && `it is the same file as the recipient list ${mailed}`);
  if (problem) throw notChanged(problem);
}

/** @param {string} problem */
const notChanged = (problem) => new Error(`The do-not-email list was not changed: ${problem}`);

/**
 * Adds addresses to the list; reports which were new, already there, or not addresses.
 * @param {string} path
 * @param {string[]} emails
 * @param {string} [reason]
 * @param {{ createParent?: boolean, recipientLists?: string[] }} [options] recipientLists are files that must not be written to
 * @returns {{ added: string[], already: string[], invalid: string[] }}
 */
export function addSuppressed(path, emails, reason = 'manual', { createParent = true, recipientLists = [] } = {}) {
  assertOwnFile(path, recipientLists);
  const known = readSuppressionSnapshot(path, { allowMissingParent: createParent }).set;
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const already = [];
  /** @type {string[]} */
  const invalid = [];
  for (const raw of emails) {
    const email = String(raw).trim().toLowerCase();
    if (!emailRe.test(email) || DAMAGED.test(email)) invalid.push(String(raw).trim());
    else if (known.has(email)) already.push(email);
    else if (!added.includes(email)) added.push(email);
  }
  if (!added.length) return { added, already, invalid };

  if (createParent) mkdirSync(dirname(path), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  // An address or a control character here could make the list unreadable.
  const label = String(reason || 'manual').replace(/[\p{Cc},;"@]+/gu, ' ').trim().slice(0, 80) || 'manual';
  const at = new Date().toISOString();
  const rows = added.map((email) => `${email},${label},${at}\n`).join('');
  const lead = !existing ? 'email,reason,added\n' : existing.endsWith('\n') ? '' : '\n';
  appendFileSync(path, lead + rows);
  // Read again next time, but remember there is a list: if it vanishes, that is no new install.
  suppressionCache.set(path, { stamp: '', set: known, entries: [] });
  return { added, already, invalid };
}

/**
 * Removes addresses from the suppression file atomically while keeping header and untouched rows intact.
 * @param {string} path
 * @param {string[] | string} emails
 * @param {{ recipientLists?: string[] }} [options] recipientLists are files that must not be written to
 * @returns {{ removed: string[], notFound: string[], invalid: string[] }}
 */
export function removeSuppressed(path, emails, { recipientLists = [] } = {}) {
  assertOwnFile(path, recipientLists);
  /** @type {string[]} */
  const targets = [];
  /** @type {string[]} */
  const invalid = [];
  for (const raw of (Array.isArray(emails) ? emails : [emails])) {
    const trimmed = String(raw ?? '').trim();
    const email = trimmed.toLowerCase();
    if (!emailRe.test(email)) invalid.push(trimmed);
    else if (!targets.includes(email)) targets.push(email);
  }
  // Refuses a list that has vanished or cannot be read in full.
  const { set: known } = readSuppressionSnapshot(path, { allowMissingParent: true });
  if (!targets.some((email) => known.has(email))) return { removed: [], notFound: targets, invalid };

  const wanted = new Set(targets);
  /** @type {Set<string>} */
  const removedSet = new Set();
  const rawText = readFileSync(path, 'utf8').replace(/\r*\n$/, '');
  /** @type {string[]} */
  const kept = [];
  for (const line of rawText.split(LINE_END)) {
    const entry = parseSuppressionLine(line);
    if (entry && wanted.has(entry.email)) {
      removedSet.add(entry.email);
      continue;
    }
    kept.push(line);
  }

  const removed = targets.filter((email) => removedSet.has(email));
  const notFound = targets.filter((email) => !removedSet.has(email));

  const next = kept.length ? kept.join('\n') + '\n' : '';
  replaceFile(path, next);
  // As after adding: read again next time, but a list that vanishes now is no new install.
  suppressionCache.set(path, { stamp: '', set: new Set(), entries: [] });
  return { removed, notFound, invalid };
}

/**
 * Tells a file apart from others whatever it is called; a reused inode number has another birth time.
 * @param {string} path
 */
function fileId(path) {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats ? `${stats.dev}:${stats.ino}:${stats.birthtimeNs}` : null;
}

/**
 * The list as one campaign run uses it. The run keeps to the files it started
 * with: if the path leads to another file later, or a recipient list takes its
 * place, the run stops, and a bounce already on its way is still saved in the
 * first file or not at all.
 * @param {string} path
 * @param {string[]} [recipientLists] files being mailed, none of which may be the suppression list
 */
export function suppressionForRun(path, recipientLists = []) {
  const file = realPath(path);
  const lists = [...new Set([...recipientLists, ...recipientLists.map(realPath)])];
  const mailed = new Map(recipientLists.map((list) => [fileId(list), list]));
  /** @param {string} at */
  const renamedList = (at) => {
    const id = fileId(at);
    const list = id && mailed.get(id);
    return list ? `it is the same file as the recipient list ${list}` : null;
  };
  return {
    /** @param {string} email */
    has(email) {
      const suppressed = isSuppressed(path, email, lists);
      const problem = realPath(path) === file ? renamedList(path) : `it no longer leads to ${file}, the file this run started with`;
      if (problem) throw suppressionReadError(path, new Error(problem));
      return suppressed;
    },
    /** @param {string} email @param {string} reason */
    add(email, reason) {
      const moved = realPath(path) !== file;
      const problem = realPath(file) !== file || (moved && !existsSync(file)) ? `${file} was moved or replaced while the campaign was running` : renamedList(file);
      if (problem) throw notChanged(problem);
      addSuppressed(moved ? file : path, [email], reason, { createParent: false, recipientLists: lists });
    },
  };
}
