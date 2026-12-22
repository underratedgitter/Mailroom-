// Block-based email design: plain data that renders to email-safe HTML.
// Pure functions with no DOM access, so the editor and the tests share them.
// Every user string is escaped, layout is table-based with inline styles, and
// nothing here adds tracking: no pixels, no rewritten links.

export const BLOCK_TYPES = ['heading', 'text', 'image', 'button', 'divider', 'columns'];
export const COLUMN_BLOCK_TYPES = BLOCK_TYPES.filter((type) => type !== 'columns');
export const COLUMN_COUNT = 2;

export const MAX_BLOCKS = 100;
const MAX_TEXT = 5000;
const MAX_SHORT = 300;
const MAX_URL = 2000;
const DEFAULT_ACCENT = '#2563eb';
const ALIGNS = ['left', 'center', 'right'];
const UNSUBSCRIBE_TOKEN = '{{unsubscribe_url}}';
const MARKER = 'mailroom-visual:';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif";

/** @param {unknown} value */
const escape = (value) => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** @param {unknown} value @param {number} max */
const str = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/** @param {unknown} value */
const align = (value) => (ALIGNS.includes(/** @type {string} */ (value)) ? /** @type {string} */ (value) : 'left');

/** Parses a web or mail address, or null. @param {string} value @param {string[]} protocols */
function address(value, protocols) {
  const text = value.trim();
  if (!text || text.length > MAX_URL || /[\s\p{Cc}"'<>{}]/u.test(text)) return null;
  try {
    return protocols.includes(new URL(text).protocol) ? text : null;
  } catch {
    return null;
  }
}

/** A link target that is safe to put in an href, or ''. @param {unknown} value */
export function safeLink(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === UNSUBSCRIBE_TOKEN) return text;
  return address(text, ['http:', 'https:', 'mailto:']) || '';
}

/** An image source that is safe to put in an img src, or ''. @param {unknown} value */
export function safeImage(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (/^cid:[A-Za-z0-9._-]+$/.test(text)) return text;
  return address(text, ['https:']) || '';
}

/** @param {unknown} value */
const hexColor = (value) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : DEFAULT_ACCENT);

/** @param {string} type */
export function newBlock(type) {
  switch (type) {
    case 'heading': return { type, text: 'Your headline', align: 'left' };
    case 'text': return { type, text: 'Hi {{name}},\n\nWrite your message here.', align: 'left' };
    case 'image': return { type, src: '', alt: '', width: 600, align: 'center' };
    case 'button': return { type, label: 'Read more', url: '', align: 'center' };
    case 'divider': return { type };
    case 'columns': return { type, cells: Array.from({ length: COLUMN_COUNT }, () => [newBlock('text')]) };
    default: throw new Error('Unknown block type: ' + type);
  }
}

export const newDoc = () => ({ accent: DEFAULT_ACCENT, footer: '', blocks: [newBlock('heading'), newBlock('text'), newBlock('button')] });

/** @returns {any} */
function normalizeBlock(raw, nested) {
  if (!raw || typeof raw !== 'object') return null;
  switch (raw.type) {
    case 'heading':
    case 'text':
      return { type: raw.type, text: str(raw.text, MAX_TEXT), align: align(raw.align) };
    case 'image': {
      const width = Math.round(Number(raw.width));
      return {
        type: 'image',
        src: str(raw.src, MAX_URL),
        alt: str(raw.alt, MAX_SHORT),
        width: Number.isFinite(width) ? Math.min(600, Math.max(40, width)) : 600,
        align: align(raw.align),
      };
    }
    case 'button':
      return { type: 'button', label: str(raw.label, MAX_SHORT), url: str(raw.url, MAX_URL), align: align(raw.align) };
    case 'divider':
      return { type: 'divider' };
    case 'columns': {
      if (nested) return null;
      const cells = Array.isArray(raw.cells) ? raw.cells : [];
      return {
        type: 'columns',
        cells: Array.from({ length: COLUMN_COUNT }, (_, i) => normalizeList(cells[i], true)),
      };
    }
    default:
      return null;
  }
}

/** @returns {any[]} */
function normalizeList(raw, nested) {
  return (Array.isArray(raw) ? raw : []).slice(0, MAX_BLOCKS).map((block) => normalizeBlock(block, nested)).filter(Boolean);
}

/** Coerces anything into a well-formed document. @param {any} raw */
export function normalizeDoc(raw) {
  const doc = raw && typeof raw === 'object' ? raw : {};
  return { accent: hexColor(doc.accent), footer: str(doc.footer, MAX_TEXT), blocks: normalizeList(doc.blocks, false) };
}

/** What is wrong with a block, or '' when it renders. @param {any} block */
export function blockProblem(block) {
  if (block.type === 'button') {
    if (!block.label.trim()) return 'Add the button text.';
    if (!safeLink(block.url)) return 'Enter a link that starts with https://, http:// or mailto: (no merge fields).';
  }
  if (block.type === 'image' && !safeImage(block.src)) return 'Choose an uploaded image or enter an https:// address.';
  return '';
}

