import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { startServer, post, get, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

import { CSV } from './helpers/server.mjs';
const TEMPLATE = 'templates/example-newsletter.html';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAST = { SCHEDULER_INTERVAL_MS: '100' };

const scheduleBody = (overrides = {}) => ({
  csv: CSV,
  html: TEMPLATE,
  subject: 'Scheduled {{name}}',
  campaign: 'scheduled-test',
  delay: 0,
  ...overrides,
});

async function waitForStatus(base, id, statuses, timeout = 12000) {
  const wanted = new Set([].concat(statuses));
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const res = await get(base, '/api/schedule');
    last = res.data.entries.find((entry) => entry.id === id);
    if (last && wanted.has(last.status)) return last;
    await wait(150);
  }
  throw new Error(`entry stayed ${last?.status || 'missing'}`);
}

test('a scheduled campaign fires when its time arrives', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const at = new Date(Date.now() + 1200).toISOString();
  const created = await post(base, '/api/schedule', scheduleBody({ at }));
  assert.equal(created.status, 201);
  assert.equal(created.data.entry.status, 'pending');
  assert.equal(created.data.total, 4);

  const done = await waitForStatus(base, created.data.entry.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.deepEqual(done.result, { sent: 4, failed: 0, skipped: 0 });
  assert.equal(sink.messages.length, 4);

  const log = readFileSync(join(server.workDir, 'sent.jsonl'), 'utf8').trim().split('\n');
  assert.equal(log.length, 4);
  assert.ok(log.every((line) => JSON.parse(line).campaign === 'scheduled-test'));
});

test('zero startup grace still sends campaigns that become due while running', async (t) => {
  const sink = await startSmtpSink();
  t.after(() => sink.close());
  const server = await startServer({
    env: {
      ...FAST, SCHEDULE_GRACE_MS: '0', SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(sink.port), EMAIL_FROM: 'Desk <desk@local.test>',
    },
  });
  t.after(() => server.stop());
  const at = new Date(Date.now() + 1500).toISOString();
  const entries = await Promise.all(['online-first', 'online-second'].map(async campaign => {
    const created = await post(server.base, '/api/schedule', scheduleBody({ at, campaign }));
    assert.equal(created.status, 201);
    return created.data.entry.id;
  }));
  const completed = await Promise.all(entries.map(id => waitForStatus(server.base, id, ['sent', 'missed', 'failed'])));
  assert.deepEqual(completed.map(entry => entry.status), ['sent', 'sent']);
  assert.equal(sink.messages.length, 8);
});

test('an unreadable schedule degrades readiness and preserves its contents', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-corrupt-schedule-'));
  const schedulePath = join(dir, 'schedule.json');
  const corrupt = '{"partial":';
  writeFileSync(schedulePath, corrupt);
  const server = await startServer({ dir, cwd: dir, env: { ...FAST, MAILROOM_PAUSE_SCHEDULER: '0' } });
  t.after(() => server.stop());

  assert.equal((await get(server.base, '/api/ready')).status, 503);
  assert.equal((await get(server.base, '/api/schedule')).status, 503);
  const creation = await post(server.base, '/api/schedule', scheduleBody({ at: new Date(Date.now() + 60_000).toISOString() }));
  assert.equal(creation.status, 503);
  assert.equal(readFileSync(schedulePath, 'utf8'), corrupt);

  writeFileSync(schedulePath, '[]');
  assert.equal((await get(server.base, '/api/ready')).status, 200);

  const missingTarget = join(dir, 'missing', 'schedule.json');
  rmSync(schedulePath);
  symlinkSync(missingTarget, schedulePath);
  assert.equal((await get(server.base, '/api/ready')).status, 503);
  assert.equal((await post(server.base, '/api/schedule', scheduleBody({ at: new Date(Date.now() + 60_000).toISOString() }))).status, 503);
  assert.equal(readlinkSync(schedulePath), missingTarget);
});

