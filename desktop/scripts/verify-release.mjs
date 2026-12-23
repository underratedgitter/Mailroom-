// Checks a signed release after it is built: node scripts/verify-release.mjs mac|win
// It needs no secrets and looks at the finished files, not at what the build said.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installerNames, isPlatform } from './release-plan.mjs';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));

// Apple's marker for a "Developer ID Application" certificate, plus Apple's
// notarization. It does not depend on Gatekeeper being switched on.
const NOTARIZED_DEVELOPER_ID = '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and notarized';

/** @typedef {{ status: number | null, output: string }} Result */

/**
 * What is wrong with a macOS app, from the output of Apple's own tools.
 * @param {{ signature: Result, details: Result, ticket: Result }} checks
 */
export function macProblems({ signature, details, ticket }) {
  const problems = [];
  if (signature.status !== 0) problems.push(`not signed with a Developer ID and notarized: ${signature.output.trim()}`);
  if (!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b/m.test(details.output)) problems.push('the hardened runtime is off');
  if (!/^Timestamp=/m.test(details.output)) problems.push('the signature has no secure timestamp');
  if (ticket.status !== 0) problems.push(`no notarization ticket is attached: ${ticket.output.trim()}`);
  return problems;
}

/**
 * What is wrong with a set of Windows files, from Get-AuthenticodeSignature.
 * @param {{ file: string, status: string, signer: string | null, timestamper: string | null }[]} files
 */
export function windowsProblems(files) {
  const problems = files.flatMap(({ file, status, signer, timestamper }) => {
    if (status !== 'Valid' || !signer) return [`${file}: signature is ${status}`];
    return timestamper ? [] : [`${file}: the signature has no timestamp, so it would stop working when the certificate expires`];
  });
  if (new Set(files.map((entry) => entry.signer)).size > 1) problems.push('the files are not all signed by the same publisher');
  return problems;
}

/** @param {string} command @param {string[]} args @param {Record<string, string>} [env] @returns {Result & { stdout: string }} */
function tool(command, args, env = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr, stdout: result.stdout };
}

/** @param {string} app */
export function checkMacApp(app) {
  return macProblems({
    signature: tool('codesign', ['--verify', '--deep', '--strict', `-R${NOTARIZED_DEVELOPER_ID}`, app]),
    details: tool('codesign', ['--display', '--verbose=2', app]),
    ticket: tool('xcrun', ['stapler', 'validate', app]),
  });
}

/** Checks the app people will copy out of the disk image. @param {string} dmg */
function checkDmg(dmg) {
  const mount = mkdtempSync(join(tmpdir(), 'mailroom-dmg-'));
  const attached = tool('hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-mountpoint', mount]);
  if (attached.status !== 0) throw new Error(`could not open ${basename(dmg)}: ${attached.output.trim()}`);
  try {
    return checkMacApp(join(mount, 'Mailroom.app')).map((problem) => `${basename(dmg)}: ${problem}`);
  } finally {
    tool('hdiutil', ['detach', mount, '-force']);
    rmSync(mount, { recursive: true, force: true });
  }
}

/** @param {string} installer @param {string} appDir */
function checkWindows(installer, appDir) {
  const apps = readdirSync(appDir, { recursive: true, encoding: 'utf8' }).filter((name) => name.toLowerCase().endsWith('.exe'));
  if (!apps.includes('Mailroom.exe')) throw new Error(`Mailroom.exe is not in ${appDir}`);
  const script = `$ErrorActionPreference = 'Stop'
ConvertTo-Json -AsArray @($env:CHECK_FILES | ConvertFrom-Json | ForEach-Object {
  $s = Get-AuthenticodeSignature -LiteralPath $_
  @{ file = $_; status = $s.Status.ToString(); signer = $s.SignerCertificate.Subject; timestamper = $s.TimeStamperCertificate.Subject }
})`;
  const files = JSON.stringify([installer, ...apps.map((name) => join(appDir, name))]);
  const result = tool('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { CHECK_FILES: files });
  if (result.status !== 0) throw new Error(`could not read the Windows signatures: ${result.output.trim()}`);
  return windowsProblems(JSON.parse(result.stdout));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const platform = process.argv[2];
    if (!isPlatform(platform)) throw new Error('say which platform to check: mac or win.');
    const { version } = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
    const dist = join(DESKTOP, 'dist');
    const installers = installerNames(platform, version, 'signed');
    const problems = platform === 'mac'
      ? installers.flatMap((name) => checkDmg(join(dist, name)))
      : checkWindows(join(dist, installers[0]), join(dist, 'win-unpacked'));
    if (problems.length > 0) throw new Error(`do not ship these files.\n- ${problems.join('\n- ')}`);
    console.log(`Signature check passed: ${installers.join(', ')}`);
  } catch (err) {
    console.error(`Signature check failed: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  }
}
