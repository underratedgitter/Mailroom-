import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { CSV, startServer, post, get, wait } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = 'templates/example-newsletter.html';
const roles = (columns) => Object.fromEntries(columns.map((c) => [c.name, c.role]));

test('the roster and the preview say how each CSV column is used', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const csv = `${dirname(CSV)}/columns.csv`;
  writeFileSync(join(ROOT, csv), 'Email,Contact,Organisation,Role\nrep@example.com,Rep,Acme,Treasurer\n');

  const roster = await post(server.base, '/api/roster', { csv });
  assert.equal(roster.status, 200);
  assert.deepEqual(roles(roster.data.columns), { email: 'email', contact: 'name', organisation: 'company', role: 'field' });

  const preview = await post(server.base, '/api/preview', { csv, html: TEMPLATE, subject: 'Hi {{contact}}, {{role}} {{missing}}' });
  assert.equal(preview.status, 200);
  assert.deepEqual(roles(preview.data.columns), roles(roster.data.columns));
  const found = Object.fromEntries(preview.data.placeholders.map((p) => [p.name, p.status]));
  assert.equal(found.contact, 'column');
  assert.equal(found.role, 'column');
  assert.equal(found.missing, 'missing');
});

test('built-in merge fields are never reported as missing', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const preview = await post(server.base, '/api/preview', {
    raw: 'one@example.com, One', html: TEMPLATE, subject: '{{Name}} {{company}} {{email}}',
  });
  assert.equal(preview.status, 200);
  assert.ok(preview.data.placeholders.every((p) => p.status === 'builtin'), JSON.stringify(preview.data.placeholders));
  assert.deepEqual(preview.data.columns.map((c) => c.name), ['email', 'name', 'company']);
});

test('a dry run validates a pasted CSV without writing a file', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const text = 'email,name,plan\na@example.com,A,gold\nnot-an-email,B,silver\na@example.com,Dup,gold\n';

  const dry = await post(server.base, '/api/recipients', { text, format: 'csv', dryRun: true, name: 'dry-run-list' });
  assert.equal(dry.status, 200);
  assert.equal(dry.data.total, 1);
  assert.equal(dry.data.invalid, 1);
  assert.equal(dry.data.duplicates, 1);
  assert.equal(dry.data.recipients[0].email, 'a@example.com');
  assert.equal(roles(dry.data.columns).plan, 'field');
  assert.equal(existsSync(join(ROOT, 'data', 'dry-run-list.csv')), false);

  const empty = await post(server.base, '/api/recipients', { text: '   ', dryRun: true });
  assert.equal(empty.status, 200);
  assert.equal(empty.data.total, 0);

  const headerOnly = await post(server.base, '/api/recipients', { text: 'email,name', format: 'csv', dryRun: true });
  assert.equal(headerOnly.status, 400);
});

test('saving a CSV keeps its extra columns for merge fields', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const text = 'email,name,plan\na@example.com,A,gold\nb@example.com,B,silver\n';

  const saved = await post(server.base, '/api/recipients', { text, format: 'csv', name: 'gui-api-plans' });
  assert.equal(saved.status, 201);
  t.after(() => rmSync(join(ROOT, saved.data.path), { force: true }));
  assert.equal(saved.data.recipients, 2);
  assert.match(readFileSync(join(ROOT, saved.data.path), 'utf8'), /^email,name,plan\n/);

  const preview = await post(server.base, '/api/preview', { csv: saved.data.path, html: TEMPLATE, subject: '{{plan}} member' });
  assert.equal(preview.data.subject, 'gold member');

  const bad = await post(server.base, '/api/recipients', { text: 'name\nNobody', format: 'csv', name: 'gui-api-bad' });
  assert.equal(bad.status, 400);
});

test('a saved list can never take the suppression list\'s file name', async (t) => {
  const suppressionFile = join(ROOT, 'data', 'suppressed.csv');
  const existed = existsSync(suppressionFile);
  const server = await startServer({ env: { SUPPRESSION_FILE: suppressionFile } });
  t.after(server.stop);

  const saved = await post(server.base, '/api/recipients', { text: 'a@example.com', name: 'suppressed' });
  assert.equal(saved.status, 201);
  t.after(() => rmSync(join(ROOT, saved.data.path), { force: true }));
  assert.notEqual(saved.data.path, 'data/suppressed.csv');
  assert.equal(existsSync(suppressionFile), existed);
});