test('a restored due campaign stays paused until the service restarts with scheduling enabled', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-paused-restore-'));
  t.after(async () => { await sink.close(); rmSync(dir, { recursive: true, force: true }); });
  const entry = {
    id: randomUUID(),
    at: new Date(Date.now() - 1000).toISOString(),
    campaign: 'restored-campaign',
    subject: 'Restored campaign',
    template: TEMPLATE,
    delay: 0,
    recipients: [{ email: 'restored@example.test', name: 'Restored', company: '' }],
    lists: [],
    status: 'pending',
  };
  const interrupted = {
    ...entry,
    id: randomUUID(),
    at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    campaign: 'restored-interruption',
    status: 'sending',
  };
  const original = JSON.stringify([entry, interrupted]);
  writeFileSync(join(dir, 'schedule.json'), original);
  const env = { ...FAST, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'desk@local.test' };
  const paused = await startServer({ dir, cwd: dir, env: { ...env, MAILROOM_PAUSE_SCHEDULER: '1' } });
  t.after(() => paused.stop({ keepData: true }));
  const readiness = await get(paused.base, '/api/ready');
  assert.equal(readiness.status, 200);
  assert.equal(readiness.data.schedulerPaused, true);
  assert.equal((await get(paused.base, '/api/schedule')).data.paused, true);
  assert.equal((await post(paused.base, `/api/schedule/${entry.id}/run`, {})).status, 409);
  await wait(350);
  assert.equal(sink.messages.length, 0);
  const queue = (await get(paused.base, '/api/schedule')).data.entries;
  assert.equal(queue.find((item) => item.id === entry.id).status, 'pending');
  assert.equal(queue.find((item) => item.id === interrupted.id).status, 'sending');
  assert.equal(readFileSync(join(dir, 'schedule.json'), 'utf8'), original);
  await paused.stop({ keepData: true });

  const resumed = await startServer({ dir, cwd: dir, env: { ...env, MAILROOM_PAUSE_SCHEDULER: '0' } });
  t.after(() => resumed.stop({ keepData: true }));
  const done = await waitForStatus(resumed.base, entry.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent', done.error || '');
  const recovered = await waitForStatus(resumed.base, interrupted.id, ['sent', 'failed']);
  assert.equal(recovered.status, 'sent', recovered.error || '');
  assert.equal(sink.messages.length, 2);
});

test('readiness checks the suppression file even when its directory is writable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-suppression-ready-'));
  const server = await startServer({ dir, cwd: dir });
  t.after(() => server.stop());
  assert.equal((await get(server.base, '/api/ready')).status, 200);
  mkdirSync(join(dir, 'suppressed.csv'));
  const readiness = await get(server.base, '/api/ready');
  assert.equal(readiness.status, 503);
  assert.equal(readiness.data.checks.storage, false);
});

test('a schedule survives a restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-sched-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = await startServer({ dir });
  const at = new Date(Date.now() + 60_000).toISOString();
  const created = await post(first.base, '/api/schedule', scheduleBody({ at, campaign: 'persisted' }));
  assert.equal(created.status, 201);
  const id = created.data.entry.id;

  await first.stop({ keepData: true });

  const file = join(dir, 'schedule.json');
  assert.equal(existsSync(file), true);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, id);
  assert.equal(stored[0].status, 'pending');
  assert.equal(stored[0].recipients.length, 4);

  const second = await startServer({ dir, env: FAST });
  t.after(() => second.stop());
  const list = await get(second.base, '/api/schedule');
  assert.equal(list.data.entries.length, 1);
  assert.equal(list.data.entries[0].id, id);
  assert.equal(list.data.entries[0].status, 'pending');
});

test('a schedule missed by more than the grace window is parked, not sent', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-missed-'));
  t.after(async () => {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const entry = {
    id: randomUUID(),
    at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    campaign: 'missed-test',
    subject: 'Too late',
    template: TEMPLATE,
    delay: 0,
    recipients: [{ email: 'a@example.com', name: '', company: '' }],
    status: 'pending',
    error: null,
    result: null,
  };
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify([entry]));

  const server = await startServer({ dir, env: FAST });
  t.after(() => server.stop({ keepData: true }));

  const parked = await waitForStatus(server.base, entry.id, ['missed'], 6000);
  assert.equal(parked.status, 'missed');
  assert.match(parked.error, /not running/i);
  assert.equal(sink.messages.length, 0);
  assert.equal(existsSync(join(dir, 'sent.jsonl')), false);
});

