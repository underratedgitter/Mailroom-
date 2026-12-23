import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachmentsFor,
  columnRoles,
  csvRowsToCsv,
  htmlToText,
  inlineForPreview,
  linkWarnings,
  loadSuppressed,
  MAX_TAG_LENGTH,
  mergeLists,
  normalizeTags,
  parseRecipients,
  parseRecipientsText,
  readLog,
  recipientSkipReason,
  recipientTags,
  recipientsFromFile,
  recipientsToCsv,
  render,
  renderSubject,
  resolveSmtpConfig,
  sentAddresses,
  templateVariables,
  uncertainAddresses,
} from '../lib/core.mjs';
import { badRequest, errMsg } from '../lib/errors.mjs';
import { senderWarnings, unsubscribeLink } from '../lib/mailer.mjs';
import { intParam, paginate } from './index.mjs';
import { assetsDirFor, realRoot, rel, safePath } from './templates.mjs';

/** @typedef {import('./index.mjs').RouteDef} RouteDef */
/** @typedef {import('./index.mjs').ServerState} ServerState */
/** @typedef {import('../lib/core.mjs').Recipient} Recipient */
/** @typedef {import('../lib/core.mjs').ParsedRecipients} ParsedRecipients */
/** @typedef {import('../lib/mailer.mjs').SmtpConfig} SmtpConfig */
/** @typedef {Map<string, { filename: string, content: Buffer }>} InlineAssets */
/** @typedef {NonNullable<ReturnType<typeof recipientSkipReason>>} SkipReason */
/** @typedef {{ revision: string, delay: unknown, holds: Map<string, SkipReason>, expiresAt: number }} CampaignReview */
/**
 * @typedef {{
 *   csvPaths: string[],
 *   tags: string[],
 *   source: string,
 *   templatePath: string,
 *   assetsDir: string | null,
 *   subject: string,
 *   campaignId: string,
 *   parsed: ParsedRecipients,
 *   alreadySent: Set<string>,
 *   unresolved: Set<string>,
 *   templateHtml: string,
 * }} ResolvedInput
 */

/** @param {ServerState} state */
export function listCsvs(state) {
  if (!existsSync(state.dataDir)) return [];
  return readdirSync(state.dataDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.csv'))
    .map((entry) => entry.name)
    .filter((name) => join(state.dataDir, name) !== state.suppressionPath)
    .sort()
    .map((name) => {
      const path = join(state.dataDir, name);
      /** @type {{ path: string, name: string, recipients: number, invalid: number, duplicates: number, tags: { tag: string, count: number }[], error: string | null }} */
      const item = { path: rel(path, state), name, recipients: 0, invalid: 0, duplicates: 0, tags: [], error: null };
      try {
        const parsed = parseRecipients(readFileSync(path, 'utf8'));
        item.recipients = parsed.recipients.length;
        item.invalid = parsed.invalid;
        item.duplicates = parsed.duplicates;
        item.tags = tagCounts(parsed.recipients);
      } catch (err) {
        item.error = errMsg(err);
      }
      return item;
    });
}

/** @param {Recipient[]} recipients */
function tagCounts(recipients) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const rec of recipients) {
    for (const tag of recipientTags(rec)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([tag, count]) => ({ tag, count }));
}

const MAX_LISTS = 25;
const MAX_TAGS = 20;

/**
 * The tags a segment needs at least one of.
 * @param {Record<string, unknown>} body
 * @returns {string[]}
 */
function selectedTags(body) {
  const tags = body.tags ?? [];
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) throw badRequest('tags must be a list of tag names');
  if (tags.length > MAX_TAGS) throw badRequest(`Too many tags (${MAX_TAGS} at most)`);
  if (tags.some((tag) => tag.trim().length > MAX_TAG_LENGTH)) throw badRequest(`Tags are ${MAX_TAG_LENGTH} characters at most`);
  return normalizeTags(tags.join(';'));
}

/**
 * The saved lists a request selects: `csv` plus any extra `csvs`.
 * @param {Record<string, unknown>} body
 * @param {ServerState} state
 * @returns {string[]}
 */
