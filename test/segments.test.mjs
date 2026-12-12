import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mergeLists, normalizeTags, parseRecipients, recipientTags } from '../src/lib/core.mjs';
import { CSV, get, post, reviewedSend, startServer, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = 'templates/example-newsletter.html';
const SEND = join(ROOT, 'src/send.mjs');

const emails = (parsed) => parsed.recipients.map((r) => r._email);

test('tags are split on ; , and |, lower-cased, trimmed and de-duplicated', () => {
  assert.deepEqual(normalizeTags('VIP; press|vip, , Press'), ['vip', 'press']);
  assert.deepEqual(normalizeTags(''), []);
  assert.deepEqual(recipientTags({ tags: 'a;b' }), ['a', 'b']);
  assert.deepEqual(recipientTags({ tag: 'solo' }), ['solo']);
  assert.deepEqual(recipientTags({ name: 'no tags column' }), []);
});

test('mergeLists unions lists by address, merges tags and counts the overlap', () => {
  const a = parseRecipients('email,name,tags\nann@example.com,Ann,vip\nbob@example.com,Bob,\nbad,Bad,vip\n');
  const b = parseRecipients('email,name,tags,city\nANN@example.com,Ann Two,press,Pune\ncy@example.com,Cy,press,Surat\n');
  const merged = mergeLists([a, b]);
  assert.deepEqual(emails(merged), ['ann@example.com', 'bob@example.com', 'cy@example.com']);
  assert.equal(merged.recipients[0]._name, 'Ann');
  assert.deepEqual(recipientTags(merged.recipients[0]), ['vip', 'press']);
  assert.deepEqual(merged.columns, ['email', 'name', 'tags', 'city']);
  assert.equal(merged.invalid, 1);
  assert.equal(merged.duplicates, 1);
  assert.equal(merged.total, 5);
});

test('mergeLists keeps only recipients with at least one wanted tag, then applies the limit', () => {
  const a = parseRecipients('email,tags\na@example.com,vip\nb@example.com,press\nc@example.com,\nd@example.com,VIP;press\n');
  assert.deepEqual(emails(mergeLists([a], { tags: ['VIP'] })), ['a@example.com', 'd@example.com']);
  assert.deepEqual(emails(mergeLists([a], { tags: ['vip', 'press'] })), ['a@example.com', 'b@example.com', 'd@example.com']);
  const limited = mergeLists([a], { tags: ['vip'], limit: 1 });
  assert.deepEqual([emails(limited), limited.truncated], [['a@example.com'], 1]);
  assert.deepEqual(emails(mergeLists([a], { tags: ['nobody'] })), []);
});

test('an existing single list without a tags column is unchanged by mergeLists', () => {
  const legacy = parseRecipients('email,name,company\na@example.com,A,X\nb@example.com,B,Y\na@example.com,Dup,Z\n', { limit: 5 });
  const same = mergeLists([legacy], { limit: 5 });
  assert.deepEqual(same, legacy);
  assert.equal(Object.hasOwn(same.recipients[0], 'tags'), false);
});

/** Saves a list through the API and removes it afterwards. */
async function saveList(server, t, name, text) {
  const saved = await post(server.base, '/api/recipients', { text, format: 'csv', name });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  t.after(() => rmSync(join(ROOT, saved.data.path), { force: true }));
  return saved.data.path;
}

const CUSTOMERS = 'email,name,tags\nann@example.com,Ann,vip\nbob@example.com,Bob,\ncy@example.com,Cy,press\n';
const EVENT = 'email,name,tags\ncy@example.com,Cy,vip\ndee@example.com,Dee,vip;press\neve@example.com,Eve,\n';

test('the state lists each saved list with its tags, and a list with no tags column still loads', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const customers = await saveList(server, t, 'seg-customers', CUSTOMERS);
  const plain = await saveList(server, t, 'seg-plain', 'email,name\nz@example.com,Z\n');

  const state = await get(server.base, '/api/state');
  const byPath = Object.fromEntries(state.data.csvs.map((c) => [c.path, c]));
  assert.deepEqual(byPath[customers].tags, [{ tag: 'press', count: 1 }, { tag: 'vip', count: 1 }]);
  assert.deepEqual(byPath[plain].tags, []);
  assert.equal(byPath[plain].recipients, 1);
});

test('a legacy single-list request, with a free-text tags column, previews as before', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const csv = await saveList(server, t, 'seg-legacy', 'email,name,tags\na@example.com,A,gold plan\n');
  const preview = await post(server.base, '/api/preview', { csv, html: TEMPLATE, subject: '{{tags}} for {{name}}' });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.subject, 'gold plan for A');
  assert.equal(preview.data.willSend, 1);
  assert.deepEqual(preview.data.lists, [preview.data.source]);
  assert.deepEqual(preview.data.tags, []);
});

