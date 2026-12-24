import { accessSync, constants, readFileSync, appendFileSync, mkdirSync, existsSync, lstatSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { realFile, realPath, sameFile, signupPathProblem } from '../config.mjs';
import { errMsg, errCode } from '../errors.mjs';
import { signupListPath } from './paths.mjs';
import { damagedRe, emailRe } from './recipients.mjs';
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

/** @typedef {{ line: number, text: string, fields: string[], ended: boolean }} ListRecord `ended` is false where a lone carriage return follows */

/** A field in quotes, or plain text up to the next separator. A quote that does not enclose the whole field is plain text. */
const FIELD = /[^\S\t\r\n]*"([^"]*(?:""[^"]*)*)"[^\S\t\r\n]*(?![^,;\t\r\n])|([^,;\t\r\n]*)/y;
/** Some programs double the carriage return of a Windows line ending. */
const LINE_END = /\r*(?:\n|$)/y;

/**
 * The list as CSV records. `csvTable` cannot be used: it expects one separator
 * for the whole file, but Mailroom adds rows with commas to any list.
 * @param {string} text
 * @returns {ListRecord[]}
 */
function listRecords(text) {
  /** @type {ListRecord[]} */
  const records = [];
  let line = 1;
  for (let at = 0; at < text.length;) {
    const start = at;
    /** @type {string[]} */
    const fields = [];
    do {
      if (fields.length) at++; // the separator
      FIELD.lastIndex = at;
      const [all, quoted, plain] = /** @type {RegExpExecArray} */ (FIELD.exec(text));
      fields.push(quoted === undefined ? unquoteField(plain) : quoted.replaceAll('""', '"').trim());
      at += all.length;
    } while (at < text.length && ',;\t'.includes(text[at]));
    LINE_END.lastIndex = at;
    const end = LINE_END.exec(text);
    at += end ? end[0].length : 1;
    const record = { line, text: text.slice(start, at), fields, ended: Boolean(end) };
    records.push(record);
    line += record.text.split('\n').length - 1;
  }
  return records;
}

/** The names an email column goes by when nobody is listed below it. */
const EMAIL_HEADER = /^(?:adresse )?(?:(?:e-?)?mails?(?:[ _-]?(?:address(?:es)?|adressen?|adres|id))?|address(?:es)?|adressen?|adres)$/i;
/** The date Mailroom puts in every row it adds. */
const ADDED_AT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/**
 * Why the records cannot be used as the list, or null. Skipping what cannot be
 * read would mail people who opted out, so every record with something in it
 * has to be a comment, the header, or a row that starts with an address.
 * @param {ListRecord[]} records
 * @returns {string | null}
 */
function contentProblem(records) {
  let listed = false;
  /** @type {string[] | null} */
  let header = null;
  for (const { line, text, fields, ended } of records) {
    if (!ended) return `line ${line} has a carriage return in the middle. Save the list again as CSV with ordinary line endings`;
    // A quote left open by mistake swallows the rows up to the next one.
    if (text.trimEnd().split('\n').slice(1).some((inner) => emailRe.test(unquoteField(inner.split(/[,;\t]/)[0])))) {
      return `line ${line} has a quoted field with an address at the start of a line, which may be another person`;
    }
    if (emailRe.test(fields[0]) && !damagedRe.test(fields[0])) {
      listed = true;
      // An address may be the reason, but only in a row Mailroom wrote or under a header that says there is one.
      if (!fields.some((field) => ADDED_AT.test(field)) && fields.slice(header?.length ?? 1).some((field) => emailRe.test(field))) {
        return `line ${line} has more than one address`;
      }
    } else if (!fields.some(Boolean) || fields[0].startsWith('#')) continue;
    else if (!listed && !header && fields[0] && !/[@<>{}[\]]/.test(text)) header = fields;
    else return `line ${line} does not start with an address`;
  }
  // With nobody below it, the first line has to say that it is this kind of list.
  return header && !listed && !EMAIL_HEADER.test(header[0]) ? 'it holds no address, and its first line is not the name of an email column' : null;
}

/**
 * Recipient lists this process has mailed, by name and by file, so that a
 * renamed list is still known. Holds no addresses.
 * @type {Map<string, string>}
 */
const mailedLists = new Map();

/**
 * Tells a file apart from others whatever it is called; a reused inode number
 * has another birth time. Empty where the file system keeps no birth time.
 * @param {string} path
 */
function fileId(path) {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats?.birthtimeNs ? `${stats.dev}:${stats.ino}:${stats.birthtimeNs}` : '';
}

/**
 * @param {string} path
 * @param {string[]} recipientLists lists in use besides the ones already mailed
 * @returns {string | false} why the path cannot be the do-not-email list
 */
function recipientListProblem(path, recipientLists) {
  const list = recipientLists.find((other) => sameFile(other, path)) ?? mailedLists.get(realFile(path)) ?? mailedLists.get(fileId(path));
  return list !== undefined && `it is the same file as the recipient list ${list}`;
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
    shared = (signupPath && signupPathProblem(signupPath, path)) || recipientListProblem(path, recipientLists);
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
  const records = listRecords(raw);
  const problem = contentProblem(records);
  if (problem) throw suppressionReadError(path, new Error(problem));
  /** @type {Map<string, SuppressionEntry>} */
  const byEmail = new Map();
  for (const { fields: [address, reason, added] } of records) {
    if (!emailRe.test(address)) continue;
    const email = address.toLowerCase();
    const prev = byEmail.get(email);
    byEmail.set(email, { email, reason: reason || prev?.reason || '', added: added || prev?.added || '' });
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
  const problem = (signupPath && signupPathProblem(signupPath, path)) || recipientListProblem(path, recipientLists);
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
    if (!emailRe.test(email) || damagedRe.test(email)) invalid.push(String(raw).trim());
    else if (known.has(email)) already.push(email);
    else if (!added.includes(email)) added.push(email);
  }
  if (!added.length) return { added, already, invalid };

  if (createParent) mkdirSync(dirname(path), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const label = String(reason || 'manual').replace(/[\p{Cc},;"]+/gu, ' ').trim().slice(0, 80) || 'manual';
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

  const kept = listRecords(readFileSync(path, 'utf8')).filter(({ fields }) => !targets.includes(fields[0].toLowerCase()));
  // An unusual header with nobody left below it would make the list unreadable.
  const left = contentProblem(kept) ? kept.filter(({ fields }) => fields[0].startsWith('#')) : kept;
  replaceFile(path, left.map(({ text }) => text).join(''));
  // As after adding: read again next time, but a list that vanishes now is no new install.
  suppressionCache.set(path, { stamp: '', set: new Set(), entries: [] });
  return { removed: targets.filter((email) => known.has(email)), notFound: targets.filter((email) => !known.has(email)), invalid };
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
  const mailing = recipientLists.flatMap((list) => [realFile(list), fileId(list)].filter(Boolean).map((key) => /** @type {const} */ ([key, list])));
  return {
    /** @param {string} email */
    has(email) {
      const suppressed = isSuppressed(path, email, recipientLists);
      if (realPath(path) !== file) throw suppressionReadError(path, new Error(`it no longer leads to ${file}, the file this run started with`));
      // Only now: a run that is refused because it would mail the do-not-email list must not block that list.
      for (const [key, list] of mailing) mailedLists.set(key, list);
      return suppressed;
    },
    /** @param {string} email @param {string} reason */
    add(email, reason) {
      const moved = realPath(path) !== file;
      if (realPath(file) !== file || (moved && !existsSync(file))) throw notChanged(`${file} was moved or replaced while the campaign was running`);
      addSuppressed(moved ? file : path, [email], reason, { createParent: false, recipientLists });
    },
  };
}