function selectedLists(body, state) {
  const extra = body.csvs ?? [];
  if (!Array.isArray(extra)) throw badRequest('csvs must be a list of saved list paths');
  if (extra.length > MAX_LISTS) throw badRequest(`Too many lists (${MAX_LISTS} at most)`);
  const named = [body.csv, ...extra].filter((path) => path !== undefined && path !== null && path !== '');
  // With nothing named, safePath reports the missing path as it always has.
  const paths = (named.length ? named : [body.csv]).map((path) => safePath(path, state, { roots: [state.dataDir], ext: ['.csv'] }));
  return [...new Set(paths)];
}

/**
 * Who a request addresses: the pasted text, or the selected saved lists merged
 * and filtered by tag. Pasted text carries no tags, so a tag filter empties it.
 * @param {Record<string, unknown>} body
 * @param {ServerState} state
 * @param {{ limit: number }} options
 */
function resolveAudience(body, state, options) {
  const tags = selectedTags(body);
  const raw = typeof body.raw === 'string' ? body.raw.trim() : '';
  const csvPaths = raw ? [] : selectedLists(body, state);
  const lists = raw ? [parseRecipientsText(raw)] : csvPaths.map((path) => recipientsFromFile(path));
  return { raw, csvPaths, tags, parsed: mergeLists(lists, { tags, limit: options.limit }) };
}

/**
 * Shared input resolution for preview / test / send / schedule.
 * @param {Record<string, unknown>} body
 * @param {ServerState} state
 * @returns {ResolvedInput}
 */
export function resolveInput(body, state) {
  const templatePath = safePath(body.html, state, { roots: [state.templateDir], ext: ['.html', '.htm'] });
  const assetsDir = assetsDirFor(templatePath, state);
  const subject = String(body.subject ?? '').trim();
  if (!subject) throw badRequest('Subject is required');

  const limit = Number(body.limit);
  const options = { limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity };

  // Recipients come either from saved CSVs (optionally narrowed by tag) or from the paste box.
  const { raw, csvPaths, tags, parsed } = resolveAudience(body, state, options);
  if (!parsed.recipients.length) {
    throw badRequest(tags.length ? 'No recipients carry the selected tags'
      : raw ? 'No valid email addresses in the pasted list' : 'No valid email addresses found in this CSV');
  }

  const campaignId = String(body.campaign ?? '').trim();
  if (subject.length > 300) throw badRequest('Subject is too long (300 characters max)');
  if (campaignId.length > 120) throw badRequest('Campaign name is too long (120 characters max)');
  const history = readLog(state.logPath);

  return {
    csvPaths,
    tags,
    source: raw ? 'pasted' : csvPaths.join(', '),
    templatePath,
    assetsDir,
    subject,
    campaignId,
    parsed,
    alreadySent: sentAddresses(history, campaignId),
    unresolved: uncertainAddresses(history, campaignId),
    templateHtml: readFileSync(templatePath, 'utf8'),
  };
}

/** @param {InlineAssets} snapshot @param {string} html @param {string | null} assetsDir */
export function captureInlineAssets(snapshot, html, assetsDir) {
  for (const { filename, cid, path } of attachmentsFor(html, assetsDir)) {
    if (!snapshot.has(cid) && statSync(path).isFile()) snapshot.set(cid, { filename, content: readFileSync(path) });
  }
}

