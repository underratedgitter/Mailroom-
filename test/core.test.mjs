import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync, symlinkSync, readdirSync, existsSync, realpathSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  parseCsv,
  parseRecipients,
  parseRecipientsText,
  recipientsToCsv,
  render,
  renderSubject,
  templateVariables,
  attachmentsFor,
  inlineForPreview,
  sentAddresses,
  campaignSummaries,
  campaignDeliveryLists,
  formatReportCsv,
  readLog,
  appendLog,
  addSuppressed,
  logArchives,
  runCampaign,
  emailRe,
  createMailer,
  createPacer,
  defaultLogPath,
  linkWarnings,
  defaultSuppressionPath,
  lockCampaign,
  isTransient,
  isFatal,
  isHardBounce,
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

test('parseRecipientsText takes quotes off a display name and keeps the commas inside it', () => {
  const { recipients } = parseRecipientsText('"Shah, Priya" <priya@example.com>\n\'Raj Patel\' <raj@example.com>\n"Ops" <ops@example.com>');
  assert.deepEqual(recipients.map((r) => [r._email, r._name]), [
    ['priya@example.com', 'Shah, Priya'],
    ['raj@example.com', 'Raj Patel'],
    ['ops@example.com', 'Ops'],
  ]);
});

test('parseRecipientsText strips a matching pair of quotes only, so a quoted nickname stays whole', () => {
  const { recipients } = parseRecipientsText('Pat "PJ" <pj@example.com>\nMary \'Mae\' <mae@example.com>');
  assert.deepEqual(recipients.map((r) => r._name), ['Pat "PJ"', "Mary 'Mae'"]);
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

test('placeholders never resolve to inherited Object.prototype members', () => {
  const rec = { _email: 'a@b.co', _name: 'Priya', _company: 'A', city: 'Bharuch' };
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(render(`[{{${key}}}]`, rec), '[]', key);
    assert.equal(renderSubject(`[{{${key}}}]`, rec), '[]', key);
  }
  assert.equal(render('{{city}}', rec), 'Bharuch');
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

test('a symlink in the assets folder cannot attach or preview a file outside it', () => {
  const dir = workDir();
  try {
    const assets = join(dir, 'assets');
    mkdirSync(assets);
    writeFileSync(join(assets, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    writeFileSync(join(dir, 'secret.txt'), 'top secret');
    symlinkSync(join(dir, 'secret.txt'), join(assets, 'leak.png'));
    const html = '<img src="cid:logo"><img src="cid:leak">';

    assert.deepEqual(attachmentsFor(html, assets).map((a) => a.cid), ['logo']);
    const preview = inlineForPreview(html, assets);
    assert.match(preview, /cid:leak/);
    assert.ok(!preview.includes(Buffer.from('top secret').toString('base64')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renaming an image is picked up without a restart', () => {
  const dir = workDir();
  try {
    writeFileSync(join(dir, 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    assert.equal(attachmentsFor('<img src="cid:logo">', dir).length, 1);

    renameSync(join(dir, 'logo.png'), join(dir, 'Renamed-Logo.png'));
    assert.equal(attachmentsFor('<img src="cid:logo">', dir).length, 0);
    const renamed = attachmentsFor('<img src="cid:Renamed-Logo">', dir);
    assert.equal(renamed.length, 1);
    assert.equal(renamed[0].filename, 'Renamed-Logo.png');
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

test('sends without a campaign name stay apart from a campaign named "(untagged)"', () => {
  const entries = [
    { email: 'unnamed@b.co', status: 'sent', campaign: null, at: '2026-01-01T00:00:00Z' },
    { email: 'named@b.co', status: 'sent', campaign: '(untagged)', at: '2026-01-01T00:00:01Z' },
    { email: 'named2@b.co', status: 'failed', campaign: '(untagged)', at: '2026-01-01T00:00:02Z' },
  ];
  assert.deepEqual(campaignSummaries(entries).map(({ id, untagged, sent, failed }) => ({ id, untagged, sent, failed })), [
    { id: '(untagged)', untagged: false, sent: 1, failed: 1 },
    { id: '(untagged)', untagged: true, sent: 1, failed: 0 },
  ]);
  const sent = (campaign) => campaignDeliveryLists(entries, [], campaign).sent.map((row) => row.email);
  assert.deepEqual(sent('(untagged)'), ['named@b.co']);
  assert.deepEqual(sent(null), ['unnamed@b.co']);
});

test('the send log rotates by size and resume still sees every archive', () => {
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  try {
    const limits = { maxBytes: 300, keep: 3 };
    for (let n = 1; n <= 30; n++) {
      appendLog(logPath, { email: `u${n}@b.co`, status: 'sent', at: 'x', campaign: 'big' }, limits);
    }

    const files = readdirSync(dir).sort();
    assert.deepEqual(files, ['sent.jsonl', 'sent.jsonl.1', 'sent.jsonl.2', 'sent.jsonl.3']);

    // Entries come back oldest first, and the newest ones are in the live file.
    const emails = readLog(logPath).map((e) => e.email);
    assert.equal(emails.at(-1), 'u30@b.co');
    assert.deepEqual(emails, [...emails].sort((a, b) => parseInt(a.slice(1), 10) - parseInt(b.slice(1), 10)));
    assert.ok(sentAddresses(readLog(logPath), 'big').has('u30@b.co'));
    assert.ok(readFileSync(logPath, 'utf8').length < 300 + 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('log rotation drops only archives beyond the retention count and is off at 0 bytes', () => {
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  try {
    // A leftover from when more archives were kept, plus an unrelated file.
    for (const name of ['sent.jsonl.1', 'sent.jsonl.2', 'sent.jsonl.7', 'sent.jsonl.bak']) {
      writeFileSync(join(dir, name), '{"email":"old@b.co","status":"sent"}\n');
    }
    appendLog(logPath, { email: 'a@b.co', status: 'sent' }, { maxBytes: 1, keep: 2 });
    appendLog(logPath, { email: 'b@b.co', status: 'sent' }, { maxBytes: 1, keep: 2 });

    assert.deepEqual(logArchives(logPath).map((a) => a.n), [2, 1]);
    assert.ok(readdirSync(dir).includes('sent.jsonl.bak'));
    assert.ok(!readdirSync(dir).includes('sent.jsonl.7'));

    appendLog(logPath, { email: 'c@b.co', status: 'sent' }, { maxBytes: 0, keep: 2 });
    appendLog(logPath, { email: 'd@b.co', status: 'sent' }, { maxBytes: 0, keep: 2 });
    assert.equal(logArchives(logPath).length, 2, 'maxBytes 0 never rotates');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the rotation limits come from SEND_LOG_MAX_BYTES and SEND_LOG_KEEP', () => {
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  const saved = { max: process.env.SEND_LOG_MAX_BYTES, keep: process.env.SEND_LOG_KEEP };
  try {
    process.env.SEND_LOG_MAX_BYTES = '100';
    process.env.SEND_LOG_KEEP = '1';
    for (let n = 0; n < 10; n++) appendLog(logPath, { email: `u${n}@b.co`, status: 'sent' });
    assert.deepEqual(readdirSync(dir).sort(), ['sent.jsonl', 'sent.jsonl.1']);
  } finally {
    for (const [key, value] of [['SEND_LOG_MAX_BYTES', saved.max], ['SEND_LOG_KEEP', saved.keep]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a send log that cannot be written stops the run with a plain message', async () => {
  const dir = workDir();
  try {
    let count = 0;
    await assert.rejects(runCampaign({
      recipients: [recipient('a@b.co'), recipient('b@c.co')],
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 0,
      mailer: { send: async () => { count++; return { success: true }; } },
      logPath: join(dir, 'missing-folder', 'sent.jsonl'),
      onEvent: () => {},
    }), /Cannot write the send log .*sent\.jsonl/);
    assert.equal(count, 0, 'must stop before mailing anyone it cannot record');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCampaign reports how many recipients were never attempted when stopped', async () => {
  const dir = workDir();
  try {
    let count = 0;
    const summary = await runCampaign({
      recipients: [1, 2, 3, 4].map((n) => recipient(`u${n}@b.co`)),
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 0,
      mailer: { send: async () => { count++; return { success: true }; } },
      logPath: join(dir, 'stop.jsonl'),
      shouldStop: () => count >= 2,
      onEvent: () => {},
    });
    assert.equal(summary.stopped, true);
    assert.equal(summary.remaining, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const recipient = (email) => ({ _email: email, _name: 'Name', _company: 'Co' });

test('runCampaign rechecks suppression during retry backoff and throttling', async (t) => {
  const dir = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const email = 'opt-out@example.test';
  const suppressionPath = join(dir, 'suppressed.csv');
  const logPath = join(dir, 'send.jsonl');
  const addresses = [];
  let outcomesDuringBackoff;
  const options = {
    recipients: [recipient(email)],
    templateHtml: 'x',
    subjectTemplate: 'x',
    delayMs: 0,
    logPath,
    suppressionPath,
  };
  const retry = await runCampaign({
    ...options,
    retryDelay: 20,
    mailer: { send: async ({ to }) => {
      addresses.push(to);
      setTimeout(() => {
        outcomesDuringBackoff = readLog(logPath);
        addSuppressed(suppressionPath, [to], 'unsubscribe');
      }, 0);
      return { success: false, error: 'temporary rejection', responseCode: 451, uncertain: false };
    } },
  });
  assert.deepEqual(addresses, [email]);
  assert.equal(retry.suppressed, 1);
  assert.equal(retry.failed, 0);
  assert.deepEqual(outcomesDuringBackoff, []);

  const throttled = 'throttled@example.test';
  appendLog(logPath, { email: 'previous@example.test', status: 'sent', at: new Date(Date.now() - 3_600_000 + 1500).toISOString() });
  const throttle = await runCampaign({
    ...options,
    recipients: [recipient(throttled)],
    limits: { perHour: 1, perDomainPerHour: 0 },
    mailer: { send: async ({ to }) => { addresses.push(to); return { success: true }; } },
    onEvent: (event) => {
      if (event.type === 'throttle') addSuppressed(suppressionPath, [throttled], 'unsubscribe');
    },
  });
  assert.deepEqual(addresses, [email]);
  assert.equal(throttle.suppressed, 1);
});

test('runCampaign holds an accepted recipient on resume after the outcome log write fails', async (t) => {
  const dir = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'send.jsonl');
  const email = 'accepted@example.test';
  const addresses = [];
  const options = {
    recipients: [recipient(email), recipient('next@example.test')],
    templateHtml: 'x',
    subjectTemplate: 'x',
    campaignId: 'resume',
    delayMs: 0,
    logPath,
    suppressionPath: join(dir, 'suppressed.csv'),
    mailer: { send: async ({ to }) => {
      addresses.push(to);
      if (addresses.length === 1) mkdirSync(logPath);
      return { success: true, messageId: 'smtp-accepted' };
    } },
  };
  await assert.rejects(runCampaign(options), /Cannot write the send log/);
  rmSync(logPath, { recursive: true });
  writeFileSync(logPath, '{"email":');
  assert.deepEqual(readLog(logPath).map(({ email, status }) => [email, status]), [[email, 'uncertain']]);
  const result = await runCampaign(options);
  assert.deepEqual(addresses, [email, 'next@example.test']);
  assert.equal(result.skipped, 1);
  assert.equal(result.sent, 1);
  assert.equal(readLog(logPath).filter((entry) => entry.status === 'uncertain').length, 1);
});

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
    assert.deepEqual(fatal.failures, [{ email: 'a@b.co', error: 'Daily user sending limit exceeded' }]);
    assert.equal(readLog(join(dir, 'fatal.jsonl')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs one recipient against a mailer that always fails with `failure`; resolves the attempt count and summary. */
async function attemptsFor(failure) {
  let attempts = 0;
  const summary = await runCampaign({
    recipients: [recipient('a@b.co')],
    templateHtml: 'x',
    subjectTemplate: 'x',
    delayMs: 0,
    retryDelay: 1,
    mailer: { send: async () => { attempts++; return { success: false, ...failure }; } },
    onEvent: () => {},
  });
  return { attempts, summary };
}

/** Runs `addresses` against `reply(address, attempt)`, logging to a temporary file. */
async function runReplies(addresses, reply, options = {}) {
  const dir = workDir();
  const calls = [];
  const events = [];
  try {
    const logPath = join(dir, 'sent.jsonl');
    const summary = await runCampaign({
      recipients: addresses.map(recipient),
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 0,
      retryDelay: 1,
      suppressionPath: join(dir, 'suppressed.csv'),
      logPath,
      onEvent: (event) => events.push(event),
      ...options,
      mailer: {
        send: async ({ to }) => {
          calls.push(to);
          return reply(to, calls.filter((address) => address === to).length);
        },
      },
    });
    return { summary, calls, events, log: readLog(logPath) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const smtpReply = (response, command = 'RCPT TO') => ({
  success: false,
  uncertain: false,
  error: response,
  response,
  responseCode: Number(response.slice(0, 3)),
  code: command === 'RCPT TO' ? 'EENVELOPE' : 'EMESSAGE',
  command,
});
const accepted = { success: true, messageId: '<id@b.co>' };

test('a policy block on the message stops the campaign at once', async () => {
  const { summary, calls, events } = await runReplies(['a@a.co', 'b@b.co'], () => smtpReply('550-5.7.26 Unauthenticated email is not accepted', 'DATA'));
  assert.deepEqual(calls, ['a@a.co']);
  assert.deepEqual([summary.stopped, summary.failed, summary.remaining], [true, 1, 1]);
  assert.equal(events.filter((event) => event.type === 'fatal').length, 1);
});

test('policy refusals from three recipient domains stop the campaign, one domain alone does not', async () => {
  const blocked = () => smtpReply('550 5.7.1 Blocked by policy');
  const many = await runReplies(['a@a.co', 'b@b.co', 'c@c.co', 'd@d.co'], blocked);
  assert.deepEqual(many.calls, ['a@a.co', 'b@b.co', 'c@c.co']);
  assert.deepEqual([many.summary.stopped, many.summary.remaining], [true, 1]);
  assert.match(many.events.find((event) => event.type === 'fatal').error, /policy/);

  const oneDomain = await runReplies(['a@a.co', 'b@a.co', 'c@a.co', 'd@a.co'], blocked);
  assert.deepEqual([oneDomain.summary.stopped, oneDomain.summary.failed], [false, 4]);

  const accepting = await runReplies(['a@a.co', 'b@b.co', 'ok@ok.co', 'c@c.co', 'd@d.co'], (to) => (to === 'ok@ok.co' ? accepted : blocked()));
  assert.deepEqual([accepting.summary.stopped, accepting.summary.sent, accepting.summary.failed], [false, 1, 4]);
});

test('a full mailbox is retried after the rest of the list', async () => {
  const { summary, calls, events, log } = await runReplies(
    ['full@a.co', 'b@b.co'],
    (to, attempt) => (to === 'full@a.co' && attempt < 3 ? smtpReply('452-4.2.2 The recipient is out of storage') : accepted),
    { mailboxFullDelays: [1000, 100] },
  );
  assert.deepEqual(calls, ['full@a.co', 'b@b.co', 'full@a.co', 'full@a.co']);
  assert.deepEqual([summary.sent, summary.failed, summary.remaining], [2, 0, 0]);
  assert.deepEqual(events.filter((event) => event.type === 'throttle').map(({ email, scope }) => [email, scope]), [['full@a.co', 'mailbox-full'], ['full@a.co', 'mailbox-full']]);
  assert.deepEqual(log.map(({ email, status }) => [email, status]), [['b@b.co', 'sent'], ['full@a.co', 'sent']]);
});

test('a mailbox that stays full fails once, and stopping the wait leaves it for a resume', async () => {
  const full = () => smtpReply('452 4.2.2 Mailbox full');
  const gaveUp = await runReplies(['full@a.co'], full, { mailboxFullDelays: [1, 1] });
  assert.equal(gaveUp.calls.length, 3);
  assert.deepEqual([gaveUp.summary.failed, gaveUp.summary.stopped, gaveUp.log.length], [1, false, 1]);

  let stop = false;
  const stopped = await runReplies(['full@a.co'], full, {
    onEvent: (event) => { if (event.type === 'throttle') stop = true; },
    shouldStop: () => stop,
  });
  assert.equal(stopped.calls.length, 1);
  assert.deepEqual([stopped.summary.stopped, stopped.summary.remaining, stopped.log.length], [true, 1, 0]);
});

test('a 421 reply pauses the campaign for the long throttle delay before each retry', async () => {
  const { summary, calls, events } = await runReplies(
    ['a@a.co'],
    (_to, attempt) => (attempt < 3 ? smtpReply('421 4.7.0 Too many messages, slow down') : accepted),
    { throttleDelays: [30, 60] },
  );
  assert.equal(calls.length, 3);
  assert.equal(summary.sent, 1);
  assert.deepEqual(events.filter((event) => event.type === 'throttle').map(({ scope, waitMs }) => [scope, waitMs]), [['server', 30], ['server', 60]]);
});

test('a low hourly ceiling spaces the messages and says so', async () => {
  let stop = false;
  const events = [];
  const { summary } = await runReplies(Array.from({ length: 12 }, (_, i) => `r${i}@a.co`), () => accepted, {
    limits: { perHour: 20, perDomainPerHour: 0 },
    onEvent: (event) => { events.push(event); if (event.type === 'throttle') stop = true; },
    shouldStop: () => stop,
  });
  assert.deepEqual([summary.sent, summary.remaining], [10, 2]);
  assert.equal(events.find((event) => event.type === 'throttle').scope, 'pace');
});

test('the pacer bursts at the chosen delay, then spreads messages under the hourly ceiling', () => {
  let now = 0;
  const pacer = createPacer({ perHour: 100, delayMs: 1000, now: () => now, random: () => 0.5 });
  const sentAt = [];
  while (now < 3 * 3600000) {
    sentAt.push(now);
    now += pacer.gap();
  }
  assert.equal(sentAt[5] - sentAt[4], 1000);
  assert.equal(Math.round(sentAt[60] - sentAt[59]), 40000);
  for (const start of sentAt) {
    assert.ok(sentAt.filter((at) => at >= start && at < start + 3600000).length <= 100, `more than 100 in the hour from ${start}`);
  }
});

test('the pacer counts messages already sent this hour, varies the gap, and has no pace without a ceiling', () => {
  const resumed = createPacer({ perHour: 100, delayMs: 0, sentLastHour: 50, now: () => 0 });
  assert.ok(resumed.gap() >= 40000);
  const gapFor = (random) => createPacer({ perHour: 0, delayMs: 4000, now: () => 0, random: () => random }).gap();
  assert.deepEqual([gapFor(0), gapFor(0.5), gapFor(1)], [3000, 4000, 5000]);
});

test('a permanent rejection is not retried because the address echoed in it contains "rate" or "421"', async () => {
  const echoed = 'Recipient rate421@example.com rejected: no such user';
  assert.equal((await attemptsFor({ error: echoed, responseCode: 550 })).attempts, 1);
  assert.equal((await attemptsFor({ error: echoed, code: 'EENVELOPE' })).attempts, 1);
  // No structured code: the text heuristic still applies.
  assert.equal((await attemptsFor({ error: 'Too many connections, rate limited' })).attempts, 3);
});

test('a 4xx reply or a network error code is retried whatever the message says', async () => {
  assert.equal((await attemptsFor({ error: 'Mailbox busy', responseCode: 451 })).attempts, 3);
  assert.equal((await attemptsFor({ error: 'read failed', code: 'ECONNRESET' })).attempts, 3);
  assert.equal((await attemptsFor({ error: 'read failed', code: 'ETIMEDOUT' })).attempts, 3);
  assert.equal((await attemptsFor({ error: 'read failed', code: 'ESOCKET' })).attempts, 3);
});

test('EAUTH stops the run even when the message does not say "authentication"', async () => {
  const { attempts, summary } = await attemptsFor({ error: 'Invalid login: 535 credentials rejected', code: 'EAUTH' });
  assert.equal(attempts, 1);
  assert.equal(summary.stopped, true);
});

test('createMailer reports the SMTP reply code of a rejection', async () => {
  const sink = await startSmtpSink({ rcpt: (addr) => (addr.includes('rate421') ? '550 5.1.1 no such user' : null) });
  const mailer = createMailer({ host: '127.0.0.1', port: sink.port, secure: false, requireTLS: false, from: 'me@x.co' });
  try {
    const result = await mailer.send({ to: 'rate421@example.com', subject: 's', html: 'x' });
    assert.equal(result.success, false);
    assert.equal(result.responseCode, 550);
    assert.equal(result.code, 'EENVELOPE');
  } finally {
    mailer.close();
    await sink.close();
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

test('an address the mailer would split or rewrite is invalid, not mailed to someone else', () => {
  // nodemailer reads "a,b@x.com" as two recipients and "a<b@x.com" as b@x.com,
  // so the address that was validated, de-duplicated and logged is not the
  // one that receives the message.
  for (const bad of ['a,b@x.com', 'a;b@x.com', 'a<b@x.com', 'a@x.com>', 'x@y.com,z.org', '"a"@x.com', 'a(b)@x.com']) {
    assert.equal(emailRe.test(bad), false, bad);
  }
  for (const good of ['first.last+tag@sub.example.co.uk', "o'brien@example.com", 'a_b-c@x.io']) {
    assert.equal(emailRe.test(good), true, good);
  }

  const parsed = parseRecipients('email,name\n"a,b@x.com",A\nok@x.com,Ok\n');
  assert.deepEqual(parsed.recipients.map((r) => r._email), ['ok@x.com']);
  assert.equal(parsed.invalid, 1);
});

/** Runs a campaign through a real mailer against a local SMTP sink; resolves what the run left behind. */
async function campaignAgainstSink({ sink: sinkOptions, addresses, run = {} }) {
  const sink = await startSmtpSink(sinkOptions);
  const mailer = createMailer({ host: '127.0.0.1', port: sink.port, secure: false, requireTLS: false, from: 'me@x.co', ...run.cfg });
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  const suppressionPath = join(dir, 'suppressed.csv');
  try {
    const summary = await runCampaign({
      recipients: addresses.map(recipient),
      templateHtml: 'x',
      subjectTemplate: 'x',
      delayMs: 0,
      retryDelay: 1,
      mailboxFullDelays: [1, 1],
      throttleDelays: [1, 1],
      limits: { perHour: 0, perDomainPerHour: 0 },
      mailer,
      logPath,
      suppressionPath,
      onEvent: () => {},
      ...run.options,
    });
    return {
      summary,
      messages: sink.messages,
      connections: sink.connectionCount(),
      open: sink.openCount(),
      log: readLog(logPath),
      suppressed: existsSync(suppressionPath) ? readFileSync(suppressionPath, 'utf8') : '',
    };
  } finally {
    mailer.close();
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a refused recipient is judged on its own and never halts the campaign', async () => {
  // Each reply mentions words the old text match treated as account-level.
  const replies = [
    (addr) => `452 4.2.2 <${addr}> mailbox over quota`,
    (addr) => `550 5.2.1 <${addr}> account disabled`,
    (addr) => `550 5.7.1 <${addr}> authentication required`,
  ];
  for (const reply of replies) {
    const { summary, messages } = await campaignAgainstSink({
      sink: { rcpt: (addr) => (addr.includes('full') ? reply(addr) : null) },
      addresses: ['full@example.test', 'ok@example.test'],
    });
    assert.equal(summary.stopped, false, reply('x'));
    assert.deepEqual([summary.sent, summary.failed], [1, 1]);
    assert.equal(messages.length, 1);
  }
});

test('an address with "quota" or "disabled" in it does not stop the run when it is refused', async () => {
  const { summary } = await campaignAgainstSink({
    sink: { rcpt: (addr) => (addr.includes('quota') ? `550 5.1.1 <${addr}> no such user` : null) },
    addresses: ['quota-account-disabled@example.test', 'ok@example.test'],
  });
  assert.equal(summary.stopped, false);
  assert.equal(summary.sent, 1);
});

test('a sender-stage quota refusal still stops the run', async () => {
  const { summary, messages } = await campaignAgainstSink({
    sink: { mail: () => '550 5.4.5 Daily user sending quota exceeded' },
    addresses: ['a@example.test', 'b@example.test'],
  });
  assert.equal(summary.stopped, true);
  assert.equal(summary.failed, 1);
  assert.equal(messages.length, 0);
});

test('a timeout after the message was streamed is logged as uncertain, never retried, and skipped on resume', async () => {
  const dir = workDir();
  const logPath = join(dir, 'sent.jsonl');
  const sink = await startSmtpSink({ stall: (envelope) => envelope.to.some((to) => to.includes('hung')) });
  const mailer = createMailer({ host: '127.0.0.1', port: sink.port, secure: false, requireTLS: false, from: 'me@x.co', socketTimeout: 400 });
  const events = [];
  const options = {
    recipients: ['hung@example.test', 'ok@example.test'].map(recipient),
    templateHtml: 'x',
    subjectTemplate: 'x',
    campaignId: 'c1',
    delayMs: 0,
    retryDelay: 1,
    limits: { perHour: 0, perDomainPerHour: 0 },
    mailer,
    logPath,
    suppressionPath: join(dir, 'suppressed.csv'),
    onEvent: (event) => events.push(event),
  };
  try {
    const first = await runCampaign(options);
    // The server took the message of "hung" and never answered; sending it again would duplicate it.
    assert.equal(sink.messages.filter((m) => m.to.some((to) => to.includes('hung'))).length, 1);
    assert.equal(first.sent, 1);
    assert.equal(first.failed, 0);
    assert.deepEqual(first.uncertain.map((u) => u.email), ['hung@example.test']);
    assert.equal(first.remaining, 0);
    assert.ok(events.some((e) => e.type === 'progress' && e.status === 'uncertain' && e.email === 'hung@example.test'));
    assert.deepEqual(readLog(logPath).filter((e) => e.status === 'uncertain').map((e) => e.email), ['hung@example.test']);

    const again = await runCampaign({ ...options, alreadySent: sentAddresses(readLog(logPath), 'c1') });
    assert.equal(sink.messages.filter((m) => m.to.some((to) => to.includes('hung'))).length, 1);
    assert.equal(again.sent, 0);
    assert.equal(again.skipped, 2);
    assert.ok(events.some((e) => e.type === 'progress' && e.status === 'skip' && e.reason === 'uncertain'));
  } finally {
    mailer.close();
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a timeout before the message was streamed is still retried', async () => {
  let attempts = 0;
  const summary = await runCampaign({
    recipients: [recipient('a@b.co')],
    templateHtml: 'x',
    subjectTemplate: 'x',
    delayMs: 0,
    retryDelay: 1,
    mailer: { send: async () => { attempts++; return { success: false, error: 'Timeout', code: 'ETIMEDOUT' }; } },
    onEvent: () => {},
  });
  assert.equal(attempts, 3);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.uncertain, []);
});

test('the socket timeout is long enough for a slow server to answer the DATA command', () => {
  const mailer = createMailer({ host: '127.0.0.1', port: 1, secure: false, requireTLS: false, from: 'me@x.co' });
  try {
    assert.ok(mailer.getTransport().transporter.options.socketTimeout >= 120000);
  } finally {
    mailer.close();
  }
});

test('refused recipients do not abandon open connections; a dropped link is recovered with a fresh pool', async () => {
  // Every refusal used to orphan the pool, leaving its connection open for good.
  const refused = await campaignAgainstSink({
    sink: { rcpt: (addr) => (addr.includes('bad') ? '550 5.1.1 no such user' : null) },
    addresses: [...Array.from({ length: 8 }, (_, i) => `bad${i}@example.test`), 'ok@example.test'],
  });
  assert.equal(refused.summary.sent, 1);
  assert.equal(refused.summary.failed, 8);
  assert.ok(refused.open <= 3, `${refused.open} connections left open`);

  let dropped = false;
  const unavailable = await campaignAgainstSink({
    sink: { rcpt: () => (dropped ? null : ((dropped = true), '421 4.7.0 try again later')) },
    addresses: ['one@example.test', 'two@example.test'],
  });
  assert.equal(unavailable.summary.sent, 2);
  assert.ok(unavailable.open <= 3);
});

/** Resolves `started()` once the mailer is sending, and finishes only when `release()` is called. */
function gatedMailer() {
  let release;
  let started;
  const open = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { started = resolve; });
  return {
    reached,
    release,
    mailer: { send: async () => { started(); await open; return { success: true }; } },
  };
}

const campaignOptions = (dir, mailer, extra = {}) => ({
  recipients: [recipient('a@b.co')],
  templateHtml: 'x',
  subjectTemplate: 'x',
  delayMs: 0,
  limits: { perHour: 0, perDomainPerHour: 0 },
  suppressionPath: join(dir, 'suppressed.csv'),
  logPath: join(dir, 'sent.jsonl'),
  mailer,
  onEvent: () => {},
  ...extra,
});

test('a second campaign on the same send log is refused while the first runs, and allowed after', async () => {
  const dir = workDir();
  try {
    const gate = gatedMailer();
    const first = runCampaign(campaignOptions(dir, gate.mailer));
    await gate.reached;

    await assert.rejects(
      runCampaign(campaignOptions(dir, { send: async () => ({ success: true }) })),
      /already sending/,
    );

    gate.release();
    assert.equal((await first).sent, 1);

    const third = await runCampaign(campaignOptions(dir, { send: async () => ({ success: true }) }));
    assert.equal(third.sent, 1);
    assert.equal(existsSync(join(dir, 'sent.jsonl.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a campaign refreshes an explicit sent snapshot from the locked log', async (t) => {
  const dir = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mailer = { send: async ({ to }) => { delivered.push(to); return { success: true }; } };
  const delivered = [];
  const campaignId = 'locked-resume';
  const alreadySent = new Set(['retained@example.test']);
  const options = campaignOptions(dir, mailer, { campaignId, alreadySent });

  await runCampaign(options);
  const resumed = await runCampaign({
    ...options, recipients: [recipient('a@b.co'), recipient('retained@example.test'), recipient('new@example.test')],
  });

  assert.deepEqual(delivered, ['a@b.co', 'new@example.test']);
  assert.equal(resumed.skipped, 2);
  assert.deepEqual([...alreadySent], ['retained@example.test']);
});

test('a suppression storage failure stops subsequent campaign deliveries', async (t) => {
  const dir = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const suppressionDir = join(dir, 'data');
  const suppressionPath = join(suppressionDir, 'suppressed.csv');
  mkdirSync(suppressionDir);
  writeFileSync(suppressionPath, 'email\nblocked@example.test\n');
  const delivered = [];
  const mailer = { send: async ({ to }) => {
    delivered.push(to);
    if (delivered.length === 1) {
      renameSync(suppressionDir, join(dir, 'saved-data'));
      writeFileSync(suppressionDir, 'storage unavailable');
    }
    return { success: true };
  } };

  await assert.rejects(runCampaign(campaignOptions(dir, mailer, {
    suppressionPath, recipients: [recipient('first@example.test'), recipient('blocked@example.test')],
  })), /Cannot read the suppression list/);
  assert.deepEqual(delivered, ['first@example.test']);
});

test('a lock left by a process that is gone does not block a campaign', async () => {
  const dir = workDir();
  try {
    const gone = spawnSync(process.execPath, ['-e', '0']);
    assert.equal(gone.status, 0);
    const lock = join(dir, 'sent.jsonl.lock');
    writeFileSync(lock, JSON.stringify({ pid: gone.pid, token: 'old', at: new Date().toISOString() }));
    assert.equal((await runCampaign(campaignOptions(dir, { send: async () => ({ success: true }) }))).sent, 1);

    // After a restart the new process can reuse the old pid (a container's node is always pid 1).
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'from-an-earlier-run', at: new Date().toISOString() }));
    assert.equal((await runCampaign(campaignOptions(dir, { send: async () => ({ success: true }) }))).sent, 1);

    writeFileSync(lock, 'not json');
    assert.equal((await runCampaign(campaignOptions(dir, { send: async () => ({ success: true }) }))).sent, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two processes finding the same stale lock cannot both take it', () => {
  const dir = workDir();
  const realKill = process.kill;
  /** @type {(() => void) | undefined} */
  let faster;
  try {
    const gone = spawnSync(process.execPath, ['-e', '0']);
    const logPath = join(dir, 'sent.jsonl');
    writeFileSync(`${logPath}.lock`, JSON.stringify({ pid: gone.pid, token: 'old', at: new Date().toISOString() }));
    // While this caller decides the lock is stale, another process takes it first.
    process.kill = (pid, signal) => {
      process.kill = realKill;
      faster = lockCampaign(logPath);
      return realKill(pid, signal);
    };
    assert.throws(() => lockCampaign(logPath), /already sending/);
    assert.ok(faster, 'the faster process held the lock');
    assert.equal(JSON.parse(readFileSync(`${logPath}.lock`, 'utf8')).pid, process.pid);
  } finally {
    process.kill = realKill;
    faster?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a takeover marker left by a process that died mid-takeover does not block the lock', async () => {
  const dir = workDir();
  try {
    const gone = spawnSync(process.execPath, ['-e', '0']);
    const lock = join(dir, 'sent.jsonl.lock');
    writeFileSync(lock, JSON.stringify({ pid: gone.pid, token: 'old', at: new Date().toISOString() }));
    const marker = `${lock}.takeover`;
    writeFileSync(marker, String(gone.pid));
    const old = new Date(Date.now() - 60000);
    utimesSync(marker, old, old);
    assert.equal((await runCampaign(campaignOptions(dir, { send: async () => ({ success: true }) }))).sent, 1);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SMTP failures are classified by their structured fields before any message text', () => {
  const rcpt = { code: 'EENVELOPE', command: 'RCPT TO' };
  // Retry: a connection-level code or a 4xx reply, and never a 5xx that merely echoes "421".
  assert.equal(isTransient({ error: 'x', responseCode: 421 }), true);
  assert.equal(isTransient({ error: 'x', code: 'ECONNRESET' }), true);
  assert.equal(isTransient('Connection timeout'), true);
  assert.equal(isTransient({ error: '550 rate421@example.com', responseCode: 550 }), false);
  assert.equal(isTransient({ error: 'rate limited', code: 'EENVELOPE' }), false);
  assert.equal(isTransient({ error: 'x', code: 'EAUTH' }), false);
  assert.equal(isTransient('mailbox unavailable'), false);

  // Halt the run: bad credentials or an account-wide limit, but not one recipient's full mailbox.
  assert.equal(isFatal({ error: 'x', code: 'EAUTH' }), true);
  assert.equal(isFatal({ error: '550 5.4.5 Daily user sending limit exceeded', command: 'DATA', responseCode: 550 }), true);
  assert.equal(isFatal({ error: '552 over quota', ...rcpt }), false);

  // Suppress: the recipient's server says the mailbox cannot exist (5.1.x) or is disabled (5.2.1), at RCPT only.
  const bounce = (responseCode, response, extra = rcpt) => isHardBounce({ ...extra, responseCode, response });
  assert.equal(bounce(550, '550 5.1.1 no such user'), true);
  assert.equal(bounce(550, '550-5.1.1 The email account does not exist\n550 5.1.1 more'), true);
  assert.equal(bounce(550, '550 5.2.1 mailbox disabled'), true);
  assert.equal(bounce(550, '550 5.7.1 blocked by policy'), false);
  assert.equal(bounce(552, '552 5.2.2 mailbox full'), false);
  assert.equal(bounce(450, '450 4.1.1 try again later'), false);
  assert.equal(bounce(550, '550 5.1.1 x', { command: 'DATA' }), false);
});

test('the default log and suppression paths belong to the install, not the working directory', () => {
  const here = process.cwd();
  const elsewhere = mkdtempSync(join(tmpdir(), 'mailroom-cwd-'));
  try {
    process.chdir(elsewhere);
    const log = defaultLogPath({});
    const suppression = defaultSuppressionPath({});
    assert.ok(log.endsWith(join('logs', 'sent.jsonl')) && !log.startsWith(realpathSync(elsewhere)), log);
    assert.ok(suppression.endsWith(join('data', 'suppressed.csv')) && !suppression.startsWith(realpathSync(elsewhere)), suppression);
    assert.equal(defaultLogPath({ SEND_LOG: 'mine/sent.jsonl' }), join(realpathSync(elsewhere), 'mine', 'sent.jsonl'));
    assert.equal(defaultSuppressionPath({ SUPPRESSION_FILE: 'mine/s.csv' }), join(realpathSync(elsewhere), 'mine', 's.csv'));
  } finally {
    process.chdir(here);
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('parseCsv refuses an unclosed quote instead of swallowing the rows after it', () => {
  const csv = 'email,name\na@b.co,Ann\nb@b.co,"Bob\nc@b.co,Cy\nd@b.co,Di\n';
  assert.throws(() => parseCsv(csv), /Unclosed quote starting on line 3/);
  assert.throws(() => parseRecipients(csv), /Unclosed quote starting on line 3/);
  // A quote that closes after spanning lines is fine.
  assert.equal(parseCsv('email,note\na@b.co,"one\ntwo"\nb@b.co,x\n').length, 2);
});

test('a value that starts with an apostrophe before a formula character survives a save and reload', () => {
  const originals = [{ _email: 'a@example.com', _name: "'=Prefixed", _company: "'+91 98765" }];
  const { recipients } = parseRecipients(recipientsToCsv(originals));
  assert.deepEqual(recipients.map((r) => [r._name, r._company]), [["'=Prefixed", "'+91 98765"]]);
});

test('several leading apostrophes before a formula character survive a save and reload', () => {
  const originals = [{ _email: 'a@example.com', _name: "''=Twice", _company: "'''-5" }];
  const { recipients } = parseRecipients(recipientsToCsv(originals));
  assert.deepEqual(recipients.map((r) => [r._name, r._company]), [["''=Twice", "'''-5"]]);
});

test('a saved recipient list cannot carry a spreadsheet formula, and reads back unchanged', () => {
  const originals = [
    { _email: '+tag@example.com', _name: '=HYPERLINK("http://evil.example","click")', _company: '@SUM(A1:A9)' },
    { _email: 'b@example.com', _name: '-2+3', _company: 'Plain Co' },
  ];
  const csv = recipientsToCsv(originals);
  for (const row of parseCsv(csv)) {
    for (const value of Object.values(row)) assert.doesNotMatch(value, /^[=+\-@]/, value);
  }
  const { recipients } = parseRecipients(csv);
  assert.deepEqual(recipients.map((r) => [r._email, r._name, r._company]), originals.map((r) => [r._email, r._name, r._company]));
});

test('a recipient the server says does not exist is suppressed as a hard bounce; other refusals are not', async () => {
  const replies = {
    'gone@': '550 5.1.1 <gone@example.test>: user unknown',
    'off@': '550 5.2.1 <off@example.test>: mailbox disabled',
    'policy@': '550 5.7.1 <policy@example.test>: rejected by policy',
    'busy@': '450 4.2.1 <busy@example.test>: mailbox busy',
  };
  const { summary, log, suppressed } = await campaignAgainstSink({
    sink: { rcpt: (addr) => Object.entries(replies).find(([key]) => addr.includes(key))?.[1] ?? null },
    addresses: ['gone@example.test', 'off@example.test', 'policy@example.test', 'busy@example.test', 'ok@example.test'],
  });

  assert.equal(summary.failed, 4);
  assert.equal(summary.sent, 1);
  const rows = suppressed.trim().split('\n').slice(1).map((line) => line.split(',').slice(0, 2));
  assert.deepEqual(rows, [['gone@example.test', 'hard-bounce'], ['off@example.test', 'hard-bounce']]);

  const codes = Object.fromEntries(log.filter((e) => e.status === 'failed').map((e) => [e.email, e.responseCode]));
  assert.deepEqual(codes, {
    'gone@example.test': 550,
    'off@example.test': 550,
    'policy@example.test': 550,
    'busy@example.test': 450,
  });
});

const unsubscribeConfig = { from: 'Desk <desk@news.example.org>' };

test('{{unsubscribe_url}} is the recipient-specific link the unsubscribe header uses', () => {
  const tpl = '<a href="{{unsubscribe_url}}">Unsubscribe</a>';
  const rec = { _email: 'a+b@example.test', _name: '', _company: '' };

  assert.equal(render(tpl, rec, unsubscribeConfig), '<a href="mailto:desk@news.example.org?subject=unsubscribe">Unsubscribe</a>');
  assert.match(render(tpl, rec, { ...unsubscribeConfig, replyTo: 'Help <help@news.example.org>' }), /href="mailto:help@news\.example\.org\?subject=unsubscribe"/);
  assert.match(render(tpl, rec, { ...unsubscribeConfig, replyTo: 'help@news.example.org', unsubscribeMailto: 'stop@news.example.org' }), /href="mailto:stop@news\.example\.org\?/);
  assert.match(render(tpl, rec, { ...unsubscribeConfig, unsubscribeUrl: 'https://news.example.org/u?e={email}' }), /href="https:\/\/news\.example\.org\/u\?e=a%2Bb%40example\.test"/);
  // With no configuration the link is empty rather than invented.
  assert.equal(render(tpl, rec), '<a href="">Unsubscribe</a>');
  // A column of the same name cannot override it.
  assert.match(render(tpl, { ...rec, unsubscribe_url: 'https://evil.example' }, unsubscribeConfig), /mailto:desk@/);
});

test('linkWarnings flags dead links and a missing unsubscribe link', () => {
  const codes = (html, options) => linkWarnings(html, options).map((w) => w.code).sort();
  assert.deepEqual(codes('<a href="https://x.example/">x</a> <a href="mailto:a@x.example?subject=Unsubscribe">u</a>'), []);
  assert.deepEqual(codes('<a href="#preview-only-unsubscribe">u</a>'), ['placeholder-link']);
  assert.deepEqual(codes('<a href="#top">x</a> <a href="mailto:a@x.example?subject=unsubscribe">u</a>'), ['placeholder-link']);
  assert.deepEqual(codes('<a href="">x</a> <a href="https://x.example/unsubscribe">u</a>'), ['placeholder-link']);
  assert.deepEqual(codes('<a href="/unsubscribe_from_list">u</a> <a href="//x.example/y">y</a>'), ['relative-link']);
  assert.deepEqual(codes('<a href="https://x.example/">x</a>'), ['no-unsubscribe']);
  assert.deepEqual(codes('<p>no links at all</p>'), ['no-unsubscribe']);
  // A hosted one-click URL need not say "unsubscribe" in it.
  assert.deepEqual(codes('<a href="https://x.example/u/7">u</a>', { unsubscribe: 'https://x.example/u/7' }), []);
  assert.match(linkWarnings('<a href="#x">u</a>')[0].message, /#x/);
});

test('every bundled template ships a working unsubscribe link and no dead links', () => {
  const rec = { _email: 'a@example.test', _name: 'A', _company: 'Co' };
  const dir = fileURLToPath(new URL('../templates', import.meta.url));
  const names = readdirSync(dir).filter((name) => name.endsWith('.html'));
  assert.ok(names.length >= 2);
  for (const name of names) {
    const html = render(readFileSync(join(dir, name), 'utf8'), rec, unsubscribeConfig);
    assert.deepEqual(linkWarnings(html), [], name);
  }
});

test('runCampaign gives each recipient their own unsubscribe link', async () => {
  const bodies = [];
  await runCampaign({
    recipients: [recipient('a@b.co'), recipient('c@d.co')],
    templateHtml: '<a href="{{unsubscribe_url}}">u</a>',
    subjectTemplate: 'x',
    delayMs: 0,
    limits: { perHour: 0, perDomainPerHour: 0 },
    mailer: { cfg: { from: 'me@x.co', unsubscribeUrl: 'https://x.co/u?e={email}' }, send: async ({ html }) => { bodies.push(html); return { success: true }; } },
    onEvent: () => {},
  });
  assert.deepEqual(bodies, ['<a href="https://x.co/u?e=a%40b.co">u</a>', '<a href="https://x.co/u?e=c%40d.co">u</a>']);
});

test('the To header shows the recipient\'s name when there is one, and a name cannot add headers', async () => {
  const rec = (email, name) => ({ _email: email, _name: name, _company: '' });
  const { messages } = await campaignAgainstSink({
    sink: {},
    addresses: [],
    run: {
      options: {
        recipients: [
          rec('a@example.test', 'Priya Shah'),
          rec('b@example.test', 'Shah, Raj'),
          rec('c@example.test', ''),
          rec('d@example.test', 'Eve\r\nBcc: victim@example.test'),
        ],
      },
    },
  });
  const header = (message) => message.data.split('\r\n\r\n')[0];

  assert.equal(messages.length, 4);
  assert.match(header(messages[0]), /^To: Priya Shah <a@example\.test>$/m);
  assert.match(header(messages[1]), /^To: "Shah, Raj" <b@example\.test>$/m);
  assert.match(header(messages[2]), /^To: c@example\.test$/m);
  assert.doesNotMatch(header(messages[3]), /^Bcc:/im);
  assert.deepEqual(messages[3].to, ['<d@example.test>']);
});

test('campaignDeliveryLists computes latest sent, failed, and unsent (excluding suppressed and uncertain)', () => {
  const recipients = [
    { _email: 'sent@example.com', _name: 'Sent User', _company: 'Acme' },
    { _email: 'retried@example.com', _name: 'Retried User', _company: 'Beta' },
    { _email: 'failed@example.com', _name: '=cmd|"/c calc"!A0', _company: 'Co' },
    { _email: 'uncertain@example.com', _name: 'Uncertain', _company: 'Co' },
    { _email: 'suppressed@example.com', _name: 'Opted Out', _company: 'Co' },
    { _email: 'pending@example.com', _name: 'Pending', _company: 'Gamma' },
  ];
  const entries = [
    { email: 'sent@example.com', status: 'sent', campaign: 'c1', at: '2026-11-27T01:00:00Z' },
    { email: 'retried@example.com', status: 'failed', error: '451 temporary', responseCode: 451, campaign: 'c1', at: '2026-11-27T01:00:01Z' },
    { email: 'retried@example.com', status: 'sent', campaign: 'c1', at: '2026-11-27T01:05:00Z' },
    { email: 'failed@example.com', status: 'failed', error: '550 5.1.1 unknown', responseCode: 550, campaign: 'c1', at: '2026-11-27T01:01:00Z' },
    { email: 'uncertain@example.com', status: 'uncertain', error: 'timeout', campaign: 'c1', at: '2026-11-27T01:02:00Z' },
    { email: 'other@example.com', status: 'sent', campaign: 'other', at: '2026-11-27T01:03:00Z' },
  ];
  const suppressed = new Set(['suppressed@example.com']);
  const lists = campaignDeliveryLists(entries, recipients, 'c1', suppressed);

  assert.deepEqual(lists.sent.map((r) => r.email), ['sent@example.com', 'retried@example.com']);
  assert.deepEqual(lists.failed.map((r) => [r.email, r.responseCode, r.error]), [
    ['failed@example.com', 550, '550 5.1.1 unknown'],
  ]);
  // Suppressed, sent, and uncertain recipients are excluded from unsent; failed + pending remain eligible.
  assert.deepEqual(lists.unsent.map((r) => r._email), ['failed@example.com', 'pending@example.com']);
});

test('formatReportCsv neutralises spreadsheet formula cells and escapes RFC 4180 quotes', () => {
  const csv = formatReportCsv([
    { email: 'a@example.com', name: '=1+1', company: '+cmd|x', error: '-bad', at: '@now' },
    { email: 'b@example.com', name: 'Shah, "Priya"', company: '\tTab\nLine', error: '\rCR', at: 'ok' },
  ], [
    { key: 'email', label: 'email' },
    { key: 'name', label: 'name' },
    { key: 'company', label: 'company' },
    { key: 'error', label: 'error' },
    { key: 'at', label: 'at' },
  ]);

  assert.equal(
    csv,
    'email,name,company,error,at\n'
    + 'a@example.com,\'=1+1,\'+cmd|x,\'-bad,\'@now\n'
    + 'b@example.com,"Shah, ""Priya""","\'\tTab\nLine","\'\rCR",ok\n',
  );
});

test('parseCsv picks a tab delimiter from the header line, so commas in cells do not hide it', () => {
  const rows = parseCsv('email\tname\tcompany\na@b.co\tPriya\tAcme, Inc.\n');
  assert.deepEqual(rows, [{ email: 'a@b.co', name: 'Priya', company: 'Acme, Inc.' }]);
  const parsed = parseRecipients('email\tname\tcompany\na@b.co\tPriya\tAcme, Inc.\n');
  assert.deepEqual(parsed.recipients.map((r) => r._email), ['a@b.co']);
});

test('parseRecipientsText counts a line with two named addresses as invalid instead of dropping one', () => {
  const parsed = parseRecipientsText('Priya <p@example.test>, Bob <b@example.test>\nok@example.test');
  assert.deepEqual(parsed.recipients.map((r) => r._email), ['ok@example.test']);
  assert.equal(parsed.invalid, 1);
});
