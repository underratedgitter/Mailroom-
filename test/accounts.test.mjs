import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore, hashPassword, verifyPassword } from '../src/lib/auth.mjs';
import { appendAudit, readAudit } from '../src/lib/audit.mjs';
import { createUserStore } from '../src/lib/users.mjs';
import { CSV, expectStartupFailure, get, post, startServer, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const tempDir = () => mkdtempSync(join(tmpdir(), 'mailroom-accounts-'));
const TEMPLATE = 'templates/example-newsletter.html';
const ADMIN_PASSWORD = 'first-admin-pass';

async function signIn(base, username, password) {
  const res = await post(base, '/api/login', username === undefined ? { password } : { username, password });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return { cookie: res.headers.get('set-cookie').split(';')[0] };
}

const asUser = (base, headers) => ({
  get: (path) => get(base, path, headers),
  post: (path, body) => post(base, path, body, headers),
});

async function startTeam(t, env = {}) {
  const server = await startServer({ env: { MAILROOM_PASSWORD: ADMIN_PASSWORD, ...env } });
  t.after(() => server.stop());
  const admin = asUser(server.base, await signIn(server.base, undefined, ADMIN_PASSWORD));
  return { server, admin };
}

// ── User store ───────────────────────────────────────────────────────
test('the user store keeps scrypt hashes in a private file and never lists them', async () => {
  const path = join(tempDir(), 'users.json');
  const store = createUserStore(path);
  assert.equal(store.size(), 0);

  const created = await store.add({ username: 'Ada', role: 'admin', password: 'correct horse battery' });
  assert.deepEqual(Object.keys(created).sort(), ['createdAt', 'role', 'username']);
  assert.equal(created.username, 'ada');
  assert.deepEqual(store.list().map((u) => u.username), ['ada']);
  assert.ok(!('hash' in store.list()[0]));
  assert.ok(await verifyPassword('correct horse battery', store.get('ada').hash));
  assert.ok(!await verifyPassword('wrong', store.get('ada').hash));

  const raw = readFileSync(path, 'utf8');
  assert.doesNotMatch(raw, /correct horse/);
  assert.match(raw, /scrypt:/);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  // A second instance reads the same accounts back.
  assert.equal(createUserStore(path).get('ada').role, 'admin');
});

test('the user store rejects bad names, short passwords, duplicates and unknown roles', async () => {
  const store = createUserStore(join(tempDir(), 'users.json'));
  await assert.rejects(store.add({ username: 'a b', role: 'editor', password: 'long enough pass' }), /username/i);
  await assert.rejects(store.add({ username: 'bob', role: 'owner', password: 'long enough pass' }), /role/i);
  await assert.rejects(store.add({ username: 'bob', role: 'editor', password: 'short' }), /password/i);
  await store.add({ username: 'bob', role: 'admin', password: 'long enough pass' });
  await assert.rejects(store.add({ username: 'BOB', role: 'editor', password: 'long enough pass' }), /already/i);
});

test('the last administrator cannot be removed or demoted', async () => {
  const store = createUserStore(join(tempDir(), 'users.json'));
  await store.add({ username: 'root', role: 'admin', password: 'long enough pass' });
  await store.add({ username: 'eve', role: 'editor', password: 'long enough pass' });

  assert.throws(() => store.remove('root'), /at least one administrator/);
  assert.throws(() => store.setRole('root', 'editor'), /at least one administrator/);
  store.remove('eve');
  assert.deepEqual(store.list().map((u) => u.username), ['root']);

  await store.add({ username: 'second', role: 'admin', password: 'long enough pass' });
  store.setRole('root', 'editor');
  assert.equal(store.get('root').role, 'editor');
});

test('a damaged user file is reported and nothing is written over it', async () => {
  const path = join(tempDir(), 'users.json');
  writeFileSync(path, '{ not json');
  const store = createUserStore(path);
  assert.match(store.problem, /Cannot use the user list/);
  await assert.rejects(store.add({ username: 'x1', role: 'admin', password: 'long enough pass' }));
  assert.equal(readFileSync(path, 'utf8'), '{ not json');

  writeFileSync(path, JSON.stringify({ version: 1, users: [{ username: 'ok', role: 'admin', hash: 'plaintext' }] }));
  assert.match(createUserStore(path).problem, /Cannot use the user list/);
});

test('a rejected update changes nothing and the last admin keeps their role', async () => {
  const store = createUserStore(join(tempDir(), 'users.json'));
  await store.add({ username: 'root', role: 'admin', password: 'long enough pass' });
  await store.add({ username: 'eve', role: 'editor', password: 'long enough pass' });

  await assert.rejects(store.update('eve', { role: 'admin', password: 'short' }), /password/i);
  assert.equal(store.get('eve').role, 'editor');
  await assert.rejects(store.update('root', { role: 'editor', password: 'another long pass' }), /at least one administrator/);
  assert.ok(await verifyPassword('long enough pass', store.get('root').hash));

  const updated = await store.update('eve', { role: 'admin', password: 'another long pass' });
  assert.equal(updated.role, 'admin');
  assert.ok(await verifyPassword('another long pass', store.get('eve').hash));
});

// ── Sessions and audit file ──────────────────────────────────────────
test('sessions remember their owner and can be ended per account', () => {
  const store = createSessionStore({ ttlMs: 60000, maxSessions: 10 });
  const a1 = store.create('ada');
  const a2 = store.create('ada');
  const b1 = store.create('bob');
  assert.equal(store.owner(a1), 'ada');
  assert.equal(store.owner('nope'), null);

  store.deleteOwnedBy('ada');
  assert.equal(store.has(a1), false);
  assert.equal(store.has(a2), false);
  assert.equal(store.has(b1), true);
});

test('the audit log appends private JSON lines and reads them back newest first', () => {
  const path = join(tempDir(), 'audit.jsonl');
  assert.deepEqual(readAudit(path), []);
  appendAudit(path, 'ada', 'send.started', { jobId: 'j1' });
  appendAudit(path, null, 'send.finished', { jobId: 'j1' });
  writeFileSync(path, readFileSync(path, 'utf8') + '{"torn');

  assert.equal(statSync(path).mode & 0o777, 0o600);
  const entries = readAudit(path);
  assert.deepEqual(entries.map((e) => e.action), ['send.finished', 'send.started']);
  assert.equal(entries[1].actor, 'ada');
  assert.equal(readAudit(path, 1).length, 1);
});

test('a failing audit write never throws', () => {
  const dir = tempDir();
  assert.doesNotThrow(() => appendAudit(join(dir, 'users.json', 'x', 'audit.jsonl'), 'ada', 'x'));
  writeFileSync(join(dir, 'blocker'), '');
  assert.doesNotThrow(() => appendAudit(join(dir, 'blocker', 'audit.jsonl'), 'ada', 'x'));
});

// ── Migration and sign-in ────────────────────────────────────────────
test('the existing password becomes the first admin and a bare password still signs in', async (t) => {
  const { server, admin } = await startTeam(t);
  const users = await admin.get('/api/users');
  assert.equal(users.status, 200);
  assert.deepEqual(users.data.users.map((u) => [u.username, u.role]), [['admin', 'admin']]);
  assert.ok(!JSON.stringify(users.data).includes('scrypt'));

  const state = await admin.get('/api/state');
  assert.deepEqual(state.data.setup.user, { username: 'admin', role: 'admin' });

  const stored = readFileSync(join(server.workDir, 'users.json'), 'utf8');
  assert.doesNotMatch(stored, new RegExp(ADMIN_PASSWORD));
  assert.match(stored, /scrypt:/);
});

test('a configured hash is migrated as-is, and the variable is ignored once accounts exist', async (t) => {
  const dir = tempDir();
  const first = await startServer({ dir, env: { MAILROOM_PASSWORD_HASH: await hashPassword('hash-based-pass') } });
  assert.equal((await post(first.base, '/api/login', { username: 'admin', password: 'hash-based-pass' })).status, 200);
  await first.stop({ keepData: true });

  const second = await startServer({ dir, env: { MAILROOM_PASSWORD: 'a-different-env-pass' } });
  t.after(() => second.stop());
  assert.equal((await post(second.base, '/api/login', { password: 'a-different-env-pass' })).status, 401);
  assert.equal((await post(second.base, '/api/login', { password: 'hash-based-pass' })).status, 200);
});

test('sign-in fails the same way for a wrong name and a wrong password', async (t) => {
  const { server } = await startTeam(t);
  const wrongPassword = await post(server.base, '/api/login', { username: 'admin', password: 'nope-nope-nope' });
  const wrongUser = await post(server.base, '/api/login', { username: 'ghost', password: ADMIN_PASSWORD });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongUser.status, 401);
  assert.deepEqual(wrongUser.data, wrongPassword.data);
});

