/**
 * Append-only audit log of who sent what, as JSON lines (mode 0600) next to
 * the send log. Entries name the account and the campaign, never message
 * bodies. A failing write is reported on stderr and never interrupts a send.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defaultLogPath } from './core.mjs';
import { errMsg } from './errors.mjs';

/** @typedef {{ at: string, actor: string | null, action: string } & Record<string, unknown>} AuditEntry */

/** @param {Record<string, string | undefined>} [env] */
export const defaultAuditPath = (env = process.env) =>
  resolve(env.AUDIT_LOG || join(dirname(defaultLogPath(env)), 'audit.jsonl'));

/**
 * @param {string} path
 * @param {string | null} actor Username, or null when accounts are off
 * @param {string} action
 * @param {Record<string, unknown>} [details]
 */
export function appendAudit(path, actor, action, details = {}) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), actor, action, ...details })}\n`, { mode: 0o600 });
  } catch (err) {
    console.error(`[audit] could not write ${path}: ${errMsg(err)}`);
  }
}

/**
 * The latest entries, newest first. Unreadable lines are skipped.
 * @param {string} path
 * @param {number} [limit]
 * @returns {AuditEntry[]}
 */
export function readAudit(path, limit = 100) {
  if (!existsSync(path)) return [];
  /** @type {AuditEntry[]} */
  const entries = [];
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
    try { entries.push(JSON.parse(lines[i])); } catch { /* a torn line */ }
  }
  return entries;
}
