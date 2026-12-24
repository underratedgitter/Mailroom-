// Configuration for a product install.
//
// The old setup required hand-editing `.env` and running Node with
// `--env-file`, which crashes when the file is missing. A product has to start
// cold, collect SMTP details in the browser, and remember them somewhere the
// process can write:
//
//   MAILROOM_CONFIG=/path/to/file   explicit
//   $MAILROOM_STATE_DIR/config.env  service state directory
//   ./.env                          a checkout that already has one
//   ~/.mailroom/config.env          a global install
//
// Values already present in the real environment always win, so Docker and
// systemd can override the file without editing it.

import {
  readFileSync,
  writeFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  chmodSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  accessSync,
  constants,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errMsg, errCode } from './errors.mjs';
import { snsTopicsProblem } from './sns.mjs';

/** @typedef {{ path: string, loaded: boolean, values: Record<string, string> }} ConfigLoadResult */
/** @typedef {{ label: string, path: string }} WritableDir */
/** @typedef {{ templatesDir?: string, writableDirs?: WritableDir[], createDirectories?: boolean, signupPath?: string, suppressionPath?: string }} ConfigProblemsOptions */
/** @typedef {Record<string, string | undefined>} ConfigValues */
/** @typedef {{ host: string, port: number | string, secure?: boolean, user: string, pass: string, from: string, replyTo: string, unsubscribeUrl: string, publicUrl?: string, maxPerHour: string, maxPerDomainPerHour?: string, maxPerDay?: string }} SmtpFileInput */

/**
 * @param {string | null} problem
 * @returns {problem is string}
 */
const isProblem = (problem) => Boolean(problem);

/**
 * Minimal dotenv parser: comments, `export `, quoted values.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseEnv(text) {
  /** @type {Record<string, string>} */
  const values = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = body.indexOf('=');
    if (eq === -1) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = body.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/**
 * @param {string | number | boolean} value
 * @returns {string}
 */
function formatValue(value) {
  const text = String(value);
  return /[\s#'"\\]/.test(text) ? `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : text;
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** @param {ConfigValues} [env] */
export const workspaceRoot = (env = process.env) => resolve(env.MAILROOM_STATE_DIR || PACKAGE_ROOT);

/**
 * @param {string} [cwd]
 * @returns {string}
 */
export function resolveConfigPath(cwd = process.cwd()) {
  if (process.env.MAILROOM_CONFIG) return resolve(process.env.MAILROOM_CONFIG);
  if (process.env.MAILROOM_STATE_DIR) return join(workspaceRoot(), 'config.env');
  const local = join(cwd, '.env');
  if (existsSync(local)) return local;
  return join(homedir(), '.mailroom', 'config.env');
}

/**
 * Loads the file into process.env without overriding real env vars.
 * @param {string} [path]
 * @returns {ConfigLoadResult}
 */
export function loadConfig(path = resolveConfigPath()) {
  if (!existsSync(path)) return { path, loaded: false, values: {} };
  const values = parseEnv(readFileSync(path, 'utf8'));
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return { path, loaded: true, values };
}

/**
 * Merges values into the config file and the live environment, writing to a
 * temporary file first so an interrupted save cannot truncate credentials.
 * An empty string removes the key.
 * @param {Record<string, string | number | boolean | undefined>} values
 * @param {string} [path]
 * @returns {string}
 */
export function saveConfig(values, path = resolveConfigPath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  const existing = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
  /** @type {Record<string, string>} */
  const merged = { ...existing };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (value === '') delete merged[key];
    else merged[key] = String(value);
  }

  const text = Object.entries(merged)
    .map(([key, value]) => `${key}=${formatValue(value)}\n`)
    .join('');

  const staging = `${path}.tmp`;
  try {
    writeFileSync(staging, text, { mode: 0o600 });
    renameSync(staging, path);
    chmodSync(path, 0o600);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }

  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (value === '') delete process.env[key];
    else process.env[key] = String(value);
  }

  return path;
}

/**
 * The keys the setup screen owns, in the order they are written. An optional
 * key that is undefined is left as it is; an empty string removes it.
 * @param {SmtpFileInput} input
 * @returns {ConfigValues}
 */
