// Starts the real server from an app tree (default: the staged one) with an
// empty workspace and checks it answers. Run by CI after staging, and by the
// test suite against the repository itself.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickPort, startMailroom } from '../launch.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(process.argv[2] ?? join(here, '..', 'stage', 'mailroom'));
const stateDir = mkdtempSync(join(tmpdir(), 'mailroom-desktop-'));

try {
  const origin = await startMailroom({ appRoot, stateDir, port: await pickPort(0) });
  const ready = await fetch(`${origin}/api/ready`);
  if (!ready.ok) throw new Error(`/api/ready answered ${ready.status}`);
  for (const seeded of ['templates/example-newsletter.html', 'data/recipients.example.csv']) {
    if (!existsSync(join(stateDir, seeded))) throw new Error(`new workspace is missing ${seeded}`);
  }
  console.log(`desktop app tree ok: ${appRoot}`);
  process.exitCode = 0;
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  rmSync(stateDir, { recursive: true, force: true });
  process.exit(process.exitCode);
}
