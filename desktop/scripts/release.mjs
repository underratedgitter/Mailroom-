// Builds the installers for a release: node scripts/release.mjs mac|win
// Signed when all of the platform's secrets are set, unsigned (and named so)
// when none are, and an error in between. Run scripts/stage.mjs first.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builderEnv, decideSigning, isPlatform } from './release-plan.mjs';
import { prepareWindowsSigning } from './sign-windows.mjs';

const TARGETS = { mac: ['--mac', 'dmg', '--x64', '--arm64'], win: ['--win', 'nsis', '--x64'] };

/** @param {string} dir @param {Record<string, string | undefined>} env */
function prepareMacSigning(dir, env) {
  const p12 = (env.MAC_CERTIFICATE_P12_BASE64 ?? '').replace(/\s/g, '');
  if (Buffer.from(p12, 'base64')[0] !== 0x30) throw new Error('MAC_CERTIFICATE_P12_BASE64 is not a base64-encoded .p12 file.');
  const key = Buffer.from(env.APPLE_API_KEY_P8_BASE64 ?? '', 'base64').toString('utf8');
  if (!key.includes('-----BEGIN PRIVATE KEY-----')) throw new Error('APPLE_API_KEY_P8_BASE64 is not a base64-encoded .p8 key file.');
  const keyFile = join(dir, 'AuthKey.p8');
  writeFileSync(keyFile, key, { mode: 0o600 });
  return {
    CSC_LINK: p12,
    CSC_KEY_PASSWORD: env.MAC_CERTIFICATE_PASSWORD,
    APPLE_API_KEY: keyFile,
    APPLE_API_KEY_ID: env.APPLE_API_KEY_ID?.trim(),
    APPLE_API_ISSUER: env.APPLE_API_ISSUER?.trim(),
  };
}

const platform = process.argv[2];
const work = mkdtempSync(join(tmpdir(), 'mailroom-release-'));
try {
  if (!isPlatform(platform)) throw new Error('say which platform to build: mac or win.');
  const decision = decideSigning(platform, process.env);
  if (decision.mode === 'stop') throw new Error(decision.reason);
  if (decision.mode === 'unsigned') console.log(`::warning::No ${platform} signing secrets are set, so this build is UNSIGNED and its files are named -unsigned.`);

  const prepare = platform === 'mac' ? prepareMacSigning : prepareWindowsSigning;
  const signing = decision.mode === 'signed' ? await prepare(work, process.env) : {};
  const build = spawnSync(
    process.execPath,
    [createRequire(import.meta.url).resolve('electron-builder/cli.js'), ...TARGETS[platform], '--publish', 'never', '--config', 'scripts/release-config.mjs'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), env: builderEnv(process.env, decision.mode, signing), stdio: 'inherit' },
  );
  if (build.status !== 0) throw new Error(`the ${decision.mode} ${platform} build failed; the reason is above.`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `mode=${decision.mode}\n`);
} catch (err) {
  console.error(`Release stopped: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