export function smtpFileValues({
  host,
  port,
  secure,
  user,
  pass,
  from,
  replyTo,
  unsubscribeUrl,
  publicUrl,
  maxPerHour,
  maxPerDomainPerHour,
  maxPerDay,
}) {
  /** @type {ConfigValues} */
  const values = {
    SMTP_HOST: host,
    SMTP_PORT: String(port),
    SMTP_SECURE: secure === undefined ? undefined : String(secure),
    SMTP_USER: user,
    EMAIL_FROM: from,
    EMAIL_REPLY_TO: replyTo,
    UNSUBSCRIBE_URL: unsubscribeUrl,
    MAILROOM_PUBLIC_URL: publicUrl,
    MAX_PER_HOUR: maxPerHour,
    MAX_PER_DOMAIN_PER_HOUR: maxPerDomainPerHour,
    MAX_PER_DAY: maxPerDay,
  };
  // A blank password means "keep the one already saved".
  if (pass) values.SMTP_PASS = pass;
  return values;
}

// ── Startup validation ───────────────────────────────────────────────
// A typo in an environment variable should stop the process with a sentence
// naming the variable, not surface later as NaN or a stack trace.
/** @param {string} text */
const isWhole = (text) => /^\d+$/.test(text);

/**
 * @param {ConfigValues} env
 * @param {string} name
 * @param {number} min
 * @param {string} [hint]
 * @returns {string | null}
 */
function portProblem(env, name, min, hint = '') {
  const value = env[name];
  if (value === undefined || value === '') return null;
  const text = String(value).trim();
  if (isWhole(text) && Number(text) >= min && Number(text) <= 65535) return null;
  return `${name} must be a whole number from ${min} to 65535, got "${value}"${hint}`;
}

/**
 * @param {ConfigValues} env
 * @param {string} name
 * @param {number} min
 * @returns {string | null}
 */
function wholeProblem(env, name, min) {
  const value = env[name];
  if (value === undefined || value === '') return null;
  if (isWhole(String(value).trim()) && Number(value) >= min) return null;
  return `${name} must be a whole number of at least ${min}, got "${value}"`;
}

/**
 * Signups are off unless a list is named; the list lives in data/ and the
 * confirmation links need a public address to point at.
 * @param {ConfigValues} env
 * @returns {string | null}
 */
function signupProblem(env) {
  const list = String(env.MAILROOM_SIGNUP_LIST ?? '').trim();
  if (!list) return null;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.csv$/i.test(list)) {
    return `MAILROOM_SIGNUP_LIST must be a plain .csv file name such as subscribers.csv (the file lives in data/), got "${list}"`;
  }
  if (!String(env.MAILROOM_PUBLIC_URL ?? '').trim()) {
    return 'MAILROOM_SIGNUP_LIST needs MAILROOM_PUBLIC_URL: confirmation links point at it';
  }
  return null;
}

/**
 * Where a path really leads, whether or not the file exists yet.
 * @param {string} path
 * @returns {string}
 */
export function realPath(path) {
  const real = resolve(path);
  try {
    return realpathSync(real);
  } catch {
    try {
      return join(realpathSync(dirname(real)), basename(real));
    } catch {
      return real; // no such folder: use the path as written
    }
  }
}

/**
 * A name to compare files by. macOS and Windows file names ignore case by
 * default, so case is folded there.
 * @param {string} path
 * @returns {string}
 */
