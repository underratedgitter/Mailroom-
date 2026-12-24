import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { createHmac } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configProblems } from '../src/lib/config.mjs';
import { signUnsubscribeToken, verifyUnsubscribeToken } from '../src/lib/mailer.mjs';
import { addSubscriber, isSubscribed, mailboxKey, signConfirmToken, verifyConfirmToken } from '../src/lib/signup.mjs';
import { expectStartupFailure, get, startServer, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const SECRET = 'signup-secret-0123456789abcdef0123456789abcdef';
const HOST = 'mail.example.com';
const PUBLIC = `https://${HOST}`;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

test('a confirmation token binds the address, expires, and is not an unsubscribe token', () => {
  const token = signConfirmToken('Reader@Example.com', SECRET, { name: 'Rea Der', now: NOW });
  assert.deepEqual(verifyConfirmToken(token, [SECRET], NOW + 1000), {
    email: 'reader@example.com', name: 'Rea Der', expired: false, expires: NOW + 24 * 60 * 60 * 1000, source: '', terms: '', shown: false,
  });
  assert.equal(verifyConfirmToken(token, [SECRET], NOW + 25 * 60 * 60 * 1000)?.expired, true);
  assert.equal(verifyConfirmToken(token, ['another-secret'], NOW), null);
  assert.equal(verifyConfirmToken(token.slice(0, -2) + 'xx', [SECRET], NOW), null);
  assert.equal(verifyConfirmToken('garbage', [SECRET], NOW), null);
  assert.equal(verifyConfirmToken(token, [], NOW), null);
  // The two kinds of token are signed apart, so neither opens the other's door.
  assert.equal(verifyConfirmToken(signUnsubscribeToken('reader@example.com', SECRET), [SECRET], NOW), null);
  assert.equal(verifyUnsubscribeToken(token, SECRET), null);
  assert.equal(signConfirmToken('not an address', SECRET), '');
});

test('mailboxKey folds the spellings that reach one inbox', () => {
  assert.equal(mailboxKey('Victim+news@Example.com'), 'victim@example.com');
  assert.equal(mailboxKey('v.i.c.tim+a@gmail.com'), 'victim@gmail.com');
  assert.equal(mailboxKey('v.ictim@googlemail.com'), 'victim@gmail.com');
  assert.equal(mailboxKey('a.b@example.com'), 'a.b@example.com', 'dots count outside Gmail');
});

test('addSubscriber creates the list, extends an existing one in its own columns, and never adds twice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const fresh = join(dir, 'data', 'subscribers.csv');
  const consent = { source: `${PUBLIC}/subscribe`, notice: 'Weekly news, no "spam"' };
  assert.equal(addSubscriber(fresh, 'new@example.com', 'New Person', new Date(NOW), consent), 'added');
  assert.equal(readFileSync(fresh, 'utf8'), 'email,name,subscribed,consent_source,consent_notice\n'
    + 'new@example.com,New Person,2026-12-12T12:00:00.000Z,https://mail.example.com/subscribe,"Weekly news, no ""spam"""\n');
  assert.equal(addSubscriber(fresh, 'NEW@example.com'), 'already');

  const own = join(dir, 'own.csv');
  writeFileSync(own, 'E-mail,Company,tags\nold@example.com,Acme,vip');
  assert.equal(addSubscriber(own, 'next@example.com', '=cmd()'), 'added');
  assert.equal(readFileSync(own, 'utf8'), 'E-mail,Company,tags\nold@example.com,Acme,vip\nnext@example.com,,\n');

  const headerOnly = join(dir, 'header-only.csv');
  writeFileSync(headerOnly, 'email,name\n');
  assert.equal(addSubscriber(headerOnly, 'first@example.com', "=HYPERLINK(\"x\")"), 'added');
  assert.equal(readFileSync(headerOnly, 'utf8'), 'email,name\nfirst@example.com,"\'=HYPERLINK(""x"")"\n');

  const nameless = join(dir, 'nameless.csv');
  writeFileSync(nameless, 'name,notes\nAnn,hi\n');
  assert.throws(() => addSubscriber(nameless, 'a@example.com'), /no email column/i);
});

