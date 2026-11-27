#!/usr/bin/env node
/**
 * Mailroom — command line front end.
 *
 * Run from this folder so relative template/data paths resolve:
 *
 *   # 1. Preview only — renders the first 3 messages, sends nothing
 *   npm run send -- --csv data/recipients.csv \
 *     --html templates/newsletter.html \
 *     --assets-dir templates/newsletter-assets \
 *     --subject "Subject line"
 *
 *   # 2. Send one test to yourself (--csv optional)
 *   npm run send -- --html templates/newsletter.html --subject "Subject" --test you@yourdomain.com
 *
 *   # 3. Send to everyone (resumable)
 *   npm run send -- ... --campaign newsletter-nov --send
 *
 * The browser front end (npm start) drives the exact same engine in
 * src/lib/core.mjs.
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  recipientsFromFile,
  render,
  renderSubject,
  attachmentsFor,
  inspectTemplate,
  templateNeedsUnsubscribeUrl,
  selectCampaignBatch,
  readLog,
  readSuppressions,
  sentAddresses,
  suppressedAddresses,
  loadOrCreateUnsubSecret,
  resolveUnsubscribeUrl,
  createMailer,
  runCampaign,
  resolveSmtpConfig,
} from './lib/core.mjs';
import { loadConfig } from './lib/config.mjs';

// Same settings the browser writes: ./.env or ~/.mailroom/config.env.
loadConfig();

const HELP = `
  Mailroom CLI

  Usage:
    mailroom-send --html <template.html> --subject <text> [options]

  Options:
    --csv <path>            Recipient CSV file (required unless --test is used alone)
    --html <path>           HTML template file (required)
    --subject <text>        Subject line template (required)
    --assets-dir <path>     Folder with cid: images (auto-detected if omitted)
    --campaign <id>         Campaign name for resumable send log
    --limit <n>             Max new unsent recipients to send in this run
    --delay <ms>            Gap between messages in ms (default: 4000)
    --log <path>            Send log path (default: logs/sent.jsonl)
    --suppressions <path>   Suppressions file (default: logs/suppressions.jsonl)
    --reply-to <addr>       Override Reply-To header
    --test <addr>           Send one test message and exit
    --dump <file.html>      Render first recipient to a file and exit
    --send                  Actually deliver the campaign
    -h, --help              Show this help
`;

let values;
try {
  ({ values } = parseArgs({
    options: {
      csv: { type: 'string' },
      html: { type: 'string' },
      subject: { type: 'string' },
      'assets-dir': { type: 'string' },
      campaign: { type: 'string' },
      delay: { type: 'string', default: '4000' },
      limit: { type: 'string' },
      log: { type: 'string', default: 'logs/sent.jsonl' },
      suppressions: { type: 'string', default: 'logs/suppressions.jsonl' },
      'reply-to': { type: 'string' },
      send: { type: 'boolean', default: false },
      test: { type: 'string' },
      dump: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }));
} catch (err) {
  console.error(`\nError: ${err.message}\nTry --help for usage.\n`);
  process.exit(1);
}

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const die = (msg) => {
  console.error(`\nError: ${msg}\n`);
  process.exit(1);
};

if (!values.html) die('--html is required');
if (!values.subject) die('--subject is required');
if (!values.csv && !values.test) die('--csv is required');
if (values.csv && !existsSync(values.csv)) die(`CSV not found: ${values.csv}`);
if (!existsSync(values.html)) die(`Template not found: ${values.html}`);

mkdirSync(dirname(values.log), { recursive: true });

const delayRaw = String(values.delay ?? '4000').trim();
if (!/^\d+$/.test(delayRaw)) die('--delay must be a non-negative whole number in ms');
const delayMs = Number(delayRaw);

let limit = Infinity;
if (values.limit !== undefined) {
  const limitRaw = String(values.limit).trim();
  if (!/^[1-9]\d*$/.test(limitRaw)) die('--limit must be a positive whole number');
  limit = Number(limitRaw);
}

let recipients;
if (values.csv) {
  try {
    recipients = recipientsFromFile(values.csv).recipients;
  } catch (err) {
    die(err.message);
  }
  if (!recipients.length) die('No valid email addresses found in the CSV');
} else {
  recipients = [{ _email: values.test, _name: 'Test Recipient', _company: 'Example Co' }];
}

const campaignId = String(values.campaign || '').trim();
const alreadySent = sentAddresses(readLog(values.log), campaignId);
const suppressed = suppressedAddresses(readSuppressions(values.suppressions));
const selected = selectCampaignBatch(recipients, { alreadySent, suppressed, limit });
const batch = selected.batch;

const templateHtml = readFileSync(values.html, 'utf8');
const subjectTemplate = values.subject;
const assetsDir = values['assets-dir']
  ?? (() => {
    const guess = values.html.replace(/\.html?$/i, '') + '-assets';
    return existsSync(guess) ? guess : undefined;
  })();

const publicUrl = String(process.env.MAILROOM_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const unsubscribeMailto = String(process.env.MAILROOM_UNSUBSCRIBE_MAILTO || '').trim();
const unsubSecret = publicUrl
  ? loadOrCreateUnsubSecret(
      String(process.env.MAILROOM_UNSUBSCRIBE_SECRET || '').trim(),
      join(dirname(values.log), '.unsub-secret'),
    )
  : '';
const hasUnsubscribeLink = Boolean((publicUrl && unsubSecret) || unsubscribeMailto);

const preflight = inspectTemplate({
  templateHtml,
  subjectTemplate,
  assetsDir,
  recipients: batch.length ? batch : recipients,
  hasUnsubscribeLink,
});

const cfg = resolveSmtpConfig();
const replyTo = values['reply-to'] || cfg.replyTo || '';
console.log('\nSMTP');
console.log('────');
console.log(`  host      ${cfg.host}:${cfg.port} (${cfg.secure ? 'implicit TLS' : 'STARTTLS required'})`);
console.log(`  user      ${cfg.user || '(not set)'}`);
console.log(`  from      ${cfg.from}`);
if (replyTo) console.log(`  reply-to  ${replyTo}`);
console.log(`  password  ${cfg.pass ? `${cfg.pass.slice(0, 2)}${'•'.repeat(8)}` : '(not set)'}`);
console.log(`  to send   ${batch.length} of ${recipients.length}${selected.alreadySentCount ? ` (${selected.alreadySentCount} already sent)` : ''}${selected.suppressedCount ? ` (${selected.suppressedCount} suppressed)` : ''}${selected.truncated ? ` (${selected.truncated} held by limit)` : ''}`);
console.log(`  delay     ${delayMs}ms between sends`);
if (campaignId) console.log(`  campaign  ${campaignId}`);

if (preflight.missingAssets.length) {
  console.warn(`  WARNING   missing cid assets: ${preflight.missingAssets.join(', ')}`);
}
if (preflight.gmailClipRisk) {
  console.warn(`  WARNING   HTML is ${(preflight.htmlBytes / 1024).toFixed(1)} KB (exceeds Gmail 102 KB clip threshold)`);
}
if (preflight.placeholderLinks.length) {
  console.warn(`  WARNING   placeholder link(s) found: ${preflight.placeholderLinks.join(', ')}`);
}
if (preflight.missingUnsubscribeConfig) {
  console.warn('  WARNING   template uses {{unsubscribe_url}}, but neither MAILROOM_PUBLIC_URL nor MAILROOM_UNSUBSCRIBE_MAILTO is configured');
}

// ── Preview (default) — works without credentials ───────────────────
if (!values.send && !values.test && !values.dump) {
  console.log('Preview (nothing sent)');
  console.log('─────────────────────');
  const sample = batch.length ? batch : recipients;
  for (const rec of sample.slice(0, 3)) {
    console.log(`\n  to:      ${rec._email}`);
    console.log(`  subject: ${renderSubject(subjectTemplate, rec)}`);
    console.log(`  name:    ${rec._name || '(blank)'}`);
    console.log(`  company: ${rec._company || '(blank)'}`);
    console.log(`  inline:  ${attachmentsFor(render(templateHtml, rec), assetsDir).length} image(s)`);
  }
  console.log(`\nReady: ${batch.length} message(s) to send.`);
  if (!cfg.configured) {
    console.log('SMTP is not configured yet — set SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/EMAIL_FROM');
    console.log('(or run `npm start` to configure in browser) before using --test or --send.');
  }
  console.log('Next: --test you@example.com  then  --send\n');
  process.exit(0);
}

if (!cfg.configured) {
  console.log('\n  SMTP is not configured. Set SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/EMAIL_FROM');
  console.log('  (or configure via `npm start`) and re-run.\n');
  process.exit(1);
}

if (values.send && preflight.missingUnsubscribeConfig) {
  die('Template uses {{unsubscribe_url}}, but neither MAILROOM_PUBLIC_URL nor MAILROOM_UNSUBSCRIBE_MAILTO is configured');
}

const mailer = createMailer(cfg);
const ok = await mailer.verify();
if (!ok.ok) {
  console.log(`\n  Connection failed: ${ok.error}`);
  console.log('  Check App Password, port/TLS mode, and outbound SMTP access.\n');
  process.exit(1);
}
console.log('  connection ok\n');

// ── Dump: render the first recipient to a file, send nothing ─────────
if (values.dump) {
  const rec = (batch.length ? batch : recipients)[0];
  const html = render(templateHtml, rec);
  writeFileSync(values.dump, html);
  console.log(`Wrote ${values.dump} (${html.length} bytes)`);
  console.log(`  recipient: ${rec._email}\n`);
  mailer.close();
  process.exit(0);
}

// ── Test mode: one rendered message to a single address ──────────────
if (values.test) {
  const baseRec = (batch.length ? batch : recipients)[0];
  const unsubUrl = resolveUnsubscribeUrl({
    email: values.test,
    campaign: campaignId,
    publicUrl,
    secret: unsubSecret,
    mailto: unsubscribeMailto,
  });
  const rec = { ...baseRec, _email: values.test, ...(unsubUrl ? { _unsubscribe_url: unsubUrl } : {}) };
  const subject = renderSubject(subjectTemplate, rec);
  const html = render(templateHtml, rec);
  console.log(`Test send to ${values.test}`);
  console.log(`  subject: ${subject}`);
  const result = await mailer.send({
    to: values.test,
    subject,
    html,
    assetsDir,
    replyTo,
    unsubscribeMailto,
    unsubscribeUrl: publicUrl && unsubSecret
      ? resolveUnsubscribeUrl({ email: values.test, campaign: campaignId, publicUrl, secret: unsubSecret })
      : '',
  });
  console.log(`  ${result.success ? 'sent' : `FAILED: ${result.error}`}\n`);
  mailer.close();
  process.exit(result.success ? 0 : 1);
}

// ── Send ─────────────────────────────────────────────────────────────
let stopping = false;
const onSignal = () => {
  if (stopping) process.exit(1);
  stopping = true;
  console.error('\nStopping after the message in flight...');
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

const summary = await runCampaign({
  recipients: batch,
  templateHtml,
  subjectTemplate,
  assetsDir,
  campaignId,
  alreadySent,
  suppressed,
  suppressionsPath: values.suppressions,
  logSkips: false,
  delayMs,
  jitterRatio: delayMs >= 1000 ? 0.15 : 0,
  replyTo,
  unsubscribeMailto,
  publicUrl,
  unsubscribeSecret: unsubSecret,
  mailer,
  logPath: values.log,
  shouldStop: () => stopping,
  onEvent: (event) => {
    if (event.type === 'progress') {
      const n = `[${event.index}/${event.total}]`;
      if (event.status === 'skip') console.log(`${n} skip   ${event.email} (${event.reason || 'already sent'})`);
      else if (event.status === 'sent') console.log(`${n} sent   ${event.email}`);
      else {
        const tag = event.bounce === 'hard'
          ? ` (hard bounce${event.suppressed ? ', auto-suppressed' : ''})`
          : '';
        console.log(`${n} FAILED ${event.email}${tag} — ${event.error}`);
      }
    } else if (event.type === 'fatal') {
      console.error(`\nFATAL: ${event.error}\nStopping so the mailbox is not locked.`);
    }
  },
});

process.off('SIGINT', onSignal);
process.off('SIGTERM', onSignal);
mailer.close();

console.log('\nDone');
console.log('────');
console.log(`  sent    ${summary.sent}`);
console.log(`  failed  ${summary.failed}`);
if (summary.hardBounced) console.log(`  bounced ${summary.hardBounced}`);
console.log(`  skipped ${selected.alreadySentCount + selected.suppressedCount + summary.skipped}`);
console.log(`  log     ${values.log}`);
if (summary.failures.length) {
  console.log('\nFailures');
  for (const f of summary.failures) console.log(`  ${f.email} — ${f.error}`);
  process.exitCode = 1;
}
if (summary.stopped) process.exitCode = 1;