test('a segment combines lists and filters by tag in the roster and the preview', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const customers = await saveList(server, t, 'seg-customers-b', CUSTOMERS);
  const event = await saveList(server, t, 'seg-event', EVENT);

  const roster = await post(server.base, '/api/roster', { csv: customers, csvs: [event], tags: ['vip'] });
  assert.equal(roster.status, 200, JSON.stringify(roster.data));
  assert.deepEqual(roster.data.recipients.map((r) => r.email), ['ann@example.com', 'cy@example.com', 'dee@example.com']);

  const preview = await post(server.base, '/api/preview', {
    csv: customers, csvs: [event, customers], tags: ['VIP'], html: TEMPLATE, subject: 'Hi {{name}}',
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.total, 3);
  assert.equal(preview.data.willSend, 3);
  assert.equal(preview.data.lists.length, 2);
  assert.deepEqual(preview.data.tags, ['vip']);

  const whole = await post(server.base, '/api/preview', { csv: customers, csvs: [event], html: TEMPLATE, subject: 'Hi' });
  assert.equal(whole.data.total, 5);
});

test('a segment send reaches only the tagged members of every list, and honours suppression', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'Desk <desk@local.test>' } });
  t.after(async () => { await server.stop(); await sink.close(); });
  const customers = await saveList(server, t, 'seg-customers-c', CUSTOMERS);
  const event = await saveList(server, t, 'seg-event-c', EVENT);
  await post(server.base, '/api/suppress', { emails: 'dee@example.com', reason: 'unsubscribe' });

  const draft = { csv: customers, csvs: [event], tags: ['vip'], html: TEMPLATE, subject: 'Hi {{name}}', campaign: 'seg', delay: 0 };
  const started = await reviewedSend(server.base, draft);
  assert.equal(started.status, 202, JSON.stringify(started.data));
  for (let i = 0; i < 100 && sink.messages.length < 2; i++) await wait(50);
  await wait(300);
  assert.deepEqual(sink.messages.map((m) => m.to[0]).sort(), ['<ann@example.com>', '<cy@example.com>']);
});

test('a review is bound to the tags: changing them needs a fresh review', async (t) => {
  const sink = await startSmtpSink();
  const server = await startServer({ env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'Desk <desk@local.test>' } });
  t.after(async () => { await server.stop(); await sink.close(); });
  const customers = await saveList(server, t, 'seg-customers-d', CUSTOMERS);
  const draft = { csv: customers, tags: ['press'], html: TEMPLATE, subject: 'Hi', campaign: 'seg-rev', delay: 0 };

  const review = await post(server.base, '/api/preview', { ...draft, review: true });
  const widened = await post(server.base, '/api/send', { ...draft, tags: ['press', 'vip'], confirm: true, reviewId: review.data.reviewId });
  assert.equal(widened.status, 409, JSON.stringify(widened.data));
  assert.equal(sink.messages.length, 0);
});

test('bad segment input is rejected with a plain message', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const base = { csv: CSV, html: TEMPLATE, subject: 'Hi' };
  for (const [extra, pattern] of [
    [{ tags: 'vip' }, /tags must be a list/],
    [{ tags: [5] }, /tags must be a list/],
    [{ tags: ['x'.repeat(41)] }, /Tags are 40 characters at most/],
    [{ tags: ['vip'] }, /No recipients carry the selected tags/],
    [{ csvs: 'a.csv' }, /csvs must be a list/],
    [{ csvs: ['../package.json'] }, /./],
    [{ csvs: Array.from({ length: 26 }, (_, i) => `data/l${i}.csv`) }, /Too many lists/],
  ]) {
    const res = await post(server.base, '/api/preview', { ...base, ...extra });
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.match(res.data.error, pattern, JSON.stringify(extra));
  }
});

test('the CLI sends a segment: repeated --csv lists and --tag filters (preview, no SMTP)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-seg-cli-'));
  try {
    mkdirSync(join(dir, 'data'));
    writeFileSync(join(dir, 'a.csv'), CUSTOMERS);
    writeFileSync(join(dir, 'b.csv'), EVENT);
    writeFileSync(join(dir, 't.html'), '<p>{{name}}</p>');
    const run = (...args) => spawnSync(process.execPath, [SEND, '--html', 't.html', '--subject', 'Hi', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { SEND_LOG: 'logs/sent.jsonl', SUPPRESSION_FILE: 'data/suppressed.csv', PATH: process.env.PATH, HOME: dir, MAILROOM_CONFIG: join(dir, 'none.env') },
    });
    const res = run('--csv', 'a.csv', '--csv', 'b.csv', '--tag', 'vip');
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /recipients 3\b/);
    const none = run('--csv', 'a.csv', '--tag', 'nobody');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /No recipients carry the selected tags/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
