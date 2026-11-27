import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, readFileSync, existsSync, rmSync, mkdtempSync, writeFileSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { CSV, startServer, post, get, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const TEMPLATE = 'templates/bcci-connect.html';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('a fresh install reports itself unconfigured', async (t) => {
  const server = await startServer();
  t.after(server.stop);

  const state = await get(server.base, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.data.app.name, 'Mailroom');
  assert.equal(state.data.setup.configured, false);
  assert.equal(state.data.setup.authRequired, false);
  assert.ok(Array.isArray(state.data.csvs));

  assert.equal((await get(server.base, '/')).status, 200);
  assert.equal((await get(server.base, '/favicon.svg')).status, 200);
});

test('the API refuses path traversal and malformed input', async (t) => {
  const server = await startServer();
  t.after(server.stop);

  const traversal = await post(server.base, '/api/preview', {
    csv: '../../etc/passwd', html: TEMPLATE, subject: 'x',
  });
  assert.equal(traversal.status, 400);

  const missing = await post(server.base, '/api/preview', {
    csv: 'data/nope.csv', html: TEMPLATE, subject: 'x',
  });
  assert.equal(missing.status, 400);

  const longSubject = await post(server.base, '/api/preview', {
    csv: CSV, html: TEMPLATE, subject: 'x'.repeat(301),
  });
  assert.equal(longSubject.status, 400);
});

test('a symlink inside data/ cannot read a file outside it', async (t) => {
  const server = await startServer();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-link-'));
  const secret = join(dir, 'secret.csv');
  writeFileSync(secret, 'email\noutside@example.com\n');
  const name = `symlink-test-${process.pid}.csv`;
  symlinkSync(secret, join(ROOT, 'data', name));
  t.after(async () => {
    rmSync(join(ROOT, 'data', name), { force: true });
    rmSync(dir, { recursive: true, force: true });
    await server.stop();
  });

  const response = await post(server.base, '/api/preview', {
    csv: `data/${name}`, html: TEMPLATE, subject: 'x',
  });
  assert.equal(response.status, 400);
  assert.match(response.data.error, /Not allowed/);
});

test('setup saves SMTP settings, then preview, roster and send work', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer();
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  // A bad host must not be saved.
  const failed = await post(base, '/api/settings', {
    host: '127.0.0.1', port: 1, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.data.ok, false);
  assert.equal(existsSync(join(server.workDir, 'config.env')), false);

  // The real sink is accepted.
  const saved = await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'app-password',
    from: 'Desk <desk@local.test>',
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.ok, true);
  assert.equal(saved.data.verified, true);

  const configPath = join(server.workDir, 'config.env');
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  const savedText = readFileSync(configPath, 'utf8');
  assert.match(savedText, new RegExp(`SMTP_PORT=${sink.port}`));
  assert.match(savedText, /EMAIL_FROM="Desk <desk@local.test>"/);

  const state = await get(base, '/api/state');
  assert.equal(state.data.setup.configured, true);
  assert.equal(state.data.smtp.passwordSet, true);

  const preview = await post(base, '/api/preview', { csv: CSV, html: TEMPLATE, subject: 'Hi {{name}}' });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.total, 4);
  assert.equal(preview.data.inline, 3);
  assert.match(preview.data.html, /data:image\//);

  const roster = await post(base, '/api/roster', { csv: CSV });
  assert.equal(roster.status, 200);
  assert.equal(roster.data.recipients.length, 4);
  assert.ok(roster.data.recipients.every((r) => typeof r.sent === 'boolean'));

  const unconfirmed = await post(base, '/api/send', { csv: CSV, html: TEMPLATE, subject: 'x' });
  assert.equal(unconfirmed.status, 400);

  const started = await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'Hi {{name}}', campaign: 'api-test', delay: 0, confirm: true,
  });
  assert.equal(started.status, 202);
  assert.ok(started.data.jobId);

  // A second run while the first is in flight is refused.
  const concurrent = await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'again', delay: 0, confirm: true,
  });
  assert.equal(concurrent.status, 409);

  await wait(1500);
  const log = readFileSync(join(server.workDir, 'sent.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(log.length, 4);
  assert.ok(log.every((line) => JSON.parse(line).campaign === 'api-test'));
  assert.equal(sink.messages.length, 4);
  assert.match(sink.messages[0].data, /Subject: Hi /);
  assert.match(sink.messages[0].data, /multipart\/related/);

  const idle = await get(base, '/api/jobs/active');
  assert.equal(idle.data.jobId, null);
});

