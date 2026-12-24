// Copies the app into stage/mailroom and installs its production
// dependencies there. electron-builder ships that folder as resources/mailroom.
// An explicit allowlist, so the owner's data/, logs/, settings and templates
// can never end up inside an installer.
import { cpSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} root the Mailroom checkout
 * @param {string} dest the folder to fill
 */
export function copyApp(root, dest) {
  for (const entry of ['src', 'public', 'package.json', 'package-lock.json']) {
    cpSync(join(root, entry), join(dest, entry), { recursive: true });
  }
  mkdirSync(join(dest, 'templates'), { recursive: true });
  for (const name of readdirSync(join(root, 'templates')).filter((entry) => entry.startsWith('example-'))) {
    cpSync(join(root, 'templates', name), join(dest, 'templates', name), { recursive: true });
  }
  mkdirSync(join(dest, 'data'), { recursive: true });
  cpSync(join(root, 'data', 'recipients.example.csv'), join(dest, 'data', 'recipients.example.csv'));
}

/**
 * electron-builder leaves out a node_modules folder at the top of an
 * extraResources folder, so the dependencies go one level down, next to the
 * code that imports them.
 * @param {string} dest the staged app
 */
export function placeDependencies(dest) {
  renameSync(join(dest, 'node_modules'), join(dest, 'src', 'node_modules'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = dirname(fileURLToPath(import.meta.url));
  const dest = join(here, '..', 'stage', 'mailroom');
  rmSync(join(here, '..', 'stage'), { recursive: true, force: true });
  copyApp(join(here, '..', '..'), dest);
  execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: dest,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  placeDependencies(dest);
}