/** @param {{ assetsDir: string | null, templateHtml: string, parsed: { recipients: Recipient[] } }} input @param {SmtpConfig} cfg */
export function snapshotInlineAssets(input, cfg) {
  /** @type {InlineAssets} */
  const snapshot = new Map();
  if (!input.assetsDir) return snapshot;
  const { assetsDir, templateHtml } = input;
  // CIDs stop at whitespace, quotes, `>`, or `)`. Preserve intact merge
  // fields while splitting so their replacements can create or extend a CID.
  const fragments = new Set(templateHtml.match(/(?:\{\{\s*[\w.-]+\s*\}\}|[^"'\s>)])+/g)
    ?.filter((fragment) => /\{\{\s*[\w.-]+\s*\}\}/.test(fragment)));
  captureInlineAssets(snapshot, templateHtml, assetsDir);
  for (const fragment of fragments) {
    for (const recipient of input.parsed.recipients) {
      const html = render(fragment, recipient, cfg);
      if (html.includes('cid:')) captureInlineAssets(snapshot, html, assetsDir);
    }
  }
  return snapshot;
}

/** @param {InlineAssets} assets */
export function inlineAssetsHash(assets) {
  const hash = createHash('sha256');
  for (const [cid, { filename, content }] of assets) {
    hash.update(JSON.stringify([cid, filename, content.length])).update(content);
  }
  return hash.digest('hex');
}

/** @param {ResolvedInput} input @param {SmtpConfig} cfg @param {InlineAssets} assets */
export function draftRevision(input, cfg, assets) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([
    input.source, input.tags, input.templatePath, input.templateHtml, input.subject, input.campaignId,
    input.parsed.recipients, cfg.provider, cfg.ses.region, cfg.host, cfg.port, cfg.secure, cfg.requireTLS, cfg.user, cfg.from, cfg.replyTo,
    cfg.unsubscribeUrl, cfg.unsubscribeMailto, cfg.publicUrl,
  ]));
  return hash.update(inlineAssetsHash(assets)).digest('hex');
}

/** @param {ResolvedInput} input @param {ServerState} state */
export function campaignEligibility(input, state) {
  const suppressed = loadSuppressed(state.suppressionPath);
  /** @type {Map<string, SkipReason>} */
  const holds = new Map();
  /** @type {Recipient | null} */
  let first = null;
  for (const recipient of input.parsed.recipients) {
    const key = recipient._email.toLowerCase();
    const reason = recipientSkipReason(key, input.alreadySent, input.unresolved, (email) => suppressed.has(email));
    if (reason) holds.set(key, reason);
    else first ??= recipient;
  }
  const counts = { 'already-sent': 0, uncertain: 0, suppressed: 0 };
  for (const reason of holds.values()) counts[reason]++;
  return {
    holds,
    first,
    willSend: input.parsed.recipients.length - holds.size,
    skipped: counts['already-sent'],
    uncertain: counts.uncertain,
    suppressed: counts.suppressed,
  };
}

const EXAMPLE_CSV = fileURLToPath(new URL('../../data/recipients.example.csv', import.meta.url));
const REVIEW_LIMIT = 32;
const REVIEW_TTL_MS = 10 * 60 * 1000;
/** @type {Map<string, CampaignReview>} */
const reviews = new Map();

/** @param {string} revision @param {unknown} delay @param {Map<string, SkipReason>} holds */
function recordReview(revision, delay, holds) {
  const id = randomUUID();
  const oldest = reviews.keys().next().value;
  if (reviews.size >= REVIEW_LIMIT && oldest) reviews.delete(oldest);
  reviews.set(id, { revision, delay, holds, expiresAt: Date.now() + REVIEW_TTL_MS });
  return id;
}

/** @param {string} id */
export function consumeReview(id) {
  const review = reviews.get(id);
  reviews.delete(id);
  return review && review.expiresAt > Date.now() ? review : null;
}

/**
 * data/<slug>.csv, with a numeric suffix if that name is taken.
 * @param {unknown} name
 * @param {ServerState} state
 * @returns {string}
 */
function nextCsvPath(name, state) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || `recipients-${Date.now()}`;
  let candidate = join(state.dataDir, `${slug.replace(/\.csv$/, '')}.csv`);
  let n = 2;
  // The suppression list lives in data/ too; a recipient list must never claim its name.
  while (existsSync(candidate) || candidate === state.suppressionPath) {
    candidate = join(state.dataDir, `${slug.replace(/\.csv$/, '')}-${n}.csv`);
    n++;
  }
  return candidate;
}

/**
 * Each {{field}} the message uses, and whether the recipient list can fill it.
 * @param {string} text
 * @param {{ name: string, role: string }[]} columns
 * @returns {{ name: string, status: string }[]}
 */
function placeholdersFor(text, columns) {
  const known = new Set(columns.map((c) => c.name));
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {{ name: string, status: string }[]} */
  const found = [];
  for (const name of templateVariables(text)) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const status = ['name', 'company', 'email', 'unsubscribe_url'].includes(key) ? 'builtin' : known.has(key) ? 'column' : 'missing';
    found.push({ name: key, status });
  }
  return found;
}

/**
 * Rendered message for one recipient, images inlined so a browser can show it.
 * @param {ResolvedInput} input
 * @param {ServerState} state
 * @param {Record<string, unknown>} body
 */