test('pasted recipients can be saved as a CSV and mailed', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer();
  const written = [];
  t.after(async () => {
    for (const path of written) rmSync(join(ROOT, path), { force: true });
    await server.stop();
    await sink.close();
  });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });

  const saved = await post(base, '/api/recipients', {
    text: 'one@example.com, One\nTwo <two@example.com>\nbad',
    name: 'pasted-test',
  });
  assert.equal(saved.status, 201);
  assert.equal(saved.data.recipients, 2);
  written.push(saved.data.path);

  const parsed = await post(base, '/api/preview', {
    csv: saved.data.path, html: TEMPLATE, subject: 'Hello {{name}}',
  });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.data.total, 2);

  const empty = await post(base, '/api/recipients', { text: '  ' });
  assert.equal(empty.status, 400);
});

test('an unexpected Host header is rejected', async (t) => {
  const server = await startServer();
  t.after(server.stop);

  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.port, path: '/api/state', method: 'GET',
      headers: { Host: 'evil.example.com' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });

  assert.equal(status, 403);
  assert.equal((await get(server.base, '/api/state')).status, 200);
});

test('a cross-origin page cannot drive a send', async (t) => {
  const server = await startServer();
  t.after(server.stop);

  // A page on another site posting JSON here would spend the stored SMTP
  // credentials, so any foreign Origin is refused before routing.
  const payload = { csv: CSV, html: TEMPLATE, subject: 'x', campaign: 'csrf', confirm: true, delay: 0 };
  assert.equal((await post(server.base, '/api/send', payload, { origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await post(server.base, '/api/send', payload, { origin: 'null' })).status, 403);

  // The app's own page must keep working: browsers attach its Origin too.
  const preview = await post(server.base, '/api/preview', { csv: CSV, html: TEMPLATE, subject: 'x' }, { origin: server.base });
  assert.equal(preview.status, 200);
});

test('a subject line reaches the recipient unescaped', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer();
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });

  const subject = 'Save 20% & more for {{name}}';
  const preview = await post(base, '/api/preview', { csv: CSV, html: TEMPLATE, subject });
  assert.equal(preview.data.subject, 'Save 20% & more for Director');

  const started = await post(base, '/api/send', { csv: CSV, html: TEMPLATE, subject, campaign: 'subject-test', delay: 0, confirm: true });
  assert.equal(started.status, 202);
  await wait(1500);

  assert.equal(sink.messages.length, 4);
  // Headers only: the HTML body is supposed to contain entities.
  const headers = sink.messages[0].data.split('\r\n\r\n')[0];
  assert.match(headers, /Subject: Save 20% & more for Director/);
  assert.doesNotMatch(headers, /&amp;|&#39;/);
});

test('MAILROOM_PASSWORD gates the whole app', async (t) => {
  const server = await startServer({ env: { MAILROOM_PASSWORD: 'secret-pass' } });
  t.after(server.stop);
  const base = server.base;

  assert.equal((await get(base, '/api/state')).status, 401);
  // The container health check has to keep working behind the password gate,
  // so liveness stays open and returns nothing useful.
  const health = await get(base, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(Object.keys(health.data).sort(), ['ok', 'version']);
  const page = await get(base, '/');
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login.html');
  assert.equal((await get(base, '/login.html')).status, 200);

  assert.equal((await post(base, '/api/login', { password: 'nope' })).status, 401);

  const login = await post(base, '/api/login', { password: 'secret-pass' });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /mr_session=/);
  assert.match(cookie, /HttpOnly/);

  const session = cookie.split(';')[0];
  const state = await get(base, '/api/state', { cookie: session });
  assert.equal(state.status, 200);
  assert.equal(state.data.setup.authRequired, true);

  await post(base, '/api/logout', {}, { cookie: session });
  assert.equal((await get(base, '/api/state', { cookie: session })).status, 401);
});

