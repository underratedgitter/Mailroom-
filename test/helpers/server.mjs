// Boots the real HTTP/HTTPS server on a free port with an isolated config and log.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './smtp-sink.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Synthetic recipients keep fresh-clone tests independent of private CSVs.
mkdirSync(join(ROOT, 'data'), { recursive: true });
const fixtureDir = mkdtempSync(join(ROOT, 'data', '.mailroom-test-'));
export const CSV = `data/${basename(fixtureDir)}/recipients.csv`;
writeFileSync(join(ROOT, CSV), 'email,name,company\n'
  + 'director@example.com,Director,Example Company\n'
  + 'one@example.com,One,Example Company\n'
  + 'two@example.com,Two,Example Company\n'
  + 'three@example.com,Three,Example Company\n');
process.once('exit', () => rmSync(fixtureDir, { recursive: true, force: true }));

// The developer's own settings must never leak into a test.
const INHERITED_ENV = [
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'EMAIL_FROM', 'SMTP_SECURE',
  'MAILROOM_PASSWORD', 'MAILROOM_PASSWORD_HASH', 'MAILROOM_TRUST_PROXY',
  'MAILROOM_SESSION_TTL_SECONDS', 'MAILROOM_TLS_CERT', 'MAILROOM_TLS_KEY', 'MAILROOM_ALLOW_INSECURE',
  'MAILROOM_STATE_DIR', 'GUI_ALLOWED_HOSTS', 'SCHEDULE_FILE', 'SCHEDULER_INTERVAL_MS', 'SCHEDULE_GRACE_MS', 'MAILROOM_PAUSE_SCHEDULER',
  'SEND_LOG_MAX_BYTES', 'SEND_LOG_KEEP',
  'SUPPRESSION_FILE', 'MAX_PER_HOUR', 'MAX_PER_DOMAIN_PER_HOUR', 'MAX_PER_DAY', 'EMAIL_REPLY_TO', 'UNSUBSCRIBE_MAILTO', 'UNSUBSCRIBE_URL',
  'MAILROOM_PUBLIC_URL', 'MAILROOM_UNSUBSCRIBE_SECRET', 'MAILROOM_UNSUBSCRIBE_PREVIOUS_SECRET', 'UNSUBSCRIBE_SECRET_FILE',
  'MAILROOM_WEBHOOK_SECRET', 'MAILROOM_SNS_TOPIC_ARNS', 'DKIM_SELECTOR', 'MAILROOM_USERS_FILE', 'AUDIT_LOG', 'MAILROOM_SIGNUP_LIST', 'MAILROOM_SIGNUP_NOTICE',
  'MAILROOM_SEND_PROVIDER', 'SES_REGION', 'SES_ENDPOINT', 'SES_CONFIGURATION_SET', 'AWS_REGION', 'AWS_DEFAULT_REGION',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
];

function serverEnv(workDir, port, env) {
  const childEnv = { ...process.env };
  for (const key of INHERITED_ENV) delete childEnv[key];
  return Object.assign(childEnv, {
    GUI_HOST: '127.0.0.1',
    GUI_PORT: String(port),
    MAILROOM_CONFIG: join(workDir, 'config.env'),
    SEND_LOG: join(workDir, 'sent.jsonl'),
    SCHEDULE_FILE: join(workDir, 'schedule.json'),
    SUPPRESSION_FILE: join(workDir, 'suppressed.csv'),
    ...env,
  });
}

function spawnServer(workDir, port, env, cwd = ROOT) {
  const child = spawn(process.execPath, [join(ROOT, 'src/gui.mjs')], {
    cwd,
    env: serverEnv(workDir, port, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  return { child, output: () => output };
}

const schemeFor = (env) => (env.MAILROOM_TLS_CERT && env.MAILROOM_TLS_KEY ? 'https' : 'http');

export async function startServer({ env = {}, dir = null, cwd = ROOT } = {}) {
  const workDir = dir || mkdtempSync(join(tmpdir(), 'mailroom-test-'));
  const port = await freePort();
  const { child, output } = spawnServer(workDir, port, env, cwd);

  const base = `${schemeFor(env)}://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${output()}`);
    try {
      const res = await fetch(`${base}/api/state`);
      if (res.status < 500) {
        return {
        base,
        port,
        child,
        workDir,
        output,
        stop: (opts = {}) => stop(child, workDir, opts),
      };
      }
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  child.kill('SIGKILL');
  throw new Error(`server did not start:\n${output()}`);
}

/**
 * Starts the server with the given environment and waits for it to exit.
 * Used for configuration that must be refused before the port is bound.
 */
export async function expectStartupFailure({ env = {}, timeout = 10000 } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'mailroom-refused-'));
  const port = await freePort();
  const { child, output } = spawnServer(workDir, port, env);

  try {
    return await new Promise((resolveDone, rejectDone) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectDone(new Error(`server kept running instead of refusing to start:\n${output()}`));
      }, timeout);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolveDone({ code, signal, output: output() });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        rejectDone(err);
      });
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function stop(child, workDir, { keepData = false } = {}) {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((resolveDone) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolveDone(); }, 3000);
      child.on('exit', () => { clearTimeout(timer); resolveDone(); });
    });
  }
  if (!keepData) rmSync(workDir, { recursive: true, force: true });
}

function parseBody(text) {
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}

async function readResponse(res) {
  return { status: res.status, data: parseBody(await res.text()), headers: res.headers };
}

export async function post(base, path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  });
  return readResponse(res);
}

export async function reviewedSend(base, draft) {
  const review = await post(base, '/api/preview', { ...draft, review: true });
  if (review.status !== 200 || !review.data.reviewId) {
    throw new Error('Campaign review failed: ' + JSON.stringify(review.data));
  }
  return post(base, '/api/send', { ...draft, confirm: true, reviewId: review.data.reviewId });
}

export async function get(base, path, headers = {}) {
  const res = await fetch(`${base}${path}`, { headers, redirect: 'manual' });
  return readResponse(res);
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