test('addSubscriber follows the quoting and separator of an existing list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const cases = {
    'quoted.csv': ['"Company, legal","Email",name\n"Acme, Inc",old@example.com,Old\n', ',next@example.com,"Doe; Jane, Dr"\n'],
    'semicolon.csv': ['name;"E-mail";subscribed\nOld;old@example.com;\n', '"Doe; Jane, Dr";next@example.com;2026-12-12T12:00:00.000Z\n'],
    'tab.csv': ['email\tname\r\nold@example.com\tOld\r\n', 'next@example.com\tDoe; Jane, Dr\n'],
    'semicolon-header-only.csv': ['email;name\n', 'next@example.com;"Doe; Jane, Dr"\n'],
  };
  for (const [file, [before, row]] of Object.entries(cases)) {
    const path = join(dir, file);
    writeFileSync(path, before);
    assert.equal(addSubscriber(path, 'next@example.com', 'Doe; Jane, Dr', new Date(NOW), { source: 'x', notice: 'y' }), 'added', file);
    assert.equal(readFileSync(path, 'utf8'), before + row, file);
    assert.equal(addSubscriber(path, 'Next@example.com'), 'already', file);
  }

  const broken = join(dir, 'broken.csv');
  writeFileSync(broken, 'email,name\nold@example.com,"Old\n');
  assert.throws(() => addSubscriber(broken, 'next@example.com'), /cannot read the signup list/i);
  assert.equal(readFileSync(broken, 'utf8'), 'email,name\nold@example.com,"Old\n');
});

test('addSubscriber replaces the list whole, keeping its bytes, permissions and link', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const real = join(dir, 'real.csv');
  const before = Buffer.from('email,name\nold@example.com,Ren\xe9\n', 'latin1');
  writeFileSync(real, before);
  chmodSync(real, 0o600);
  // A second name for the old file: writing in place would change it too.
  linkSync(real, join(dir, 'snapshot.csv'));
  const list = join(dir, 'list.csv');
  symlinkSync(real, list);

  assert.equal(addSubscriber(list, 'next@example.com', 'Next'), 'added');
  assert.deepEqual(readFileSync(join(dir, 'snapshot.csv')), before, 'the old list is never edited in place');
  assert.deepEqual(readFileSync(real), Buffer.concat([before, Buffer.from('next@example.com,Next\n')]));
  assert.equal(statSync(real).mode & 0o777, 0o600);
  assert.ok(lstatSync(list).isSymbolicLink());
  assert.deepEqual(readdirSync(dir).sort(), ['list.csv', 'real.csv', 'snapshot.csv'], 'no staging file left behind');
});

test('the signup list cannot be the suppression list, however the path is written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const data = join(dir, 'data');
  mkdirSync(data);
  symlinkSync(data, join(dir, 'alias'));
  const check = (signupPath, suppressionPath) => configProblems({}, { signupPath, suppressionPath });
  const list = join(data, 'people.csv');

  assert.match(check(list, list).join(), /MAILROOM_SIGNUP_LIST .*do-not-email list/);
  assert.equal(check(list, `${dir}/data/../data/people.csv`).length, 1);
  assert.equal(check(list, join(dir, 'alias', 'people.csv')).length, 1, 'through a linked folder, before the file exists');
  writeFileSync(list, 'email\n');
  symlinkSync(list, join(dir, 'linked.csv'));
  assert.equal(check(list, join(dir, 'linked.csv')).length, 1, 'through a linked file');
  assert.deepEqual(check(list, join(data, 'suppressed.csv')), []);
  assert.deepEqual(check('', list), [], 'signup off');
});