test('limit applies after alreadySent so daily batches resume sequentially', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer();
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });

  // Day 1: send first 2
  const day1 = await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'Batch {{name}}', campaign: 'batched', limit: 2, delay: 0, confirm: true,
  });
  assert.equal(day1.status, 202);
  assert.equal(day1.data.total, 2);
  await wait(800);
  assert.equal(sink.messages.length, 2);

  // Day 2: preview and send with limit: 2 should select the NEXT 2 unsent addresses
  const preview2 = await post(base, '/api/preview', {
    csv: CSV, html: TEMPLATE, subject: 'Batch {{name}}', campaign: 'batched', limit: 2,
  });
  assert.equal(preview2.status, 200);
  assert.equal(preview2.data.willSend, 2);
  assert.equal(preview2.data.skipped, 2);
  assert.equal(preview2.data.truncated, 0);
  assert.equal(preview2.data.to, 'two@example.com');

  const day2 = await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'Batch {{name}}', campaign: 'batched', limit: 2, delay: 0, confirm: true,
  });
  assert.equal(day2.status, 202);
  await wait(800);
  assert.equal(sink.messages.length, 4);
});

test('suppressions block sends and campaign export generates sent/failed/unsent CSVs', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer();
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });

  const sup = await post(base, '/api/suppressions', {
    text: 'two@example.com', reason: 'unsubscribed',
  });
  assert.equal(sup.status, 200);
  assert.equal(sup.data.added, 1);

  const preview = await post(base, '/api/preview', {
    csv: CSV, html: TEMPLATE, subject: 'Hi {{name}}', campaign: 'sup-test',
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.willSend, 3);
  assert.equal(preview.data.suppressedCount, 1);
  assert.ok(Array.isArray(preview.data.variables));
  assert.ok(preview.data.preflight);

  await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'Hi {{name}}', campaign: 'sup-test', delay: 0, confirm: true,
  });
  await wait(800);
  assert.equal(sink.messages.length, 3);

  const campaigns = await get(base, '/api/campaigns');
  assert.equal(campaigns.status, 200);
  assert.equal(campaigns.data.campaigns[0].id, 'sup-test');
  assert.equal(campaigns.data.campaigns[0].sent, 3);

  const sentCsv = await get(base, `/api/campaigns/sup-test/export?kind=sent&csv=${encodeURIComponent(CSV)}`);
  assert.equal(sentCsv.status, 200);
  assert.match(sentCsv.data, /director@example\.com/);
  assert.doesNotMatch(sentCsv.data, /two@example\.com/);

  const unsentCsv = await get(base, `/api/campaigns/sup-test/export?kind=unsent&csv=${encodeURIComponent(CSV)}`);
  assert.equal(unsentCsv.status, 200);
  assert.doesNotMatch(unsentCsv.data, /two@example\.com/);

  const removed = await post(base, '/api/suppressions/remove', { email: 'two@example.com' });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.removed, true);

  const afterRemove = await post(base, '/api/preview', {
    csv: CSV, html: TEMPLATE, subject: 'Hi {{name}}', campaign: 'sup-test',
  });
  assert.equal(afterRemove.data.willSend, 1);
  assert.equal(afterRemove.data.suppressedCount, 0);

  const unsentAfterRemove = await get(base, `/api/campaigns/sup-test/export?kind=unsent&csv=${encodeURIComponent(CSV)}`);
  assert.equal(unsentAfterRemove.status, 200);
  assert.match(unsentAfterRemove.data, /two@example\.com/);
});

test('non-loopback server allows matching Host/Origin, survives malformed cookies, rate-limits logins, and persists local relay + secure/replyTo', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({
    env: { GUI_HOST: '0.0.0.0', MAILROOM_ALLOW_INSECURE: '1', MAILROOM_PASSWORD: 'secret-pass' },
  });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  // Malformed cookie must not crash with 500
  const badCookie = await get(base, '/api/state', { cookie: 'mr_session=%E0%A4%A' });
  assert.equal(badCookie.status, 401);

  // Same-host Origin matching a LAN/domain Host header should succeed on non-loopback server
  const lanOrigin = `http://192.168.1.50:${server.port}`;
  const lanLogin = await new Promise((resolveDone, rejectDone) => {
    const body = JSON.stringify({ password: 'secret-pass' });
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: '/api/login',
      method: 'POST',
      headers: {
        Host: `192.168.1.50:${server.port}`,
        Origin: lanOrigin,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      res.resume();
      resolveDone({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0] || '' });
    });
    req.on('error', rejectDone);
    req.write(body);
    req.end();
  });
  assert.equal(lanLogin.status, 200);
  const session = lanLogin.cookie.split(';')[0];

  // Mismatched foreign Origin must still be rejected
  const crossOrigin = await post(base, '/api/preview', { csv: CSV, html: TEMPLATE, subject: 'x' }, {
    host: `192.168.1.50:${server.port}`,
    origin: 'https://evil.example.com',
    cookie: session,
  });
  assert.equal(crossOrigin.status, 403);

  // Local relay without credentials + replyTo + secure=false should save cleanly
  const saved = await post(base, '/api/settings', {
    host: '127.0.0.1',
    port: sink.port,
    secure: false,
    user: '',
    pass: '',
    from: 'Local <local@example.test>',
    replyTo: 'reply@example.test',
  }, { cookie: session });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.ok, true);
  assert.equal(saved.data.smtp.replyTo, 'reply@example.test');
  assert.equal(saved.data.smtp.secure, false);

  // Rate limit triggers 429 after 8 bad attempts
  for (let i = 0; i < 8; i++) {
    const r = await post(base, '/api/login', { password: 'wrong' });
    assert.equal(r.status, 401);
  }
  const throttled = await post(base, '/api/login', { password: 'wrong' });
  assert.equal(throttled.status, 429);
});

