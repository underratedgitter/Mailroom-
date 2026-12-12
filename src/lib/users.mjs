/**
 * User accounts for the web GUI: a username, a role and a scrypt password
 * hash (src/lib/auth.mjs), kept in one JSON file written atomically with
 * mode 0600. The file lives next to the send log, so it survives restarts and
 * sits in the same volume.
 *
 * Roles: "admin" manages accounts, mailbox settings and reads the audit log;
 * "editor" prepares and sends campaigns.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hashPassword, parsePasswordHash } from './auth.mjs';
import { defaultLogPath } from './core.mjs';
import { badRequest, conflict, errMsg, httpError } from './errors.mjs';

/** @typedef {'admin' | 'editor'} Role */
/** @typedef {{ username: string, role: Role, hash: string, createdAt: string }} StoredUser */
/** @typedef {{ username: string, role: Role, createdAt: string }} UserView */

export const ROLES = /** @type {const} */ (['admin', 'editor']);
/** The account an existing single password becomes on first start. */
export const FIRST_ADMIN = 'admin';
export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 1024;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;

/** @param {Record<string, string | undefined>} [env] */
export const defaultUsersPath = (env = process.env) =>
  resolve(env.MAILROOM_USERS_FILE || join(dirname(defaultLogPath(env)), 'users.json'));

/** @param {unknown} name */
export const normalizeUsername = (name) => String(name ?? '').trim().toLowerCase();

/** @param {unknown} role @returns {role is Role} */
const isRole = (role) => ROLES.includes(/** @type {Role} */ (role));

/** @param {unknown} password */
function assertNewPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw badRequest(`Use a password of at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) throw badRequest('That password is too long');
}

/** @param {StoredUser} user @returns {UserView} */
const view = ({ username, role, createdAt }) => ({ username, role, createdAt });

/**
 * Loads the user file. A missing file is an empty list; a damaged one sets
 * `problem`, so the server can refuse to start rather than guess.
 * @param {string} path
 */
export function createUserStore(path) {
  /** @type {Map<string, StoredUser>} */
  const users = new Map();
  /** @type {string | null} */
  let problem = null;

  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (!parsed || !Array.isArray(parsed.users)) throw new Error('expected a "users" list');
      for (const entry of parsed.users) {
        const username = normalizeUsername(entry?.username);
        if (!USERNAME_RE.test(username) || !isRole(entry.role) || users.has(username)) throw new Error(`bad entry "${username}"`);
        parsePasswordHash(entry.hash);
        users.set(username, { username, role: entry.role, hash: entry.hash, createdAt: String(entry.createdAt || '') });
      }
    } catch (err) {
      users.clear();
      problem = `Cannot use the user list ${path}: ${errMsg(err)}`;
    }
  }

  function save() {
    if (problem) throw new Error(problem);
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, users: [...users.values()] }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  }

  const adminCount = () => [...users.values()].filter((user) => user.role === 'admin').length;

  /** @param {unknown} name @returns {StoredUser} */
  function existing(name) {
    const user = users.get(normalizeUsername(name));
    if (!user) throw httpError(404, 'Unknown user');
    return user;
  }

  return {
    /** Why the file could not be used, or null. Nothing is saved while this is set. */
    problem,
    size: () => users.size,
    /** @param {unknown} name */
    get: (name) => users.get(normalizeUsername(name)),
    list: () => [...users.values()].map(view),

    /**
     * Adds an account from an existing hash (the migrated password) or a new password.
     * @param {{ username: unknown, role: unknown, password?: unknown, hash?: string }} input
     * @returns {Promise<UserView>}
     */
    async add({ username, role, password, hash }) {
      const name = normalizeUsername(username);
      if (!USERNAME_RE.test(name)) throw badRequest('Usernames are 2 to 32 characters: letters, digits, dot, dash or underscore');
      if (!isRole(role)) throw badRequest('Role must be admin or editor');
      if (users.has(name)) throw conflict(`${name} already exists`);
      if (hash === undefined) assertNewPassword(password);
      const stored = hash ?? await hashPassword(/** @type {string} */ (password));
      if (users.has(name)) throw conflict(`${name} already exists`);
      const user = { username: name, role, hash: stored, createdAt: new Date().toISOString() };
      users.set(name, user);
      save();
      return view(user);
    },

    /** @param {unknown} name @param {unknown} password */
    async setPassword(name, password) {
      const user = existing(name);
      assertNewPassword(password);
      user.hash = await hashPassword(/** @type {string} */ (password));
      save();
    },

    /** @param {unknown} name @param {unknown} role */
    setRole(name, role) {
      const user = existing(name);
      if (!isRole(role)) throw badRequest('Role must be admin or editor');
      if (user.role === 'admin' && role !== 'admin' && adminCount() === 1) throw conflict('Keep at least one administrator');
      user.role = role;
      save();
    },

    /**
     * Changes the role and/or password together: everything is checked first, so a
     * rejected request changes nothing.
     * @param {unknown} name
     * @param {{ role?: unknown, password?: unknown }} changes
     * @returns {Promise<UserView>}
     */
    async update(name, { role, password }) {
      const user = existing(name);
      if (role !== undefined) {
        if (!isRole(role)) throw badRequest('Role must be admin or editor');
        if (user.role === 'admin' && role !== 'admin' && adminCount() === 1) throw conflict('Keep at least one administrator');
      }
      if (password !== undefined) assertNewPassword(password);
      const hash = password === undefined ? user.hash : await hashPassword(/** @type {string} */ (password));
      if (users.get(user.username) !== user) throw conflict('That account changed; try again');
      if (role !== undefined && user.role === 'admin' && role !== 'admin' && adminCount() === 1) throw conflict('Keep at least one administrator');
      user.hash = hash;
      if (role !== undefined) user.role = role;
      save();
      return view(user);
    },

    /** @param {unknown} name */
    remove(name) {
      const user = existing(name);
      if (user.role === 'admin' && adminCount() === 1) throw conflict('Keep at least one administrator');
      users.delete(user.username);
      save();
    },
  };
}

/** @typedef {ReturnType<typeof createUserStore>} UserStore */
