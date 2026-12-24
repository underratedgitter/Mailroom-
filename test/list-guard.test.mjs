// The signup list and the do-not-email list must stay two different files for
// as long as Mailroom runs. Each test swaps one of them after startup and then
// uses one of the places that write to either.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configProblems } from '../src/lib/config.mjs';
import { addSuppressed, isSuppressed, isSuppressionStorageHealthy, loadSuppressed, loadSuppressionEntries, parseRecipients, readLog, removeSuppressed, runCampaign } from '../src/lib/core.mjs';
import { signUnsubscribeToken } from '../src/lib/mailer.mjs';
import { get, post, reviewedSend, startServer, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const SECRET = 'guard-secret-0123456789abcdef0123456789abcdef';
const HOST = 'mail.example.com';
const PEOPLE = 'email,name\nreader@example.com,Reader\n';
const BLOCKED = 'email,reason,added\nblocked@example.com,manual,2026-01-01T00:00:00.000Z\n';
const REFUSED = /do-not-email list was not changed/;
const UNREADABLE = /Cannot read the suppression list/;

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

async function guardServer(t, env = {}, prepare = (_lists) => {}) {
  const l = lists();
  prepare(l);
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
  let sends = 0;
  // The list has to be sound when the message goes out, or the run stops before it.
  const mailer = { cfg: {}, send: async () => { sends++; l.swap(); return { success: false, error: '550 5.1.1 no such user', response: '550 5.1.1 no such user', responseCode: 550, code: 'EENVELOPE', command: 'RCPT TO' }; } };
  const recipients = ['gone@example.com', 'next@example.com'].map((email) => ({ _email: email, _name: '', _company: '' }));
  await assert.rejects(runCampaign({
    recipients, templateHtml: '<p>Hi</p>', subjectTemplate: 'Hi', mailer, delayMs: 0, suppressionPath: l.suppressed,
  }), REFUSED);
  assert.equal(sends, 1);
  l.assertUntouched('campaign');
});

const HARD_BOUNCE = { success: false, error: '550 5.1.1 no such user', response: '550 5.1.1 no such user', responseCode: 550, code: 'EENVELOPE', command: 'RCPT TO' };

/** Mails gone@ and next@, and changes the files while the server is refusing gone@. */
async function bounceRun(l, change, { fail = true } = {}) {
  const sent = [];
  const run = runCampaign({
    recipients: ['gone@example.com', 'next@example.com'].map((email) => ({ _email: email, _name: '', _company: '' })),
    templateHtml: 'x', subjectTemplate: 'x', delayMs: 0, suppressionPath: l.suppressed, recipientLists: [l.team],
    mailer: { cfg: {}, send: async ({ to }) => { sent.push(to); if (sent.length === 1) change(); return fail ? HARD_BOUNCE : { success: true }; } },
  });
  return { sent, result: await run.catch((err) => err) };
}

test('a hard bounce goes to the list the run started with, and the run stops when the setting moved', async (t) => {
  const l = useLists(t);
  addTeam(l);
  const started = join(l.dir, 'started.csv');
  const other = join(l.dir, 'other.csv');
  renameSync(l.suppressed, started);
  symlinkSync(started, l.suppressed);
  writeFileSync(other, 'email,reason,added\n');
  const { sent, result } = await bounceRun(l, () => { rmSync(l.suppressed); symlinkSync(other, l.suppressed); });
  assert.match(readFileSync(started, 'utf8'), /\ngone@example\.com,hard-bounce,/);
  assert.equal(readFileSync(other, 'utf8'), 'email,reason,added\n');
  assert.match(String(result.message), UNREADABLE);
  assert.deepEqual(sent, ['gone@example.com']);
});

for (const [how, change] of [
  ['a symbolic link to', (l) => { rmSync(l.suppressed); symlinkSync(l.team, l.suppressed); }],
  ['a hard link to', (l) => { rmSync(l.suppressed); linkSync(l.team, l.suppressed); }],
  ['the renamed file of', (l) => renameSync(l.team, l.suppressed)],
]) {
  test(`a run neither writes to nor trusts a do-not-email list that became ${how} its recipient list`, async (t) => {
    for (const fail of [true, false]) {
      const l = useLists(t);
      addTeam(l);
      const { sent, result } = await bounceRun(l, () => change(l), { fail });
      assert.match(String(result.message), fail ? REFUSED : UNREADABLE);
      assert.deepEqual(sent, ['gone@example.com']);
      assert.equal(readFileSync(l.suppressed, 'utf8'), TEAM);
    }
  });
}