test('a link to a file that does not exist yet is refused at startup and when writing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const suppressionPath = join(dir, 'suppressed.csv');
  const list = join(dir, 'people.csv');
  symlinkSync(suppressionPath, list);
  assert.match(configProblems({}, { signupPath: list, suppressionPath }).join(), /MAILROOM_SIGNUP_LIST .*link to a file that does not exist/);
  assert.throws(() => addSubscriber(list, 'a@example.com', '', new Date(NOW), { suppressionPath }), /link to a file that does not exist/);
  assert.ok(lstatSync(list).isSymbolicLink(), 'the link is left alone');
  assert.equal(existsSync(suppressionPath), false);

  // The suppression list can be the link instead.
  const other = join(dir, 'other.csv');
  symlinkSync(other, join(dir, 'blocked.csv'));
  assert.equal(configProblems({}, { signupPath: other, suppressionPath: join(dir, 'blocked.csv') }).length, 1);

  // Startup passed, then the target appeared: the write checks again.
  writeFileSync(suppressionPath, 'email,reason,added\n');
  assert.throws(() => addSubscriber(list, 'a@example.com', '', new Date(NOW), { suppressionPath }), /do-not-email list/);
  assert.equal(readFileSync(suppressionPath, 'utf8'), 'email,reason,added\n');
});

/** Replaces one function of a built-in module for the length of a test. */
function stub(t, module, name, replacement) {
  t.mock.method(module, name, replacement);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test('a planted temporary file cannot redirect the write', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const list = join(dir, 'list.csv');
  const victim = join(dir, 'victim.txt');
  writeFileSync(list, 'email,name\n');
  writeFileSync(victim, 'precious', { mode: 0o600 });
  symlinkSync(victim, `${list}.${process.pid}.tmp`);
  assert.equal(addSubscriber(list, 'a@example.com'), 'added');
  assert.equal(readFileSync(victim, 'utf8'), 'precious');
  assert.equal(lstatSync(list).isSymbolicLink(), false);

  // Even a guessed name is refused, and the planted file is not ours to remove.
  stub(t, crypto, 'randomBytes', (size) => Buffer.alloc(size));
  const planted = `${list}.${'00'.repeat(8)}.tmp`;
  symlinkSync(victim, planted);
  const before = readFileSync(list, 'utf8');
  assert.throws(() => addSubscriber(list, 'b@example.com'), { code: 'EEXIST' });
  assert.equal(readFileSync(victim, 'utf8'), 'precious');
  assert.equal(readFileSync(list, 'utf8'), before);
  assert.ok(lstatSync(planted).isSymbolicLink());
});

test('a failed write leaves the old list and no temporary file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const list = join(dir, 'list.csv');
  writeFileSync(list, 'email\nold@example.com\n');
  stub(t, fs, 'renameSync', () => { throw new Error('disk trouble'); });
  assert.throws(() => addSubscriber(list, 'a@example.com'), /disk trouble/);
  assert.equal(readFileSync(list, 'utf8'), 'email\nold@example.com\n');
  assert.deepEqual(readdirSync(dir), ['list.csv']);
});

test('a CR-only list and separators inside quoted headers are read correctly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const cases = {
    'cr.csv': ['email,name\rold@example.com,Old\r', 'next@example.com,Next\r'],
    'cr-header-only.csv': ['email,name\r', 'next@example.com,Next\r'],
    'cr-unfinished.csv': ['email,name\rold@example.com,Old', '\rnext@example.com,Next\r'],
    'quoted-comma.csv': ['email;"Last, First"\nold@example.com;Old\n', 'next@example.com;\n'],
    'quoted-semicolon.csv': ['"a;b;c",email\nx,old@example.com\n', ',next@example.com\n'],
  };
  for (const [file, [before, row]] of Object.entries(cases)) {
    const path = join(dir, file);
    writeFileSync(path, before);
    if (before.includes('old@')) assert.equal(addSubscriber(path, 'old@example.com'), 'already', file);
    assert.equal(addSubscriber(path, 'next@example.com', 'Next'), 'added', file);
    assert.equal(readFileSync(path, 'utf8'), before + row, file);
    assert.equal(addSubscriber(path, 'next@example.com'), 'already', file);
    assert.equal(isSubscribed(path, 'next@example.com'), true, file);
  }

  const mixed = join(dir, 'mixed.csv');
  const text = 'email,name\rold@example.com,Old\nnew@example.com,New\n';
  writeFileSync(mixed, text);
  assert.throws(() => addSubscriber(mixed, 'old@example.com'), /mixes line endings/);
  assert.equal(readFileSync(mixed, 'utf8'), text);
});