test('an unused MAILROOM_PASSWORD_HASH that is malformed no longer blocks a start with accounts', async (t) => {
  const dir = tempDir();
  const first = await startServer({ dir, env: { MAILROOM_PASSWORD: ADMIN_PASSWORD } });
  await first.stop({ keepData: true });
  const second = await startServer({ dir, env: { MAILROOM_PASSWORD_HASH: 'left-over-nonsense' } });
  t.after(() => second.stop());
  await signIn(second.base, 'admin', ADMIN_PASSWORD);
});

test('a sign-in that was checking an old password does not outlive the reset', async (t) => {
  const { server, admin } = await startTeam(t);
  await admin.post('/api/users', { username: 'edith', password: 'editor-pass-123', role: 'editor' });
  const attempts = Array.from({ length: 4 }, () => post(server.base, '/api/login', { username: 'edith', password: 'editor-pass-123' }));
  await wait(20);
  const reset = await admin.post('/api/users/update', { username: 'edith', password: 'brand-new-pass-1' });
  assert.equal(reset.status, 200);
  for (const attempt of await Promise.all(attempts)) {
    if (attempt.status !== 200) continue;
    // A sign-in that finished before the reset was ended by it.
    assert.equal((await get(server.base, '/api/state', { cookie: attempt.headers.get('set-cookie').split(';')[0] })).status, 401);
  }
});

