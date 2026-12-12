#!/usr/bin/env node
/**
 * mailroom — start the local Mailroom server.
 *
 *   mailroom                 bind 127.0.0.1:4173 and open the browser
 *   mailroom --port 5000     another port
 *   mailroom --no-open       do not open a browser
 *   mailroom --host 0.0.0.0  expose on the network (set MAILROOM_PASSWORD!)
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeVersionProblem, portProblem } from '../src/lib/preflight.mjs';

const oldNode = nodeVersionProblem();
if (oldNode) {
  console.error(`\n  ${oldNode}\n`);
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

const args = process.argv.slice(2);
const opts = { open: true, doctor: false };

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--help' || arg === '-h') {
    console.log(`\n  Mailroom ${version}\n
  Usage: mailroom [options]

    --port <n>      port to listen on (default 4173, or $GUI_PORT)
    --host <addr>   interface to bind (default 127.0.0.1, or $GUI_HOST)
    --no-open       do not open a browser
    --open          open a browser (default when one is available)
    --doctor        check configuration and storage without starting the server
    --version       print the version
    --help          this message

  Settings are stored in ./.env or ~/.mailroom/config.env and can be
  changed in the browser. Set MAILROOM_PASSWORD before exposing the
  server beyond loopback.

  HTTPS is enabled by pointing MAILROOM_TLS_CERT and MAILROOM_TLS_KEY at
  PEM files. A non-loopback bind over plain HTTP is refused unless
  MAILROOM_ALLOW_INSECURE=1 is set (e.g. behind a trusted TLS proxy).\n`);
    process.exit(0);
  }
  if (arg === '--version' || arg === '-v') {
    console.log(version);
    process.exit(0);
  }
  if (arg === '--doctor') { opts.doctor = true; continue; }
  if (arg === '--no-open') { opts.open = false; continue; }
  if (arg === '--open') { opts.open = true; continue; }
  if (arg === '--port' || arg === '--host') {
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) {
      console.error(`${arg} needs a value (try --help)`);
      process.exit(1);
    }
    process.env[arg === '--port' ? 'GUI_PORT' : 'GUI_HOST'] = value;
    continue;
  }
  console.error(`Unknown option: ${arg} (try --help)`);
  process.exit(1);
}

// Set before importing: the server reads these at module load.
const { checkServerSetup, startServer, tlsEnabled } = await import('../src/gui.mjs');
const { resolveConfigPath } = await import('../src/lib/config.mjs');
const { resolveSmtpConfig } = await import('../src/lib/core.mjs');
const { missingSmtpFields } = await import('../src/lib/mailer.mjs');
const { errMsg } = await import('../src/lib/errors.mjs');

if (opts.doctor) {
  try {
    const { stateRoot, smtpConfigured } = checkServerSetup();
    console.log('Setup checks passed.');
    console.log(`Config: ${resolveConfigPath()}`);
    console.log(`State: ${stateRoot}`);
    console.log(smtpConfigured ? 'SMTP settings are present.' : 'SMTP setup is pending. Open Settings to connect a mailbox.');
    const port = Number(process.env.GUI_PORT || 4173);
    const busy = await portProblem(port, process.env.GUI_HOST || '127.0.0.1');
    console.log(busy ?? `Port ${port} is free.`);
    console.log('Next: run mailroom to start the server.');
  } catch (err) {
    console.error(errMsg(err));
    process.exitCode = 1;
  }
  process.exit(process.exitCode || 0);
}

/** @type {import('node:net').AddressInfo | string | null} */
let address = null;
try {
  address = await startServer();
} catch (err) {
  console.error(`\n  ${errMsg(err)}\n`);
  process.exit(1);
}

const port = typeof address === 'object' && address ? address.port : Number(process.env.GUI_PORT || 4173);
const host = process.env.GUI_HOST || '127.0.0.1';
const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
const scheme = tlsEnabled ? 'https' : 'http';
const url = `${scheme}://${shownHost}:${port}/`;

console.log(`\n  Mailroom ${version}`);
console.log(`  ─────────────`);
console.log(`  url       ${url}`);
console.log(`  config    ${resolveConfigPath()}`);
const smtp = resolveSmtpConfig();
console.log(smtp.configured
  ? `  smtp      ${smtp.host}:${smtp.port} (configured)`
  : `  smtp      not set up yet (missing ${missingSmtpFields(smtp).join(', ')})`);
console.log(smtp.configured
  ? '\n  Next: open the URL above, then pick a template and recipients.'
  : '\n  Next: open the URL above and connect your mailbox in Settings.');
console.log(`\n  Ctrl+C to stop.\n`);

if (opts.open) openBrowser(url);

/** @param {string} target */
function openBrowser(target) {
  const [command, argv] = process.platform === 'darwin'
    ? ['open', [target]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', target]]
      : ['xdg-open', [target]];

  try {
    const child = spawn(command, argv, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // No browser on this machine — the URL above is enough.
  }
}