test('a hard bounce is not saved where the list used to be once that file is gone', async (t) => {
  const l = useLists(t);
  addTeam(l);
  const started = join(l.dir, 'started.csv');
  renameSync(l.suppressed, started);
  symlinkSync(started, l.suppressed);
  const { result } = await bounceRun(l, () => {
    renameSync(started, join(l.dir, 'moved.csv'));
    rmSync(l.suppressed);
    symlinkSync(join(l.dir, 'moved.csv'), l.suppressed);
  });
  assert.match(String(result.message), REFUSED);
  assert.equal(existsSync(started), false);
  assert.equal(readFileSync(join(l.dir, 'moved.csv'), 'utf8'), BLOCKED);
});

test('an address or reason that would make the list unreadable is not written to it', (t) => {
  const l = useLists(t);
  assert.deepEqual(addSuppressed(l.suppressed, ['a\0@example.com', 'b\ufffd@example.com']).added, []);
  assert.equal(readFileSync(l.suppressed, 'utf8'), BLOCKED);
  addSuppressed(l.suppressed, ['c@example.com'], 'asked\0by\tphone');
  writeFileSync(l.suppressed, 'blocked@example.com\n');
  addSuppressed(l.suppressed, ['d@example.com'], 'boss@example.com');
  assert.deepEqual([...loadSuppressed(l.suppressed)].sort(), ['blocked@example.com', 'd@example.com']);
});

test('after a removal, a list that disappears is not a new install', (t) => {
  const l = useLists(t);
  addSuppressed(l.suppressed, ['gone@example.com']);
  removeSuppressed(l.suppressed, ['gone@example.com']);
  renameSync(l.suppressed, `${l.suppressed}.moved`);
  assert.throws(() => isSuppressed(l.suppressed, 'blocked@example.com'), UNREADABLE);
  assert.throws(() => removeSuppressed(l.suppressed, ['blocked@example.com']), UNREADABLE);
});

test('a removal refuses a list it cannot read in full', (t) => {
  const l = useLists(t);
  const damaged = Buffer.concat([Buffer.from(BLOCKED), Buffer.from('gone@example.com,Jos'), Buffer.from([0xe9]), Buffer.from('\n')]);
  writeFileSync(l.suppressed, damaged);
  assert.throws(() => removeSuppressed(l.suppressed, ['blocked@example.com']), UNREADABLE);
  assert.deepEqual(readFileSync(l.suppressed), damaged);
});

