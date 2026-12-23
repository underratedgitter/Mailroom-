import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isAppUrl, isExternalUrl, pickPort, seedWorkspace } from '../desktop/launch.mjs';
import { builderEnv, decideSigning, installerNames, releaseConfig, SIGNING_SECRETS } from '../desktop/scripts/release-plan.mjs';
import { sign } from '../desktop/scripts/sign-windows.mjs';
import { copyApp, placeDependencies } from '../desktop/scripts/stage.mjs';
import { macProblems, windowsProblems } from '../desktop/scripts/verify-release.mjs';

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

const PLATFORMS = /** @type {const} */ (['mac', 'win']);
const allSecrets = (platform) => Object.fromEntries(SIGNING_SECRETS[platform].map((name) => [name, `value of ${name}`]));

test('a release is signed with every secret, unsigned with none, and stops when only some are set', () => {
  for (const platform of PLATFORMS) {
    const all = allSecrets(platform);
    assert.deepEqual(decideSigning(platform, all), { mode: 'signed' });
    assert.deepEqual(decideSigning(platform, {}), { mode: 'unsigned' });
    assert.deepEqual(decideSigning(platform, Object.fromEntries(Object.keys(all).map((name) => [name, '']))), { mode: 'unsigned' }, 'GitHub passes an unset secret as an empty string');
    for (const name of SIGNING_SECRETS[platform]) {
      for (const blank of [undefined, '', ' \n']) {
        const decision = decideSigning(platform, { ...all, [name]: blank });
        assert.equal(decision.mode, 'stop', name);
        assert.ok(decision.reason.includes(name), 'the message names the missing secret');
        assert.ok(!decision.reason.includes('value of'), 'the message never shows a value');
      }
      assert.equal(decideSigning(platform, { [name]: 'x' }).mode, 'stop', `${name} alone`);
    }
  }
  assert.deepEqual(decideSigning('win', allSecrets('mac')), { mode: 'unsigned' }, 'one platform can be signed before the other');
});

test('the release script stops before building when a secret is missing or is not the right kind of file', () => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => ![...SIGNING_SECRETS.mac, ...SIGNING_SECRETS.win].includes(name)));
  const release = (platform, env) => spawnSync(process.execPath, [join(ROOT, 'desktop/scripts/release.mjs'), platform], { encoding: 'utf8', env: { ...clean, ...env }, timeout: 30000 });
  const partial = release('mac', { APPLE_API_KEY_ID: 'only-this-one' });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /Release stopped: .*MAC_CERTIFICATE_P12_BASE64/);
  const wrongFile = release('mac', allSecrets('mac'));
  assert.equal(wrongFile.status, 1);
  assert.match(wrongFile.stderr, /Release stopped: MAC_CERTIFICATE_P12_BASE64 is not a base64-encoded \.p12 file/);
  const noKey = release('mac', { ...allSecrets('mac'), MAC_CERTIFICATE_P12_BASE64: Buffer.from([0x30, 0x82, 1, 2]).toString('base64') });
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /Release stopped: APPLE_API_KEY_P8_BASE64 is not/);
  assert.equal(release('linux', {}).status, 1);
});

test('a signed release refuses unsigned files, an unsigned one says so in its file names', () => {
  const { build, version } = readJson('desktop/package.json');
  const signed = releaseConfig(build, 'signed');
  assert.equal(signed.forceCodeSigning, true);
  assert.ok(!('identity' in signed.mac), 'identity: null would switch Mac signing off');
  assert.equal(signed.mac.notarize, true);
  assert.equal(signed.mac.hardenedRuntime, true);
  assert.equal(signed.win.signtoolOptions.sign, sign);
  assert.deepEqual(signed.win.signtoolOptions.signingHashAlgorithms, ['sha256'], 'one signature per file');
  assert.equal(signed.artifactName, build.artifactName);

  const unsigned = releaseConfig(build, 'unsigned');
  assert.equal(unsigned.mac.identity, null);
  assert.equal(unsigned.win.signtoolOptions, undefined);
  assert.throws(() => releaseConfig(build, undefined), /signing mode/);

  for (const [mode, config] of Object.entries({ signed, unsigned })) {
    assert.equal(config.appId, 'io.github.underratedgitter.mailroom', 'a new id makes Windows install a second copy');
    const named = (os, arch, ext) => config.artifactName.replace('${version}', version).replace('${os}', os).replace('${arch}', arch).replace('${ext}', ext);
    assert.deepEqual(installerNames('mac', version, mode), [named('mac', 'x64', 'dmg'), named('mac', 'arm64', 'dmg')]);
    assert.deepEqual(installerNames('win', version, mode), [named('win', 'x64', 'exe')]);
    assert.equal(installerNames('win', version, mode)[0].includes('unsigned'), mode === 'unsigned');
  }
});

