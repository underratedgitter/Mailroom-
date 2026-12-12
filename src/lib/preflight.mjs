// Checks that run before the server starts, so a bad setup fails with one
// actionable sentence instead of a stack trace. Plain syntax only: the Node
// check must still load on the old versions it exists to reject.
import net from 'node:net';

const MIN_MAJOR = 20;
const MIN_MINOR = 6;

/**
 * @param {string} [version] a `process.versions.node` string
 * @returns {string | null} what to do, or null when this Node is new enough
 */
export function nodeVersionProblem(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  if (major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR)) return null;
  return [
    `Mailroom needs Node.js ${MIN_MAJOR}.${MIN_MINOR} or later, but this is Node.js ${version}.`,
    '  Install a current LTS from https://nodejs.org, or run Mailroom with Docker instead (see the README).',
  ].join('\n');
}

/**
 * Tries to bind the port and releases it again.
 * @param {number} port 0 asks the OS for any free port, so it is never busy
 * @param {string} host
 * @returns {Promise<string | null>} what to do, or null when the port is free
 */
export function portProblem(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', (err) => {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      resolve(code === 'EADDRINUSE'
        ? `Port ${port} is already in use. Stop the other process, or run: mailroom --port ${port + 1}`
        : `Cannot listen on ${host}:${port}: ${err.message}`);
    });
    probe.listen(port, host, () => probe.close(() => resolve(null)));
  });
}