test('SSE stream emits event ids and cancel stops a running job', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer();
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });

  const started = await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'Hi', campaign: 'sse-cancel', delay: 5000, confirm: true,
  });
  assert.equal(started.status, 202);
  const jobId = started.data.jobId;

  await wait(250);
  const cancelled = await post(base, `/api/jobs/${jobId}/cancel`, {});
  assert.equal(cancelled.status, 200);

  const eventsRes = await fetch(`${base}/api/jobs/${jobId}/events`);
  assert.equal(eventsRes.status, 200);
  const streamText = await eventsRes.text();
  assert.match(streamText, /^id: \d+/m);
  assert.match(streamText, /"type":"done"/);
  assert.ok(sink.messages.length < 4, 'cancel should stop before sending all 4');
});

test('template studio creates, reads, uploads assets, duplicates, deletes, and guards paths', async (t) => {
  const server = await startServer();
  const slug = `studio-test-${process.pid}`;
  const cloneSlug = `${slug}-copy`;
  t.after(async () => {
    rmSync(join(ROOT, 'templates', `${slug}.html`), { force: true });
    rmSync(join(ROOT, 'templates', `${slug}-assets`), { recursive: true, force: true });
    rmSync(join(ROOT, 'templates', `${cloneSlug}.html`), { force: true });
    rmSync(join(ROOT, 'templates', `${cloneSlug}-assets`), { recursive: true, force: true });
    await server.stop();
  });
  const base = server.base;

  const traversal = await post(base, '/api/templates/save', { path: '../evil.html', html: '<p>bad</p>' });
  assert.equal(traversal.status, 400);

  const created = await post(base, '/api/templates/save', {
    name: slug,
    html: '<html><body><img src="cid:badge"><p>Hello {{name}}</p></body></html>',
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.path, `templates/${slug}.html`);

  const pngBase64 = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  const asset = await post(base, '/api/templates/assets', {
    template: created.data.path,
    filename: 'badge.png',
    dataBase64: pngBase64,
  });
  assert.equal(asset.status, 201);
  assert.equal(asset.data.cid, 'badge');

  const read = await get(base, `/api/templates/read?path=${encodeURIComponent(created.data.path)}`);
  assert.equal(read.status, 200);
  assert.match(read.data.html, /cid:badge/);
  assert.equal(read.data.assets.length, 1);

  const cloned = await post(base, '/api/templates/duplicate', {
    path: created.data.path,
    name: cloneSlug,
  });
  assert.equal(cloned.status, 201);
  assert.equal(cloned.data.path, `templates/${cloneSlug}.html`);
  assert.equal(existsSync(join(ROOT, 'templates', `${cloneSlug}-assets`, 'badge.png')), true);

  const delClone = await post(base, '/api/templates/delete', { path: cloned.data.path });
  assert.equal(delClone.status, 200);
  assert.equal(existsSync(join(ROOT, 'templates', `${cloneSlug}.html`)), false);
});

test('CSV upload and delete manage saved lists safely inside data/', async (t) => {
  const server = await startServer();
  const filename = `uploaded-${process.pid}.csv`;
  t.after(async () => {
    rmSync(join(ROOT, 'data', filename), { force: true });
    await server.stop();
  });
  const base = server.base;

  const uploaded = await post(base, '/api/csv/upload', {
    name: filename,
    content: 'Email,Name,Company\nu1@example.com,User One,Acme\nbad-email,X,Y\n',
  });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.data.recipients, 1);
  assert.equal(uploaded.data.invalid, 1);

  const badDelete = await post(base, '/api/csv/delete', { path: 'templates/bcci-connect.html' });
  assert.equal(badDelete.status, 400);

  const deleted = await post(base, '/api/csv/delete', { path: uploaded.data.path });
  assert.equal(deleted.status, 200);
  assert.equal(existsSync(join(ROOT, uploaded.data.path)), false);
});

