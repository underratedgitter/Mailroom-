// The signup list and the do-not-email list must stay two different files for
// as long as Mailroom runs. Each test swaps one of them after startup and then
// uses one of the places that write to either.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configProblems } from '../src/lib/config.mjs';
import { addSuppressed, isSuppressed, removeSuppressed, runCampaign } from '../src/lib/core.mjs';
import { signUnsubscribeToken } from '../src/lib/mailer.mjs';
import { get, post, startServer } from './helpers/server.mjs';

const SECRET = 'guard-secret-0123456789abcdef0123456789abcdef';
const HOST = 'mail.example.com';
const PEOPLE = 'email,name\nreader@example.com,Reader\n';
const BLOCKED = 'email,reason,added\nblocked@example.com,manual,2026-01-01T00:00:00.000Z\n';
const REFUSED = /do-not-email list was not changed/;

/** A state folder with signups going to data/people.csv. */
function lists() {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-guard-'));
  mkdirSync(join(dir, 'data'));
  const people = join(dir, 'data', 'people.csv');
  const suppressed = join(dir, 'data', 'suppressed.csv');
  writeFileSync(people, PEOPLE);
  writeFileSync(suppressed, BLOCKED);
  const swap = (link = symlinkSync) => {
    renameSync(suppressed, `${suppressed}.kept`);
    link(people, suppressed);
  };
  const restore = () => {
    rmSync(suppressed);
    renameSync(`${suppressed}.kept`, suppressed);
  };
  const assertUntouched = (label) => {
    assert.equal(readFileSync(people, 'utf8'), PEOPLE, `${label}: signup list`);
    assert.equal(readFileSync(`${suppressed}.kept`, 'utf8'), BLOCKED, `${label}: do-not-email list`);
    assert.deepEqual(readdirSync(join(dir, 'data')).sort(), ['people.csv', 'suppressed.csv', 'suppressed.csv.kept'], label);
  };
  return { dir, people, suppressed, swap, restore, assertUntouched };
}

/** Points this process at the lists, as the server's own environment would. */
function useLists(t) {
  const l = lists();
  const before = { MAILROOM_STATE_DIR: process.env.MAILROOM_STATE_DIR, MAILROOM_SIGNUP_LIST: process.env.MAILROOM_SIGNUP_LIST };
  Object.assign(process.env, { MAILROOM_STATE_DIR: l.dir, MAILROOM_SIGNUP_LIST: 'people.csv' });
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return l;
}

async function guardServer(t, env = {}) {
  const l = lists();
  const server = await startServer({
    dir: l.dir,
    env: {
      MAILROOM_STATE_DIR: l.dir,
      SUPPRESSION_FILE: '',
      MAILROOM_PUBLIC_URL: `https://${HOST}`,
      MAILROOM_UNSUBSCRIBE_SECRET: SECRET,
      MAILROOM_SIGNUP_LIST: 'people.csv',
      ...env,
    },
  });
  t.after(server.stop);
  return { ...l, server };
}

for (const [kind, link] of [['symbolic', symlinkSync], ['hard', linkSync]]) {
  test(`addSuppressed refuses a do-not-email list that is a ${kind} link to the signup list`, (t) => {
    const l = useLists(t);
    l.swap(link);
    assert.throws(() => addSuppressed(l.suppressed, ['gone@example.com'], 'unsubscribe'), REFUSED);
    // On the signup list already, so without the check it would look suppressed already.
    assert.throws(() => addSuppressed(l.suppressed, ['reader@example.com'], 'unsubscribe'), REFUSED);
    l.assertUntouched(kind);
    l.restore();
    assert.deepEqual(addSuppressed(l.suppressed, ['gone@example.com']).added, ['gone@example.com']);
    assert.equal(isSuppressed(l.suppressed, 'gone@example.com'), true);
  });

  test(`removeSuppressed refuses a do-not-email list that is a ${kind} link to the signup list`, (t) => {
    const l = useLists(t);
    l.swap(link);
    assert.throws(() => removeSuppressed(l.suppressed, ['reader@example.com']), REFUSED);
    l.assertUntouched(kind);
  });
}

