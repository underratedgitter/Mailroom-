import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv, saveConfig, loadConfig, smtpFileValues } from '../src/lib/config.mjs';
import { resolveSmtpConfig } from '../src/lib/mailer.mjs';

test('parseEnv handles comments, export prefix and quoted values', () => {
  const parsed = parseEnv(`
    # comment
    SMTP_HOST=smtp.example.com
    export SMTP_PORT="587"
    EMAIL_FROM='BCCI <info@example.com>'
    SMTP_PASS="pa\\"ss word"
  `);
  assert.equal(parsed.SMTP_HOST, 'smtp.example.com');
  assert.equal(parsed.SMTP_PORT, '587');
  assert.equal(parsed.EMAIL_FROM, 'BCCI <info@example.com>');
});

test('saveConfig writes atomically with 0600 mode, preserves and deletes keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-cfg-'));
  const cfgPath = join(dir, 'config.env');
  const trackedKeys = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'SMTP_SECURE', 'SMTP_REPLY_TO'];
  const backup = Object.fromEntries(trackedKeys.map((k) => [k, process.env[k]]));

  try {
    for (const k of trackedKeys) delete process.env[k];

    saveConfig(smtpFileValues({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      user: 'user@example.com',
      pass: 'secret pass',
      from: 'User <user@example.com>',
      replyTo: 'reply@example.com',
    }), cfgPath);

    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    const text = readFileSync(cfgPath, 'utf8');
    assert.match(text, /SMTP_SECURE=false/);
    assert.match(text, /SMTP_REPLY_TO=reply@example\.com/);

    // Clear replyTo and keep password when pass is omitted
    saveConfig(smtpFileValues({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      user: 'user@example.com',
      pass: '',
      from: 'User <user@example.com>',
      replyTo: '',
    }), cfgPath);

    const cfg = resolveSmtpConfig();
    assert.equal(cfg.secure, true);
    assert.equal(cfg.pass, 'secretpass');
    assert.equal(cfg.replyTo, '');

    // loadConfig does not override existing process.env values
    process.env.SMTP_HOST = 'override.example.com';
    loadConfig(cfgPath);
    assert.equal(process.env.SMTP_HOST, 'override.example.com');
  } finally {
    for (const k of trackedKeys) {
      if (backup[k] === undefined) delete process.env[k];
      else process.env[k] = backup[k];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveConfig rejects newlines and null bytes so values cannot inject extra keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-cfg-inj-'));
  const cfgPath = join(dir, 'config.env');
  try {
    assert.throws(() => saveConfig({ SMTP_FROM: 'Desk <a@b.test>\nMAILROOM_PASSWORD=hacked' }, cfgPath), /newline|control|invalid/i);
    assert.throws(() => saveConfig({ SMTP_HOST: 'localhost\r\nSMTP_PORT=25' }, cfgPath), /newline|control|invalid/i);
    assert.throws(() => saveConfig({ SMTP_USER: 'a@b.test\0extra' }, cfgPath), /newline|control|invalid|null/i);
    assert.equal(existsSync(cfgPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