test('the server refuses to start when signups would land on the suppression list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-'));
  const result = await expectStartupFailure({
    env: { MAILROOM_STATE_DIR: dir, SUPPRESSION_FILE: '', MAILROOM_SIGNUP_LIST: 'suppressed.csv', MAILROOM_PUBLIC_URL: PUBLIC },
  });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /MAILROOM_SIGNUP_LIST points at the do-not-email list/);
});

test('MAILROOM_SIGNUP_LIST must be a plain .csv name and needs a public URL', () => {
  const check = (env) => configProblems(env, {}).filter((p) => p.includes('MAILROOM_SIGNUP_LIST'));
  assert.deepEqual(check({}), []);
  assert.deepEqual(check({ MAILROOM_SIGNUP_LIST: 'subscribers.csv', MAILROOM_PUBLIC_URL: PUBLIC }), []);
  assert.equal(check({ MAILROOM_SIGNUP_LIST: 'subscribers.csv' }).length, 1);
  for (const bad of ['../x.csv', 'a/b.csv', 'list.txt', '.hidden.csv', 'C:\\x.csv']) {
    assert.equal(check({ MAILROOM_SIGNUP_LIST: bad, MAILROOM_PUBLIC_URL: PUBLIC }).length, 1, bad);
  }
});

/** Boots a server with signups on, a local SMTP sink, and its own state folder. */
async function signupServer(t, extraEnv = {}) {
  const sink = await startSmtpSink();
  t.after(() => sink.close());
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signup-srv-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  const server = await startServer({
    dir,
    env: {
      MAILROOM_STATE_DIR: dir,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(sink.port),
      EMAIL_FROM: 'Desk <desk@local.test>',
      MAILROOM_PUBLIC_URL: PUBLIC,
      MAILROOM_UNSUBSCRIBE_SECRET: SECRET,
      MAILROOM_SIGNUP_LIST: 'subscribers.csv',
      ...extraEnv,
    },
  });
  t.after(server.stop);
  const listPath = join(dir, 'data', 'subscribers.csv');
  const submit = (fields, headers = {}) => fetch(`${server.base}/subscribe`, {
    method: 'POST',
    headers: { host: HOST, origin: 'https://blog.example', 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields),
  }).then(async (res) => ({ status: res.status, body: await res.text(), headers: res.headers }));
  const confirmPage = (token) => get(server.base, `/subscribe/confirm?token=${encodeURIComponent(token)}`, { host: HOST });
  /** Sends a token to the confirm endpoint as it is, without opening the page. */
  const postToken = (token) => fetch(`${server.base}/subscribe/confirm`, {
    method: 'POST',
    headers: { host: HOST, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  }).then(async (res) => ({ status: res.status, body: await res.text() }));
  /** What a person does: open the link, then press Confirm on the page it shows. */
  const confirm = async (token) => postToken(formToken((await confirmPage(token)).data) || token);
  const mailTo = async (address, count = 1) => {
    for (let i = 0; i < 100 && sink.messages.filter((m) => m.to[0] === `<${address}>`).length < count; i++) await wait(50);
    return sink.messages.filter((m) => m.to[0] === `<${address}>`);
  };
  return { sink, server, dir, listPath, submit, confirmPage, postToken, confirm, mailTo };
}

/** The token in the form of a confirmation page, or ''. */
const formToken = (html) => /name="token" value="([^"]+)"/.exec(String(html))?.[1] || '';