test('a damaged user file refuses to start the server', async () => {
  const dir = tempDir();
  const file = join(dir, 'users.json');
  writeFileSync(file, 'garbage');
  const result = await expectStartupFailure({ env: { MAILROOM_USERS_FILE: file, MAILROOM_PASSWORD: ADMIN_PASSWORD } });
  assert.equal(result.code, 1);
  assert.match(result.output, /Cannot use the user list/);
});

test('without a password there are no accounts to manage', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const res = await get(server.base, '/api/users');
  assert.equal(res.status, 409);
  assert.equal((await get(server.base, '/api/state')).data.setup.user, null);
  assert.equal(existsSync(join(server.workDir, 'users.json')), false);
});

// ── Roles ────────────────────────────────────────────────────────────
test('administrators add accounts and editors cannot reach admin routes', async (t) => {
  const { server, admin } = await startTeam(t);
  const created = await admin.post('/api/users', { username: 'Edith', password: 'editor-pass-123', role: 'editor' });
  assert.equal(created.status, 201);
  assert.deepEqual(created.data.user.username, 'edith');
  assert.equal((await admin.post('/api/users', { username: 'edith', password: 'editor-pass-123', role: 'editor' })).status, 409);
  assert.equal((await admin.post('/api/users', { username: 'weak', password: 'short', role: 'editor' })).status, 400);

  const editor = asUser(server.base, await signIn(server.base, 'edith', 'editor-pass-123'));
  assert.deepEqual((await editor.get('/api/state')).data.setup.user, { username: 'edith', role: 'editor' });
  for (const [method, path, body] of [
    ['get', '/api/users'], ['get', '/api/audit'],
    ['post', '/api/users', { username: 'mallory', password: 'editor-pass-123', role: 'admin' }],
    ['post', '/api/users/update', { username: 'edith', role: 'admin' }],
    ['post', '/api/users/delete', { username: 'admin' }],
    ['post', '/api/settings', { host: '127.0.0.1', port: 2525, user: 'a', pass: 'b', from: 'x@y.test' }],
  ]) {
    const res = method === 'get' ? await editor.get(path) : await editor.post(path, body);
    assert.equal(res.status, 403, method + ' ' + path);
  }
  // Editors still do the day-to-day work.
  assert.equal((await editor.post('/api/preview', { csv: CSV, html: TEMPLATE, subject: 'Hi {{name}}' })).status, 200);
  assert.deepEqual((await admin.get('/api/users')).data.users.map((u) => u.username), ['admin', 'edith']);
});

test('a role change applies at once and a password reset signs the person out', async (t) => {
  const { server, admin } = await startTeam(t);
  await admin.post('/api/users', { username: 'edith', password: 'editor-pass-123', role: 'admin' });
  const edith = asUser(server.base, await signIn(server.base, 'edith', 'editor-pass-123'));
  assert.equal((await edith.get('/api/users')).status, 200);

  assert.equal((await admin.post('/api/users/update', { username: 'edith', role: 'editor' })).status, 200);
  assert.equal((await edith.get('/api/users')).status, 403);

  assert.equal((await admin.post('/api/users/update', { username: 'edith', password: 'brand-new-pass-1' })).status, 200);
  assert.equal((await edith.get('/api/state')).status, 401);
  assert.equal((await post(server.base, '/api/login', { username: 'edith', password: 'editor-pass-123' })).status, 401);
  await signIn(server.base, 'edith', 'brand-new-pass-1');
});

test('removing an account ends its sessions; you cannot remove yourself or the last admin', async (t) => {
  const { server, admin } = await startTeam(t);
  await admin.post('/api/users', { username: 'edith', password: 'editor-pass-123', role: 'editor' });
  const edith = asUser(server.base, await signIn(server.base, 'edith', 'editor-pass-123'));

  assert.equal((await admin.post('/api/users/delete', { username: 'admin' })).status, 409);
  assert.equal((await admin.post('/api/users/update', { username: 'admin', role: 'editor' })).status, 409);
  assert.equal((await admin.post('/api/users/delete', { username: 'edith' })).status, 200);
  assert.equal((await edith.get('/api/state')).status, 401);
  assert.equal((await admin.post('/api/users/delete', { username: 'edith' })).status, 404);
});