test('electron-builder only sees the signing variables this build needs', () => {
  const env = { PATH: '/bin', CSC_LINK: 'stray', APPLE_ID: 'stray', ...allSecrets('mac'), ...allSecrets('win') };
  assert.deepEqual(builderEnv(env, 'unsigned', {}), { PATH: '/bin', DESKTOP_SIGNING: 'unsigned', CSC_IDENTITY_AUTO_DISCOVERY: 'false' });
  assert.deepEqual(builderEnv(env, 'signed', { CSC_LINK: 'p12' }), { PATH: '/bin', DESKTOP_SIGNING: 'signed', CSC_LINK: 'p12' });
});

test('the hardened runtime is on with one entitlement, for the app and its helpers', () => {
  const { mac } = readJson('desktop/package.json').build;
  assert.equal(mac.hardenedRuntime, true);
  assert.equal(mac.entitlements, 'build/entitlements.mac.plist');
  assert.equal(mac.entitlementsInherit, mac.entitlements, 'unset, electron-builder uses a wider default for the helpers');
  const plist = readFileSync(join(ROOT, 'desktop', mac.entitlements), 'utf8');
  assert.deepEqual([...plist.matchAll(/<key>(.*?)<\/key>\s*<(\w+)\/>/g)].map((match) => [match[1], match[2]]), [['com.apple.security.cs.allow-jit', 'true']]);
});

test('a Mac app passes only with a notarized Developer ID, hardened runtime, timestamp and ticket', () => {
  const good = {
    signature: { status: 0, output: '' },
    details: { status: 0, output: 'Identifier=x\nCodeDirectory v=20500 size=484 flags=0x10000(runtime) hashes=4+7 location=embedded\nTimestamp=1 Dec 2026 at 10:00:00\n' },
    ticket: { status: 0, output: 'The validate action worked!' },
  };
  assert.deepEqual(macProblems(good), []);
  assert.match(macProblems({ ...good, signature: { status: 3, output: 'code failed to satisfy specified code requirement(s)' } }).join(), /Developer ID/);
  assert.match(macProblems({ ...good, ticket: { status: 65, output: 'does not have a ticket stapled to it' } }).join(), /ticket/);
  const adHoc = { status: 0, output: 'CodeDirectory v=20500 size=484 flags=0x2(adhoc) hashes=4+7 location=embedded\nSignature=adhoc\n' };
  assert.equal(macProblems({ ...good, details: adHoc }).length, 2, 'no hardened runtime and no timestamp');
});

test('Windows files pass only when all are validly signed, timestamped and from one publisher', () => {
  const good = { file: 'Mailroom.exe', status: 'Valid', signer: 'CN=Example', timestamper: 'CN=Time' };
  assert.deepEqual(windowsProblems([good, { ...good, file: 'installer.exe' }]), []);
  assert.match(windowsProblems([good, { file: 'elevate.exe', status: 'NotSigned', signer: null, timestamper: null }]).join(), /elevate\.exe: signature is NotSigned/);
  assert.match(windowsProblems([{ ...good, status: 'HashMismatch' }]).join(), /HashMismatch/);
  assert.match(windowsProblems([{ ...good, timestamper: null }]).join(), /timestamp/);
  assert.match(windowsProblems([good, { ...good, signer: 'CN=Someone else' }]).join(), /same publisher/);
});