/** The confirmation link inside a captured message (quoted-printable decoded). */
function linkIn(message) {
  const text = message.data.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  const found = text.match(/https:\/\/mail\.example\.com\/subscribe\/confirm\?token=[A-Za-z0-9_.%-]+/);
  assert.ok(found, 'confirmation link in the mail');
  return found[0];
}
const tokenOf = (link) => decodeURIComponent(new URL(link).searchParams.get('token'));

test('signup is off unless MAILROOM_SIGNUP_LIST is set', async (t) => {
  const server = await startServer({ env: { MAILROOM_PUBLIC_URL: PUBLIC } });
  t.after(server.stop);
  assert.equal((await get(server.base, '/subscribe')).status, 404);
  const res = await fetch(`${server.base}/subscribe`, {
    method: 'POST',
    headers: { host: HOST, origin: 'https://blog.example', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'a@example.com' }),
  });
  assert.equal(res.status, 403);
});

test('double opt-in: the form mails a link, and only confirming adds the address', async (t) => {
  const s = await signupServer(t);
  const page = await get(s.server.base, '/subscribe', { host: HOST });
  assert.equal(page.status, 200);
  assert.match(page.data, /<form method="POST" action="\/subscribe"/);

  const sent = await s.submit({ email: ' Reader@Example.com ', name: 'Rea Der' });
  assert.equal(sent.status, 200);
  assert.match(sent.body, /confirmation link/i);
  assert.equal(existsSync(s.listPath), false, 'nothing is added before confirming');

  const [mail] = await s.mailTo('reader@example.com');
  assert.ok(mail, 'confirmation mail arrived');
  const link = linkIn(mail);

  const preview = await s.confirmPage(tokenOf(link));
  assert.equal(preview.status, 200);
  assert.equal(existsSync(s.listPath), false, 'opening the link does not subscribe (mail scanners follow links)');

  const done = await s.confirm(tokenOf(link));
  assert.equal(done.status, 200);
  assert.match(done.body, /subscription is confirmed/i);
  const rows = readFileSync(s.listPath, 'utf8').trim().split('\n');
  assert.equal(rows[0], 'email,name,subscribed,consent_source,consent_notice');
  assert.match(rows[1], /^reader@example\.com,Rea Der,20\d\d-[^,]+Z,https:\/\/blog\.example \(unverified\),$/);

  const again = await s.confirm(tokenOf(link));
  assert.equal(again.status, 200);
  assert.equal(readFileSync(s.listPath, 'utf8').trim().split('\n').length, 2, 'confirming twice adds one row');

  const roster = await fetch(`${s.server.base}/api/roster`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ csv: 'data/subscribers.csv' }),
  }).then((r) => r.json());
  assert.deepEqual(roster.recipients.map((r) => r.email), ['reader@example.com']);
});

test('a burst of confirmations for one address adds one row', async (t) => {
  const s = await signupServer(t);
  const token = signConfirmToken('reader@example.com', SECRET);
  const shown = formToken((await s.confirmPage(token)).data);
  const codes = (await Promise.all(Array.from({ length: 8 }, () => s.postToken(shown)))).map((r) => r.status);
  assert.deepEqual(codes, Array(8).fill(200));
  assert.equal(readFileSync(s.listPath, 'utf8').match(/reader@example\.com/g).length, 1);
});

test('the signup notice is shown escaped on both pages and saved with the subscriber', async (t) => {
  const s = await signupServer(t, { MAILROOM_SIGNUP_NOTICE: ' Weekly <b>news</b>\n& offers ' });
  const shown = /<p>Weekly &lt;b&gt;news&lt;\/b&gt; &amp; offers<\/p>\s*(?:<form[^>]*><input[^>]*>)?<button type="submit">/;
  assert.match((await get(s.server.base, '/subscribe', { host: HOST })).data, shown);
  const token = signConfirmToken('reader@example.com', SECRET);
  assert.match((await s.confirmPage(token)).data, shown);

  assert.equal((await s.confirm(token)).status, 200);
  assert.match(readFileSync(s.listPath, 'utf8'), /,unknown,Weekly <b>news<\/b> & offers\n$/);
});