test('a CSV with an unclosed quote is reported to the user, not silently truncated', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const text = 'email,name\na@example.com,A\nb@example.com,"B\nc@example.com,C\n';
  const dry = await post(server.base, '/api/recipients', { text, format: 'csv', dryRun: true });
  assert.equal(dry.status, 400);
  assert.match(dry.data.error, /Unclosed quote starting on line 3/);
});

test('an unexpected failure returns a generic 500 and logs the detail server-side', { skip: process.getuid?.() === 0 && 'root can read any file' }, async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const locked = `${dirname(CSV)}/locked-${process.pid}.csv`;
  const lockedPath = join(ROOT, locked);
  writeFileSync(lockedPath, 'email\na@example.com\n');
  chmodSync(lockedPath, 0o000);
  t.after(() => rmSync(lockedPath, { force: true }));

  const res = await post(server.base, '/api/preview', { csv: locked, html: TEMPLATE, subject: 'Hi' });
  assert.equal(res.status, 500);
  assert.deepEqual(res.data, { error: 'Internal server error' });
  await wait(100);
  assert.match(server.output(), /request failed:.*EACCES/);
});

test('client errors keep their message and status', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const asText = (body) => fetch(`${server.base}/api/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  const malformed = await asText('{nope');
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'Invalid JSON body');
  const notObject = await asText('[]');
  assert.equal(notObject.status, 400);
  assert.equal((await notObject.json()).error, 'Invalid JSON body: expected an object');

  const noSubject = await post(server.base, '/api/preview', { csv: CSV, html: TEMPLATE, subject: ' ' });
  assert.equal(noSubject.status, 400);
  assert.equal(noSubject.data.error, 'Subject is required');
  const longSubject = await post(server.base, '/api/preview', { csv: CSV, html: TEMPLATE, subject: 'x'.repeat(301) });
  assert.equal(longSubject.status, 400);
  assert.equal(longSubject.data.error, 'Subject is too long (300 characters max)');
  const noRecipients = await post(server.base, '/api/preview', { raw: 'not an address', html: TEMPLATE, subject: 'Hi' });
  assert.equal(noRecipients.status, 400);
  assert.equal(noRecipients.data.error, 'No valid email addresses in the pasted list');
});

test('POST /api/csv/delete removes saved CSVs safely and never deletes the suppression file or symlinks', async (t) => {
  const supName = `sup-protect-${process.pid}.csv`;
  const supFile = join(ROOT, 'data', supName);
  const linkName = `link-del-${process.pid}.csv`;
  const linkPath = join(ROOT, 'data', linkName);
  const targetFile = join(ROOT, 'data', `real-del-${process.pid}.csv`);
  const server = await startServer({ env: { SUPPRESSION_FILE: supFile } });
  t.after(async () => {
    rmSync(supFile, { force: true });
    rmSync(linkPath, { force: true });
    rmSync(targetFile, { force: true });
    await server.stop();
  });

  const saved = await post(server.base, '/api/recipients', { text: 'a@example.com,A\n', name: `temp-del-${process.pid}` });
  assert.equal(saved.status, 201);
  t.after(() => rmSync(join(ROOT, saved.data.path), { force: true }));
  assert.equal(existsSync(join(ROOT, saved.data.path)), true);

  const deleted = await post(server.base, '/api/csv/delete', { path: saved.data.path });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.ok, true);
  assert.equal(existsSync(join(ROOT, saved.data.path)), false);
  const state = await get(server.base, '/api/state');
  assert.equal(state.data.csvs.some((c) => c.path === saved.data.path), false);

  // Refuses deleting missing files, traversal, non-CSV, symlinks, and the suppression file.
  assert.equal((await post(server.base, '/api/csv/delete', { path: saved.data.path })).status, 400);
  assert.equal((await post(server.base, '/api/csv/delete', { path: '../package.json' })).status, 400);

  await post(server.base, '/api/suppress', { emails: 'protect@example.com' });
  const supDel = await post(server.base, '/api/csv/delete', { path: `data/${supName}` });
  assert.equal(supDel.status, 400);
  assert.equal(existsSync(supFile), true);

  writeFileSync(targetFile, 'email\na@example.com\n');
  symlinkSync(targetFile, linkPath);
  const symDel = await post(server.base, '/api/csv/delete', { path: `data/${linkName}` });
  assert.equal(symDel.status, 400);
  assert.equal(existsSync(linkPath), true);
  assert.equal(existsSync(targetFile), true);
});

test('template studio creates, reads, saves, uploads/deletes assets, duplicates, deletes, and guards paths', async (t) => {
  const state = mkdtempSync(join(tmpdir(), 'mailroom-studio-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, 'templates'));
  copyFileSync(join(ROOT, TEMPLATE), join(state, TEMPLATE));
  mkdirSync(dirname(join(state, CSV)), { recursive: true });
  copyFileSync(join(ROOT, CSV), join(state, CSV));
  const server = await startServer({ env: { MAILROOM_STATE_DIR: state } });
  t.after(server.stop);
  const stem = `studio-test-${process.pid}`;
  const copyStem = `${stem}-copy`;

  // Read existing bundled template + assets.
  const bundled = await get(server.base, '/api/templates/read?path=' + encodeURIComponent(TEMPLATE));
  assert.equal(bundled.status, 200);
  assert.match(bundled.data.html, /<html/i);
  assert.deepEqual(bundled.data.assets, []);

  // Create new template.
  const created = await post(server.base, '/api/templates/save', {
    name: stem,
    html: '<p>Hi {{name}} <img src="cid:badge"><a href="{{unsubscribe_url}}">u</a></p>',
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.path, `templates/${stem}.html`);
  assert.equal(existsSync(join(ROOT, created.data.path)), false, 'studio writes must stay outside the package tree');

  // Update existing template HTML.
  const updated = await post(server.base, '/api/templates/save', {
    path: created.data.path,
    html: '<p>Updated {{name}} <img src="cid:badge"><a href="{{unsubscribe_url}}">u</a></p>',
  });
  assert.equal(updated.status, 200);

  // Upload valid PNG asset and verify read + preview embed.
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const uploaded = await post(server.base, '/api/templates/assets', {
    template: created.data.path,
    filename: 'badge.png',
    dataBase64: `data:image/png;base64,${pngBytes}`,
  });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.data.cid, 'badge');
  assert.equal(uploaded.data.filename, 'badge.png');

  const readBack = await get(server.base, '/api/templates/read?path=' + encodeURIComponent(created.data.path));
  assert.equal(readBack.status, 200);
  assert.match(readBack.data.html, /Updated \{\{name\}\}/);
  assert.equal(readBack.data.assets.length, 1);
  assert.equal(readBack.data.assets[0].cid, 'badge');

  const preview = await post(server.base, '/api/preview', { csv: CSV, html: created.data.path, subject: 'Hi' });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.inline, 1);

  // Duplicate template + its assets; reject duplicate target name with 409.
  const dup = await post(server.base, '/api/templates/duplicate', { path: created.data.path, name: copyStem });
  assert.equal(dup.status, 201);
  assert.equal(dup.data.path, `templates/${copyStem}.html`);
  assert.equal(existsSync(join(state, 'templates', `${copyStem}-assets`, 'badge.png')), true);
  assert.equal((await post(server.base, '/api/templates/duplicate', { path: created.data.path, name: copyStem })).status, 409);

  // Delete single asset, then delete templates (removing asset folder too).
  const rmAsset = await post(server.base, '/api/templates/assets/delete', { template: created.data.path, filename: 'badge.png' });
  assert.equal(rmAsset.status, 200);
  assert.equal(existsSync(join(state, 'templates', `${stem}-assets`, 'badge.png')), false);

  assert.equal((await post(server.base, '/api/templates/delete', { path: dup.data.path })).status, 200);
  assert.equal(existsSync(join(state, 'templates', `${copyStem}.html`)), false);
  assert.equal(existsSync(join(state, 'templates', `${copyStem}-assets`)), false);
  assert.equal((await post(server.base, '/api/templates/delete', { path: created.data.path })).status, 200);

  // Reject path traversal, dotfile/dot-segment names, invalid asset extensions, empty HTML, and symlinks.
  for (const badName of ['.hidden', '../evil', 'bad/name', '..']) {
    assert.equal((await post(server.base, '/api/templates/save', { name: badName, html: '<p>x</p>' })).status, 400, badName);
  }
  assert.equal((await post(server.base, '/api/templates/save', { name: stem, html: '   ' })).status, 400);
  assert.equal((await post(server.base, '/api/templates/save', { name: stem, html: '<p>x</p>' })).status, 201);
  assert.equal((await post(server.base, '/api/templates/assets', { template: `templates/${stem}.html`, filename: 'evil.svg', dataBase64: pngBytes })).status, 400);
  assert.equal((await post(server.base, '/api/templates/assets', { template: `templates/${stem}.html`, filename: '.dot.png', dataBase64: pngBytes })).status, 400);
  assert.equal((await post(server.base, '/api/templates/assets/delete', { template: `templates/${stem}.html`, filename: '.dot.png' })).status, 400);

  const symPath = join(state, 'templates', `sym-${process.pid}.html`);
  symlinkSync(join(ROOT, 'package.json'), symPath);
  assert.equal((await get(server.base, `/api/templates/read?path=templates/sym-${process.pid}.html`)).status, 400);
  const symAssetsDir = join(state, 'templates', `${stem}-assets`);
  mkdirSync(join(state, 'templates', `ext-dir-${process.pid}`), { recursive: true });
  symlinkSync(join(state, 'templates', `ext-dir-${process.pid}`), symAssetsDir);
  assert.equal((await post(server.base, '/api/templates/assets', { template: `templates/${stem}.html`, filename: 'ok.png', dataBase64: pngBytes })).status, 400);
});

async function reviewFixture(t, options) {
  const sink = await startSmtpSink(options);
  const workDir = mkdtempSync(join(tmpdir(), 'mailroom-review-'));
  t.after(() => sink.close());
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const state = join(workDir, 'state');
  const server = await startServer({
    dir: workDir,
    env: {
      MAILROOM_STATE_DIR: state,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(sink.port),
      EMAIL_FROM: 'Desk <desk@local.test>',
    },
  });
  t.after(() => server.stop({ keepData: true }));
  const draft = { html: 'templates/review.html', csv: 'data/review.csv', subject: 'Hi {{name}}', campaign: 'review', delay: 0 };
  const csv = join(state, draft.csv);
  const template = join(state, draft.html);
  const assets = join(state, 'templates', 'review-assets');
  const image = join(assets, 'banner.png');
  mkdirSync(assets);
  writeFileSync(csv, 'email,name\nfirst@example.test,First\nsecond@example.test,Second\nthird@example.test,Third\nfourth@example.test,Fourth\n');
  writeFileSync(template, '<p>Hello {{name}}</p><img src="cid:banner">');
  writeFileSync(image, 'inline-reviewed-asset');
  return { server, sink, draft, csv, template, image };
}

test('send requires a review and stops when the approved message or audience is stale', async (t) => {
  const { server, sink, draft, csv, template, image } = await reviewFixture(t);
  const { base } = server;
  const review = async () => {
    const response = await post(base, '/api/preview', { ...draft, review: true });
    assert.equal(response.status, 200);
    assert.ok(response.data.reviewId);
    return response.data.reviewId;
  };
  const send = (reviewId, changes) => post(base, '/api/send', { ...draft, ...changes, confirm: true, reviewId });
  assert.equal((await send(undefined)).status, 400);
  assert.equal((await send(await review(), { subject: 'Changed' })).status, 409);

  for (const [path, replacement] of [
    [csv, 'email,name\nnew-recipient@example.test,New\n'],
    [template, '<p>Changed</p><img src="cid:banner">'],
    [image, 'changed-inline-asset'],
  ]) {
    const reviewId = await review();
    const initial = readFileSync(path);
    writeFileSync(path, replacement);
    assert.equal((await send(reviewId)).status, 409);
    writeFileSync(path, initial);
  }
  const reviewId = await review();
  assert.equal((await post(base, '/api/settings', { from: 'Other <other@local.test>', test: false })).status, 200);
  assert.equal((await send(reviewId)).status, 409);
  assert.equal(sink.connectionCount(), 0);
});

test('review agrees with actual eligibility and accepts a late opt-out', async (t) => {
  const { server, sink, draft } = await reviewFixture(t);
  const at = new Date().toISOString();
  writeFileSync(join(server.workDir, 'sent.jsonl'), [
    { campaign: draft.campaign, email: 'first@example.test', status: 'uncertain', at },
    { campaign: draft.campaign, email: 'second@example.test', status: 'sent', at },
  ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  assert.equal((await post(server.base, '/api/suppress', { emails: 'third@example.test' })).status, 200);

  const response = await post(server.base, '/api/preview', { ...draft, review: true });
  assert.equal(response.status, 200);
  assert.equal(response.data.willSend, 1);
  assert.equal(response.data.uncertain, 1);
  assert.equal(response.data.skipped, 1);
  assert.equal(response.data.suppressed, 1);
  assert.equal(response.data.firstTo, 'fourth@example.test');
  assert.equal((await post(server.base, '/api/unsuppress', { email: 'third@example.test' })).status, 200);
  assert.equal((await post(server.base, '/api/suppress', { emails: 'fourth@example.test' })).status, 200);
  const started = await post(server.base, '/api/send', {
    ...draft, confirm: true, reviewId: response.data.reviewId,
  });
  assert.equal(started.status, 202);
  for (let remaining = 30; remaining > 0; remaining--) {
    const active = await get(server.base, '/api/jobs/active');
    if (!active.data.jobId) break;
    await wait(50);
  }
  assert.equal(sink.messages.length, 0);
  const log = readFileSync(join(server.workDir, 'sent.jsonl'), 'utf8');
  const entries = log.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(entries.some(({ email, status, reason }) => email === 'fourth@example.test' && status === 'skipped' && reason === 'suppressed'));
  assert.ok(entries.some(({ email, status, reason }) => email === 'third@example.test' && status === 'skipped' && reason === 'suppressed'));
  const repeated = await post(server.base, '/api/send', {
    ...draft, confirm: true, reviewId: response.data.reviewId,
  });
  assert.equal(repeated.status, 409);
});

test('test send exposes an uncertain SMTP outcome after DATA', async (t) => {
  const { server, sink, draft } = await reviewFixture(t, { stall: () => 'drop' });
  const response = await post(server.base, '/api/test', { ...draft, to: 'test@example.test' });
  assert.equal(response.status, 200);
  assert.equal(response.data.ok, false);
  assert.equal(response.data.uncertain, true);
  assert.equal(sink.messages.length, 1);
});

test('campaign review and test send resolve inline CIDs from merge fields', async (t) => {
  const { server, sink, draft, csv, template, image } = await reviewFixture(t);
  writeFileSync(csv, 'email,banner\nfirst@example.test,cid:banner\n');
  writeFileSync(template, '<img src={{ banner }}><img src="cid:{{ email }}">');
  writeFileSync(join(dirname(image), 'test@example.test.png'), 'test-only-inline-asset');

  const testMessage = await post(server.base, '/api/test', { ...draft, to: 'test@example.test' });
  assert.equal(testMessage.status, 200);
  assert.equal(testMessage.data.ok, true);
  assert.equal(testMessage.data.inline, 2);

  const preview = await post(server.base, '/api/preview', { ...draft, review: true });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.revision, testMessage.data.revision);
  writeFileSync(image, 'changed-inline-asset');
  const stale = await post(server.base, '/api/send', { ...draft, confirm: true, reviewId: preview.data.reviewId });
  assert.equal(stale.status, 409);
  assert.equal(sink.messages.length, 1);
});
