import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isAppUrl, isExternalUrl, pickPort, seedWorkspace } from '../desktop/launch.mjs';
import { copyApp, placeDependencies } from '../desktop/scripts/stage.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

/** @param {string} dir @param {Record<string, string>} files */
function writeTree(dir, files) {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
}

test('a new workspace gets the example template and example list, and never the app owner\'s own files', () => {
  const app = mkdtempSync(join(tmpdir(), 'mailroom-app-'));
  const state = mkdtempSync(join(tmpdir(), 'mailroom-state-'));
  try {
    writeTree(app, {
      'templates/example-a.html': 'a',
      'templates/example-a-assets/logo.png': 'png',
      'templates/client.html': 'private',
      'data/recipients.example.csv': 'email\nx@example.test\n',
      'data/customers.csv': 'secret@example.test\n',
    });
    seedWorkspace(app, state);
    assert.deepEqual(readdirSync(join(state, 'templates')).sort(), ['example-a-assets', 'example-a.html']);
    assert.deepEqual(readdirSync(join(state, 'data')), ['recipients.example.csv']);
  } finally {
    rmSync(app, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('seeding leaves an existing workspace alone, so deleted examples stay deleted and edits survive', () => {
  const app = mkdtempSync(join(tmpdir(), 'mailroom-app-'));
  const state = mkdtempSync(join(tmpdir(), 'mailroom-state-'));
  try {
    writeTree(app, { 'templates/example-a.html': 'shipped', 'data/recipients.example.csv': 'shipped' });
    writeTree(state, { 'templates/mine.html': 'mine', 'data/list.csv': 'mine' });
    seedWorkspace(app, state);
    assert.deepEqual(readdirSync(join(state, 'templates')), ['mine.html']);
    assert.deepEqual(readdirSync(join(state, 'data')), ['list.csv']);
  } finally {
    rmSync(app, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('the window only navigates inside the app; web links and mail links go to the OS, nothing else does', () => {
  const origin = 'http://127.0.0.1:47173';
  assert.equal(isAppUrl(origin + '/', origin), true);
  assert.equal(isAppUrl(origin + '/api/ready?x=1', origin), true);
  assert.equal(isAppUrl('http://127.0.0.1:47174/', origin), false);
  assert.equal(isAppUrl('http://127.0.0.1.evil.test:47173/', origin), false);
  assert.equal(isAppUrl('https://example.test/', origin), false);
  assert.equal(isAppUrl('not a url', origin), false);

  for (const url of ['https://example.test/a', 'http://example.test', 'mailto:a@example.test']) assert.equal(isExternalUrl(url), true, url);
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'ms-msdt:/id', 'smb://host/share', 'not a url', '']) assert.equal(isExternalUrl(url), false, url);
});

test('the app keeps its preferred port when free and falls back to another when it is taken', async () => {
  const first = await pickPort(0);
  assert.ok(first > 0);
  const holder = createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const taken = /** @type {import('node:net').AddressInfo} */ (holder.address()).port;
  try {
    const fallback = await pickPort(taken);
    assert.notEqual(fallback, taken);
    assert.ok(fallback > 0);
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
  assert.equal(await pickPort(taken), taken);
});

test('the staged app tree holds the app and examples, and none of the owner\'s data, logs, settings or templates', () => {
  const dest = mkdtempSync(join(tmpdir(), 'mailroom-stage-'));
  try {
    copyApp(ROOT, dest);
    const all = readdirSync(dest, { recursive: true, encoding: 'utf8' }).map((p) => p.replaceAll('\\', '/'));
    assert.ok(all.includes('src/gui.mjs'));
    assert.ok(all.includes('public/index.html'));
    assert.ok(all.includes('package.json') && all.includes('package-lock.json'));
    assert.ok(all.includes('templates/example-newsletter.html'));
    assert.ok(all.includes('data/recipients.example.csv'));
    assert.deepEqual(all.filter((p) => p.startsWith('data/') && p !== 'data/recipients.example.csv'), []);
    assert.deepEqual(all.filter((p) => p.startsWith('templates/') && !/^templates\/example-/.test(p)), []);
    assert.deepEqual(all.filter((p) => /^(logs|test|desktop|\.git|\.github)(\/|$)|(^|\/)\.env|config\.env|\.pem$|\.key$/.test(p)), []);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test('staged dependencies sit where electron-builder packages them and the server can import them', () => {
  const dest = mkdtempSync(join(tmpdir(), 'mailroom-stage-'));
  try {
    writeTree(dest, { 'src/gui.mjs': "import 'some-dependency';", 'node_modules/some-dependency/package.json': '{"main":"index.js"}', 'node_modules/some-dependency/index.js': '' });
    placeDependencies(dest);
    assert.ok(!existsSync(join(dest, 'node_modules')), 'electron-builder drops a top-level node_modules from extraResources');
    const run = spawnSync(process.execPath, [join(dest, 'src/gui.mjs')], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test('the real server starts from an app tree with an empty workspace and answers /api/ready', () => {
  const run = spawnSync(process.execPath, [join(ROOT, 'desktop/scripts/check-stage.mjs'), ROOT], { encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /desktop app tree ok/);
});

test('the desktop build targets a macOS dmg and a Windows installer, pinned, with no signing secrets in the repo', () => {
  const pkg = readJson('desktop/package.json');
  const root = readJson('package.json');
  assert.equal(pkg.version, root.version, 'desktop version follows the app version');
  assert.deepEqual(pkg.build.mac.target, ['dmg']);
  assert.deepEqual(pkg.build.win.target, ['nsis']);
  assert.equal(pkg.build.mac.identity, null, 'unsigned builds must not hunt for a keychain identity');
  for (const name of ['electron', 'electron-builder']) assert.match(pkg.devDependencies[name], /^\d+\.\d+\.\d+$/, name + ' is pinned exactly');
  assert.equal(pkg.dependencies, undefined, 'nothing is installed into the app bundle besides the staged server');

  const config = JSON.stringify(pkg.build);
  assert.doesNotMatch(config, /certificate|cscLink|cscKey|password|notariz|"sign"/i, 'signing is supplied by the builder at release time');
  assert.deepEqual(pkg.build.extraResources, [{ from: 'stage/mailroom', to: 'mailroom' }]);
  assert.deepEqual(pkg.build.files, ['main.mjs', 'launch.mjs', 'package.json']);

  const workflow = readFileSync(join(ROOT, '.github/workflows/desktop.yml'), 'utf8');
  assert.doesNotMatch(workflow, /secrets\./, 'CI builds unsigned artifacts and holds no keys');
  assert.match(workflow, /CSC_IDENTITY_AUTO_DISCOVERY: 'false'/);
  assert.match(workflow, /macos-latest/);
  assert.match(workflow, /windows-latest/);
  assert.match(workflow, /verify:stage -- \$\{\{ matrix\.packaged \}\}/, 'CI starts the server from the packaged app, not only the staged copy');
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
});

test('the desktop folder never reaches the npm package or the Docker image', () => {
  assert.ok(!readJson('package.json').files.some((entry) => entry.startsWith('desktop')));
  assert.ok(readFileSync(join(ROOT, '.dockerignore'), 'utf8').split('\n').includes('desktop'));
  assert.ok(existsSync(join(ROOT, 'desktop/package-lock.json')));
});