for (const [how, env, use] of [
  ['mailed', {}, (base) => reviewedSend(base, draft()).then((res) => jobResult(base, res.data.jobId))],
  ['queued', {}, (base) => post(base, '/api/schedule', draft({ at: new Date(Date.now() + 600_000).toISOString() }))],
]) {
  test(`nothing is written when the do-not-email list became a list the server has ${how}`, async (t) => {
    const box = await mailbox(t);
    const l = await guardServer(t, { ...box.env, MAILROOM_WEBHOOK_SECRET: 'webhook-secret-123456789', ...env }, addTeam);
    const { base } = l.server;
    await use(base);
    rmSync(l.suppressed);
    symlinkSync(l.team, l.suppressed);
    const auth = { authorization: 'Bearer webhook-secret-123456789' };
    for (const [path, body, headers] of [
      ['/api/suppress', { emails: ['gone@example.com'] }],
      ['/api/unsuppress', { emails: ['blocked@example.com'] }],
      ['/api/webhooks/bounces', { type: 'hard-bounce', email: 'gone@example.com' }, auth],
      ['/api/webhooks/bounces', { type: 'complaint', email: 'gone@example.com' }, auth],
    ]) assert.equal((await post(base, path, body, headers)).status, 500, path);
    const res = await fetch(`${base}/unsubscribe?token=${encodeURIComponent(signUnsubscribeToken('gone@example.com', SECRET))}`, {
      method: 'POST', headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(res.status, 500);
    assert.equal(readFileSync(l.team, 'utf8'), TEAM);
    assert.match(l.server.output(), /do-not-email list was not changed: it is the same file as the recipient list/);
  });
}

test('a mailed list stays known for as long as the server runs', async (t) => {
  const box = await mailbox(t);
  const l = await guardServer(t, box.env, addTeam);
  const { base } = l.server;
  const run = async (overrides) => jobResult(base, (await reviewedSend(base, draft(overrides))).data.jobId);
  await run();
  writeFileSync(join(l.dir, 'data', 'other.csv'), 'email\nother@example.com\n');
  for (let i = 0; i < 21; i++) await run({ csv: 'data/other.csv', campaign: `other-${i}` });

  const optOut = async () => (await fetch(`${base}/unsubscribe?token=${encodeURIComponent(signUnsubscribeToken('blocked@example.com', SECRET))}`, {
    method: 'POST', headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click',
  })).status;
  rmSync(l.suppressed);
  symlinkSync(l.team, l.suppressed);
  assert.equal(await optOut(), 500, 'a link to the list');
  rmSync(l.suppressed);
  renameSync(l.team, l.suppressed);
  assert.equal(await optOut(), 500, 'the renamed list');
  assert.equal(readFileSync(l.suppressed, 'utf8'), TEAM);
  rmSync(l.suppressed);
  writeFileSync(l.suppressed, BLOCKED);
  assert.equal(await optOut(), 200, 'a list of its own again');
});

test('trying to mail the do-not-email list itself does not stop later opt-outs', async (t) => {
  const l = useLists(t);
  await assert.rejects(runCampaign({
    recipients: [person('gone@example.com')], templateHtml: '<p>Hi</p>', subjectTemplate: 'Hi', delayMs: 0, suppressionPath: l.suppressed, recipientLists: [l.suppressed],
    mailer: { cfg: {}, send: async () => assert.fail('nothing may be sent') },
  }), UNREADABLE);
  assert.deepEqual(addSuppressed(l.suppressed, ['gone@example.com']).added, ['gone@example.com']);
});

test('an unsubscribe link for an address that cannot be stored is not answered with success', async (t) => {
  const l = await guardServer(t, { MAILROOM_WEBHOOK_SECRET: 'webhook-secret-123456789' });
  const { base } = l.server;
  for (const oneClick of [true, false]) {
    const token = signUnsubscribeToken('jos\ufffd@example.com', SECRET);
    const res = await fetch(`${base}/unsubscribe${oneClick ? `?token=${encodeURIComponent(token)}` : ''}`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', ...(oneClick ? {} : { origin: `https://${HOST}` }) },
      body: oneClick ? 'List-Unsubscribe=One-Click' : new URLSearchParams({ token }),
    });
    assert.equal(res.status, 500);
    assert.match(await res.text(), /not been unsubscribed/i);
  }
  assert.doesNotMatch(l.server.output(), /jos/, 'no address in the server log');
});

test('a complaint about an address that cannot be stored is counted as not applied', async (t) => {
  const l = await guardServer(t, { MAILROOM_WEBHOOK_SECRET: 'webhook-secret-123456789' });
  const hook = await post(l.server.base, '/api/webhooks/bounces', { type: 'complaint', emails: ['jos\ufffd@example.com', 'gone@example.com'] }, { authorization: 'Bearer webhook-secret-123456789' });
  assert.deepEqual([hook.data.added, hook.data.ignoredUnknown], [['gone@example.com'], 1]);
});

test('an address whose opt-out could not be stored is not mailed', () => {
  const { recipients, invalid } = parseRecipients('email\njos\ufffd@example.com\nok@example.com\n');
  assert.deepEqual([recipients.map((rec) => rec._email), invalid], [['ok@example.com'], 1]);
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

// ── Reading the list to decide who gets mail ─────────────────────────

const TEAM = 'email,name\nfirst@example.com,First\nblocked@example.com,Blocked\nlast@example.com,Last\n';
const TEMPLATE = 'templates/example-newsletter.html';
const person = (email) => ({ _email: email, _name: '', _company: '' });

/** A mail server that is only a test double, and a hook for the moment it takes a message. */
async function mailbox(t, onMessage = (_count) => {}) {
  let count = 0;
  const sink = await startSmtpSink({ stall: () => { onMessage(++count); return false; } });
  t.after(() => sink.close());
  return {
    env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'Desk <desk@example.com>' },
    mailed: () => sink.messages.map((message) => message.to[0].replace(/[<>]/g, '')),
  };
}

/** Runs the command line against the lists, on people outside the signup list. */
async function cli(l, args, env) {
  const child = spawn(process.execPath, [resolve(import.meta.dirname, '../src/send.mjs'), '--html', join(l.dir, 't.html'), '--subject', 'Hi', '--delay', '0', ...args], {
    cwd: l.dir,
    env: { PATH: process.env.PATH, HOME: l.dir, MAILROOM_STATE_DIR: l.dir, MAILROOM_CONFIG: join(l.dir, 'none'), MAILROOM_SIGNUP_LIST: 'people.csv', ...env },
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  return { status: await new Promise((done) => child.on('close', done)), output };
}

function addTeam(l) {
  l.team = join(l.dir, 'data', 'team.csv');
  writeFileSync(l.team, TEAM);
  writeFileSync(join(l.dir, 't.html'), '<p>Hello</p>');
}

const draft = (overrides = {}) => ({ csv: 'data/team.csv', html: TEMPLATE, subject: 'Hi', campaign: 'guarded', delay: 0, ...overrides });

async function jobResult(base, jobId) {
  const text = await (await fetch(`${base}/api/jobs/${jobId}/events`)).text();
  const events = [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]));
  return { events, summary: events.at(-1).summary };
}

async function finished(base, id) {
  for (let i = 0; i < 100; i++) {
    const entry = (await get(base, '/api/schedule')).data.entries.find((e) => e.id === id);
    if (!['pending', 'sending'].includes(entry.status)) return entry;
    await wait(100);
  }
  throw new Error('the scheduled campaign never finished');
}

for (const [kind, link] of [['symbolic', symlinkSync], ['hard', linkSync]]) {
  test(`every read refuses a do-not-email list that is a ${kind} link to the signup list`, (t) => {
    const l = useLists(t);
    assert.equal(isSuppressed(l.suppressed, 'blocked@example.com'), true);
    l.swap(link);
    assert.throws(() => isSuppressed(l.suppressed, 'blocked@example.com'), UNREADABLE);
    assert.throws(() => loadSuppressed(l.suppressed), UNREADABLE);
    assert.throws(() => loadSuppressionEntries(l.suppressed), UNREADABLE);
    assert.equal(isSuppressionStorageHealthy(l.suppressed), false);
    l.restore();
    assert.equal(isSuppressed(l.suppressed, 'blocked@example.com'), true);
  });

  test(`a read refuses a do-not-email list that is a ${kind} link to a list being mailed`, (t) => {
    const l = useLists(t);
    delete process.env.MAILROOM_SIGNUP_LIST;
    addTeam(l);
    l.swap(link);
    assert.throws(() => isSuppressed(l.suppressed, 'blocked@example.com', [l.team, l.people]), /Cannot read the suppression list .*same file as the recipient list .*people\.csv/);
    assert.throws(() => loadSuppressed(l.suppressed, [l.people]), UNREADABLE);
    assert.equal(isSuppressed(l.suppressed, 'reader@example.com', [l.team]), true, 'another list does not matter');
  });
}

test('a file that is not a do-not-email list is refused, not read as empty', () => {
  const l = lists();
  for (const [label, content] of Object.entries({
    'UTF-16 text': Buffer.from('\ufeffemail\r\nblocked@example.com\r\n', 'utf16le'),
    'UTF-16 with only a header': Buffer.from('\ufeffemail\r\n', 'utf16le'),
    'address in the second column': 'name,email\nBlocked,blocked@example.com\n',
    'opt-outs added below an unread import': 'name,email\nBlocked,blocked@example.com\ngone@example.com,unsubscribe,2026-01-01\n',
    'a web page': '<html>\n<body>Sign in</body>\n</html>\n',
    'old Mac line endings': 'email\rblocked@example.com\rgone@example.com\r',
    'a lone carriage return between two people': 'email\ngood@example.com\nblocked@example.com\rthird@example.com\n',
    'a web page on one line': '<html><body>Sign in</body></html>\n',
    'an error message on one line': 'Not found\n',
    'an error message about mail': 'mail service unavailable\n',
    'an error message about an address': 'Address not found, try again\n',
    'JSON on one line': '{"error":"expired"}\n',
    'bytes that are not UTF-8': Buffer.from([0xff, 0xfe, 0x81]),
    'one address that is not UTF-8': Buffer.concat([Buffer.from('email\ngood@example.com\nblock'), Buffer.from([0xe9]), Buffer.from('d@example.com\n')]),
    'an address damaged by an earlier conversion': 'email\ngood@example.com\nblock\ufffdd@example.com\n',
    'a stray line': 'email\nblocked@example.com\nnot an address\n',
    'a name around the address': 'email\ngood@example.com\nBlocked <blocked@example.com>\n',
    'a row without its address': 'email,reason,added\ngood@example.com,manual,\n,unsubscribe,2026-01-01\n',
    'a web page above addresses': '<html>\ngood@example.com\n',
    'several people on one line': 'good@example.com,blocked@example.com\n',
    'a person inside a quoted field left open by mistake': 'email,note\ngood@example.com,"vip\nblocked@example.com,5"\n',
    'UTF-16 text without its mark': Buffer.from('blocked@example.com\r\n', 'utf16le'),
    'several people under one column': 'email\ngood@example.com;blocked@example.com\n',
  })) {
    writeFileSync(l.suppressed, content);
    assert.throws(() => isSuppressed(l.suppressed, 'blocked@example.com'), UNREADABLE, label);
    assert.equal(isSuppressionStorageHealthy(l.suppressed), false, label);
  }
});

test('every do-not-email list that worked before still does', () => {
  const l = lists();
  for (const [label, content, count] of [
    ['empty', '', 0],
    ['blank lines', '\n\r\n', 0],
    ['header only', 'email,reason,added\n', 0],
    ['a header in another language', 'Adresse\n', 0],
    ...['Email', 'E-Mail', 'e-mail address', 'Email_Address', 'EmailAddress', 'email id', 'mail', 'address', 'Adres', 'E-Mail-Adresse'].map((name) => [`only the header ${name}`, `"${name}";"Notes"\r\n`, 0]),
    ['one address and a closing carriage return', 'blocked@example.com\r', 1],
    ['header and empty rows', 'email,reason,added\n,,\n;;\n', 0],
    ['comments', '# kept by hand, ask boss@example.com\nemail\n# nobody yet\n', 0],
    ['no header', 'blocked@example.com\n', 1],
    ['byte order mark, quotes and semicolons', '\ufeff"Email";"Reason"\r\n"Blocked@Example.com";"manual"\r\n', 1],
    ['an address in the reason', 'email,reason,added\nblocked@example.com,boss@example.com,2026\n', 1],
    ['doubled carriage returns', 'email\r\r\nblocked@example.com\r\r\n', 1],
    ['a header in another language above an address', 'Direcci\u00f3n\nblocked@example.com\n', 1],
  ]) {
    writeFileSync(l.suppressed, content);
    assert.equal(loadSuppressed(l.suppressed).size, count, label);
  }
});

/** The rows Mailroom 2.1.0 adds to a list, whatever is in it already. */
function add210(existing, emails, reason) {
  const label = String(reason || 'manual').replace(/[\r\n,;"]+/g, ' ').trim().slice(0, 80) || 'manual';
  const lead = !existing ? 'email,reason,added\n' : existing.endsWith('\n') ? '' : '\n';
  return existing + lead + emails.map((email) => `${email},${label},2026-11-30T08:15:00.000Z\n`).join('');
}

test('every list that Mailroom 2.1.0 wrote or added to is read in full', () => {
  const l = lists();
  const people = ['blocked@example.com', '#tag@example.com', "o'neil+news@example.com", '{id}@example.com', 'jos\u00e9@example.com', 'bell\u0007@example.com'];
  const starts = {
    'a new list': '',
    'a plain list': 'first@example.com\n',
    'a plain list without its last line end': 'first@example.com',
    'an emptied list': '\n',
    'only a byte order mark': '\ufeff',
    'an email column': 'email\nfirst@example.com\n',
    'a Windows list with semicolons': '\ufeff"Email";"Reason";"Added"\r\n"first@example.com";"asked; twice";"2026"\r\n\r\n',
    'a tab separated list': 'E-Mail\tNotes\r\nfirst@example.com\tasked\r\n',
    'more columns': 'email,reason,added,notes,by\nfirst@example.com,manual,2026,"said ""no"", twice",boss@example.com\n',
    'notes over several lines': 'email,notes\r\nfirst@example.com,"called\r\n\r\nagain, by phone"\r\n',
    'notes over several lines without a header': 'first@example.com, "called\nagain"',
    comments: '# ask "Bob", or boss@example.com\n\nemail\n# one so far\nfirst@example.com\n',
    'a quote that is only a character': 'email,notes\nfirst@example.com,5" pipe\n',
    'a quote that is never closed': 'email,notes\nfirst@example.com,"pipe',
  };
  for (const [label, start] of Object.entries(starts)) {
    for (const reason of ['unsubscribe', 'boss@example.com', 'boss@example.com\tand me@example.com', 'said "no", twice', 'odd\0\u0007\ufffd', '# <none>']) {
      writeFileSync(l.suppressed, add210(start, people, reason));
      const wanted = [...people, ...(start.includes('first@') ? ['first@example.com'] : [])];
      assert.deepEqual([...loadSuppressed(l.suppressed)].sort(), wanted.sort(), `${label}, ${reason}`);
      // It can still be changed, and nobody else is lost.
      assert.deepEqual(removeSuppressed(l.suppressed, ['blocked@example.com']).removed, ['blocked@example.com']);
      assert.deepEqual(addSuppressed(l.suppressed, ['new@example.com']).added, ['new@example.com']);
      const after = [...wanted.filter((email) => email !== 'blocked@example.com'), 'new@example.com'];
      assert.deepEqual([...loadSuppressed(l.suppressed)].sort(), after.sort(), `${label}, ${reason}: changed`);
    }
  }
});

test('columns are read as CSV, and a removal takes the whole record and nothing else', () => {
  const l = lists();
  const kept = '# by hand\r\nemail,reason,added,notes\r\n"a@example.com","asked, twice",2026-01-01,"one\r\ntwo ""2"""\r\n\r\n';
  writeFileSync(l.suppressed, `${kept}b@example.com,manual,2026-01-02,"three\r\nfour"\r\nc@example.com,manual,2026-01-03,\r\n`);
  assert.deepEqual(loadSuppressionEntries(l.suppressed)[0], { email: 'a@example.com', reason: 'asked, twice', added: '2026-01-01' });
  removeSuppressed(l.suppressed, ['b@example.com']);
  assert.equal(readFileSync(l.suppressed, 'utf8'), `${kept}c@example.com,manual,2026-01-03,\r\n`);
});

test('the message names the line where the faulty record starts', () => {
  const l = lists();
  const start = 'email,notes\r\na@example.com,"one\r\ntwo\r\nthree"\r\n\r\n';
  for (const [record, problem] of [
    ['nobody,"four\r\nfive"\r\n', /: line 6 does not start with an address$/],
    ['b@example.com,"vip\r\nc@example.com,5"\r\n', /: line 6 has a quoted field with an address at the start of a line/],
    ['b@example.com,note,c@example.com\r\n', /: line 6 has more than one address$/],
    ['b@example.com,one\rc@example.com,two\r\n', /: line 6 has a carriage return/],
  ]) {
    writeFileSync(l.suppressed, start + record);
    assert.throws(() => loadSuppressed(l.suppressed), problem);
  }
});

test('the list can still be used after its last address is removed', () => {
  const l = lists();
  writeFileSync(l.suppressed, '# por tel\u00e9fono\nDirecci\u00f3n\nblocked@example.com\n');
  removeSuppressed(l.suppressed, ['blocked@example.com']);
  assert.equal(loadSuppressed(l.suppressed).size, 0);
  assert.match(readFileSync(l.suppressed, 'utf8'), /^# por tel\u00e9fono\n/);
  addSuppressed(l.suppressed, ['gone@example.com']);
  assert.equal(isSuppressed(l.suppressed, 'gone@example.com'), true);
});

test('a campaign runs without a list yet, and with a list linked to a separate file', async (t) => {
  const l = useLists(t);
  addTeam(l);
  const sent = [];
  const run = () => runCampaign({
    recipients: ['first@example.com', 'blocked@example.com'].map(person), templateHtml: 'x', subjectTemplate: 'x', delayMs: 0,
    suppressionPath: l.suppressed, recipientLists: [l.team],
    mailer: { cfg: {}, send: async ({ to }) => { sent.push(to); return { success: true }; } },
  });
  rmSync(l.suppressed);
  assert.equal((await run()).sent, 2);
  assert.equal(existsSync(l.suppressed), false);

  const shared = join(l.dir, 'shared.csv');
  writeFileSync(shared, BLOCKED);
  symlinkSync(shared, l.suppressed);
  sent.length = 0;
  assert.equal((await run()).suppressed, 1);
  assert.deepEqual(sent, ['first@example.com']);

  // The same link with its target gone is no new install.
  renameSync(shared, `${shared}.moved`);
  await assert.rejects(run(), UNREADABLE);
  assert.deepEqual(sent, ['first@example.com']);
});

test('a campaign whose list is swapped stops before the next message and resumes where it was', async (t) => {
  const l = useLists(t);
  const sent = [];
  const logPath = join(l.dir, 'sent.jsonl');
  const run = (onSend = () => {}) => runCampaign({
    recipients: ['first@example.com', 'blocked@example.com', 'last@example.com'].map(person), templateHtml: 'x', subjectTemplate: 'x',
    delayMs: 0, suppressionPath: l.suppressed, logPath, campaignId: 'guarded', alreadySent: new Set(),
    mailer: { cfg: {}, send: async ({ to }) => { sent.push(to); onSend(); return { success: true }; } },
  });
  await assert.rejects(run(() => l.swap()), UNREADABLE);
  assert.deepEqual(sent, ['first@example.com']);
  assert.deepEqual(readLog(logPath).map(({ email, status }) => [email, status]), [['first@example.com', 'sent']]);
  assert.equal(existsSync(`${logPath}.pending`), false);
  await assert.rejects(run(), UNREADABLE);

  l.restore();
  const resumed = await run();
  assert.deepEqual(sent, ['first@example.com', 'last@example.com']);
  assert.deepEqual([resumed.sent, resumed.skipped, resumed.suppressed], [1, 2, 1]);
});

test('a list that disappears right after a bounce was added stops the campaign', async (t) => {
  const l = useLists(t);
  const sent = [];
  await assert.rejects(runCampaign({
    recipients: ['gone@example.com', 'blocked@example.com'].map(person), templateHtml: 'x', subjectTemplate: 'x', delayMs: 0, suppressionPath: l.suppressed,
    onEvent: (event) => { if (event.type === 'progress') rmSync(l.suppressed); },
    mailer: { cfg: {}, send: async ({ to }) => { sent.push(to); return { success: false, error: '550 5.1.1 no such user', response: '550 5.1.1 no such user', responseCode: 550, code: 'EENVELOPE', command: 'RCPT TO' }; } },
  }), UNREADABLE);
  assert.deepEqual(sent, ['gone@example.com']);
});

test('the command line mails nobody without a do-not-email list it can trust', async (t) => {
  const box = await mailbox(t);
  const l = lists();
  addTeam(l);
  const refused = async (label, args, env = {}) => {
    const res = await cli(l, args, { ...box.env, ...env });
    assert.equal(res.status, 1, `${label}: ${res.output}`);
    assert.match(res.output, UNREADABLE, label);
  };
  l.swap();
  const people = ['--csv', l.people];
  for (const mode of [[], ['--send'], ['--test', 'blocked@example.com']]) {
    await refused(`signup list ${mode[0]}`, ['--csv', l.team, ...mode]);
    await refused(`recipient list ${mode[0]}`, ['--csv', l.team, ...people, ...mode], { MAILROOM_SIGNUP_LIST: '' });
  }
  l.restore();
  writeFileSync(l.suppressed, 'name,email\nBlocked,blocked@example.com\n');
  await refused('not a list', ['--csv', l.team, '--send']);
  assert.deepEqual(box.mailed(), []);
});

test('the command line stops mid-run when the list is swapped, and the same command resumes', async (t) => {
  const l = lists();
  addTeam(l);
  const box = await mailbox(t, (count) => { if (count === 1) l.swap(); });
  const args = ['--csv', l.team, '--campaign', 'guarded', '--send'];
  const stopped = await cli(l, args, box.env);
  assert.equal(stopped.status, 1);
  assert.match(stopped.output, UNREADABLE);
  assert.deepEqual(box.mailed(), ['first@example.com']);
  l.restore();
  assert.equal((await cli(l, args, box.env)).status, 0);
  assert.deepEqual(box.mailed(), ['first@example.com', 'last@example.com']);
});

test('the dashboard refuses to review, test or send with a do-not-email list it cannot trust', async (t) => {
  const box = await mailbox(t);
  const l = await guardServer(t, box.env, addTeam);
  const { base } = l.server;
  const review = await post(base, '/api/preview', { ...draft(), review: true });
  assert.equal(review.data.suppressed, 1);

  l.swap();
  for (const [path, body] of [
    ['/api/preview', { ...draft(), review: true }],
    ['/api/test', { ...draft(), to: 'blocked@example.com' }],
    ['/api/roster', draft()],
    ['/api/recipients', { text: 'blocked@example.com', dryRun: true }],
  ]) {
    const res = await post(base, path, body);
    assert.equal(res.status, 500, `${path}: ${JSON.stringify(res.data)}`);
    assert.match(res.data.error, UNREADABLE, path);
  }
  // Reviewed while the list was sound, sent after it was swapped.
  const started = await post(base, '/api/send', { ...draft(), confirm: true, reviewId: review.data.reviewId });
  const { summary } = await jobResult(base, started.data.jobId);
  assert.match(summary.error, UNREADABLE);
  assert.equal(summary.sent, 0);
  assert.deepEqual(box.mailed(), []);
});

test('the dashboard refuses to mail the list its do-not-email list is linked to', async (t) => {
  const box = await mailbox(t);
  const l = await guardServer(t, { ...box.env, MAILROOM_SIGNUP_LIST: '' }, addTeam);
  const { base } = l.server;
  const lists = { csvs: ['data/people.csv'] };
  const review = await post(base, '/api/preview', { ...draft(lists), review: true });
  l.swap(linkSync);
  for (const [path, body] of [['/api/preview', draft(lists)], ['/api/test', { ...draft(lists), to: 'new@example.com' }], ['/api/roster', draft(lists)]]) {
    const res = await post(base, path, body);
    assert.equal(res.status, 500, `${path}: ${JSON.stringify(res.data)}`);
    assert.match(res.data.error, /same file as the recipient list/, path);
  }
  assert.equal((await get(base, '/api/campaigns/guarded/export?kind=unsent&csv=data/people.csv')).status, 500);
  const started = await post(base, '/api/send', { ...draft(lists), confirm: true, reviewId: review.data.reviewId });
  assert.match((await jobResult(base, started.data.jobId)).summary.error, /same file as the recipient list/);
  assert.deepEqual(box.mailed(), []);
});

test('a dashboard campaign stopped by a swapped list reports what it sent and resumes', async (t) => {
  const first = { swap() {} };
  const box = await mailbox(t, (count) => { if (count === 1) first.swap(); });
  const l = await guardServer(t, box.env, addTeam);
  first.swap = l.swap;
  const { base } = l.server;
  const started = await reviewedSend(base, draft());
  const { summary } = await jobResult(base, started.data.jobId);
  assert.match(summary.error, UNREADABLE);
  assert.deepEqual([summary.sent, summary.failed, summary.skipped, summary.stopped], [1, 0, 0, true]);
  assert.deepEqual(box.mailed(), ['first@example.com']);
  l.restore();
  const resumed = await reviewedSend(base, draft());
  assert.equal((await jobResult(base, resumed.data.jobId)).summary.sent, 1);
  assert.deepEqual(box.mailed(), ['first@example.com', 'last@example.com']);
});

test('pages that show the list show an error instead of an empty list', async (t) => {
  const l = await guardServer(t);
  const { base } = l.server;
  writeFileSync(l.suppressed, 'name,email\nBlocked,blocked@example.com\n');
  for (const path of ['/api/suppression', '/api/state', '/api/campaigns/x/export?kind=sent']) {
    const res = await get(base, path);
    assert.equal(res.status, 500, path);
    assert.match(res.data.error, UNREADABLE, path);
  }
  const ready = await get(base, '/api/ready');
  assert.equal(ready.status, 503);
  assert.equal(ready.data.checks.storage, false);
  // Strangers learn nothing about the server's files.
  const signup = await fetch(`${base}/subscribe`, {
    method: 'POST', headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=new@example.com',
  });
  assert.equal(signup.status, 500);
  assert.doesNotMatch(await signup.text(), /suppress|\.csv/);
});

test('a scheduled campaign mails nobody when the list was swapped after scheduling', async (t) => {
  const box = await mailbox(t);
  for (const [signups, csv] of [['people.csv', 'data/team.csv'], ['', 'data/people.csv']]) {
    const l = await guardServer(t, { ...box.env, MAILROOM_SIGNUP_LIST: signups, SCHEDULER_INTERVAL_MS: '100' }, addTeam);
    const { base } = l.server;
    const { data } = await post(base, '/api/schedule', draft({ csv, at: new Date(Date.now() + 600_000).toISOString() }));
    l.swap();
    await post(base, `/api/schedule/${data.entry.id}/run`, {});
    const entry = await finished(base, data.entry.id);
    assert.equal(entry.status, 'failed', csv);
    assert.match(entry.error, UNREADABLE, csv);
  }
  assert.deepEqual(box.mailed(), []);
});

test('a scheduled campaign stopped mid-run keeps its progress, and an interrupted one checks the list again', async (t) => {
  const first = { swap() {} };
  const box = await mailbox(t, (count) => { if (count === 1) first.swap(); });
  const at = new Date(Date.now() + 600_000).toISOString();
  const l = await guardServer(t, { ...box.env, SCHEDULER_INTERVAL_MS: '100' }, (made) => {
    addTeam(made);
    first.swap = made.swap;
    writeFileSync(join(made.dir, 'schedule.json'), JSON.stringify([{
      id: 'cut-short', at, campaign: 'guarded', subject: 'Hi', template: TEMPLATE, delay: 0, status: 'pending', interrupted: true, error: null, result: null, lists: ['data/team.csv'],
      recipients: ['first@example.com', 'blocked@example.com', 'last@example.com'].map((email) => ({ email, name: '', company: '', fields: {} })),
    }]));
  });
  const { base } = l.server;
  const { data } = await post(base, '/api/schedule', draft({ at }));
  await post(base, `/api/schedule/${data.entry.id}/run`, {});
  const stopped = await finished(base, data.entry.id);
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.error, UNREADABLE);
  assert.deepEqual(stopped.result, { sent: 1, failed: 0, skipped: 0 });

  await post(base, '/api/schedule/cut-short/run', {});
  const resumed = await finished(base, 'cut-short');
  assert.equal(resumed.status, 'failed');
  assert.match(resumed.error, UNREADABLE);
  assert.deepEqual(box.mailed(), ['first@example.com']);

  l.restore();
  const again = await post(base, '/api/schedule', draft({ at }));
  await post(base, `/api/schedule/${again.data.entry.id}/run`, {});
  assert.equal((await finished(base, again.data.entry.id)).status, 'sent');
  assert.deepEqual(box.mailed(), ['first@example.com', 'last@example.com']);
});