/** One block as a full-width table row, so blocks stack with even spacing. */
const row = (inner, textAlign = 'left') => '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
  + '<td align="' + textAlign + '" style="padding:0 0 16px;text-align:' + textAlign + ';">' + inner + '</td></tr></table>';

/** Black or white, whichever reads better on the colour. @param {string} hex */
function readableOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#111827' : '#ffffff';
}

/** @param {string} text */
const paragraphs = (text) => text.replace(/\r\n?/g, '\n').split(/\n{2,}/).filter((p) => p.trim())
  .map((p, i, all) => '<p style="margin:0 0 ' + (i === all.length - 1 ? 0 : 12) + 'px;font-size:16px;line-height:1.6;color:#1f2430;">'
    + escape(p.trim()).replace(/\n/g, '<br>') + '</p>').join('');

/** @param {any} block @param {string} accent */
function renderBlock(block, accent) {
  switch (block.type) {
    case 'heading':
      return row('<h2 style="margin:0;font-size:24px;line-height:1.3;color:#111827;font-family:' + FONT + ';">' + escape(block.text) + '</h2>', block.align);
    case 'text':
      return row(paragraphs(block.text), block.align);
    case 'image': {
      const src = safeImage(block.src);
      return src ? row('<img src="' + escape(src) + '" alt="' + escape(block.alt) + '" width="' + block.width
        + '" style="display:block;border:0;outline:none;max-width:100%;height:auto;' + (block.align === 'center' ? 'margin:0 auto;' : block.align === 'right' ? 'margin:0 0 0 auto;' : '') + '">', block.align) : '';
    }
    case 'button': {
      const url = safeLink(block.url);
      if (!url || !block.label.trim()) return '';
      return row('<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="display:inline-table;"><tr>'
        + '<td bgcolor="' + accent + '" style="border-radius:6px;background:' + accent + ';">'
        + '<a href="' + escape(url) + '" style="display:inline-block;padding:12px 24px;font-size:16px;font-weight:600;line-height:1.2;color:' + readableOn(accent) + ';text-decoration:none;border-radius:6px;">'
        + escape(block.label.trim()) + '</a></td></tr></table>', block.align);
    }
    case 'divider':
      return row('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
        + '<td height="1" style="border-top:1px solid #e5e7eb;font-size:0;line-height:0;">&nbsp;</td></tr></table>');
    case 'columns':
      return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
        + block.cells.map((cell, i) => '<td class="mr-col" width="' + 100 / COLUMN_COUNT + '%" valign="top" style="padding:0 '
          + (i === COLUMN_COUNT - 1 ? '0' : '8px') + ' 0 ' + (i === 0 ? '0' : '8px') + ';">'
          + cell.map((child) => renderBlock(child, accent)).join('') + '</td>').join('')
        + '</tr></table>';
    default:
      return '';
  }
}

/** @param {any} doc */
const encode = (doc) => encodeURIComponent(JSON.stringify(doc)).replace(/-/g, '%2D');

/**
 * The email-safe HTML for a design, with the design itself in a comment so the
 * editor can reopen it. The comment is percent-encoded: it holds no "--", no
 * ">" and no "{{", so it can neither end early nor be picked up as a merge field.
 * @param {unknown} input
 */
export function renderEmail(input) {
  const doc = normalizeDoc(input);
  const footerText = doc.footer.trim() ? escape(doc.footer.trim()).replace(/\r?\n/g, '<br>') + '<br>' : '';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>{{subject}}</title>',
    '<style>@media only screen and (max-width:620px){.mr-col{display:block!important;width:100%!important;padding:0 0 16px!important}}</style>',
    '</head>',
    '<body style="margin:0;padding:0;background:#f4f5f7;">',
    '<!--' + MARKER + encode(doc) + '-->',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f5f7;"><tr>',
    '<td align="center" style="padding:24px 12px;">',
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:8px;font-family:' + FONT + ';">',
    '<tr><td style="padding:32px 32px 16px;">',
    doc.blocks.map((block) => renderBlock(block, doc.accent)).join('\n'),
    '</td></tr>',
    '<tr><td align="center" style="padding:16px 32px 32px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.6;color:#667085;text-align:center;">',
    footerText + '<a href="{{unsubscribe_url}}" style="color:#667085;text-decoration:underline;">Unsubscribe</a>',
    '</td></tr>',
    '</table>',
    '</td></tr></table>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** The design a template was saved from, or null when it is not one. @param {string} html */
export function parseEmail(html) {
  const match = new RegExp('<!--' + MARKER + '([^>]*?)-->').exec(String(html));
  if (!match) return null;
  try {
    return normalizeDoc(JSON.parse(decodeURIComponent(match[1])));
  } catch {
    return null;
  }
}