test('signed public unsubscribe URL is scanner-safe on GET and suppresses recipient on POST even behind auth', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({
    env: {
      MAILROOM_PASSWORD: 'secret-pass',
      MAILROOM_PUBLIC_URL: 'https://mail.example.test',
    },
  });
  const tplPath = `templates/unsub-test-${process.pid}.html`;
  writeFileSync(join(ROOT, tplPath), '<p>Hello <a href="{{unsubscribe_url}}">Unsubscribe</a></p>');
  t.after(async () => {
    rmSync(join(ROOT, tplPath), { force: true });
    await server.stop();
    await sink.close();
  });
  const base = server.base;

  const login = await post(base, '/api/login', { password: 'secret-pass' });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  }, { cookie });

  await post(base, '/api/send', {
    csv: CSV, html: tplPath, subject: 'Unsub test', campaign: 'unsub-live', delay: 0, confirm: true,
  }, { cookie });
  await wait(800);
  assert.equal(sink.messages.length, 4);

  const rawMsg = sink.messages[0].data.replace(/=\r\n/g, '');
  const match = rawMsg.match(/https:\/\/mail\.example\.test\/unsubscribe\?token=([A-Za-z0-9._~-]+)/);
  assert.ok(match, 'expected signed unsubscribe URL in email');
  assert.match(rawMsg, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/i);

  const token = match[1];
  // GET must NOT suppress (email scanners prefetch GET links)
  const getRes = await get(base, `/unsubscribe?token=${encodeURIComponent(token)}`);
  assert.equal(getRes.status, 200);
  assert.match(getRes.data, /Confirm unsubscribe/i);

  let sup = await get(base, '/api/suppressions', { cookie });
  assert.equal(sup.data.total, 0);

  // Tampered token must be refused
  const tamperedRes = await post(base, `/unsubscribe?token=${encodeURIComponent(`${token}x`)}`, {});
  assert.equal(tamperedRes.status, 400);

  // Authentic POST executes one-click unsubscribe even without login cookie
  const postRes = await post(base, `/unsubscribe?token=${encodeURIComponent(token)}`, {});
  assert.equal(postRes.status, 200);
  assert.match(postRes.data, /unsubscribed/i);

  sup = await get(base, '/api/suppressions', { cookie });
  assert.equal(sup.data.total, 1);
  assert.equal(sup.data.entries[0].reason, 'unsubscribed');
});