test('only the notice and list a person was shown are recorded', async (t) => {
  const [a, b, c] = await Promise.all([
    signupServer(t, { MAILROOM_SIGNUP_NOTICE: 'Notice A' }),
    signupServer(t, { MAILROOM_SIGNUP_NOTICE: 'Notice B' }), // the same install after a restart
    signupServer(t, { MAILROOM_SIGNUP_NOTICE: 'Notice A', MAILROOM_SIGNUP_LIST: 'other.csv' }),
  ]);
  const link = signConfirmToken('reader@example.com', SECRET);

  const unopened = await a.postToken(link);
  assert.match(unopened.body, /Notice A/);
  assert.doesNotMatch(unopened.body, /You are subscribed/);
  assert.equal(existsSync(a.listPath), false, 'nothing is recorded for a page that was never opened');

  const shownA = formToken((await a.confirmPage(link)).data);
  const stale = await b.postToken(shownA);
  assert.match(stale.body, /changed/i);
  assert.match(stale.body, /Notice B/);
  assert.equal(existsSync(b.listPath), false, 'notice A was shown, so B is not recorded');
  assert.match((await b.postToken(formToken(stale.body))).body, /You are subscribed/);
  assert.match(readFileSync(b.listPath, 'utf8'), /,Notice B\n$/);

  assert.match((await c.postToken(shownA)).body, /changed/i);
  assert.equal(existsSync(join(c.dir, 'data', 'other.csv')), false, 'another list needs a new confirmation');

  assert.match((await a.postToken(shownA)).body, /You are subscribed/);
  assert.match(readFileSync(a.listPath, 'utf8'), /,Notice A\n$/);
});

test('a link mailed under other signup details says that they changed', async (t) => {
  const [a, b] = await Promise.all([
    signupServer(t, { MAILROOM_SIGNUP_NOTICE: 'Notice A' }),
    signupServer(t, { MAILROOM_SIGNUP_NOTICE: 'Notice B' }),
  ]);
  await a.submit({ email: 'reader@example.com' });
  const link = tokenOf(linkIn((await a.mailTo('reader@example.com'))[0]));
  assert.doesNotMatch((await a.confirmPage(link)).data, /changed/i);
  const page = (await b.confirmPage(link)).data;
  assert.match(page, /changed/i);
  assert.match(page, /Notice B/);
});

test('the consent source is the site the request named, marked as unverified', async (t) => {
  const s = await signupServer(t);
  const from = { blog: 'https://blog.example', own: PUBLIC, sandboxed: 'null', junk: 'javascript:alert(1)' };
  for (const [who, origin] of Object.entries(from)) {
    await s.submit({ email: `${who}@example.com` }, { origin });
    await s.confirm(tokenOf(linkIn((await s.mailTo(`${who}@example.com`))[0])));
  }
  const sources = readFileSync(s.listPath, 'utf8').trim().split('\n').slice(1).map((row) => row.split(',')[3]);
  assert.deepEqual(sources, ['https://blog.example (unverified)', `${PUBLIC} (unverified)`, 'unknown', 'unknown']);
});