test('an entry left mid-flight by a crash is put back in line after a restart', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-crash-'));
  t.after(async () => {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // A process that died mid-send leaves the entry marked "sending" with no
  // job behind it; nothing would ever pick it up again.
  const entry = {
    id: randomUUID(),
    at: new Date(Date.now() - 10_000).toISOString(),
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    campaign: 'crash-recovery',
    subject: 'Resumed {{name}}',
    template: TEMPLATE,
    delay: 0,
    recipients: [{ email: 'a@example.com', name: 'A', company: '' }],
    lists: [],
    status: 'sending',
    error: null,
    result: null,
  };
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify([entry]));

  const server = await startServer({
    dir,
    env: {
      ...FAST,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(sink.port),
      SMTP_USER: 'desk@local.test',
      SMTP_PASS: 'x',
      SMTP_FROM: 'Desk <desk@local.test>',
    },
  });
  t.after(() => server.stop({ keepData: true }));

  const done = await waitForStatus(server.base, entry.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.equal(done.result.sent, 1);
  assert.equal(sink.messages.length, 1);
  assert.match(String(sink.messages[0].data), /Subject: Resumed A/);
});

test('a pending schedule can be cancelled or run immediately', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  const at = new Date(Date.now() + 60_000).toISOString();
  const cancelled = await post(base, '/api/schedule', scheduleBody({ at, campaign: 'cancel-me' }));
  const cancelledId = cancelled.data.entry.id;
  assert.equal((await post(base, `/api/schedule/${cancelledId}/cancel`, {})).status, 200);
  const afterCancel = await waitForStatus(base, cancelledId, ['cancelled']);
  assert.equal(afterCancel.status, 'cancelled');

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const queued = await post(base, '/api/schedule', scheduleBody({ at, campaign: 'run-now' }));
  const queuedId = queued.data.entry.id;
  assert.equal((await post(base, `/api/schedule/${queuedId}/run`, {})).status, 202);

  const done = await waitForStatus(base, queuedId, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.equal(sink.messages.length, 4);

  // Nothing else was sent for the cancelled campaign.
  const log = readFileSync(join(server.workDir, 'sent.jsonl'), 'utf8');
  assert.equal(log.includes('cancel-me'), false);
  assert.equal(log.includes('run-now'), true);
});

test('a cancelled schedule cannot be run from a stale page', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;
  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const at = new Date(Date.now() + 60_000).toISOString();
  const cancelled = await post(base, '/api/schedule', scheduleBody({ at, campaign: 'stale-tab' }));
  const id = cancelled.data.entry.id;
  assert.equal((await post(base, `/api/schedule/${id}/cancel`, {})).status, 200);

  // A stale page may still offer "Send now" for a campaign cancelled elsewhere.
  assert.equal((await post(base, `/api/schedule/${id}/run`, {})).status, 409);
  await wait(400);
  assert.equal((await get(base, '/api/schedule')).data.entries.find((entry) => entry.id === id).status, 'cancelled');
  assert.equal(sink.messages.length, 0);
});

test('the scheduler rejects a time in the past and a missing subject', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const base = server.base;

  const past = await post(base, '/api/schedule', scheduleBody({ at: new Date(Date.now() - 5000).toISOString() }));
  assert.equal(past.status, 400);

  const noSubject = await post(base, '/api/schedule', scheduleBody({ at: new Date(Date.now() + 60_000).toISOString(), subject: '  ' }));
  assert.equal(noSubject.status, 400);

  const badTime = await post(base, '/api/schedule', scheduleBody({ at: 'tomorrow' }));
  assert.equal(badTime.status, 400);

  const missing = await post(base, `/api/schedule/${randomUUID()}/cancel`, {});
  assert.equal(missing.status, 404);
});

