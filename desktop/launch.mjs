// Everything the desktop shell does that does not need Electron, so it can be
// tested with plain node. main.mjs wires these to the window.
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const HOST = '127.0.0.1';
/** A fixed port keeps the browser origin, and so the saved UI settings, the same between launches. */
export const PREFERRED_PORT = 47173;

/** @param {number} port @returns {Promise<number>} the port actually bound (and released again) */
function probe(port) {
  return new Promise((resolve, reject) => {
    const probeServer = createServer();
    probeServer.once('error', reject);
    probeServer.listen(port, HOST, () => {
      const { port: bound } = /** @type {import('node:net').AddressInfo} */ (probeServer.address());
      probeServer.close(() => resolve(bound));
    });
  });
}

/** The preferred port when it is free, otherwise any free port. */
export async function pickPort(preferred = PREFERRED_PORT) {
  try {
    return await probe(preferred);
  } catch {
    return probe(0);
  }
}

/**
 * Gives a brand-new workspace the example templates and example recipient
 * list. An existing folder is left alone, so edits and deletions stick.
 * @param {string} appRoot the bundled app tree
 * @param {string} stateDir the user's workspace
 */
export function seedWorkspace(appRoot, stateDir) {
  const templates = join(stateDir, 'templates');
  if (!existsSync(templates)) {
    mkdirSync(templates, { recursive: true });
    for (const name of readdirSync(join(appRoot, 'templates')).filter((entry) => entry.startsWith('example-'))) {
      cpSync(join(appRoot, 'templates', name), join(templates, name), { recursive: true });
    }
  }
  const data = join(stateDir, 'data');
  if (!existsSync(data)) {
    mkdirSync(data, { recursive: true });
    cpSync(join(appRoot, 'data', 'recipients.example.csv'), join(data, 'recipients.example.csv'));
  }
}

/**
 * Starts the Mailroom server in this process, bound to loopback only, and
 * returns its origin. The server reads its settings when it is first
 * imported, so they are set here first.
 * @param {{ appRoot: string, stateDir: string, port: number }} options
 */
export async function startMailroom({ appRoot, stateDir, port }) {
  seedWorkspace(appRoot, stateDir);
  Object.assign(process.env, { MAILROOM_STATE_DIR: stateDir, GUI_HOST: HOST, GUI_PORT: String(port) });
  const { startServer } = await import(pathToFileURL(join(appRoot, 'src', 'gui.mjs')).href);
  await startServer({ port, host: HOST });
  return `http://${HOST}:${port}`;
}

/** @param {string} url @param {string} origin */
export function isAppUrl(url, origin) {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Links worth handing to the OS: web pages and mail. Anything else (file:, custom schemes) stays blocked. */
export function isExternalUrl(url) {
  try {
    return ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}