test('loopback server behind proxy allows MAILROOM_PUBLIC_URL host, validates Reply-To, refuses symlink asset upload, and blocks empty unsubscribe_url send', async (t) => {
  const sink = await startSmtpSink();
  const outsideDir = mkdtempSync(join(tmpdir(), 'mailroom-sym-assets-'));
  const slug = `sym-asset-${process.pid}`;
  const tplRel = `templates/${slug}.html`;
  const tplFull = join(ROOT, tplRel);
  const assetsSymlink = join(ROOT, 'templates', `${slug}-assets`);
  writeFileSync(tplFull, '<p>Hello <a href="{{unsubscribe_url}}">Unsub</a></p>');
  symlinkSync(outsideDir, assetsSymlink);

  const server = await startServer({
    env: {
      MAILROOM_PUBLIC_URL: 'https://mail.proxy.test',
    },
  });
  t.after(async () => {
    rmSync(assetsSymlink, { force: true });
    rmSync(tplFull, { force: true });
    rmSync(outsideDir, { recursive: true, force: true });
    await server.stop();
    await sink.close();
  });

  // 1. Proxy forwarding Host: mail.proxy.test to 127.0.0.1 must be allowed for /unsubscribe
  const tokenRes = await new Promise((resolveDone, rejectDone) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: '/api/health',
      method: 'GET',
      headers: { Host: 'mail.proxy.test' },
    }, (res) => { res.resume(); resolveDone(res.statusCode); });
    req.on('error', rejectDone);
    req.end();
  });
  assert.equal(tokenRes, 200);

  // 2. Invalid Reply-To in settings must be rejected with 400
  const badReply = await post(server.base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, secure: false, from: 'Local <a@local.test>', replyTo: 'not-an-email',
  });
  assert.equal(badReply.status, 400);

  // 3. Uploading an asset into a symlinked -assets directory must be refused
  const pngBase64 = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  const symUpload = await post(server.base, '/api/templates/assets', {
    template: tplRel,
    filename: 'escape.png',
    dataBase64: pngBase64,
  });
  assert.equal(symUpload.status, 400);
  assert.equal(existsSync(join(outsideDir, 'escape.png')), false);

  // 4. Separate server with NO MAILROOM_PUBLIC_URL and NO MAILROOM_UNSUBSCRIBE_MAILTO must refuse sending {{unsubscribe_url}}
  const noUnsubServer = await startServer();
  t.after(noUnsubServer.stop);
  await post(noUnsubServer.base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, secure: false, from: 'Local <a@local.test>',
  });
  const refused = await post(noUnsubServer.base, '/api/send', {
    csv: CSV, html: tplRel, subject: 'Hi', campaign: 'empty-unsub', delay: 0, confirm: true,
  });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /unsubscribe_url/i);
});