function previewFor(input, state, body) {
  const { holds, first, ...counts } = campaignEligibility(input, state);
  const index = Math.max(0, Math.min(input.parsed.recipients.length - 1, Math.trunc(Number(body.index) || 0)));
  const rec = body.review === true ? (first || input.parsed.recipients[index]) : input.parsed.recipients[index];
  const i = input.parsed.recipients.indexOf(rec);
  const cfg = resolveSmtpConfig();
  const revision = body.review === true || body.proof === true ? draftRevision(input, cfg, snapshotInlineAssets(input, cfg)) : undefined;
  const reviewId = body.review === true && revision ? recordReview(revision, body.delay, holds) : undefined;
  const raw = render(input.templateHtml, rec, cfg);
  const columns = columnRoles(input.parsed.columns || []);
  return {
    index: i,
    total: input.parsed.recipients.length,
    to: rec._email,
    name: rec._name,
    company: rec._company,
    subject: renderSubject(input.subject, rec),
    inline: attachmentsFor(raw, input.assetsDir).length,
    alreadySent: input.alreadySent.has(rec._email.toLowerCase()),
    source: input.source,
    lists: input.csvPaths,
    tags: input.tags,
    html: inlineForPreview(raw, input.assetsDir),
    text: htmlToText(raw),
    bytes: Buffer.byteLength(raw, 'utf8'),
    ...counts,
    firstTo: first?._email || null,
    from: cfg.from,
    campaign: input.campaignId,
    revision,
    reviewId,
    invalid: input.parsed.invalid,
    duplicates: input.parsed.duplicates,
    truncated: input.parsed.truncated,
    columns,
    placeholders: placeholdersFor(`${input.templateHtml} ${input.subject}`, columns),
    warnings: linkWarnings(raw, { unsubscribe: unsubscribeLink(cfg, rec._email) }),
    senderWarnings: senderWarnings(cfg, input.parsed.recipients.length),
  };
}

/**
 * The recipient table the page shows for a saved CSV, a dry run or a pasted list.
 * @param {ParsedRecipients} parsed
 * @param {{ path?: string | null, alreadySent?: Set<string>, suppressed?: Set<string>, q?: unknown, offset?: unknown, pageSize?: unknown }} [options]
 */
function rosterView(parsed, { path = null, alreadySent = new Set(), suppressed = new Set(), q = '', offset = 0, pageSize = 200 } = {}) {
  const roles = columnRoles(parsed.columns || []);
  const customColumns = roles.filter((c) => c.role === 'field').map((c) => c.name);
  const size = intParam(pageSize, 200, { min: 1, max: 1000 }) ?? 200;
  const indexed = parsed.recipients.map((rec, index) => ({ rec, index }));
  const page = paginate(indexed, {
    q: typeof q === 'string' ? q : '',
    limit: size,
    offset: intParam(offset, 0, { min: 0 }) ?? 0,
    match: ({ rec }, needle) => rec._email.toLowerCase().includes(needle)
      || rec._name.toLowerCase().includes(needle)
      || rec._company.toLowerCase().includes(needle)
      || customColumns.some((col) => String(rec[col] || '').toLowerCase().includes(needle)),
  });

  return {
    path,
    total: parsed.recipients.length,
    filtered: page.filtered,
    shown: page.items.length,
    offset: page.offset,
    pageSize: size,
    invalid: parsed.invalid,
    duplicates: parsed.duplicates,
    truncated: parsed.truncated,
    sentCount: parsed.recipients.filter((r) => alreadySent.has(r._email.toLowerCase())).length,
    suppressedCount: parsed.recipients.filter((r) => suppressed.has(r._email.toLowerCase())).length,
    columns: roles,
    recipients: page.items.map(({ rec, index }) => {
      const email = rec._email.toLowerCase();
      /** @type {Record<string, string>} */
      const fields = {};
      for (const col of customColumns) {
        if (rec[col]) fields[col] = rec[col];
      }
      return {
        index,
        email: rec._email,
        name: rec._name,
        company: rec._company,
        sent: alreadySent.has(email),
        suppressed: suppressed.has(email),
        fields,
      };
    }),
  };
}

