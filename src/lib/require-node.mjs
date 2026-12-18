// Imported first by every entry point: exits with one actionable sentence on a
// Node.js release older than the supported range, before anything else loads.
import { nodeVersionProblem } from './preflight.mjs';

const problem = nodeVersionProblem();
if (problem) {
  console.error(`\n  ${problem}\n`);
  process.exit(1);
}
