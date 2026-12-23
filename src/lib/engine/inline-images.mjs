import { readFileSync, existsSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { extname, sep } from 'node:path';

/** @typedef {import('../core.mjs').InlineAttachment} InlineAttachment */

// ── Inline images ────────────────────────────────────────────────────
// Gmail blocks data: URIs, so the template's `cid:NAME` references are
// attached inline from <template>-assets/NAME.*.
// Keyed by directory and invalidated on mtime, so renaming or adding an image
// while the server is running takes effect on the next send instead of
// silently attaching nothing.
/** @type {Map<string, { stamp: number, files: string[] }>} */
const assetCache = new Map();

/**
 * @param {string} root
 * @param {string} path
 * @returns {boolean}
 */
function staysInside(root, path) {
  try {
    return realpathSync(path).startsWith(root + sep);
  } catch {
    return false; // dangling link
  }
}

/**
 * @param {string | null | undefined} dir
 * @returns {string[]}
 */
export function assetFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  let stamp;
  try {
    stamp = statSync(dir).mtimeMs;
  } catch {
    return [];
  }
  const hit = assetCache.get(dir);
  if (hit && hit.stamp === stamp) return hit.files;
  // A symlink must not turn an asset name into any file the process can read.
  const root = realpathSync(dir);
  const files = readdirSync(dir).filter((f) => !f.startsWith('.') && staysInside(root, `${dir}/${f}`)).sort();
  assetCache.set(dir, { stamp, files });
  return files;
}

/**
 * @param {string} html
 * @param {string | null | undefined} dir
 * @returns {InlineAttachment[]}
 */
export function attachmentsFor(html, dir) {
  const files = assetFiles(dir);
  if (!files.length) return [];
  const cids = [...new Set([...String(html).matchAll(/cid:([^"'\s>)]+)/g)].map((m) => m[1]))];
  /** @type {InlineAttachment[]} */
  const list = [];
  for (const cid of cids) {
    const file = files.find((name) => name.replace(/\.[^.]+$/, '') === cid);
    if (file) list.push({ filename: file, path: `${dir}/${file}`, cid });
  }
  return list;
}

/** @type {Record<string, string>} */
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

/**
 * Preview-only: swap `cid:` refs for data URIs so a browser iframe can show them.
 * @param {string} html
 * @param {string | null | undefined} dir
 * @returns {string}
 */
export function inlineForPreview(html, dir) {
  const files = assetFiles(dir);
  if (!files.length) return String(html);
  return String(html).replace(/cid:([^"'\s>)]+)/g, (match, cid) => {
    const file = files.find((name) => name.replace(/\.[^.]+$/, '') === cid);
    if (!file) return match;
    const mime = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
    const data = readFileSync(`${dir}/${file}`).toString('base64');
    return `data:${mime};base64,${data}`;
  });
}