test('the do-not-email list is not written while either list links to a missing file', (t) => {
  const l = useLists(t);
  rmSync(l.people);
  symlinkSync(join(l.dir, 'data', 'missing.csv'), l.people);
  assert.throws(() => addSuppressed(l.suppressed, ['gone@example.com']), REFUSED);
  assert.throws(() => removeSuppressed(l.suppressed, ['blocked@example.com']), REFUSED);
  assert.equal(readFileSync(l.suppressed, 'utf8'), BLOCKED);
  assert.equal(existsSync(join(l.dir, 'data', 'missing.csv')), false);
});

test('a hard link between the lists is refused at startup', () => {
  const l = lists();
  l.swap(linkSync);
  assert.match(configProblems({}, { signupPath: l.people, suppressionPath: l.suppressed }).join(), /points at the do-not-email list/);
});

test('without signups, a linked do-not-email list keeps working', (t) => {
  const l = useLists(t);
  delete process.env.MAILROOM_SIGNUP_LIST;
  const shared = join(l.dir, 'shared.csv');
  renameSync(l.suppressed, shared);
  chmodSync(shared, 0o600);
  symlinkSync(shared, l.suppressed);
  addSuppressed(l.suppressed, ['gone@example.com']);
  removeSuppressed(l.suppressed, ['blocked@example.com']);
  assert.ok(lstatSync(l.suppressed).isSymbolicLink(), 'removing an address keeps the link');
  assert.match(readFileSync(shared, 'utf8'), /^email,reason,added\ngone@example\.com,manual,[^\n]+\n$/);
  assert.equal(statSync(shared).mode & 0o777, 0o600);
});

test('a planted temporary file does not redirect a removal into the signup list', (t) => {
  const l = useLists(t);
  symlinkSync(l.people, `${l.suppressed}.${process.pid}.tmp`);
  assert.deepEqual(removeSuppressed(l.suppressed, ['blocked@example.com']).removed, ['blocked@example.com']);
  assert.equal(readFileSync(l.people, 'utf8'), PEOPLE);
  assert.equal(readFileSync(l.suppressed, 'utf8'), 'email,reason,added\n');
});

test('an unsubscribe that cannot be recorded says so, and works once the list is back', async (t) => {
  const l = await guardServer(t);
  const unsubscribe = (email, oneClick) => fetch(`${l.server.base}/unsubscribe${oneClick ? `?token=${encodeURIComponent(signUnsubscribeToken(email, SECRET))}` : ''}`, {
    method: 'POST',
    headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', ...(oneClick ? {} : { origin: `https://${HOST}` }) },
    body: oneClick ? 'List-Unsubscribe=One-Click' : new URLSearchParams({ token: signUnsubscribeToken(email, SECRET) }),
  }).then(async (res) => ({ status: res.status, body: await res.text() }));

  l.swap();
  // The second address is on the signup list, which now stands in for the other one.
  for (const [email, oneClick] of [['gone@example.com', true], ['reader@example.com', true], ['gone@example.com', false]]) {
    const refused = await unsubscribe(email, oneClick);
    assert.equal(refused.status, 500, `${email}: ${refused.body}`);
    assert.match(refused.body, /not been unsubscribed/i);
    assert.doesNotMatch(refused.body, /have been unsubscribed|people\.csv|suppressed\.csv/);
  }
  l.assertUntouched('unsubscribe');
  assert.match(l.server.output(), /\[unsubscribe\] .*do-not-email list was not changed: .*suppressed\.csv/);
  assert.doesNotMatch(l.server.output(), /gone@example\.com/, 'no address in the server log');

  l.restore();
  assert.equal((await unsubscribe('gone@example.com', true)).status, 200);
  assert.match(readFileSync(l.suppressed, 'utf8'), /\ngone@example\.com,unsubscribe,/);
});