/** @type {RouteDef[]} */
export const routes = [
  {
    method: 'POST',
    path: '/api/preview',
    handler: async ({ readJson, json, state }) => {
      const body = await readJson();
      const input = resolveInput(body, state);
      return json(200, previewFor(input, state, body));
    },
  },
  {
    method: 'POST',
    path: '/api/roster',
    // Who is in a saved CSV — shown under the picker so the list is visible.
    handler: async ({ readJson, json, state }) => {
      const body = await readJson();
      const limit = Number(body.limit);
      const { csvPaths, parsed } = resolveAudience(body, state, {
        limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity,
      });
      const campaignId = String(body.campaign ?? '').trim();
      const alreadySent = sentAddresses(readLog(state.logPath), campaignId);
      const suppressed = loadSuppressed(state.suppressionPath);
      return json(200, rosterView(parsed, {
        path: csvPaths.map((path) => rel(path, state)).join(', '),
        alreadySent,
        suppressed,
        q: body.q,
        offset: body.offset,
        pageSize: body.pageSize,
      }));
    },
  },
  {
    method: 'POST',
    path: '/api/recipients',
    // Save a pasted list as a CSV in data/ so it can be reused or edited.
    handler: async ({ readJson, json, fail, state }) => {
      const body = await readJson();
      const text = String(body.text ?? '').trim();
      // format "csv" keeps a header row and its extra columns for {{merge fields}};
      // anything else is the one-address-per-line paste format.
      const asCsv = body.format === 'csv';
      // A dry run reports what would be saved, so the page can validate as the
      // user types or picks a file, without leaving a file behind.
      if (body.dryRun === true && !text) {
        return json(200, rosterView({ recipients: [], total: 0, invalid: 0, duplicates: 0, truncated: 0, columns: [] }));
      }
      if (!text) return fail(400, 'Nothing to save');
      const parsed = asCsv ? parseRecipients(text) : parseRecipientsText(text);
      if (body.dryRun === true) {
        return json(200, rosterView(parsed, {
          suppressed: loadSuppressed(state.suppressionPath),
          q: body.q,
          offset: body.offset,
          pageSize: body.pageSize,
        }));
      }
      if (!parsed.recipients.length) return fail(400, 'No valid email addresses to save');

      const target = nextCsvPath(body.name || parsed.recipients[0]._email.replace(/@.*$/, '') + '-list', state);
      // Write then rename, so a crash cannot leave a half-written recipient file.
      const staging = `${target}.tmp`;
      try {
        const serialized = asCsv
          ? csvRowsToCsv(parsed.columns, parsed.recipients)
          : recipientsToCsv(parsed.recipients);
        writeFileSync(staging, serialized, 'utf8');
        renameSync(staging, target);
      } catch (err) {
        rmSync(staging, { force: true });
        throw err;
      }
      return json(201, {
        path: rel(target, state),
        name: target.split(sep).pop() || basename(target),
        recipients: parsed.recipients.length,
        duplicates: parsed.duplicates,
        invalid: parsed.invalid,
      });
    },
  },
  {
    method: 'POST',
    path: '/api/csv/example',
    // First-run sample: a synthetic two-address list so a new user can try
    // Mailroom before importing real recipients.
    handler: ({ json, fail, state }) => {
      if (!existsSync(EXAMPLE_CSV)) return fail(404, 'This installation does not include the example list');
      const text = readFileSync(EXAMPLE_CSV, 'utf8');
      const target = nextCsvPath('recipients.example', state);
      writeFileSync(target, text, 'utf8');
      return json(201, {
        path: rel(target, state),
        name: basename(target),
        recipients: parseRecipients(text).recipients.length,
      });
    },
  },
  {
    method: 'POST',
    path: '/api/csv/delete',
    handler: async ({ readJson, json, fail, state }) => {
      const body = await readJson();
      const rawPath = String(body.path ?? body.csv ?? '').trim();
      if (!rawPath) return fail(400, 'Missing file path');
      const csvPath = safePath(rawPath, state, { roots: [state.dataDir], ext: ['.csv'] });
      if (csvPath === realRoot(state.suppressionPath)) {
        return fail(400, 'Not allowed: cannot delete the suppression list');
      }
      rmSync(csvPath, { force: true });
      return json(200, { ok: true, deleted: rel(csvPath, state) });
    },
  },
];
