import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/smtp-sink.mjs';

const LAUNCHER = fileURLToPath(new URL('../bin/mailroom.mjs', import.meta.url));
const SERVER = fileURLToPath(new URL('../src/gui.mjs', import.meta.url));
const OLD_NODE = fileURLToPath(new URL('./helpers/old-node.mjs', import.meta.url));

test('the launcher says what is missing and what to do next on a first run', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-first-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const child = spawn(process.execPath, [LAUNCHER, '--no-open', '--port', String(port)], {
    cwd: dir,
    env: { PATH: process.env.PATH, MAILROOM_STATE_DIR: join(dir, 'state'), MAILROOM_CONFIG: join(dir, 'none.env') },
  });
  t.after(() => child.kill());
  const out = await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error(`no banner: ${text}`)), 8000);
    child.stdout.on('data', (chunk) => {
      text += chunk;
      if (text.includes('Ctrl+C')) { clearTimeout(timer); resolve(text); }
    });
    child.on('close', () => reject(new Error(`exited early: ${text}`)));
  });
  assert.match(out, /smtp\s+not set up yet/);
  assert.match(out, /Next: open the URL above and connect your mailbox in Settings/);
});

test('starting the server directly also refuses an old Node.js', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-old-node-'));
  try {
    const res = spawnSync(process.execPath, ['--import', OLD_NODE, SERVER], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 8000,
      env: { PATH: process.env.PATH, MAILROOM_STATE_DIR: join(dir, 'state'), MAILROOM_CONFIG: join(dir, 'none.env'), GUI_PORT: '0' },
    });
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /needs Node\.js 20\.6 or later, but this is Node\.js 18\.20\.4/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refusing a passwordless network bind explains how to create a hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-nopass-'));
  try {
    const res = spawnSync(process.execPath, [LAUNCHER, '--doctor'], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, MAILROOM_STATE_DIR: join(dir, 'state'), MAILROOM_CONFIG: join(dir, 'none.env'), GUI_HOST: '0.0.0.0', MAILROOM_ALLOW_INSECURE: '1' },
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /without a password/);
    assert.match(res.stderr, /node src\/lib\/auth\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
