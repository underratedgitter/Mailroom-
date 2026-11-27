import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCsv,
  parseRecipients,
  parseRecipientsText,
  recipientsToCsv,
  render,
  renderSubject,
  templateVariables,
  htmlToText,
  inspectTemplate,
  selectCampaignBatch,
  campaignDeliveryLists,
  formatReportCsv,
  addSuppressions,
  readSuppressions,
  classifyFailure,
  autoSuppressBouncesEnabled,
  recordJobEvent,
  attachmentsFor,
  inlineForPreview,
  sentAddresses,
  campaignSummaries,
  readLog,
  createMailer,
  runCampaign,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  emailRe,
} from '../src/lib/core.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const workDir = () => mkdtempSync(join(tmpdir(), 'mailroom-core-'));

test('parseCsv handles quotes, CRLF, delimiters and BOM', () => {
  const rows = parseCsv('\uFEFFemail,name\r\n"a@b.co","Shah, Priya"\r\n');
  assert.deepEqual(rows, [{ email: 'a@b.co', name: 'Shah, Priya' }]);

  const semi = parseCsv('email;name\na@b.co;Priya\n');
  assert.deepEqual(semi, [{ email: 'a@b.co', name: 'Priya' }]);

  const tabs = parseCsv('email\tname\na@b.co\tPriya\n');
  assert.deepEqual(tabs, [{ email: 'a@b.co', name: 'Priya' }]);

  const multiline = parseCsv('email,note\na@b.co,"line one\nline two"\n');
  assert.equal(multiline[0].note, 'line one\nline two');
});

test('parseCsv rejects a file with no data rows', () => {
  assert.throws(() => parseCsv('email\n'), /no data rows/i);
});

test('parseRecipients: aliases, validation, de-duplication and limit', () => {
  const csv = [
    'E-Mail,Full Name,Organization',
    'a@b.co,Priya,Sunrise',
    'A@B.CO,Duplicate,Ignored',
    'not-an-email,Nope,None',
    'c@d.co,Raj,Patel',
  ].join('\n');

  const all = parseRecipients(csv);
  assert.equal(all.recipients.length, 2);
  assert.equal(all.duplicates, 1);
  assert.equal(all.invalid, 1);
  assert.equal(all.recipients[0]._name, 'Priya');
  assert.equal(all.recipients[0]._company, 'Sunrise');

  const limited = parseRecipients(csv, { limit: 1 });
  assert.equal(limited.recipients.length, 1);
  assert.equal(limited.truncated, 1);
});

test('parseRecipientsText accepts the forms the paste box documents', () => {
  const text = [
    '# a comment',
    'priya@example.com, Priya Shah, Sunrise Chemicals',
    'Raj Patel <raj@patel.in>',
    'ops@example.com\tOps Desk\tExample Co',
    'ops@example.com',
    'broken',
    '',
  ].join('\n');

  const parsed = parseRecipientsText(text);
  assert.equal(parsed.recipients.length, 3);
  assert.equal(parsed.duplicates, 1);
  assert.equal(parsed.invalid, 1);
  assert.deepEqual(
    parsed.recipients.map((r) => [r._email, r._name, r._company]),
    [
      ['priya@example.com', 'Priya Shah', 'Sunrise Chemicals'],
      ['raj@patel.in', 'Raj Patel', ''],
      ['ops@example.com', 'Ops Desk', 'Example Co'],
    ]
  );
});

test('recipientsToCsv round-trips through parseRecipients', () => {
  const original = [{ _email: 'a@b.co', _name: 'Shah, Priya', _company: 'Sun "Sunrise"' }];
  const parsed = parseRecipients(recipientsToCsv(original));
  assert.deepEqual(
    parsed.recipients.map((r) => [r._email, r._name, r._company]),
    [['a@b.co', 'Shah, Priya', 'Sun "Sunrise"']]
  );
});

test('render escapes values and understands the column aliases', () => {
  const rec = { _email: 'a@b.co', _name: '<Priya>', _company: 'A & B', city: 'Bharuch' };
  assert.equal(render('Hi {{name}} at {{company}} in {{city}}', rec), 'Hi &lt;Priya&gt; at A &amp; B in Bharuch');
  assert.equal(render('{{ email }}', rec), 'a@b.co');
  assert.equal(render('{{missing}}', rec), '');
  assert.equal(render('100% {{name}}', rec), '100% &lt;Priya&gt;');
});

