import { verifyPassword } from '../lib/auth.mjs';
import { appendAudit, readAudit } from '../lib/audit.mjs';
import { badRequest, conflict } from '../lib/errors.mjs';
import { MAX_PASSWORD_LENGTH } from '../lib/users.mjs';
import { intParam } from './index.mjs';

/** @typedef {import('./index.mjs').RouteDef} RouteDef */
/** @typedef {import('./index.mjs').ServerState} ServerState */

/** Accounts exist only when a password gate is on; otherwise creating one would lock the next start. @param {ServerState} state */
function requireAccounts(state) {
  if (!state.authOn) throw conflict('Set MAILROOM_PASSWORD_HASH (or MAILROOM_PASSWORD) and restart to turn on accounts');
}

/** @param {unknown} value */
const text = (value) => (typeof value === 'string' ? value : '');

/** @type {RouteDef[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/users',
    admin: true,
    handler: ({ json, state }) => {
      requireAccounts(state);
      return json(200, { users: state.users.list() });
    },
  },
  {
    method: 'POST',
    path: '/api/users',
    admin: true,
    handler: async ({ readJson, json, state, user }) => {
      requireAccounts(state);
      const body = await readJson();
      const created = await state.users.add({ username: body.username, role: body.role, password: body.password });
      appendAudit(state.auditPath, user?.username ?? null, 'user.created', { user: created.username, role: created.role });
      return json(201, { user: created });
    },
  },
  {
    method: 'POST',
    path: '/api/users/update',
    admin: true,
    handler: async ({ readJson, json, state, user }) => {
      requireAccounts(state);
      const body = await readJson();
      const target = state.users.get(body.username);
      if (!target) return json(404, { error: 'Unknown user' });
      if (body.role === undefined && body.password === undefined) throw badRequest('Nothing to change');
      const actor = user?.username ?? null;
      const updated = await state.users.update(target.username, { role: body.role, password: body.password });
      if (body.role !== undefined) appendAudit(state.auditPath, actor, 'user.role_changed', { user: target.username, role: body.role });
      if (body.password !== undefined) {
        state.endSessions(target.username);
        appendAudit(state.auditPath, actor, 'user.password_reset', { user: target.username });
      }
      return json(200, { user: updated });
    },
  },
  {
    method: 'POST',
    path: '/api/users/delete',
    admin: true,
    handler: async ({ readJson, json, state, user }) => {
      requireAccounts(state);
      const body = await readJson();
      const target = state.users.get(body.username);
      if (!target) return json(404, { error: 'Unknown user' });
      if (target.username === user?.username) throw conflict('You cannot remove the account you are signed in with');
      state.users.remove(target.username);
      state.endSessions(target.username);
      appendAudit(state.auditPath, user?.username ?? null, 'user.deleted', { user: target.username });
      return json(200, { ok: true });
    },
  },
  {
    method: 'POST',
    path: '/api/account/password',
    handler: async ({ readJson, json, state, user }) => {
      requireAccounts(state);
      if (!user) throw conflict('Sign in first');
      const body = await readJson();
      const stored = state.users.get(user.username);
      const current = text(body.current);
      if (!stored || !current || current.length > MAX_PASSWORD_LENGTH || !await verifyPassword(current, stored.hash)) {
        return json(403, { error: 'The current password is wrong' });
      }
      await state.users.setPassword(user.username, body.password);
      // Every session of this account ends, this one included.
      state.endSessions(user.username);
      appendAudit(state.auditPath, user.username, 'user.password_changed', { user: user.username });
      return json(200, { ok: true });
    },
  },
  {
    method: 'GET',
    path: '/api/audit',
    admin: true,
    handler: ({ url, json, state }) => json(200, {
      entries: readAudit(state.auditPath, intParam(url.searchParams.get('limit'), 100, { min: 1, max: 500 }) ?? 100),
    }),
  },
];
