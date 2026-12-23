// Signs Windows files with SSL.com eSigner. The key stays in SSL.com's hardware,
// so no USB token is needed. This is the only file that knows the provider: to
// change it, keep these three exports (and update the secret names in
// .github/workflows/desktop-release.yml and docs/desktop-signing.md).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const WINDOWS_SECRETS = ['ESIGNER_USERNAME', 'ESIGNER_PASSWORD', 'ESIGNER_CREDENTIAL_ID', 'ESIGNER_TOTP_SECRET'];

const TOOL = {
  url: 'https://github.com/SSLcom/CodeSignTool/releases/download/v1.3.2/CodeSignTool-v1.3.2-windows.zip',
  sha256: '4afc32e8b7f79bbe1de7e4e7049aaad4e0f754357613b9bbec0e3052f06fd36b',
  java: 'jdk-11.0.2/bin/java.exe',
  jar: 'jar/code_sign_tool-1.3.2.jar',
};

// One-time codes change every 30 seconds; a refused code needs the next one.
const NEXT_CODE_MS = 31_000;

/**
 * Downloads the pinned signing tool into `dir` and returns the environment that
 * sign() needs.
 * @param {string} dir an empty directory
 * @param {Record<string, string | undefined>} env
 */
export async function prepareWindowsSigning(dir, env) {
  const response = await fetch(TOOL.url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`Could not download the Windows signing tool: HTTP ${response.status}`);
  const zip = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(zip).digest('hex');
  if (actual !== TOOL.sha256) throw new Error(`The Windows signing tool does not match its pinned SHA-256 (got ${actual}). Not running it.`);
  const archive = join(dir, 'tool.zip');
  writeFileSync(archive, zip);
  // Windows' own tar reads zip files; the one Git puts on PATH does not.
  await run(join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', archive, '-C', dir]);
  return { ...Object.fromEntries(WINDOWS_SECRETS.map((name) => [name, env[name]])), CODE_SIGN_TOOL_PATH: dir };
}

/**
 * electron-builder calls this for each file it wants signed. Throws unless the
 * tool produced a new, different file; the exit code alone is not trusted.
 * @param {{ path: string }} file
 * @param {unknown} [_packager]
 * @param {{ env?: Record<string, string | undefined>, nextCodeMs?: number }} [options]
 */
export async function sign({ path }, _packager, { env = process.env, nextCodeMs = NEXT_CODE_MS } = {}) {
  let output = await attempt(path, env);
  if (output !== null && /\botp\b/i.test(output)) {
    await sleep(nextCodeMs);
    output = await attempt(path, env);
  }
  if (output !== null) throw new Error(`Windows signing failed for ${basename(path)}: ${output || 'the signing tool gave no reason'}`);
}

/**
 * Returns null when signed, otherwise the tool's own words with the secrets cut
 * out. The command line holds the password, so it must never reach a message.
 * @param {string} path
 * @param {Record<string, string | undefined>} env
 */
async function attempt(path, env) {
  const toolDir = env.CODE_SIGN_TOOL_PATH;
  if (!toolDir) throw new Error('CODE_SIGN_TOOL_PATH is not set: the Windows signing tool was not prepared.');
  const outDir = mkdtempSync(join(tmpdir(), 'mailroom-sign-'));
  try {
    const { stdout, stderr } = await run(join(toolDir, TOOL.java), [
      '-jar', join(toolDir, TOOL.jar), 'sign',
      `-username=${env.ESIGNER_USERNAME}`,
      `-password=${env.ESIGNER_PASSWORD}`,
      `-credential_id=${env.ESIGNER_CREDENTIAL_ID}`,
      `-totp_secret=${env.ESIGNER_TOTP_SECRET}`,
      `-input_file_path=${path}`,
      `-output_dir_path=${outDir}`,
    ], { cwd: toolDir, env, timeout: 300_000 }).catch((err) => ({ stdout: err.stdout, stderr: `${err.stderr}\n(${err.killed ? 'timed out' : `exit ${err.code}`})` }));
    const signed = join(outDir, basename(path));
    if (existsSync(signed) && !readFileSync(signed).equals(readFileSync(path))) {
      copyFileSync(signed, path);
      return null;
    }
    return redact(`${stdout}\n${stderr}`, env).trim();
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** @param {string} text @param {Record<string, string | undefined>} env */
function redact(text, env) {
  return WINDOWS_SECRETS.reduce((clean, name) => (env[name] ? clean.replaceAll(env[name], '***') : clean), text);
}