test('people change their own password with the current one, which signs them out', async (t) => {
  const { server, admin } = await startTeam(t);
  const wrong = await admin.post('/api/account/password', { current: 'not-it-at-all', password: 'rotated-password-1' });
  assert.equal(wrong.status, 403);
  assert.equal((await admin.post('/api/account/password', { current: ADMIN_PASSWORD, password: 'short' })).status, 400);
  assert.equal((await admin.get('/api/state')).status, 200);

  assert.equal((await admin.post('/api/account/password', { current: ADMIN_PASSWORD, password: 'rotated-password-1' })).status, 200);
  assert.equal((await admin.get('/api/state')).status, 401);
  assert.equal((await post(server.base, '/api/login', { password: ADMIN_PASSWORD })).status, 401);
  await signIn(server.base, 'admin', 'rotated-password-1');
});

test('accounts survive a restart', async (t) => {
  const dir = tempDir();
  const first = await startServer({ dir, env: { MAILROOM_PASSWORD: ADMIN_PASSWORD } });
  const admin = asUser(first.base, await signIn(first.base, undefined, ADMIN_PASSWORD));
  await admin.post('/api/users', { username: 'edith', password: 'editor-pass-123', role: 'editor' });
  await first.stop({ keepData: true });

  const second = await startServer({ dir, env: { MAILROOM_PASSWORD: ADMIN_PASSWORD } });
  t.after(() => second.stop());
  await signIn(second.base, 'edith', 'editor-pass-123');
});

// ── Audit log ────────────────────────────────────────────────────────
async function waitForAudit(admin, action, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const entry = (await admin.get('/api/audit')).data.entries.find((e) => e.action === action);
    if (entry) return entry;
    await wait(150);
  }
  throw new Error('no audit entry ' + action);
}

test('the audit log names who started and finished each send, and who changed accounts', async (t) => {
  const sink = await startSmtpSink();
  t.after(() => sink.close());
  const { server, admin } = await startTeam(t);
  await admin.post('/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });
  await admin.post('/api/users', { username: 'edith', password: 'editor-pass-123', role: 'editor' });
  const edith = asUser(server.base, await signIn(server.base, 'edith', 'editor-pass-123'));

  const draft = { csv: CSV, html: TEMPLATE, subject: 'Audit {{name}}', campaign: 'audit-test', delay: 0 };
  const sent = await (async () => {
    const review = await edith.post('/api/preview', { ...draft, review: true });
    return edith.post('/api/send', { ...draft, confirm: true, reviewId: review.data.reviewId });
  })();
  assert.equal(sent.status, 202, JSON.stringify(sent.data));
  const finished = await waitForAudit(admin, 'send.finished');
  assert.equal(finished.actor, 'edith');
  assert.equal(finished.sent, 4);

  const started = await waitForAudit(admin, 'send.started');
  assert.equal(started.actor, 'edith');
  assert.equal(started.campaign, 'audit-test');
  assert.equal(started.recipients, 4);
  assert.equal(started.template, TEMPLATE);
  assert.equal(started.via, 'manual');

  const test1 = await edith.post('/api/test', { ...draft, to: 'qa@local.test' });
  assert.equal(test1.status, 200, JSON.stringify(test1.data));
  const testEntry = await waitForAudit(admin, 'test.sent');
  assert.equal(testEntry.actor, 'edith');

  const created = await waitForAudit(admin, 'user.created');
  assert.equal(created.actor, 'admin');
  assert.equal(created.user, 'edith');
  assert.equal((await admin.get('/api/audit?limit=2')).data.entries.length, 2);

  // The file holds no passwords and no message bodies.
  const raw = readFileSync(join(server.workDir, 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /editor-pass-123|scrypt|<html/i);
  assert.equal(statSync(join(server.workDir, 'audit.jsonl')).mode & 0o777, 0o600);
});

test('a scheduled send is attributed to the person who scheduled it', async (t) => {
  const sink = await startSmtpSink();
  t.after(() => sink.close());
  const { admin } = await startTeam(t, { SCHEDULER_INTERVAL_MS: '100' });
  await admin.post('/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });
  const at = new Date(Date.now() + 1200).toISOString();
  const created = await admin.post('/api/schedule', {
    csv: CSV, html: TEMPLATE, subject: 'Later {{name}}', campaign: 'later-test', delay: 0, at,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));

  const scheduled = await waitForAudit(admin, 'schedule.created');
  assert.equal(scheduled.actor, 'admin');
  const finished = await waitForAudit(admin, 'send.finished');
  assert.equal(finished.actor, 'admin');
  const started = await waitForAudit(admin, 'send.started');
  assert.equal(started.via, 'schedule');
  assert.equal(started.scheduleId, created.data.entry.id);
});
