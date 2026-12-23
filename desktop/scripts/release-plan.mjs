// Decides whether a release build is signed, unsigned or stopped, and turns the
// answer into electron-builder settings. No file or network access, so the
// rules can be tested without any account.
import { WINDOWS_SECRETS, sign } from './sign-windows.mjs';

/** @typedef {'mac' | 'win'} Platform */
/** @typedef {Record<string, string | undefined>} Env */

/** The GitHub secrets each platform needs. docs/desktop-signing.md explains them. */
export const SIGNING_SECRETS = {
  mac: ['MAC_CERTIFICATE_P12_BASE64', 'MAC_CERTIFICATE_PASSWORD', 'APPLE_API_KEY_P8_BASE64', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'],
  win: WINDOWS_SECRETS,
};

/** Everything electron-builder reads by itself to find a certificate or an Apple account. */
const BUILDER_SIGNING_VARS = [
  'CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'CSC_KEYCHAIN', 'CSC_IDENTITY_AUTO_DISCOVERY', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD',
  'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID',
  'APPLE_KEYCHAIN', 'APPLE_KEYCHAIN_PROFILE',
];

/** @param {string | undefined} value @returns {value is Platform} */
export const isPlatform = (value) => value === 'mac' || value === 'win';

/**
 * All secrets: signed. None: unsigned. Some: stop, naming what is missing.
 * A blank value counts as missing, because GitHub passes an unset secret as ''.
 * @param {Platform} platform
 * @param {Env} env
 * @returns {{ mode: 'signed' | 'unsigned' } | { mode: 'stop', reason: string }}
 */
export function decideSigning(platform, env) {
  const names = SIGNING_SECRETS[platform];
  const missing = names.filter((name) => !env[name]?.trim());
  if (missing.length === names.length) return { mode: 'unsigned' };
  if (missing.length > 0) {
    return { mode: 'stop', reason: `some signing secrets are set but these are missing or blank: ${missing.join(', ')}. Add them, or remove all of them to build unsigned.` };
  }
  return { mode: 'signed' };
}

/**
 * The electron-builder settings for a release, from the "build" block of
 * desktop/package.json. That block pins `identity: null` so ordinary builds
 * never sign; a signed release drops it and fails if anything is left unsigned.
 * @param {Record<string, any>} build
 * @param {string | undefined} mode
 */
export function releaseConfig(build, mode) {
  if (mode === 'unsigned') return { ...build, artifactName: build.artifactName.replace('.${ext}', '-unsigned.${ext}') };
  if (mode !== 'signed') throw new Error(`Unknown signing mode: ${mode}`);
  const { identity: _unsigned, ...mac } = build.mac;
  return {
    ...build,
    forceCodeSigning: true,
    mac: { ...mac, notarize: true },
    win: { ...build.win, signtoolOptions: { sign, signingHashAlgorithms: ['sha256'] } },
  };
}

/**
 * The environment for electron-builder: the caller's, minus every signing
 * variable, plus only what this build needs.
 * @param {Env} env
 * @param {'signed' | 'unsigned'} mode
 * @param {Env} signing
 * @returns {Env}
 */
export function builderEnv(env, mode, signing) {
  const drop = new Set([...BUILDER_SIGNING_VARS, ...SIGNING_SECRETS.mac, ...SIGNING_SECRETS.win]);
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !drop.has(name)));
  return { ...rest, DESKTOP_SIGNING: mode, ...(mode === 'signed' ? signing : { CSC_IDENTITY_AUTO_DISCOVERY: 'false' }) };
}

/** The files one release build must produce. @param {Platform} platform @param {string} version @param {string} mode */
export function installerNames(platform, version, mode) {
  const suffix = mode === 'signed' ? '' : '-unsigned';
  return platform === 'mac'
    ? ['x64', 'arm64'].map((arch) => `Mailroom-${version}-mac-${arch}${suffix}.dmg`)
    : [`Mailroom-${version}-win-x64${suffix}.exe`];
}