test('a schedule created while another one is sending is not lost', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const first = await post(base, '/api/schedule', scheduleBody({
    at: new Date(Date.now() + 1200).toISOString(), campaign: 'long-run', delay: 600,
  }));
  assert.equal(first.status, 201);
  await waitForStatus(base, first.data.entry.id, ['sending']);

  // The queue is edited (one entry added, one cancelled) while the first is in flight.
  const later = await post(base, '/api/schedule', scheduleBody({
    at: new Date(Date.now() + 3_600_000).toISOString(), campaign: 'queued-meanwhile',
  }));
  assert.equal(later.status, 201);
  const doomed = await post(base, '/api/schedule', scheduleBody({
    at: new Date(Date.now() + 3_600_000).toISOString(), campaign: 'cancelled-meanwhile',
  }));
  assert.equal((await post(base, `/api/schedule/${doomed.data.entry.id}/cancel`, {})).status, 200);

  await waitForStatus(base, first.data.entry.id, ['sent', 'failed']);

  const entries = (await get(base, '/api/schedule')).data.entries;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  assert.equal(byId.get(later.data.entry.id)?.status, 'pending');
  assert.equal(byId.get(doomed.data.entry.id)?.status, 'cancelled');
});

test('a scheduled send keeps the custom CSV columns the preview showed', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  const csv = `${dirname(CSV)}/roles.csv`;
  writeFileSync(join(ROOT, csv), 'email,name,company,role\nrep@example.com,Rep,Acme,Treasurer\n');
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const body = scheduleBody({ csv, subject: 'Hello {{role}}', campaign: 'custom-columns' });
  const preview = await post(base, '/api/preview', body);
  assert.equal(preview.data.subject, 'Hello Treasurer');

  const created = await post(base, '/api/schedule', { ...body, at: new Date(Date.now() + 1200).toISOString() });
  assert.equal(created.status, 201);
  const done = await waitForStatus(base, created.data.entry.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.match(String(sink.messages[0].data), /Subject: Hello Treasurer/);
});

test('a scheduled send keeps a custom column whose name starts with an underscore', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  const csv = `${dirname(CSV)}/underscore.csv`;
  writeFileSync(join(ROOT, csv), 'email,name,company,_ref\nrep@example.com,Rep,Acme,R-42\n');
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const body = scheduleBody({ csv, subject: 'Ref {{_ref}}', campaign: 'underscore-columns' });
  const preview = await post(base, '/api/preview', body);
  assert.equal(preview.data.subject, 'Ref R-42');

  const created = await post(base, '/api/schedule', { ...body, at: new Date(Date.now() + 1200).toISOString() });
  assert.equal(created.status, 201);
  const done = await waitForStatus(base, created.data.entry.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.match(String(sink.messages[0].data), /Subject: Ref R-42/);
});

test('the already-sent count only counts addresses that are in this list', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-count-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // One logged address is in the CSV, one (from a bigger earlier list) is not.
  writeFileSync(join(dir, 'sent.jsonl'), '{"email":"ghost@example.com","status":"sent","campaign":"scheduled-test","at":"2026-01-01T00:00:00Z"}\n{"email":"one@example.com","status":"sent","campaign":"scheduled-test","at":"2026-01-01T00:00:00Z"}\n');
  const server = await startServer({ dir });
  t.after(() => server.stop({ keepData: true }));

  const at = new Date(Date.now() + 60_000).toISOString();
  const created = await post(server.base, '/api/schedule', scheduleBody({ at }));
  assert.equal(created.status, 201);
  assert.equal(created.data.total, 4);
  assert.equal(created.data.skipped, 1);
});

