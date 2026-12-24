import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

/**
 * Replaces a file in one step, so a process that stops midway leaves either
 * the old content or the new, never half a row. Links are followed and the
 * file keeps its permissions. The temporary file is always a new one with a
 * random name, so a file or link planted in a shared folder is never written to.
 * @param {string} path
 * @param {string | Buffer} content
 */
export function replaceFile(path, content) {
  const exists = existsSync(path);
  const target = exists ? realpathSync(path) : path;
  const mode = exists ? statSync(target).mode & 0o777 : undefined;
  const staging = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(staging, 'wx', mode ?? 0o666);
  try {
    try {
      if (mode !== undefined) fchmodSync(fd, mode); // the umask may have narrowed it
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(staging, target);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}
