import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = new URL('..', import.meta.url);
const ROOT_PATH = fileURLToPath(ROOT);

test('the npm package ships only the generic example templates', () => {
  const packed = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const paths = JSON.parse(packed.stdout)[0].files.map((file) => file.path);

  const templates = paths.filter((path) => path.startsWith('templates/'));
  assert.ok(templates.includes('templates/example-newsletter.html'));
  assert.ok(templates.includes('templates/example-announcement.html'));
  assert.deepEqual(templates.filter((path) => !/^templates\/example-/.test(path)), []);
});

test('the npm package and Docker image ship the example recipient list, and no other list', () => {
  const packed = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const paths = JSON.parse(packed.stdout)[0].files.map((file) => file.path);
  assert.deepEqual(paths.filter((path) => path.startsWith('data/')), ['data/recipients.example.csv']);

  const rules = readFileSync(new URL('.dockerignore', ROOT), 'utf8').split('\n').map((line) => line.trim());
  assert.ok(rules.indexOf('!data/recipients.example.csv') > rules.indexOf('data/*.csv'), 're-includes the example after the ignore');
  assert.match(readFileSync(new URL('Dockerfile', ROOT), 'utf8'), /^COPY .*data\/recipients\.example\.csv /m);
});

test('the Docker build context keeps every non-example template out of the image', () => {
  const rules = readFileSync(new URL('.dockerignore', ROOT), 'utf8').split('\n').map((line) => line.trim());
  assert.ok(rules.indexOf('templates/*') !== -1, 'ignores templates/*');
  assert.ok(rules.indexOf('!templates/example-*') > rules.indexOf('templates/*'), 're-includes the examples after the ignore');
});

test('shipped code, docs and packaging do not reference removed client templates', () => {
  const client = /bcci|fta-outreach|suraj/i;
  const entries = readdirSync(ROOT_PATH, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(ROOT_PATH.length))
    .filter((path) => !/^(node_modules|\.git|data|logs|test)\/|(^|\/)node_modules\//.test(path) && /\.(mjs|js|json|md|html|css|ya?ml)$|^(Dockerfile|\.dockerignore)$/.test(path));
  assert.ok(entries.length > 20, 'scans the repo');
  assert.deepEqual(entries.filter((path) => client.test(readFileSync(join(ROOT_PATH, path), 'utf8'))), []);
});
