import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PASSWORD_VARS = ['MAILROOM_PASSWORD', 'MAILROOM_PASSWORD_HASH', 'GUI_PASSWORD'];
const hasCompose = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;

/** @param {Record<string, string>} vars @returns {import('node:child_process').SpawnSyncReturns<string>} */
function validate(vars) {
  const env = { ...process.env };
  for (const name of PASSWORD_VARS) delete env[name];
  return spawnSync('docker', ['compose', '--env-file', '/dev/null', 'config', '--quiet'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...env, ...vars },
  });
}

test('Compose refuses to start without a password and says how to set one', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  const res = validate({});
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Set MAILROOM_PASSWORD or MAILROOM_PASSWORD_HASH/);
});

test('Compose accepts any one of the password variables', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  for (const name of PASSWORD_VARS) {
    const res = validate({ [name]: 'synthetic-password' });
    assert.equal(res.status, 0, `${name}: ${res.stderr}`);
  }
});
