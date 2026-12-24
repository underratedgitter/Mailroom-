import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync, renameSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { workspaceRoot } from '../config.mjs';

// The CLI and browser share state even when launched from different directories.
/** @param {Record<string, string | undefined>} [env] */
export const defaultLogPath = (env = process.env) => resolve(env.SEND_LOG || join(workspaceRoot(env), 'logs', 'sent.jsonl'));

/** @param {Record<string, string | undefined>} [env] */
export const defaultSuppressionPath = (env = process.env) => resolve(env.SUPPRESSION_FILE || join(workspaceRoot(env), 'data', 'suppressed.csv'));

/** The list public signups are added to, or '' when signup is off. @param {Record<string, string | undefined>} [env] */
export const signupListPath = (env = process.env) => {
  const name = String(env.MAILROOM_SIGNUP_LIST || '').trim();
  return name && join(workspaceRoot(env), 'data', name);
};

/** @param {Record<string, string | undefined>} [env] */
export const defaultUnsubscribeSecretPath = (env = process.env) =>
  resolve(env.UNSUBSCRIBE_SECRET_FILE || join(dirname(defaultLogPath(env)), '.unsubscribe-secret'));

/**
 * Loads or creates the persisted 0600 HMAC secret used to sign /unsubscribe links.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function loadOrCreateUnsubscribeSecret(env = process.env) {
  const explicit = String(env.MAILROOM_UNSUBSCRIBE_SECRET || '').trim();
  if (explicit) return explicit;
  const secretPath = defaultUnsubscribeSecretPath(env);
  if (existsSync(secretPath)) {
    const saved = readFileSync(secretPath, 'utf8').trim();
    if (saved) {
      env.MAILROOM_UNSUBSCRIBE_SECRET = saved;
      return saved;
    }
  }
  const generated = randomBytes(32).toString('hex');
  mkdirSync(dirname(secretPath), { recursive: true });
  const staging = `${secretPath}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, `${generated}\n`, { mode: 0o600 });
    renameSync(staging, secretPath);
    chmodSync(secretPath, 0o600);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
  env.MAILROOM_UNSUBSCRIBE_SECRET = generated;
  return generated;
}
