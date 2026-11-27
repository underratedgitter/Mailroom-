import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startServer, post, get, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

import { CSV } from './helpers/server.mjs';
const TEMPLATE = 'templates/bcci-connect.html';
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

test('a scheduled campaign preserves custom CSV columns and does not clobber concurrently added schedules', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const customCsv = `data/custom-sched-${process.pid}.csv`;
  const customCsvPath = join(process.cwd(), customCsv);
  writeFileSync(customCsvPath, 'email,name,city\none@example.com,One,Bharuch\ntwo@example.com,Two,Surat\n');
  t.after(() => rmSync(customCsvPath, { force: true }));

  const firstAt = new Date(Date.now() + 1200).toISOString();
  const first = await post(base, '/api/schedule', {
    csv: customCsv,
    html: TEMPLATE,
    subject: 'Welcome {{name}} from {{city}}',
    campaign: 'custom-cols',
    delay: 600,
    at: firstAt,
  });
  assert.equal(first.status, 201);

  // Wait until first schedule is actively sending, then schedule a second one concurrently.
  await waitForStatus(base, first.data.entry.id, ['sending', 'sent']);
  const second = await post(base, '/api/schedule', scheduleBody({
    at: new Date(Date.now() + 60_000).toISOString(),
    campaign: 'concurrent-add',
  }));
  assert.equal(second.status, 201);

  const done = await waitForStatus(base, first.data.entry.id, ['sent', 'failed']);
  assert.equal(done.status, 'sent');
  assert.match(sink.messages[0].data, /Subject: Welcome One from Bharuch/);

  // The second schedule created while the first was in-flight must still exist!
  const list = await get(base, '/api/schedule');
  assert.ok(list.data.entries.some((e) => e.id === second.data.entry.id && e.status === 'pending'));
});

test('a missed schedule can be rescheduled to a new future time', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-resched-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const entry = {
    id: randomUUID(),
    at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    campaign: 'resched-test',
    subject: 'Rescheduled',
    template: TEMPLATE,
    delay: 0,
    recipients: [{ email: 'a@example.com', name: 'A', company: '' }],
    status: 'pending',
    error: null,
    result: null,
  };
  writeFileSync(join(dir, 'schedule.json'), JSON.stringify([entry]));

  const server = await startServer({ dir, env: FAST });
  t.after(() => server.stop({ keepData: true }));

  await waitForStatus(server.base, entry.id, ['missed']);

  const bad = await post(server.base, `/api/schedule/${entry.id}/reschedule`, {
    at: new Date(Date.now() - 5000).toISOString(),
  });
  assert.equal(bad.status, 400);

  const nextAt = new Date(Date.now() + 60_000).toISOString();
  const ok = await post(server.base, `/api/schedule/${entry.id}/reschedule`, { at: nextAt });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.entry.status, 'pending');
  assert.equal(ok.data.entry.error, null);
  assert.equal(ok.data.entry.at, nextAt);
});

test('a cancelled scheduled job is marked failed rather than sent so remaining recipients can be retried', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: FAST });
  t.after(async () => { await server.stop(); await sink.close(); });
  const base = server.base;

  await post(base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const at = new Date(Date.now() + 1200).toISOString();
  const created = await post(base, '/api/schedule', scheduleBody({ at, delay: 4000, campaign: 'sched-cancel' }));
  assert.equal(created.status, 201);

  await waitForStatus(base, created.data.entry.id, ['sending']);
  await wait(250);

  const active = await get(base, '/api/jobs/active');
  assert.ok(active.data.jobId);
  await post(base, `/api/jobs/${active.data.jobId}/cancel`, {});

  const stopped = await waitForStatus(base, created.data.entry.id, ['failed', 'sent']);
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.error || '', /stopped|cancelled/i);
});

test('a scheduled job interrupted by shutdown resumes after restart even past the initial grace window', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-resume-'));
  const env = { SCHEDULER_INTERVAL_MS: '100', SCHEDULE_GRACE_MS: '600' };
  let first = null;
  let second = null;
  t.after(async () => {
    await first?.stop();
    await second?.stop();
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  first = await startServer({ dir, env });

  await post(first.base, '/api/settings', {
    host: '127.0.0.1', port: sink.port, user: 'desk@local.test', pass: 'x',
    from: 'Desk <desk@local.test>',
  });

  const atMs = Date.now() + 1200;
  const created = await post(first.base, '/api/schedule', scheduleBody({
    at: new Date(atMs).toISOString(),
    delay: 800,
    campaign: 'sched-resume',
  }));
  assert.equal(created.status, 201);
  const id = created.data.entry.id;

  await waitForStatus(first.base, id, ['sending']);
  // Wait until at least one message arrived AND now > atMs + SCHEDULE_GRACE_MS.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (sink.messages.length < 1 || Date.now() < atMs + 750)) {
    await wait(50);
  }
  assert.ok(sink.messages.length >= 1 && sink.messages.length < 4, `expected partial send, got ${sink.messages.length}`);

  await first.stop({ keepData: true });
  first = null;

  const onDisk = JSON.parse(readFileSync(join(dir, 'schedule.json'), 'utf8'));
  const saved = onDisk.find((e) => e.id === id);
  assert.equal(saved.status, 'pending');

  second = await startServer({ dir, env });
  const finished = await waitForStatus(second.base, id, ['sent', 'failed', 'missed']);
  assert.equal(finished.status, 'sent', `expected resumed send, got ${finished.status}: ${finished.error}`);
  assert.equal(sink.messages.length, 4);
});
