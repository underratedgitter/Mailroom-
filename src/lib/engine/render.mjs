import { unsubscribeLink } from '../mailer.mjs';

/** @typedef {import('../core.mjs').Recipient} Recipient */
/** @typedef {import('../core.mjs').LinkWarning} LinkWarning */
/** @typedef {import('../mailer.mjs').SmtpConfig} SmtpConfig */

// ── Rendering ────────────────────────────────────────────────────────
/**
 * @param {string} s
 * @returns {string}
 */
export const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * A recipient's own column; `{{constructor}}` must not reach Object.prototype.
 * @param {Recipient} rec
 * @param {string} key
 * @returns {string}
 */
const field = (rec, key) => (Object.hasOwn(rec, key) ? String(rec[key] ?? '') : '');

/**
 * `{{column}}` substitution for HTML bodies, escaped so a name cannot inject
 * markup. `{{unsubscribe_url}}` is built from the SMTP settings `cfg` (the
 * same link the List-Unsubscribe header carries) and is empty without them.
 * @param {string} tpl
 * @param {Recipient} rec
 * @param {SmtpConfig | null} [cfg]
 * @returns {string}
 */
export const render = (tpl, rec, cfg = null) => String(tpl).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key) => {
  const k = key.toLowerCase();
  if (k === 'name') return escapeHtml(rec._name);
  if (k === 'company') return escapeHtml(rec._company);
  if (k === 'email') return escapeHtml(rec._email);
  if (k === 'unsubscribe_url') return escapeHtml(cfg ? unsubscribeLink(cfg, rec._email) : '');
  return escapeHtml(field(rec, k));
});

/**
 * `{{column}}` substitution for the subject line.
 *
 * A subject is a plain-text header, not HTML: escaping it would deliver
 * `Shah &amp; Sons` and `O&#39;Brien` to every recipient. Newlines are
 * flattened because a line break in a header is an injection primitive.
 * @param {string} tpl
 * @param {Recipient} rec
 * @returns {string}
 */
export const renderSubject = (tpl, rec) => String(tpl).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key) => {
  const k = key.toLowerCase();
  if (k === 'name') return String(rec._name ?? '');
  if (k === 'company') return String(rec._company ?? '');
  if (k === 'email') return String(rec._email ?? '');
  return field(rec, k);
}).replace(/[\r\n]+/g, ' ').trim();

/**
 * Every `{{column}}` the template actually uses, in first-seen order.
 * @param {string} tpl
 * @returns {string[]}
 */
export function templateVariables(tpl) {
  return [...new Set([...String(tpl).matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]))];
}

/** @type {Record<string, string>} */
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '\u00A9', reg: '\u00AE', trade: '\u2122',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C',
  rdquo: '\u201D', bull: '\u2022', middot: '\u00B7', euro: '\u20AC', pound: '\u00A3', rupee: '\u20B9',
};

/**
 * One pass, so an escaped `&amp;lt;` becomes `&lt;` and not `<`.
 * @param {string} text
 * @returns {string}
 */
function decodeEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (match, dec, hex, name) => {
    const code = dec !== undefined ? Number(dec) : hex !== undefined ? parseInt(hex, 16) : null;
    if (code === null) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    return code > 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF) ? String.fromCodePoint(code) : match;
  });
}

/**
 * Problems a recipient would meet in a rendered message's links: anchors that
 * go nowhere (`href="#…"`, empty), relative links that only make sense on a
 * website, and no unsubscribe link at all. `unsubscribe` is this message's own
 * unsubscribe link, for a hosted URL that does not say "unsubscribe".
 * @param {string} html
 * @param {{ unsubscribe?: string }} [options]
 * @returns {LinkWarning[]}
 */
export function linkWarnings(html, { unsubscribe = '' } = {}) {
  const hrefs = [...String(html).matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((m) => decodeEntities((m[1] ?? m[2]).trim()));
  const unsafe = hrefs.filter((href) => /^(?:javascript|vbscript|data):/i.test(href));
  const placeholders = hrefs.filter((href) => href === '' || href.startsWith('#'));
  const relative = hrefs.filter((href) => href !== '' && !href.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(href));
  const hasUnsubscribe = hrefs.some((href) => (unsubscribe && href === unsubscribe) || /unsubscri|opt[-_ ]?out/i.test(href));

  /** @param {string[]} list */
  const shown = (list) => list.slice(0, 2).map((href) => `“${href || '(empty)'}”`).join(', ');
  /** @type {LinkWarning[]} */
  const warnings = [];
  if (unsafe.length) {
    warnings.push({ code: 'unsafe-link', message: `${unsafe.length} unsafe link(s) (${shown(unsafe)}) are blocked or flagged by mail clients.` });
  }
  if (placeholders.length) {
    warnings.push({ code: 'placeholder-link', message: `${placeholders.length} link(s) go nowhere in an inbox (${shown(placeholders)}).` });
  }
  if (relative.length) {
    warnings.push({ code: 'relative-link', message: `${relative.length} relative link(s) (${shown(relative)}) will not work in an email; use full https:// addresses.` });
  }
  if (!hasUnsubscribe) {
    warnings.push({ code: 'no-unsubscribe', message: 'No unsubscribe link: add {{unsubscribe_url}} to the footer.' });
  }
  return warnings;
}

/**
 * Plain-text alternative for an HTML body. Mail with no text part is a spam
 * signal and unreadable in text-only clients; links keep their address so the
 * text part is still usable.
 * @param {string} html
 * @returns {string}
 */
export function htmlToText(html) {
  /** @param {string} s */
  const stripTags = (s) => s.replace(/<[^>]*>/g, '');
  const text = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi, (_, dq, sq, bare, label) => {
      const href = decodeEntities((dq ?? sq ?? bare).trim());
      const shown = decodeEntities(stripTags(label)).trim();
      return /^(https?:|mailto:)/i.test(href) && shown && shown !== href && shown !== href.replace(/^mailto:/i, '')
        ? `${label} (${href})`
        : label;
    })
    .replace(/<img\b[^>]*?\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (_, dq, sq) => ` ${dq ?? sq} `)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/(p|h[1-6])\s*>/gi, '\n\n')
    .replace(/<\/(div|tr|table|li|ul|ol|blockquote)\s*>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, ' ');

  return decodeEntities(stripTags(text))
    .split('\n')
    .map((line) => line.replace(/[ \t\u00A0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
