import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/smtp-sink.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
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

test('a new state folder gets the bundled templates only, and keeps its own edits', async (t) => {
  // Its own copy of the app: another Mailroom may work in the install folder,
  // and reading templates while it saves or deletes them stopped the start.
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-seed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'app');
  for (const name of ['bin', 'src', 'public', 'package.json']) cpSync(join(ROOT, name), join(app, name), { recursive: true });
  const bundled = ['example-announcement.html', 'example-newsletter.html'];
  for (const name of bundled) cpSync(join(ROOT, 'templates', name), join(app, 'templates', name));
  symlinkSync(join(ROOT, 'node_modules'), join(app, 'node_modules'), 'junction');
  writeFileSync(join(app, 'templates', 'own.html'), '<p>belongs to the other Mailroom</p>');

  const state = join(dir, 'state');
  const port = await freePort();
  const doctor = () => spawnSync(process.execPath, [join(app, 'bin', 'mailroom.mjs'), '--doctor', '--port', String(port)], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, MAILROOM_STATE_DIR: state, MAILROOM_CONFIG: join(dir, 'none.env') },
  });
  const first = doctor();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.deepEqual(readdirSync(join(state, 'templates')).sort(), bundled);
  assert.equal(first.stdout.match(/were not copied/g)?.length, 1, first.stdout);
  assert.doesNotMatch(first.stdout + first.stderr, /own\.html/);

  writeFileSync(join(state, 'templates', bundled[0]), 'edited');
  const second = doctor();
  assert.equal(second.status, 0);
  assert.equal(readFileSync(join(state, 'templates', bundled[0]), 'utf8'), 'edited');
  assert.doesNotMatch(second.stdout, /were not copied/);

  rmSync(join(app, 'templates', 'own.html'));
  rmSync(state, { recursive: true });
  assert.doesNotMatch(doctor().stdout, /were not copied/, 'nothing to say about the bundled files');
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
    assert.match(res.stderr, /needs Node\.js 22 or later, but this is Node\.js 18\.20\.4/);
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