test('a campaign cut short by a crash or a shutdown resumes however late it is, and sends nobody twice', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-resume-'));
  t.after(async () => {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Long campaigns outlive the grace window, so "interrupted" must not mean "missed".
  const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const entry = (campaign, overrides) => ({
    id: randomUUID(),
    at: longAgo,
    createdAt: longAgo,
    campaign,
    subject: 'Resumed',
    template: TEMPLATE,
    delay: 0,
    recipients: ['a', 'b', 'c'].map((who) => ({ email: `${who}-${campaign}@example.test`, name: who, company: '' })),
    lists: [],
    status: 'pending',
    error: null,
    result: null,
    ...overrides,
  });
  const crashed = entry('crashed', { status: 'sending' });
  const shutDown = entry('shut-down', { interrupted: true });
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify([crashed, shutDown]));
  // The first recipient of each was mailed before the interruption.
  writeFileSync(join(dir, 'sent.jsonl'), [crashed, shutDown]
    .map((e) => JSON.stringify({ email: e.recipients[0].email, status: 'sent', at: longAgo, campaign: e.campaign }))
    .join('\n') + '\n');

  const server = await startServer({
    dir,
    env: { ...FAST, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'desk@local.test' },
  });
  t.after(() => server.stop({ keepData: true }));

  for (const { id } of [crashed, shutDown]) {
    const done = await waitForStatus(server.base, id, ['sent', 'failed', 'missed'], 20000);
    assert.equal(done.status, 'sent', done.error || '');
    assert.deepEqual(done.result, { sent: 2, failed: 0, skipped: 1 });
  }
  assert.equal(sink.messages.length, 4, 'nobody is mailed twice');
});

test('a campaign queued by a version that did not record its lists waits for a new review', async (t) => {
  const sink = await startSmtpSink();
  t.after(() => sink.close());
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-older-'));
  const team = join(dir, 'team.csv');
  const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const entry = (campaign, overrides) => ({
    id: randomUUID(), at: longAgo, createdAt: longAgo, campaign, subject: 'Older', template: TEMPLATE, delay: 0,
    recipients: ['done', 'blocked'].map((who) => ({ email: `${who}@example.test`, name: who, company: '' })),
    status: 'pending', error: null, result: null, ...overrides,
  });
  const entries = [
    entry('crashed', { status: 'sending' }),
    entry('shut-down', { interrupted: true }),
    entry('due', { at: new Date(Date.now() - 1000).toISOString() }),
    entry('missed', { status: 'missed' }),
  ];
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify(entries));
  // Its team list was changed since, and the do-not-email list leads to it now.
  writeFileSync(team, 'email\nsomeone@example.test\n');
  symlinkSync(team, join(dir, 'suppressed.csv'));

  const server = await startServer({ dir, env: { ...FAST, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'desk@local.test' } });
  t.after(() => server.stop());
  await post(server.base, `/api/schedule/${entries[3].id}/run`, {});
  for (const { id, campaign } of entries) {
    const done = await waitForStatus(server.base, id, ['sent', 'failed']);
    assert.equal(done.status, 'failed', campaign);
    assert.match(done.error, /review it .*again/i, campaign);
  }
  assert.equal(sink.messages.length, 0);
});

test('a scheduled campaign stopped by a shutdown is flagged as interrupted in the queue file', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({
    env: { ...FAST, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'desk@local.test' },
  });
  t.after(async () => { await server.stop(); await sink.close(); });

  const created = await post(server.base, '/api/schedule', scheduleBody({ at: new Date(Date.now() + 1200).toISOString(), delay: 3000 }));
  assert.equal(created.status, 201);
  const deadline = Date.now() + 15000;
  while (sink.messages.length < 1 && Date.now() < deadline) await wait(50);
  server.child.kill('SIGTERM');
  await new Promise((done) => server.child.once('exit', done));

  const stored = JSON.parse(readFileSync(join(server.workDir, 'schedule.json'), 'utf8'))[0];
  assert.equal(stored.status, 'pending');
  assert.equal(stored.interrupted, true);
});