test('a link mailed by an earlier version still works after its page is shown', async (t) => {
  const s = await signupServer(t, { MAILROOM_SIGNUP_NOTICE: 'Notice' });
  const key = createHmac('sha256', SECRET).update('mailroom-signup-confirm-v1').digest();
  const payload = Buffer.from(JSON.stringify({ e: 'early@example.com', n: 'Early', x: Date.now() + 60_000 })).toString('base64url');
  const old = `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
  assert.match((await s.postToken(old)).body, /Notice/);
  assert.equal(existsSync(s.listPath), false);
  assert.match((await s.confirm(old)).body, /You are subscribed/);
  assert.match(readFileSync(s.listPath, 'utf8'), /\nearly@example\.com,Early,[^,]+,unknown,Notice\n$/);
});

test('the public pages let the browser name their own origin when they post back', async (t) => {
  const s = await signupServer(t);
  // Under no-referrer browsers send "Origin: null", which the server refuses.
  const page = await get(s.server.base, `/subscribe/confirm?token=${encodeURIComponent(signConfirmToken('reader@example.com', SECRET))}`, { host: HOST });
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  const unsubscribe = await get(s.server.base, `/unsubscribe?token=${encodeURIComponent(signUnsubscribeToken('reader@example.com', SECRET))}`, { host: HOST });
  assert.equal(unsubscribe.headers.get('referrer-policy'), 'same-origin');
});

test('a list made before consent columns existed keeps its columns', async (t) => {
  const s = await signupServer(t, { MAILROOM_SIGNUP_NOTICE: 'Weekly news' });
  const before = 'email,name,subscribed\nold@example.com,Old,2026-01-01T00:00:00.000Z\n';
  writeFileSync(s.listPath, before);
  assert.equal((await s.confirm(signConfirmToken('reader@example.com', SECRET))).status, 200);
  const after = readFileSync(s.listPath, 'utf8');
  assert.ok(after.startsWith(before));
  assert.match(after.slice(before.length), /^reader@example\.com,,20\d\d-[^,]+Z\n$/);
});

test('the response does not reveal whether an address is new, subscribed or suppressed', async (t) => {
  const s = await signupServer(t);
  writeFileSync(s.listPath, 'email,name\nmember@example.com,Member\n');
  writeFileSync(join(s.dir, 'suppressed.csv'), 'email,reason,added\ngone@example.com,unsubscribe,2026-01-01\n');

  const fresh = await s.submit({ email: 'fresh@example.com' });
  const member = await s.submit({ email: 'member@example.com' });
  const gone = await s.submit({ email: 'gone@example.com' });
  assert.equal(fresh.status, 200);
  assert.deepEqual([member.status, member.body], [fresh.status, fresh.body]);
  assert.deepEqual([gone.status, gone.body], [fresh.status, fresh.body]);

  assert.equal((await s.mailTo('fresh@example.com')).length, 1);
  await wait(300);
  assert.deepEqual(s.sink.messages.map((m) => m.to[0]), ['<fresh@example.com>']);
});

test('an address that opts out just before its confirmation goes out gets no mail', async (t) => {
  // Runs an opt-out in the gap between the reply and the mail.
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-late-'));
  const hook = join(dir, 'late.mjs');
  const done = join(dir, 'done');
  writeFileSync(hook, `import { appendFileSync, writeFileSync } from 'node:fs';
const later = globalThis.setImmediate;
globalThis.setImmediate = (run, ...args) => later(() => {
  appendFileSync(process.env.SUPPRESSION_FILE, 'late@example.com,unsubscribe,2026-01-01\\n');
  writeFileSync(${JSON.stringify(done)}, '');
  run(...args);
});
`);
  const s = await signupServer(t, { SUPPRESSION_FILE: join(dir, 'suppressed.csv'), NODE_OPTIONS: `--import=${pathToFileURL(hook)}` });
  await s.submit({ email: 'late@example.com' });
  await s.submit({ email: 'other@example.com' });
  assert.equal((await s.mailTo('other@example.com')).length, 1);
  await wait(300);
  assert.ok(existsSync(done));
  assert.deepEqual(s.sink.messages.map((m) => m.to[0]), ['<other@example.com>']);
  assert.doesNotMatch(s.server.output(), /late@example\.com/);
});

test('a signup server that does not start leaves no mail listener running', async (t) => {
  const listeners = () => process.getActiveResourcesInfo().filter((kind) => kind === 'TCPServerWrap').length;
  const before = listeners();
  await t.test('start', async (sub) => {
    await assert.rejects(signupServer(sub, { MAILROOM_SIGNUP_LIST: 'a/b.csv' }), /exited early/);
  });
  for (let i = 0; i < 20 && listeners() > before; i++) await wait(50); // a closed handle takes a turn to go
  assert.equal(listeners(), before);
});

test('a suppressed address is checked again at confirmation and is not added', async (t) => {
  const s = await signupServer(t);
  await s.submit({ email: 'late@example.com' });
  const [mail] = await s.mailTo('late@example.com');
  writeFileSync(join(s.dir, 'suppressed.csv'), 'email,reason,added\nlate@example.com,unsubscribe,2026-01-01\n');

  const done = await s.confirm(tokenOf(linkIn(mail)));
  assert.equal(done.status, 200);
  assert.match(done.body, /not added/i);
  assert.equal(existsSync(s.listPath), false);
});

test('bad, expired and borrowed tokens subscribe nobody', async (t) => {
  const s = await signupServer(t);
  const expired = signConfirmToken('old@example.com', SECRET, { now: Date.now() - 48 * 60 * 60 * 1000 });
  assert.equal((await s.confirm(expired)).status, 410);
  assert.equal((await s.confirm('garbage')).status, 400);
  assert.equal((await s.confirm(signUnsubscribeToken('old@example.com', SECRET))).status, 400);
  assert.equal((await s.confirmPage('garbage')).status, 400);
  assert.equal(existsSync(s.listPath), false);

  // A web page on another site cannot confirm for a visitor, even with a good token.
  const good = signConfirmToken('real@example.com', SECRET);
  const forged = await fetch(`${s.server.base}/subscribe/confirm`, {
    method: 'POST',
    headers: { host: HOST, origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: good }),
  });
  assert.equal(forged.status, 403);
  assert.equal(existsSync(s.listPath), false);
});

test('invalid addresses are refused and the hidden field catches bots without mailing anyone', async (t) => {
  const s = await signupServer(t);
  for (const email of ['nope', 'x@example.com, y@example.com', `${'a'.repeat(300)}@example.com`]) {
    assert.equal((await s.submit({ email })).status, 400, email);
  }
  const bot = await s.submit({ email: 'bot@example.com', website: 'http://spam.example' });
  const human = await s.submit({ email: 'human@example.com' });
  assert.deepEqual([bot.status, bot.body], [human.status, human.body]);
  await s.mailTo('human@example.com');
  await wait(300);
  assert.deepEqual(s.sink.messages.map((m) => m.to[0]), ['<human@example.com>']);
});

test('sign-ups are rate limited per client and per address', async (t) => {
  const s = await signupServer(t);
  for (let i = 0; i < 3; i++) await s.submit({ email: 'victim@example.com' });
  await s.mailTo('victim@example.com', 2);
  await wait(300);
  assert.equal(s.sink.messages.length, 2, 'one address gets at most two mails an hour');

  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await s.submit({ email: `p${i}@example.com` })).status);
  assert.deepEqual(codes.slice(0, 2), [200, 200]);
  assert.ok(codes.includes(429), JSON.stringify(codes));
  assert.equal(codes.at(-1), 429);
});

test('plus-addresses and Gmail dots do not multiply the mails one inbox receives', async (t) => {
  const s = await signupServer(t);
  for (const email of ['victim+a@example.com', 'victim+b@example.com', 'victim+c@example.com']) await s.submit({ email });
  await wait(600);
  assert.equal(s.sink.messages.length, 2);
});

test('guessing confirmation tokens is rate limited', async (t) => {
  const s = await signupServer(t);
  const codes = [];
  for (let i = 0; i < 22; i++) codes.push((await s.confirm(`junk${i}`)).status);
  assert.equal(codes[0], 400);
  assert.equal(codes.at(-1), 429);
});

test('a forwarded client address is used for the limit only when the proxy is trusted', async (t) => {
  const send = async (s) => {
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await s.submit({ email: `q${i}@example.com` }, { 'x-forwarded-for': `198.51.100.${i}` })).status);
    return codes;
  };
  assert.deepEqual(await send(await signupServer(t, { MAILROOM_TRUST_PROXY: '1' })), [200, 200, 200, 200, 200, 200, 200]);
  assert.equal((await send(await signupServer(t))).at(-1), 429, 'a spoofed header must not dodge the limit');
});