export function realFile(path) {
  const real = realPath(path);
  return process.platform === 'darwin' || process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Whether two paths reach one file: by name, through links, or as hard links.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameFile(a, b) {
  if (realFile(a) === realFile(b)) return true;
  const [one, two] = [a, b].map((path) => statSync(path, { bigint: true, throwIfNoEntry: false }));
  return Boolean(one && two && one.ino && one.ino === two.ino && one.dev === two.dev);
}

/**
 * Subscribers written to the do-not-email list would never be mailed again. A
 * link to a missing file is refused too: where it leads can only be told, and
 * the file safely replaced, once the target exists.
 * @param {string} signupPath
 * @param {string} suppressionPath
 * @returns {string | null}
 */
export function signupPathProblem(signupPath, suppressionPath) {
  for (const path of [signupPath, suppressionPath]) {
    if (!existsSync(path) && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return `MAILROOM_SIGNUP_LIST cannot be used: ${path} is a link to a file that does not exist. Create that file or remove the link`;
    }
  }
  if (!sameFile(signupPath, suppressionPath)) return null;
  return `MAILROOM_SIGNUP_LIST points at the do-not-email list ${suppressionPath}: confirmed subscribers would be suppressed. Use a different file name`;
}

/**
 * Problems with the SMTP variables alone (what the CLI needs).
 * @param {ConfigValues} [env]
 * @returns {string[]}
 */
export function smtpProblems(env = process.env) {
  /** @type {(string | null)[]} */
  const problems = [portProblem(env, 'SMTP_PORT', 1)];
  const secure = env.SMTP_SECURE;
  if (secure !== undefined && secure !== '' && secure !== 'true' && secure !== 'false') {
    problems.push(`SMTP_SECURE must be "true" or "false", got "${secure}"`);
  }
  problems.push(sesProblem(env));
  return problems.filter(isProblem);
}

/**
 * MAILROOM_SEND_PROVIDER must name a provider this build has, and SES_REGION
 * and SES_ENDPOINT must be usable. Credentials are not required here: a
 * provider that is selected but not configured simply cannot send yet.
 * @param {ConfigValues} env
 * @returns {string | null}
 */
function sesProblem(env) {
  const provider = (env.MAILROOM_SEND_PROVIDER || '').trim().toLowerCase();
  if (provider && provider !== 'smtp' && provider !== 'ses') {
    return `MAILROOM_SEND_PROVIDER must be "smtp" or "ses", got "${env.MAILROOM_SEND_PROVIDER}"`;
  }
  if (provider !== 'ses') return null;
  const region = (env.SES_REGION || env.AWS_REGION || '').trim();
  if (region && !/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region)) {
    return `SES_REGION must look like eu-west-1, got "${region}"`;
  }
  const endpoint = (env.SES_ENDPOINT || '').trim();
  if (!endpoint) return null;
  try {
    const url = new URL(endpoint);
    const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    if (url.protocol === 'https:' || (url.protocol === 'http:' && local)) return null;
  } catch { /* reported below */ }
  return 'SES_ENDPOINT must be an https URL (http is only allowed for localhost)';
}

/**
 * @param {string} dir
 * @returns {string | null}
 */
function templatesProblem(dir) {
  let info;
  try {
    info = statSync(dir);
  } catch (err) {
    const code = errCode(err);
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? `Templates folder not found: ${dir}`
      : `Cannot read the templates folder ${dir}: ${errMsg(err)}`;
  }
  if (!info.isDirectory()) return `Templates folder ${dir} is not a folder`;
  try {
    accessSync(dir, constants.R_OK | constants.X_OK);
  } catch (err) {
    return `Cannot read the templates folder ${dir}: ${errMsg(err)}`;
  }
  return null;
}

/**
 * @param {WritableDir} dir
 * @param {boolean} createDirectories
 * @returns {string | null}
 */
function writableProblem({ label, path }, createDirectories) {
  try {
    if (createDirectories) mkdirSync(path, { recursive: true });
    if (!statSync(path).isDirectory()) throw new Error('Expected a directory');
    accessSync(path, constants.W_OK | constants.X_OK);
    return null;
  } catch (err) {
    return `Cannot use the ${label} ${path}: ${errMsg(err)}`;
  }
}

/**
 * Everything wrong with the server's configuration, in one list so a
 * misconfigured install is fixed in one pass. `writableDirs` are created if
 * missing.
 * @param {ConfigValues} [env]
 * @param {ConfigProblemsOptions} [options]
 * @returns {string[]}
 */
export function configProblems(env = process.env, { templatesDir, writableDirs = [], createDirectories = true, signupPath, suppressionPath } = {}) {
  /** @type {(string | null)[]} */
  const problems = [
    portProblem(env, 'GUI_PORT', 0, ' (set it with --port or GUI_PORT)'),
    ...smtpProblems(env),
    wholeProblem(env, 'SCHEDULE_GRACE_MS', 0),
    wholeProblem(env, 'SCHEDULER_INTERVAL_MS', 1),
    wholeProblem(env, 'SEND_LOG_MAX_BYTES', 0),
    wholeProblem(env, 'SEND_LOG_KEEP', 1),
    signupProblem(env),
    snsTopicsProblem(env),
  ];
  if (templatesDir) problems.push(templatesProblem(templatesDir));
  for (const dir of writableDirs) problems.push(writableProblem(dir, createDirectories));
  // Last, so folders created above can be followed to where they really are.
  if (signupPath && suppressionPath) problems.push(signupPathProblem(signupPath, suppressionPath));
  return problems.filter(isProblem);
}

/**
 * Throws one Error listing every problem; returns quietly when there are none.
 * @param {ConfigValues} [env]
 * @param {ConfigProblemsOptions} [options]
 */
export function assertConfig(env = process.env, options = {}) {
  const problems = configProblems(env, options);
  if (!problems.length) return;
  throw new Error(`Invalid configuration:\n    - ${problems.join('\n    - ')}`);
}