test('Windows signing replaces the file, waits for a new one-time code, and never reveals the password', { skip: process.platform === 'win32' && 'the stand-in tool is a script' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-signer-'));
  const env = { ...process.env, ...allSecrets('win'), CODE_SIGN_TOOL_PATH: dir };
  const file = join(dir, 'Mailroom Setup.exe');
  const java = join(dir, 'jdk-11.0.2/bin/java.exe');
  const useTool = (body) => {
    writeTree(dir, { 'Mailroom Setup.exe': 'app', 'jdk-11.0.2/bin/java.exe': `#!${process.execPath}
const fs = require('node:fs');
const arg = (name) => process.argv.find((entry) => entry.startsWith('-' + name + '=')).slice(name.length + 2);
const succeed = () => fs.writeFileSync(arg('output_dir_path') + '/Mailroom Setup.exe', fs.readFileSync(arg('input_file_path')) + ' signed by ' + arg('username'));
${body}` });
    chmodSync(java, 0o755);
  };
  try {
    useTool('succeed();');
    await sign({ path: file }, null, { env });
    assert.equal(readFileSync(file, 'utf8'), 'app signed by value of ESIGNER_USERNAME');

    useTool(`if (fs.existsSync('tried')) succeed(); else { fs.writeFileSync('tried', ''); console.log('Error: invalid otp'); }`);
    await sign({ path: file }, null, { env, nextCodeMs: 1 });
    assert.match(readFileSync(file, 'utf8'), /signed/);

    // This tool can print an error and still exit 0, and it can echo its arguments.
    for (const failure of ['console.log("Error: login failed for", process.argv.join(" "));', 'console.error(process.argv.join(" ")); process.exit(1);', 'fs.copyFileSync(arg("input_file_path"), arg("output_dir_path") + "/Mailroom Setup.exe");']) {
      useTool(failure);
      await assert.rejects(sign({ path: file }, null, { env, nextCodeMs: 1 }), (err) => {
        assert.match(err.message, /Windows signing failed for Mailroom Setup\.exe/);
        assert.doesNotMatch(err.message, /value of/);
        return true;
      });
      assert.equal(readFileSync(file, 'utf8'), 'app', 'a failed attempt leaves the file as it was');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('signing secrets reach only the signing step of the hand-started release workflow on main', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/desktop-release.yml'), 'utf8');
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n\n/m, 'no pull request, push or tag starts it');
  assert.match(workflow, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(workflow, /^ {4}environment: desktop-signing$/m);
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.equal(workflow.match(/permissions:/g)?.length, 1, 'no job asks for more');
  assert.match(workflow, /persist-credentials: false/);

  const steps = workflow.slice(workflow.indexOf('    steps:')).split(/\n(?= {6}- )/);
  const used = (text) => [...text.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]);
  assert.equal(used(workflow.slice(0, workflow.indexOf('    steps:'))).length, 0);
  for (const step of steps) {
    const platform = PLATFORMS.find((name) => step.includes(`run: node scripts/release.mjs ${name}\n`));
    assert.deepEqual(used(step), platform ? SIGNING_SECRETS[platform] : [], step.split('\n')[0]);
    if (platform) assert.ok(step.includes(`if: matrix.platform == '${platform}'`));
  }
  const at = (text) => steps.findIndex((step) => step.includes(text));
  assert.ok(at('release.mjs win') < at('verify-release.mjs') && at('verify-release.mjs') < at('upload-artifact'), 'files are kept only after the check');

  const pins = (name) => [...readFileSync(join(ROOT, '.github/workflows', name), 'utf8').matchAll(/uses: (\S+)/g)].map((match) => match[1]);
  assert.deepEqual(pins('desktop-release.yml'), pins('desktop.yml'), 'same actions, same pins');
  for (const pin of pins('desktop-release.yml')) assert.match(pin, /@[0-9a-f]{40}$/);
  for (const name of readdirSync(join(ROOT, '.github/workflows')).filter((entry) => entry !== 'desktop-release.yml')) {
    assert.doesNotMatch(readFileSync(join(ROOT, '.github/workflows', name), 'utf8'), /desktop-signing|ESIGNER_|MAC_CERTIFICATE|APPLE_API/, name);
  }
});

test('the owner guide names every signing secret', () => {
  const guide = readFileSync(join(ROOT, 'docs/desktop-signing.md'), 'utf8');
  for (const name of [...SIGNING_SECRETS.mac, ...SIGNING_SECRETS.win]) assert.ok(guide.includes(`\`${name}\``), name);
});