test('renderSubject keeps punctuation a header must not escape', () => {
  const rec = { _email: 'a@b.co', _name: "Priya O'Brien", _company: 'A & B' };
  assert.equal(
    renderSubject('20% off & more — {{name}} at {{company}}', rec),
    "20% off & more — Priya O'Brien at A & B",
  );
  assert.equal(renderSubject('Hi {{ name }}', rec), "Hi Priya O'Brien");
  assert.equal(renderSubject('{{missing}}!', rec), '!');

  // A line break in a header is an injection primitive, not content.
  assert.equal(renderSubject('Hi {{name}}\r\nBcc: evil@example.com', rec), "Hi Priya O'Brien Bcc: evil@example.com");
});

test('templateVariables lists merge fields once, in order', () => {
  assert.deepEqual(templateVariables('{{name}} {{company}} {{name}} {{city}}'), ['name', 'company', 'city']);
});

test('attachmentsFor and inlineForPreview resolve cid: references', () => {
  const dir = workDir();
  try {
    writeFileSync(join(dir, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    const html = '<img src="cid:logo"><img src="cid:missing">';

    const files = attachmentsFor(html, dir);
    assert.equal(files.length, 1);
    assert.equal(files[0].cid, 'logo');
    assert.equal(files[0].filename, 'logo.png');

    const preview = inlineForPreview(html, dir);
    assert.match(preview, /src="data:image\/png;base64,/);
    assert.match(preview, /cid:missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renaming an image is picked up without a restart', () => {
  const dir = workDir();
  try {
    writeFileSync(join(dir, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    assert.equal(attachmentsFor('<img src="cid:logo">', dir).length, 1);

    renameSync(join(dir, 'logo.png'), join(dir, 'BCCI-Connect-Logo.png'));
    assert.equal(attachmentsFor('<img src="cid:logo">', dir).length, 0);
    const renamed = attachmentsFor('<img src="cid:BCCI-Connect-Logo">', dir);
    assert.equal(renamed.length, 1);
    assert.equal(renamed[0].filename, 'BCCI-Connect-Logo.png');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sentAddresses scopes resume state to the campaign', () => {
  const entries = [
    { email: 'a@b.co', status: 'sent', campaign: 'one' },
    { email: 'b@c.co', status: 'sent', campaign: 'two' },
    { email: 'c@d.co', status: 'failed', campaign: 'one' },
  ];
  assert.deepEqual([...sentAddresses(entries, 'one')], ['a@b.co']);
  assert.deepEqual([...sentAddresses(entries, '')].sort(), ['a@b.co', 'b@c.co']);
});

test('campaignSummaries counts outcomes per campaign', () => {
  const summaries = campaignSummaries([
    { email: 'a@b.co', status: 'sent', campaign: 'x', at: '2026-01-01T00:00:00Z' },
    { email: 'b@c.co', status: 'skipped', campaign: 'x', at: '2026-01-01T00:00:01Z' },
    { email: 'c@d.co', status: 'failed', campaign: 'x', at: '2026-01-01T00:00:02Z' },
  ]);
  assert.deepEqual(summaries.map(({ id, sent, skipped, failed }) => ({ id, sent, skipped, failed })), [
    { id: 'x', sent: 1, skipped: 1, failed: 1 },
  ]);
});

const recipient = (email) => ({ _email: email, _name: 'Name', _company: 'Co' });

test('runCampaign sends, skips logged addresses and writes the log', async () => {
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  try {
    const sent = [];
    const summary = await runCampaign({
      recipients: [recipient('a@b.co'), recipient('b@c.co'), recipient('c@d.co')],
      templateHtml: '<p>{{name}}</p>',
      subjectTemplate: 'Hi {{name}}',
      campaignId: 'test',
      alreadySent: new Set(['b@c.co']),
      delayMs: 0,
      mailer: { send: async ({ to }) => { sent.push(to); return { success: true, inline: 0 }; } },
      logPath,
      onEvent: () => {},
    });

    assert.deepEqual(sent, ['a@b.co', 'c@d.co']);
    assert.deepEqual([summary.sent, summary.skipped, summary.failed], [2, 1, 0]);

    const log = readLog(logPath);
    assert.equal(log.length, 3);
    assert.equal(log.filter((e) => e.status === 'sent').length, 2);
    assert.ok(log.every((e) => e.campaign === 'test'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCampaign retries transient failures and stops on fatal ones', async () => {
  const dir = workDir();
  try {
    let attempts = 0;
    const retried = await runCampaign({
      recipients: [recipient('a@b.co')],
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 0,
      retryDelay: 1,
      mailer: {
        send: async () => {
          attempts++;
          return attempts < 3 ? { success: false, error: 'ETIMEDOUT' } : { success: true };
        },
      },
      logPath: join(dir, 'retry.jsonl'),
      onEvent: () => {},
    });
    assert.equal(attempts, 3);
    assert.equal(retried.sent, 1);

    const fatal = await runCampaign({
      recipients: [recipient('a@b.co'), recipient('b@c.co')],
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 0,
      mailer: { send: async () => ({ success: false, error: 'Daily user sending limit exceeded' }) },
      logPath: join(dir, 'fatal.jsonl'),
      onEvent: () => {},
    });
    assert.equal(fatal.stopped, true);
    assert.equal(fatal.failed, 1);
    assert.equal(readLog(join(dir, 'fatal.jsonl')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCampaign stops a run when the connection keeps failing', async () => {
  const dir = workDir();
  try {
    let attempts = 0;
    const events = [];
    const summary = await runCampaign({
      recipients: Array.from({ length: 60 }, (_, i) => recipient(`u${i}@b.co`)),
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 0,
      retryDelay: 1,
      mailer: { send: async () => { attempts++; return { success: false, error: 'ESOCKET connection closed' }; } },
      logPath: join(dir, 'link.jsonl'),
      onEvent: (event) => events.push(event),
    });

    // 10 broken recipients x 3 attempts, not 60 x 3.
    assert.equal(attempts, 30);
    assert.equal(summary.stopped, true);
    assert.ok(summary.failed < 60);
    assert.ok(events.some((e) => e.type === 'fatal' && /failed 10 times in a row/.test(e.error)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCampaign stops promptly during the gap between messages', async () => {
  const dir = workDir();
  try {
    let count = 0;
    const started = Date.now();
    const summary = await runCampaign({
      recipients: [1, 2, 3].map((n) => recipient(`u${n}@b.co`)),
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 5000,
      mailer: { send: async () => { count++; return { success: true }; } },
      logPath: join(dir, 'cancel.jsonl'),
      shouldStop: () => count >= 1,
      onEvent: () => {},
    });

    assert.equal(count, 1);
    assert.equal(summary.stopped, true);
    assert.ok(Date.now() - started < 2000, 'should not sleep through the full gap');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('emailRe rejects obvious junk', () => {
  assert.equal(emailRe.test('a@b.co'), true);
  assert.equal(emailRe.test('a b@c.co'), false);
  assert.equal(emailRe.test('a@b'), false);
  assert.equal(emailRe.test('@b.co'), false);
});

test('render and renderSubject support fallback values while templateVariables keeps field names', () => {
  const rec = { _email: 'a@b.co', _name: '', _company: 'A & B' };
  assert.equal(render('Hi {{name | Member}} at {{company}}', rec), 'Hi Member at A &amp; B');
  assert.equal(render('Hi {{name | <Friend>}}', rec), 'Hi &lt;Friend&gt;');
  assert.equal(renderSubject('Hello {{name | O\'Brien & Co}}', rec), "Hello O'Brien & Co");
  assert.deepEqual(templateVariables('{{name | Member}} {{company}} {{name}}'), ['name', 'company']);
});

test('htmlToText produces readable plain text without hidden preheaders or style blocks', () => {
  const html = `
    <style>.x{color:red}</style>
    <div style="display:none;max-height:0;opacity:0">Hidden preview</div>
    <h1>Welcome</h1>
    <p>Hello <strong>Priya</strong>, visit <a href="https://example.com">our site</a>.</p>
  `;
  const text = htmlToText(html);
  assert.match(text, /Welcome/);
  assert.match(text, /Hello Priya, visit our site \(https:\/\/example\.com\)\./);
  assert.doesNotMatch(text, /color:red/);
  assert.doesNotMatch(text, /Hidden preview/);
});

test('selectCampaignBatch applies limit after skipping already-sent and suppressed addresses', () => {
  const recipients = ['a@x.co', 'b@x.co', 'c@x.co', 'd@x.co', 'e@x.co'].map(recipient);
  const res = selectCampaignBatch(recipients, {
    alreadySent: new Set(['a@x.co', 'b@x.co']),
    suppressed: new Set(['c@x.co']),
    limit: 1,
  });

  assert.deepEqual(res.batch.map((r) => r._email), ['d@x.co']);
  assert.equal(res.alreadySentCount, 2);
  assert.equal(res.suppressedCount, 1);
  assert.equal(res.unsentTotal, 2);
  assert.equal(res.truncated, 1);
});

test('inspectTemplate flags missing cid assets, placeholder links, blank fields and size warnings', () => {
  const dir = workDir();
  try {
    writeFileSync(join(dir, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    const bigHtml = `<img src="cid:logo"><img src="cid:missing"><a href="#preview-only-unsubscribe">Unsub</a>`
      + `<p>Hi {{name}}, {{role | Member}}, {{city}}</p>${'a'.repeat(105 * 1024)}`;
    const report = inspectTemplate({
      templateHtml: bigHtml,
      subjectTemplate: 'News for {{name}}',
      assetsDir: dir,
      recipients: [
        { _email: 'a@b.co', _name: '', _company: 'Co', role: '', city: '' },
        { _email: 'b@b.co', _name: 'Priya', _company: 'Co', role: '', city: 'Bharuch' },
      ],
    });
    assert.deepEqual(report.missingAssets, ['missing']);
    assert.equal(report.gmailClipRisk, true);
    assert.ok(report.placeholderLinks.includes('#preview-only-unsubscribe'));
    assert.deepEqual(report.variables, ['name', 'role', 'city']);
    assert.deepEqual(report.blankVariables, [
      { name: 'name', missingCount: 1 },
      { name: 'city', missingCount: 1 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('campaignDeliveryLists resolves latest status per address and computes unsent', () => {
  const entries = [
    { email: 'a@b.co', status: 'failed', error: '421 try again', campaign: 'c1', at: '2026-10-01T10:00:00Z' },
    { email: 'a@b.co', status: 'sent', campaign: 'c1', at: '2026-10-01T11:00:00Z' },
    { email: 'b@b.co', status: 'failed', error: '550 unknown user', campaign: 'c1', at: '2026-10-01T10:05:00Z' },
    { email: 'x@other.co', status: 'failed', error: 'err', campaign: 'c2', at: '2026-10-01T10:00:00Z' },
  ];
  const csv = [recipient('a@b.co'), recipient('b@b.co'), recipient('c@b.co')];
  const lists = campaignDeliveryLists(entries, csv, 'c1');

  assert.deepEqual(lists.sent.map((r) => r.email), ['a@b.co']);
  assert.deepEqual(lists.failed.map((r) => [r.email, r.error]), [['b@b.co', '550 unknown user']]);
  assert.deepEqual(lists.unsent.map((r) => r._email), ['b@b.co', 'c@b.co']);
});

test('createMailer includes text alternative, replyTo and List-Unsubscribe headers', async (t) => {
  const sink = await startSmtpSink();
  const mailer = createMailer({
    host: '127.0.0.1',
    port: sink.port,
    secure: false,
    requireTLS: false,
    user: '',
    pass: '',
    from: 'Sender <sender@local.test>',
    replyTo: 'replies@local.test',
    isLocal: true,
    configured: true,
  });
  t.after(async () => {
    mailer.close();
    await sink.close();
  });

  const res = await mailer.send({
    to: 'to@local.test',
    subject: 'Test',
    html: '<p>Hello world</p>',
    unsubscribeMailto: 'unsub@local.test',
  });
  assert.equal(res.success, true);
  assert.equal(sink.messages.length, 1);
  const raw = sink.messages[0].data;
  assert.match(raw, /Reply-To: replies@local\.test/i);
  assert.match(raw, /List-Unsubscribe: <mailto:unsub@local\.test\?subject=Unsubscribe>/i);
  assert.match(raw, /multipart\/alternative/i);
  assert.match(raw, /Content-Type: text\/plain/i);
  assert.match(raw, /Hello world/);
});

test('unsubscribe tokens verify authentic payloads and reject tampering', () => {
  const secret = 'test-hmac-secret';
  const token = signUnsubscribeToken({ email: 'Priya@Example.com', campaign: 'nov-2026' }, secret);
  const verified = verifyUnsubscribeToken(token, secret);
  assert.deepEqual(verified, { email: 'priya@example.com', campaign: 'nov-2026' });

  const tampered = `${token.slice(0, -4)}dead`;
  assert.equal(verifyUnsubscribeToken(tampered, secret), null);
  assert.equal(verifyUnsubscribeToken('bad-token', secret), null);
});

test('htmlToText ignores out-of-range numeric HTML entities instead of throwing', () => {
  const out = htmlToText('<p>Hello &#99999999; and &#x110000; world &#65;</p>');
  assert.match(out, /Hello &#99999999; and &#x110000; world A/);
});

test('runCampaign re-checks suppressions mid-run before each send and refuses missing unsubscribe config', async () => {
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  const supPath = join(dir, 'suppressions.jsonl');
  try {
    const sent = [];
    const summary = await runCampaign({
      recipients: [recipient('a@b.co'), recipient('b@b.co')],
      templateHtml: '<p>Hi</p>',
      subjectTemplate: 'Hi',
      delayMs: 0,
      suppressionsPath: supPath,
      logPath,
      mailer: {
        send: async ({ to }) => {
          sent.push(to);
          if (to === 'a@b.co') addSuppressions(supPath, ['b@b.co'], { reason: 'unsubscribed' });
          return { success: true };
        },
      },
    });
    assert.deepEqual(sent, ['a@b.co']);
    assert.equal(summary.sent, 1);
    assert.equal(summary.skipped, 1);

    await assert.rejects(
      () => runCampaign({
        recipients: [recipient('a@b.co')],
        templateHtml: '<a href="{{unsubscribe_url}}">Unsub</a>',
        subjectTemplate: 'Hi',
        delayMs: 0,
        mailer: { send: async () => ({ success: true }) },
      }),
      /unsubscribe_url/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatReportCsv neutralizes spreadsheet formula cells and campaignDeliveryLists excludes suppressed from unsent', () => {
  const csv = formatReportCsv([
    { email: 'a@b.co', name: '=CMD()', error: '+1+1', neg: '-2', at: '@SUM(A1)' },
  ], [
    { key: 'email', label: 'email' },
    { key: 'name', label: 'name' },
    { key: 'error', label: 'error' },
    { key: 'neg', label: 'neg' },
    { key: 'at', label: 'at' },
  ]);
  assert.match(csv, /'=CMD\(\),'\+1\+1,'-2,'@SUM\(A1\)/);

  const lists = campaignDeliveryLists(
    [{ email: 'a@b.co', status: 'sent', campaign: 'c1', at: '2026-10-01T10:00:00Z' }],
    [recipient('a@b.co'), recipient('b@b.co'), recipient('c@b.co')],
    'c1',
    new Set(['b@b.co']),
  );
  assert.deepEqual(lists.unsent.map((r) => r._email), ['c@b.co']);
});

test('recordJobEvent keeps seq strictly monotonic past the 20,000-event replay buffer cap', () => {
  const job = { events: [] };
  recordJobEvent(job, { type: 'start', total: 20005 }, 5);
  for (let i = 1; i <= 7; i++) recordJobEvent(job, { type: 'progress', index: i }, 5);
  const done = recordJobEvent(job, { type: 'done', summary: { sent: 7 } }, 5);

  assert.equal(job.events.length, 5);
  assert.equal(job.events[0].type, 'start');
  assert.equal(done.seq, 9);
  assert.equal(job.events.at(-1).type, 'done');
});

test('classifyFailure distinguishes recipient hard bounces from transient, auth, and policy errors', () => {
  assert.equal(classifyFailure({ responseCode: 550, response: '550 5.1.1 User unknown', command: 'RCPT TO' }), 'hard');
  assert.equal(classifyFailure({ responseCode: 551, response: '551 User not local', command: 'RCPT TO' }), 'hard');
  assert.equal(classifyFailure({ responseCode: 553, response: '553 5.1.3 Invalid recipient', command: 'RCPT TO' }), 'hard');
  assert.equal(classifyFailure({ responseCode: 554, response: '554 5.1.1 Mailbox does not exist', command: 'RCPT TO' }), 'hard');
  assert.equal(classifyFailure({ responseCode: 552, response: '552 5.2.2 Mailbox full', command: 'RCPT TO' }), 'hard');

  assert.equal(classifyFailure({ responseCode: 451, response: '451 4.3.2 Try again later', command: 'RCPT TO' }), 'soft');
  assert.equal(classifyFailure({ responseCode: 421, response: '421 Service unavailable' }), 'soft');
  assert.equal(classifyFailure({ message: 'connect ETIMEDOUT 1.2.3.4:587' }), 'soft');
  assert.equal(classifyFailure({ code: 'EAUTH', responseCode: 535, response: '535 5.7.8 Authentication failed', command: 'AUTH PLAIN' }), 'soft');
  assert.equal(classifyFailure({ responseCode: 554, response: '554 5.7.1 Relay access denied', command: 'RCPT TO' }), 'soft');
  assert.equal(classifyFailure({ responseCode: 550, response: '550 5.7.1 Relaying denied', command: 'RCPT TO' }), 'soft');
  assert.equal(classifyFailure({ responseCode: 550, response: '550 5.4.5 Daily user sending limit exceeded' }), 'soft');
  assert.equal(classifyFailure({ responseCode: 550, response: '550 Sender rejected', command: 'MAIL FROM' }), 'soft');
  assert.equal(classifyFailure({ responseCode: 552, response: '552 5.3.4 Message size exceeds limit', command: 'DATA' }), 'soft');

  assert.equal(autoSuppressBouncesEnabled({}), true);
  assert.equal(autoSuppressBouncesEnabled({ MAILROOM_AUTO_SUPPRESS_BOUNCES: '0' }), false);
  assert.equal(autoSuppressBouncesEnabled({ MAILROOM_AUTO_SUPPRESS_BOUNCES: 'false' }), false);
  assert.equal(autoSuppressBouncesEnabled({ MAILROOM_AUTO_SUPPRESS_BOUNCES: '1' }), true);
});

test('runCampaign auto-suppresses 550 hard bounces without retrying, retries 451 soft errors, and respects MAILROOM_AUTO_SUPPRESS_BOUNCES=0', async (t) => {
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  const supPath = join(dir, 'suppressions.jsonl');
  const rcptCounts = new Map();
  const sink = await startSmtpSink({
    onRcpt: (addr) => {
      const key = addr.toLowerCase();
      const attempt = (rcptCounts.get(key) || 0) + 1;
      rcptCounts.set(key, attempt);
      if (key === 'bounce@local.test') return '550 5.1.1 User unknown';
      if (key === 'soft@local.test') return '451 4.3.2 Temporary error';
      return null;
    },
  });
  const mailer = createMailer({
    host: '127.0.0.1',
    port: sink.port,
    secure: false,
    requireTLS: false,
    user: '',
    pass: '',
    from: 'Sender <sender@local.test>',
    replyTo: '',
    isLocal: true,
    configured: true,
  });
  t.after(async () => {
    mailer.close();
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const recipients = [recipient('bounce@local.test'), recipient('soft@local.test'), recipient('good@local.test')];
  const run1 = await runCampaign({
    recipients,
    templateHtml: '<p>Hi</p>',
    subjectTemplate: 'Hi',
    campaignId: 'bounce-core',
    delayMs: 0,
    retryDelay: 1,
    mailer,
    logPath,
    suppressionsPath: supPath,
  });

  assert.equal(run1.sent, 1);
  assert.equal(run1.failed, 2);
  assert.equal(run1.hardBounced, 1);
  assert.equal(rcptCounts.get('bounce@local.test'), 1, 'hard bounce must not be retried');
  assert.equal(rcptCounts.get('soft@local.test'), 3, '451 soft error must be retried 3 times');

  const sups = readSuppressions(supPath);
  assert.equal(sups.length, 1);
  assert.equal(sups[0].email, 'bounce@local.test');
  assert.equal(sups[0].reason, 'hard-bounce');
  assert.match(sups[0].note, /550 5\.1\.1/);

  const entries = readLog(logPath);
  const bounceEntry = entries.find((e) => e.email === 'bounce@local.test');
  assert.equal(bounceEntry.status, 'failed');
  assert.equal(bounceEntry.bounce, 'hard');
  const softEntry = entries.find((e) => e.email === 'soft@local.test');
  assert.equal(softEntry.status, 'failed');
  assert.equal(softEntry.bounce, undefined);

  const summary = campaignSummaries(entries)[0];
  assert.equal(summary.bounced, 1);

  // Second run skips bounce@local.test because it was auto-suppressed; soft@local.test is retried again
  const run2 = await runCampaign({
    recipients,
    templateHtml: '<p>Hi</p>',
    subjectTemplate: 'Hi',
    campaignId: 'bounce-core',
    alreadySent: sentAddresses(entries, 'bounce-core'),
    delayMs: 0,
    retryDelay: 1,
    mailer,
    logPath,
    suppressionsPath: supPath,
  });
  assert.equal(rcptCounts.get('bounce@local.test'), 1, 'suppressed address must not be mailed again');
  assert.equal(rcptCounts.get('soft@local.test'), 6, 'non-suppressed 451 address is attempted again');
  assert.equal(run2.skipped, 2);

  // Disabled switch still classifies/logs hard bounce without retrying or suppressing
  const supPathOff = join(dir, 'sup-off.jsonl');
  const runOff = await runCampaign({
    recipients: [recipient('bounce@local.test')],
    templateHtml: '<p>Hi</p>',
    subjectTemplate: 'Hi',
    campaignId: 'bounce-off',
    delayMs: 0,
    retryDelay: 1,
    autoSuppressBounces: false,
    mailer,
    logPath: join(dir, 'off.jsonl'),
    suppressionsPath: supPathOff,
  });
  assert.equal(runOff.hardBounced, 1);
  assert.equal(readSuppressions(supPathOff).length, 0);
});

test('runCampaign treats 535 auth and 554 relay denied as fatal and suppresses nothing', async (t) => {
  const dir = workDir();
  const supPath = join(dir, 'sup.jsonl');
  const sink = await startSmtpSink({
    advertiseAuth: true,
    onAuth: () => '535 5.7.8 Incorrect credentials',
  });
  const authMailer = createMailer({
    host: '127.0.0.1',
    port: sink.port,
    secure: false,
    requireTLS: false,
    user: 'desk@local.test',
    pass: 'wrong',
    from: 'Sender <sender@local.test>',
    replyTo: '',
    isLocal: true,
    configured: true,
  });
  t.after(async () => {
    authMailer.close();
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const authSummary = await runCampaign({
    recipients: [recipient('a@local.test'), recipient('b@local.test')],
    templateHtml: '<p>Hi</p>',
    subjectTemplate: 'Hi',
    delayMs: 0,
    retryDelay: 1,
    mailer: authMailer,
    logPath: join(dir, 'auth.jsonl'),
    suppressionsPath: supPath,
  });
  assert.equal(authSummary.stopped, true);
  assert.equal(authSummary.hardBounced, 0);
  assert.equal(readSuppressions(supPath).length, 0);

  const relaySummary = await runCampaign({
    recipients: [recipient('a@local.test'), recipient('b@local.test')],
    templateHtml: '<p>Hi</p>',
    subjectTemplate: 'Hi',
    delayMs: 0,
    retryDelay: 1,
    mailer: { send: async () => ({ success: false, responseCode: 554, response: '554 5.7.1 Relay access denied', error: '554 5.7.1 Relay access denied' }) },
    logPath: join(dir, 'relay.jsonl'),
    suppressionsPath: supPath,
  });
  assert.equal(relaySummary.stopped, true);
  assert.equal(relaySummary.hardBounced, 0);
  assert.equal(readSuppressions(supPath).length, 0);
});
