import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeVersionProblem, portProblem } from '../src/lib/preflight.mjs';
import { freePort } from './helpers/smtp-sink.mjs';

const LAUNCHER = fileURLToPath(new URL('../bin/mailroom.mjs', import.meta.url));

/** @param {number} port @returns {Promise<net.Server>} */
const occupy = (port) => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});

test('nodeVersionProblem accepts Node 20.6 and later', () => {
  for (const version of ['20.6.0', '20.19.4', '22.0.0', '24.22.1']) {
    assert.equal(nodeVersionProblem(version), null, version);
  }
});

test('nodeVersionProblem tells an old Node user what to do', () => {
  for (const version of ['18.20.4', '20.5.1', '16.0.0']) {
    const message = nodeVersionProblem(version);
    assert.match(message ?? '', new RegExp(`Node\\.js ${version.replaceAll('.', '\\.')}`), version);
    assert.match(message ?? '', /20\.6 or later/);
    assert.match(message ?? '', /docker/i);
  }
});

test('portProblem is null for a free port and suggests another for a busy one', async (t) => {
  const port = await freePort();
  assert.equal(await portProblem(port, '127.0.0.1'), null);

  const holder = await occupy(port);
  t.after(() => holder.close());
  const message = await portProblem(port, '127.0.0.1');
  assert.match(message ?? '', new RegExp(`Port ${port} is already in use`));
  assert.match(message ?? '', /mailroom --port \d+/);
});

test('--doctor warns when the port is taken and points to the next step', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-doctor-port-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const holder = await occupy(port);
  t.after(() => holder.close());

  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [LAUNCHER, '--doctor'], {
      cwd: dir,
      env: { PATH: process.env.PATH, MAILROOM_STATE_DIR: join(dir, 'state'), GUI_PORT: String(port), MAILROOM_CONFIG: join(dir, 'none.env') },
    });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', (status) => resolve({ status, out }));
  });
  const busy = await run();
  assert.equal(busy.status, 0);
  assert.match(busy.out, new RegExp(`Port ${port} is already in use`));

  holder.close();
  await new Promise((resolve) => holder.once('close', resolve));
  const free = await run();
  assert.match(free.out, new RegExp(`Port ${port} is free`));
  assert.match(free.out, /Next: run mailroom/);
});
