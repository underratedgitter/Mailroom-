// electron-builder reads this file for release builds (--config). release.mjs
// sets DESKTOP_SIGNING after checking the secrets.
import { readFileSync } from 'node:fs';
import { releaseConfig } from './release-plan.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export default releaseConfig(pkg.build, process.env.DESKTOP_SIGNING);