test('a schedule remembers its template by hash and refuses to send if the file has changed since', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-hash-'));
  t.after(async () => {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const smtp = { ...FAST, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'desk@local.test' };

  // The hash is taken when the campaign is scheduled.
  const first = await startServer({ dir, env: { ...smtp, SCHEDULER_INTERVAL_MS: '600000' } });
  const created = await post(first.base, '/api/schedule', scheduleBody({ at: new Date(Date.now() + 3_600_000).toISOString() }));
  assert.equal(created.status, 201);
  await first.stop({ keepData: true });
  const stored = JSON.parse(readFileSync(join(dir, 'schedule.json'), 'utf8'))[0];
  assert.equal(stored.templateHash, createHash('sha256').update(readFileSync(join(ROOT, TEMPLATE), 'utf8')).digest('hex'));

  // Someone edits the template before it fires: the stored hash no longer matches.
  stored.templateHash = createHash('sha256').update('the template as it was approved').digest('hex');
  stored.at = new Date(Date.now() - 1000).toISOString();
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify([stored]));

  const server = await startServer({ dir, env: smtp });
  t.after(() => server.stop({ keepData: true }));
  const done = await waitForStatus(server.base, stored.id, ['sent', 'failed', 'missed'], 10000);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /Template changed since scheduling/);
  assert.equal(sink.messages.length, 0);
});

test('pending and missed schedules can be rescheduled and reject past times or finished entries', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-resched-'));
  t.after(async () => {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pastMissed = {
    id: randomUUID(),
    at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    campaign: 'resched-missed',
    subject: 'Recovered {{name}}',
    template: TEMPLATE,
    delay: 0,
    recipients: [{ email: 'one@example.com', name: 'One', company: 'Co' }],
    lists: [],
    status: 'missed',
    error: 'The server was not running at the scheduled time',
    result: null,
  };
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify([pastMissed]));

  const server = await startServer({
    dir,
    env: { ...FAST, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'Desk <desk@local.test>' },
  });
  t.after(() => server.stop({ keepData: true }));

  assert.equal((await post(server.base, `/api/schedule/${pastMissed.id}/reschedule`, { at: new Date(Date.now() - 1000).toISOString() })).status, 400);
  assert.equal((await post(server.base, `/api/schedule/${pastMissed.id}/reschedule`, { at: 'not-a-date' })).status, 400);
  assert.equal((await post(server.base, `/api/schedule/${randomUUID()}/reschedule`, { at: new Date(Date.now() + 60_000).toISOString() })).status, 404);

  const soon = new Date(Date.now() + 1400).toISOString();
  const res = await post(server.base, `/api/schedule/${pastMissed.id}/reschedule`, { at: soon });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.entry.status, 'pending');
  assert.equal(res.data.entry.error, null);

  const done = await waitForStatus(server.base, pastMissed.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.equal(sink.messages.length, 1);

  assert.equal((await post(server.base, `/api/schedule/${pastMissed.id}/reschedule`, { at: new Date(Date.now() + 60_000).toISOString() })).status, 409);
});

test('a scheduled run the server stops part-way is recorded as failed, not sent', async (t) => {
  let mails = 0;
  const sink = await startSmtpSink({ mail: () => (++mails === 2 ? '550 5.4.5 Daily user sending limit exceeded' : null) });
  const server = await startServer({ env: FAST });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });
  const created = await post(base, '/api/schedule', scheduleBody({ at: new Date(Date.now() + 60_000).toISOString(), campaign: 'cut-short' }));
  assert.equal((await post(base, `/api/schedule/${created.data.entry.id}/run`, {})).status, 202);

  const done = await waitForStatus(base, created.data.entry.id, ['sent', 'failed']);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /sending limit/);
  assert.equal(done.result.sent, 1);
});

const smtpEnvFor = (sink) => ({ ...FAST, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'desk@local.test' });