test('server blocks SMTP/config CRLF injection, malformed Host 500s, and dotfile/dot-segment filenames', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer();
  const { createConnection } = await import('node:net');
  const createdPaths = [];
  t.after(async () => {
    for (const p of createdPaths) rmSync(p, { recursive: true, force: true });
    await server.stop();
    await sink.close();
  });

  // 1. Settings must reject CR/LF/NUL characters in SMTP fields (no .env or header injection).
  for (const field of ['from', 'host', 'user', 'replyTo']) {
    const payload = {
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'desk@local.test',
      pass: 'x',
      from: 'Desk <desk@local.test>',
      [field]: 'value@local.test\nMAILROOM_PASSWORD=pwned',
    };
    const res = await post(server.base, '/api/settings', payload);
    assert.equal(res.status, 400, `expected 400 for newline in ${field}, got ${res.status}`);
  }

  // 2. Raw malformed Host header or scheme-relative target must fail cleanly with 400 (not 500 or 200).
  const sendRaw = (rawReq) => new Promise((resolveDone, rejectDone) => {
    const sock = createConnection(server.port, '127.0.0.1', () => sock.end(rawReq));
    let buf = '';
    sock.on('data', (chunk) => { buf += chunk.toString('utf8'); });
    sock.on('end', () => resolveDone(buf));
    sock.on('error', rejectDone);
  });

  const badHostRes = await sendRaw('GET /api/state HTTP/1.1\r\nHost: bad host:999\r\nConnection: close\r\n\r\n');
  assert.match(badHostRes, /^HTTP\/1\.1 400 /);

  const schemeRelRes = await sendRaw(`GET //evil.com/api/state HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`);
  assert.match(schemeRelRes, /^HTTP\/1\.1 400 /);

  // 3. Template, asset, and CSV upload endpoints must reject or neutralize dot-only/dotfile names.
  for (const badName of ['.', '..', '.hidden']) {
    const tplRes = await post(server.base, '/api/templates/save', {
      name: badName,
      html: '<p>test</p>',
    });
    if (tplRes.status < 300 && tplRes.data?.path) {
      createdPaths.push(join(ROOT, tplRes.data.path));
    }
    assert.equal(tplRes.status, 400, `template name ${badName} should be refused`);
  }

  const validTplName = `sec-dot-${process.pid}`;
  const savedTpl = await post(server.base, '/api/templates/save', {
    name: validTplName,
    html: '<p>safe</p>',
  });
  assert.equal(savedTpl.status, 201);
  createdPaths.push(join(ROOT, savedTpl.data.path));
  createdPaths.push(join(ROOT, `templates/${validTplName}-assets`));

  const pngBase64 = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  for (const badImg of ['.png', '..png', '.secret.png']) {
    const imgRes = await post(server.base, '/api/templates/assets', {
      template: savedTpl.data.path,
      filename: badImg,
      dataBase64: pngBase64,
    });
    assert.equal(imgRes.status, 400, `image filename ${badImg} should be refused`);
  }

  const csvRes = await post(server.base, '/api/csv/upload', {
    name: '..',
    content: 'email,name\nalice@example.com,Alice\n',
  });
  assert.equal(csvRes.status, 201);
  createdPaths.push(join(ROOT, csvRes.data.path));
  assert.equal(csvRes.data.name.startsWith('.'), false, `CSV name must not be a dotfile: ${csvRes.data.name}`);

  // 4. Non-object JSON bodies and out-of-range SMTP ports return 400 (not 500).
  const nullBodyRes = await fetch(`${server.base}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'null',
  });
  assert.equal(nullBodyRes.status, 400);

  const badPortRes = await post(server.base, '/api/settings', {
    host: '127.0.0.1',
    port: 70000,
    secure: false,
  });
  assert.equal(badPortRes.status, 400);
});

test('server auto-suppresses 550 hard bounces, retries 451 soft errors, tracks bounce counts, and does not suppress 535 auth failures', async (t) => {
  const rcptCounts = new Map();
  let mode = 'normal';
  const sink = await startSmtpSink({
    onRcpt: (addr) => {
      const key = addr.toLowerCase();
      const attempt = (rcptCounts.get(key) || 0) + 1;
      rcptCounts.set(key, attempt);
      if (mode === 'auth-fail') return '535 5.7.8 Authentication credentials invalid';
      if (key === 'director@example.com') return '550 5.1.1 User unknown';
      if (key === 'one@example.com' && attempt === 1) return '451 4.3.2 Please try again later';
      return null;
    },
  });
  const server = await startServer();
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x', from: 'Desk <desk@local.test>',
  });

  const started = await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'Bounce test {{name}}', campaign: 'bounce-e2e', delay: 0, confirm: true,
  });
  assert.equal(started.status, 202);

  // Wait for job completion via SSE stream
  const eventsRes = await fetch(`${base}/api/jobs/${started.data.jobId}/events`);
  const streamText = await eventsRes.text();
  assert.match(streamText, /"type":"done"/);
  assert.match(streamText, /"bounce":"hard"/);

  // 550 hard bounce was NOT retried (1 RCPT attempt); 451 soft failure was retried and delivered; 3 total messages sent
  assert.equal(rcptCounts.get('director@example.com'), 1);
  assert.equal(rcptCounts.get('one@example.com'), 2);
  assert.equal(sink.messages.length, 3);

  // Suppressions list shows hard-bounce reason and note; removing still works
  const supRes = await get(base, '/api/suppressions');
  assert.equal(supRes.status, 200);
  assert.equal(supRes.data.entries.length, 1);
  assert.equal(supRes.data.entries[0].email, 'director@example.com');
  assert.equal(supRes.data.entries[0].reason, 'hard-bounce');
  assert.match(supRes.data.entries[0].note, /550/);

  // Campaign reports include hard-bounce count
  const reports = await get(base, '/api/campaigns');
  assert.equal(reports.status, 200);
  const rep = reports.data.campaigns.find((c) => c.id === 'bounce-e2e');
  assert.equal(rep.sent, 3);
  assert.equal(rep.failed, 1);
  assert.equal(rep.bounced, 1);

  // Rerun skips already-sent and auto-suppressed addresses (0 to send, 1 suppressed)
  const preview = await post(base, '/api/preview', {
    csv: CSV, html: TEMPLATE, subject: 'Bounce test {{name}}', campaign: 'bounce-e2e',
  });
  assert.equal(preview.data.willSend, 0);
  assert.equal(preview.data.suppressedCount, 1);

  // Removing a hard-bounce suppression restores eligibility
  const removed = await post(base, '/api/suppressions/remove', { email: 'director@example.com' });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.removed, true);

  // 535 auth failure must stop fatally and suppress NOTHING
  mode = 'auth-fail';
  const authRun = await post(base, '/api/send', {
    csv: CSV, html: TEMPLATE, subject: 'Auth fail', campaign: 'auth-fail-run', delay: 0, confirm: true,
  });
  assert.equal(authRun.status, 202);
  const authEvents = await (await fetch(`${base}/api/jobs/${authRun.data.jobId}/events`)).text();
  assert.match(authEvents, /"type":"fatal"/);

  const supAfterAuth = await get(base, '/api/suppressions');
  assert.equal(supAfterAuth.data.entries.length, 0);
});
