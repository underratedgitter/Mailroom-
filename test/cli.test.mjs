import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = 'templates/bcci-connect.html';

function runCli(args, env = process.env) {
  return new Promise((resolveDone) => {
    const child = spawn(process.execPath, ['src/send.mjs', ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolveDone({ status: code, stdout, stderr }));
  });
}

test('CLI --help prints usage and exits 0', async () => {
  const res = await runCli(['--help']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--csv/);
  assert.match(res.stdout, /--suppressions/);
});

test('CLI --test works without --csv', async (t) => {
  const sink = await startSmtpSink();
  t.after(() => sink.close());

  const res = await runCli([
    '--html', TEMPLATE,
    '--subject', 'Preview {{name}}',
    '--test', 'tester@example.com',
  ], {
    ...process.env,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(sink.port),
    SMTP_USER: 'desk@local.test',
    SMTP_PASS: 'x',
    EMAIL_FROM: 'Desk <desk@local.test>',
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(sink.messages.length, 1);
  assert.match(sink.messages[0].data, /Subject: Preview /);
});

test('CLI --limit applies after alreadySent and SIGINT stops cleanly', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-cli-'));
  const csvPath = join(dir, 'list.csv');
  const logPath = join(dir, 'sent.jsonl');
  const supPath = join(dir, 'suppressions.jsonl');
  writeFileSync(csvPath, 'email,name,company\na@x.co,A,Co\nb@x.co,B,Co\nc@x.co,C,Co\nd@x.co,D,Co\n');
  t.after(async () => {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(sink.port),
    SMTP_USER: 'desk@local.test',
    SMTP_PASS: 'x',
    EMAIL_FROM: 'Desk <desk@local.test>',
  };

  const run1 = await runCli([
    '--csv', csvPath, '--html', TEMPLATE, '--subject', 'Hi {{name}}',
    '--campaign', 'cli-batch', '--limit', '2', '--delay', '0', '--log', logPath, '--suppressions', supPath, '--send',
  ], env);
  assert.equal(run1.status, 0, run1.stderr || run1.stdout);
  assert.equal(sink.messages.length, 2);

  const run2 = await runCli([
    '--csv', csvPath, '--html', TEMPLATE, '--subject', 'Hi {{name}}',
    '--campaign', 'cli-batch', '--limit', '1', '--delay', '0', '--log', logPath, '--suppressions', supPath, '--send',
  ], env);
  assert.equal(run2.status, 0, run2.stderr || run2.stdout);
  assert.equal(sink.messages.length, 3);
  assert.match(sink.messages[2].data, /Subject: Hi C/);

  const child = spawn(process.execPath, [
    'src/send.mjs', '--csv', csvPath, '--html', TEMPLATE, '--subject', 'Hi {{name}}',
    '--campaign', 'cli-sigint', '--delay', '5000', '--log', logPath, '--suppressions', supPath, '--send',
  ], { cwd: ROOT, env });

  let out = '';
  let interrupted = false;
  child.stdout.on('data', (chunk) => {
    out += chunk;
    if (!interrupted && out.includes('sent   a@x.co')) {
      interrupted = true;
      child.kill('SIGINT');
    }
  });

  const code = await new Promise((resolveDone) => child.on('close', resolveDone));
  assert.ok(interrupted, 'expected first message to send before SIGINT');
  assert.equal(code, 1);
  assert.equal(sink.messages.length, 4);
  const logLines = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logLines.filter((l) => l.campaign === 'cli-sigint' && l.status === 'sent').length, 1);
});

test('CLI rejects invalid --limit and --delay values instead of sending to everyone', async () => {
  const resBadLimit = await runCli([
    '--csv', 'data/recipients.example.csv',
    '--html', TEMPLATE,
    '--subject', 'Hi',
    '--limit', '5O',
  ]);
  assert.equal(resBadLimit.status, 1);
  assert.match(resBadLimit.stderr, /--limit must be a positive whole number/i);

  const resZeroLimit = await runCli([
    '--csv', 'data/recipients.example.csv',
    '--html', TEMPLATE,
    '--subject', 'Hi',
    '--limit', '0',
  ]);
  assert.equal(resZeroLimit.status, 1);
  assert.match(resZeroLimit.stderr, /--limit must be a positive whole number/i);

  const resBadDelay = await runCli([
    '--csv', 'data/recipients.example.csv',
    '--html', TEMPLATE,
    '--subject', 'Hi',
    '--delay', 'fast',
  ]);
  assert.equal(resBadDelay.status, 1);
  assert.match(resBadDelay.stderr, /--delay must be a non-negative whole number/i);
});

test('CLI refuses --send when template uses {{unsubscribe_url}} without unsubscribe config', async (t) => {
  const sink = await startSmtpSink();
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-cli-unsub-'));
  const tplPath = join(dir, 'unsub.html');
  writeFileSync(tplPath, '<p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>');
  t.after(async () => {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const res = await runCli([
    '--csv', 'data/recipients.example.csv',
    '--html', tplPath,
    '--subject', 'Hi',
    '--send',
  ], {
    ...process.env,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(sink.port),
    SMTP_USER: 'desk@local.test',
    SMTP_PASS: 'x',
    EMAIL_FROM: 'Desk <desk@local.test>',
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /unsubscribe_url/i);
  assert.equal(sink.messages.length, 0);
});