test('a scheduled campaign sends only the images that were approved', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-images-'));
  const server = await startServer({ dir, env: { ...smtpEnvFor(sink), MAILROOM_STATE_DIR: dir } });
  t.after(async () => { await server.stop(); await sink.close(); });
  const image = join(dir, 'templates', 'pic-assets', 'badge.png');
  mkdirSync(dirname(image), { recursive: true });
  writeFileSync(join(dir, 'templates', 'pic.html'), '<p>Hi {{name}}</p><img src="cid:badge">');
  writeFileSync(image, 'approved image');
  const schedule = async (campaign) => {
    const created = await post(server.base, '/api/schedule', {
      raw: 'one@example.test, One\ntwo@example.test, Two', html: 'templates/pic.html', subject: 'Hi', campaign,
      delay: 1500, at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    assert.equal(created.status, 201);
    return created.data.entry.id;
  };
  const running = await schedule('approved');
  const waiting = await schedule('replaced');

  // Replacing the file while the campaign is going out does not reach the later recipients.
  assert.equal((await post(server.base, `/api/schedule/${running}/run`, {})).status, 202);
  const deadline = Date.now() + 10000;
  while (sink.messages.length < 1 && Date.now() < deadline) await wait(25);
  assert.equal(sink.messages.length, 1);
  writeFileSync(image, 'another image!');
  assert.equal((await waitForStatus(server.base, running, ['sent', 'failed'])).status, 'sent');
  assert.equal(sink.messages.length, 2);
  for (const { data } of sink.messages) assert.ok(data.includes(Buffer.from('approved image').toString('base64')));

  // A campaign that has not started is refused, as it is when its template changes.
  assert.equal((await post(server.base, `/api/schedule/${waiting}/run`, {})).status, 202);
  const refused = await waitForStatus(server.base, waiting, ['sent', 'failed']);
  assert.equal(refused.status, 'failed');
  assert.match(refused.error, /Images changed since scheduling/);
  assert.equal(sink.messages.length, 2);
});

test('a scheduled campaign without one confirmed delivery is not marked sent', async (t) => {
  const sink = await startSmtpSink({ stall: () => 'drop' });
  const server = await startServer({ env: smtpEnvFor(sink) });
  t.after(async () => { await server.stop(); await sink.close(); });
  const run = async (overrides) => {
    const created = await post(server.base, '/api/schedule', scheduleBody({ at: new Date(Date.now() + 3_600_000).toISOString(), ...overrides }));
    assert.equal((await post(server.base, `/api/schedule/${created.data.entry.id}/run`, {})).status, 202);
    return waitForStatus(server.base, created.data.entry.id, ['sent', 'failed']);
  };

  const unconfirmed = await run({ campaign: 'unconfirmed' });
  assert.equal(unconfirmed.status, 'failed');
  assert.deepEqual(unconfirmed.result, { sent: 0, failed: 0, skipped: 0, uncertain: 4 });

  await post(server.base, '/api/suppress', { emails: 'held@example.test' });
  const held = await run({ campaign: 'held', csv: undefined, raw: 'held@example.test' });
  assert.equal(held.status, 'failed');
  assert.match(held.error, /Nobody was mailed/);
});

test('missed campaigns stay in the queue until someone decides, while finished ones expire', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-expiry-'));
  const longAgo = new Date(Date.now() - 70 * 24 * 60 * 60 * 1000).toISOString();
  const entry = (status) => ({
    id: randomUUID(), at: longAgo, createdAt: longAgo, campaign: status, subject: 'Old', template: TEMPLATE, delay: 0,
    recipients: [{ email: 'old@example.test', name: '', company: '' }], lists: [], status, error: null, result: null,
  });
  const [missed, pending, sent] = ['missed', 'pending', 'sent'].map(entry);
  missed.error = 'The server was not running at the scheduled time';
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify([missed, pending, sent]));
  const server = await startServer({ dir, env: smtpEnvFor(sink) });
  t.after(async () => { await server.stop(); await sink.close(); });

  await waitForStatus(server.base, pending.id, 'missed');
  await wait(500);
  const { entries } = (await get(server.base, '/api/schedule')).data;
  assert.deepEqual(entries.map(({ id, status }) => [id, status]).sort(), [[missed.id, 'missed'], [pending.id, 'missed']].sort());

  // Sending it at last leaves no trace of the miss.
  assert.equal((await post(server.base, `/api/schedule/${missed.id}/run`, {})).status, 202);
  const done = await waitForStatus(server.base, missed.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.equal(done.error, null);
});