for (const [name, path, body] of [
  ['adding by hand', '/api/suppress', { emails: ['gone@example.com'] }],
  ['removing by hand', '/api/unsuppress', { emails: ['reader@example.com'] }],
  ['a bounce', '/api/webhooks/bounces', { type: 'hard-bounce', email: 'gone@example.com' }],
  ['a complaint', '/api/webhooks/bounces', { type: 'complaint', email: 'gone@example.com' }],
]) {
  test(`${name} is an error when the do-not-email list became the signup list`, async (t) => {
    const l = await guardServer(t, { MAILROOM_WEBHOOK_SECRET: 'webhook-secret-123456789' });
    l.swap();
    const res = await post(l.server.base, path, body, { authorization: 'Bearer webhook-secret-123456789' });
    assert.equal(res.status, 500, JSON.stringify(res.data));
    l.assertUntouched(name);
    assert.match(l.server.output(), REFUSED);
  });
}

test('a hard bounce during a campaign stops the run instead of landing on the signup list', async (t) => {
  const l = useLists(t);
  l.swap();
  let sends = 0;
  const mailer = { cfg: {}, send: async () => { sends++; return { success: false, error: '550 5.1.1 no such user', response: '550 5.1.1 no such user', responseCode: 550, code: 'EENVELOPE', command: 'RCPT TO' }; } };
  const recipients = ['gone@example.com', 'next@example.com'].map((email) => ({ _email: email, _name: '', _company: '' }));
  await assert.rejects(runCampaign({
    recipients, templateHtml: '<p>Hi</p>', subjectTemplate: 'Hi', mailer, delayMs: 0, suppressionPath: l.suppressed,
  }), REFUSED);
  assert.equal(sends, 1);
  l.assertUntouched('campaign');
});

test('the --suppress command fails with a clear message', () => {
  const l = lists();
  l.swap();
  const root = resolve(import.meta.dirname, '..');
  const res = spawnSync(process.execPath, [join(root, 'src/send.mjs'), '--suppress', 'gone@example.com'], {
    cwd: l.dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, MAILROOM_STATE_DIR: l.dir, MAILROOM_CONFIG: join(l.dir, 'config.env'), MAILROOM_SIGNUP_LIST: 'people.csv' },
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /^\nError: The do-not-email list was not changed: /);
  assert.doesNotMatch(res.stdout, /suppressed \d/);
  l.assertUntouched('--suppress');
});

test('saving a recipient list never writes through a planted link', async (t) => {
  const l = await guardServer(t);
  symlinkSync(l.people, join(l.dir, 'data', 'team.csv.tmp'));
  const saved = await post(l.server.base, '/api/recipients', { text: 'a@example.com', name: 'team' });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(readFileSync(l.people, 'utf8'), PEOPLE);
  assert.ok(lstatSync(join(l.dir, saved.data.path)).isFile());
});

test('the example list never creates a file through a planted link', async (t) => {
  const l = await guardServer(t);
  rmSync(l.suppressed);
  symlinkSync(l.suppressed, join(l.dir, 'data', 'recipients.example.csv'));
  assert.equal((await post(l.server.base, '/api/csv/example', {})).status, 201);
  assert.equal(existsSync(l.suppressed), false);
});

test('a saved list cannot take the name of a do-not-email list reached through a linked folder', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'mailroom-guard-alias-'));
  const alias = join(parent, 'alias');
  const l = lists();
  symlinkSync(join(l.dir, 'data'), alias);
  rmSync(l.suppressed);
  const server = await startServer({ dir: l.dir, env: { MAILROOM_STATE_DIR: l.dir, SUPPRESSION_FILE: join(alias, 'suppressed.csv') } });
  t.after(server.stop);
  const saved = await post(server.base, '/api/recipients', { text: 'a@example.com', name: 'suppressed' });
  assert.equal(saved.status, 201);
  assert.equal(existsSync(l.suppressed), false);
  assert.equal((await get(server.base, '/api/suppression')).data.count, 0);
});

test('the do-not-email list cannot be deleted under another spelling of its name', async (t) => {
  const l = await guardServer(t);
  if (!existsSync(join(l.dir, 'data', 'SUPPRESSED.csv'))) return t.skip('file names are case-sensitive here');
  const res = await post(l.server.base, '/api/csv/delete', { path: 'data/SUPPRESSED.csv' });
  assert.equal(res.status, 400, JSON.stringify(res.data));
  assert.equal(readFileSync(l.suppressed, 'utf8'), BLOCKED);
});
