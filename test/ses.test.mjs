// Amazon SES sending and its bounce feed. Nothing here reaches AWS: the API
// is a local fake, SNS messages are signed with a test key, and SNS
// confirmation uses an injected fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CSV, get, post, startServer } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';
import { configProblems } from '../src/lib/config.mjs';
import { createMailer, isFatal, isHardBounce, isTransient, runCampaign } from '../src/lib/core.mjs';
import { missingSmtpFields, resolveSmtpConfig } from '../src/lib/mailer.mjs';
import { signRequest } from '../src/lib/ses.mjs';
import { confirmSnsSubscription, snsUrl as snsConfirmationUrl } from '../src/lib/sns.mjs';
import { snsMessage, startFakeSns } from './helpers/sns.mjs';

const KEYS = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const sesEnv = (endpoint, extra = {}) => ({
  MAILROOM_SEND_PROVIDER: 'ses',
  SES_REGION: 'eu-west-1',
  SES_ENDPOINT: endpoint,
  EMAIL_FROM: 'Desk <desk@local.test>',
  ...KEYS,
  ...extra,
});

/**
 * A stand-in for the SES v2 API. reply() may return {status, headers, body}
 * to answer with something other than success, or 'drop' to cut the link.
 */
async function startFakeSes(reply = () => null) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const request = { method: req.method, url: req.url, headers: req.headers, raw, body: raw ? JSON.parse(raw) : null };
      requests.push(request);
      const custom = reply(request);
      if (custom === 'drop') return req.socket.destroy();
      if (custom === 'truncate') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
        res.write('{"MessageId":');
        return setTimeout(() => req.socket.destroy(), 20);
      }
      const { status = 200, headers = {}, body } = custom || {
        body: req.method === 'GET' ? { SendingEnabled: true } : { MessageId: 'ses-id-' + requests.length },
      };
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      return res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    requests,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

const message = { to: 'reader@example.com', name: 'Reader', subject: 'Hello', html: '<p>Hi</p>', assetsDir: null };

test('signRequest reproduces the AWS Signature Version 4 test vector', () => {
  const headers = signRequest({
    method: 'GET',
    url: new URL('https://example.amazonaws.com/'),
    region: 'us-east-1',
    service: 'service',
    accessKeyId: KEYS.AWS_ACCESS_KEY_ID,
    secretAccessKey: KEYS.AWS_SECRET_ACCESS_KEY,
    now: new Date('2015-08-30T12:36:00Z'),
  });
  assert.equal(
    headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, '
    + 'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  );
});

test('SES is off unless chosen and fully configured', () => {
  const smtp = resolveSmtpConfig({ ...KEYS, SES_REGION: 'eu-west-1' });
  assert.equal(smtp.provider, 'smtp', 'AWS credentials alone do not switch the provider');
  assert.equal(smtp.configured, false);

  const bare = resolveSmtpConfig({ MAILROOM_SEND_PROVIDER: 'ses' });
  assert.equal(bare.provider, 'ses');
  assert.equal(bare.configured, false);
  assert.deepEqual(missingSmtpFields(bare), ['SES_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']);

  const ready = resolveSmtpConfig({ MAILROOM_SEND_PROVIDER: 'SES', AWS_REGION: 'us-east-1', ...KEYS });
  assert.equal(ready.configured, true);
  assert.equal(ready.ses.region, 'us-east-1');
  assert.deepEqual(missingSmtpFields(ready), []);
});

test('provider, region and endpoint are validated', () => {
  const problems = (env) => configProblems(env, { createDirectories: false });
  assert.deepEqual(problems({ MAILROOM_SEND_PROVIDER: 'ses', SES_REGION: 'eu-west-1' }), []);
  assert.match(problems({ MAILROOM_SEND_PROVIDER: 'mailgun' })[0], /must be "smtp" or "ses"/);
  assert.match(problems({ MAILROOM_SEND_PROVIDER: 'ses', SES_REGION: 'Europe' })[0], /SES_REGION/);
  assert.match(problems({ MAILROOM_SEND_PROVIDER: 'ses', SES_ENDPOINT: 'http://example.com' })[0], /SES_ENDPOINT/);
  assert.match(problems({ MAILROOM_SEND_PROVIDER: 'ses', SES_ENDPOINT: 'nonsense' })[0], /SES_ENDPOINT/);
  assert.deepEqual(problems({ MAILROOM_SEND_PROVIDER: 'ses', SES_ENDPOINT: 'http://127.0.0.1:4566' }), []);
  assert.deepEqual(problems({ MAILROOM_SEND_PROVIDER: 'ses', SES_ENDPOINT: 'https://vpce.example.com' }), []);
});

test('a message goes to the SES API signed, as raw MIME, to one recipient', async (t) => {
  const ses = await startFakeSes();
  t.after(ses.close);
  const cfg = resolveSmtpConfig(sesEnv(ses.url, {
    SES_CONFIGURATION_SET: 'mailroom-events',
    AWS_SESSION_TOKEN: 'session-token',
    MAILROOM_PUBLIC_URL: 'https://news.example.com',
    UNSUBSCRIBE_MAILTO: 'unsub@local.test',
  }));
  const mailer = createMailer(cfg);
  const result = await mailer.send(message);
  mailer.close();

  assert.equal(result.success, true);
  assert.equal(result.messageId, 'ses-id-1');
  const [request] = ses.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v2/email/outbound-emails');
  assert.deepEqual(request.body.Destination, { ToAddresses: ['reader@example.com'] });
  assert.equal(request.body.ConfigurationSetName, 'mailroom-events');
  const mime = Buffer.from(request.body.Content.Raw.Data, 'base64').toString();
  assert.match(mime, /^From: Desk <desk@local\.test>/m);
  assert.match(mime, /^Subject: Hello/m);
  assert.match(mime, /^List-Unsubscribe: /m);
  assert.doesNotMatch(mime, /^Bcc:/mi);

  // The signature covers this very body: recompute it from what arrived.
  const { authorization, 'x-amz-date': amzDate, 'x-amz-security-token': token } = request.headers;
  assert.equal(token, 'session-token');
  assert.match(authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, /);
  const [, y, mo, d, h, mi, s] = amzDate.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/);
  const expected = signRequest({
    method: 'POST',
    url: new URL(ses.url + '/v2/email/outbound-emails'),
    headers: { 'content-type': 'application/json' },
    body: request.raw,
    region: 'eu-west-1',
    service: 'ses',
    accessKeyId: KEYS.AWS_ACCESS_KEY_ID,
    secretAccessKey: KEYS.AWS_SECRET_ACCESS_KEY,
    sessionToken: 'session-token',
    now: new Date(y + '-' + mo + '-' + d + 'T' + h + ':' + mi + ':' + s + 'Z'),
  });
  assert.equal(authorization, expected.authorization);
  assert.ok(!JSON.stringify(request).includes(KEYS.AWS_SECRET_ACCESS_KEY), 'the secret key is never sent');
});

test('verify checks that the account may send', async (t) => {
  let enabled = true;
  const ses = await startFakeSes((req) => (req.method === 'GET' ? { body: { SendingEnabled: enabled } } : null));
  t.after(ses.close);
  const mailer = createMailer(resolveSmtpConfig(sesEnv(ses.url)));
  assert.deepEqual(await mailer.verify(), { ok: true });
  assert.equal(ses.requests[0].url, '/v2/email/account');
  enabled = false;
  const paused = await mailer.verify();
  assert.equal(paused.ok, false);
  assert.match(paused.error, /paused/);
  mailer.close();
});

test('SES errors are classified the way the send loop expects', async (t) => {
  const type = (name) => ({ 'x-amzn-errortype': name });
  const cases = [
    ['throttled', { status: 429, headers: type('TooManyRequestsException'), body: { message: 'Maximum sending rate exceeded.' } }, 'transient'],
    ['server error', { status: 503, body: { message: 'Service Unavailable' } }, 'transient'],
    ['bad credentials', { status: 403, headers: type('UnrecognizedClientException:http://x'), body: { message: 'The security token included in the request is invalid.' } }, 'fatal'],
    ['sending paused', { status: 400, headers: type('SendingPausedException'), body: { message: 'Sending is paused for this account.' } }, 'fatal'],
    ['sender not verified', { status: 400, headers: type('MailFromDomainNotVerifiedException'), body: { message: 'Mail from domain not verified.' } }, 'fatal'],
    ['quota', { status: 400, headers: type('MessageRejected'), body: { message: 'Daily message quota exceeded.' } }, 'fatal'],
    ['unverified identity', { status: 400, headers: type('MessageRejected'), body: { message: 'Email address is not verified. The following identities failed the check in region EU-WEST-1: desk@local.test' } }, 'fatal'],
    ['rejected', { status: 400, headers: type('MessageRejected'), body: { message: 'Message contains invalid characters.' } }, 'permanent'],
    ['suppression list', { status: 400, headers: type('MessageRejected'), body: { message: 'Address is on the account-level suppression list.' } }, 'bounce'],
    ['proxy page', { status: 502, body: 'Bad gateway' }, 'transient'],
  ];
  for (const [name, answer, expected] of cases) {
    const ses = await startFakeSes((req) => (req.method === 'POST' ? answer : null));
    t.after(ses.close);
    const mailer = createMailer(resolveSmtpConfig(sesEnv(ses.url)));
    const result = await mailer.send(message);
    mailer.close();
    assert.equal(result.success, false, name);
    assert.equal(result.uncertain, false, name + ': an answer from SES is never uncertain');
    const seen = isFatal(result) ? 'fatal' : isHardBounce(result) ? 'bounce' : isTransient(result) ? 'transient' : 'permanent';
    assert.equal(seen, expected, name + ': ' + result.error);
  }
});

test('a dead link before or during the request is told apart', async (t) => {
  const ses = await startFakeSes(() => 'drop');
  t.after(ses.close);
  const lost = await createMailer(resolveSmtpConfig(sesEnv(ses.url))).send(message);
  assert.equal(lost.success, false);
  assert.equal(lost.uncertain, true, 'the request may have arrived');
  assert.equal(isTransient(lost), true);

  await ses.close();
  const refused = await createMailer(resolveSmtpConfig(sesEnv(ses.url))).send(message);
  assert.equal(refused.success, false);
  assert.equal(refused.uncertain, false, 'nothing left this machine');
  assert.equal(isTransient(refused), true);
});

test('a reply cut off after SES accepted the message is uncertain, not failed', async (t) => {
  const ses = await startFakeSes((req) => (req.method === 'POST' ? 'truncate' : null));
  t.after(ses.close);
  const result = await createMailer(resolveSmtpConfig(sesEnv(ses.url))).send(message);
  assert.equal(result.success, false);
  assert.equal(result.uncertain, true, 'SES may have sent it; a resume must not treat it as unsent');
});

test('settings can be saved and tested on SES without SMTP credentials', async (t) => {
  const ses = await startFakeSes();
  const server = await startServer({ env: sesEnv(ses.url) });
  t.after(async () => { await server.stop(); await ses.close(); });
  const tested = await post(server.base, '/api/settings/test', { from: 'Desk <desk@local.test>' });
  assert.equal(tested.status, 200, JSON.stringify(tested.data));
  assert.equal(tested.data.ok, true);
  const saved = await post(server.base, '/api/settings', { from: 'Desk <desk@local.test>', replyTo: 'help@example.com' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.ok, true);
  assert.equal((await get(server.base, '/api/settings')).data.replyTo, 'help@example.com');
});

test('a campaign sends through SES and holds back an address SES refuses as a past bounce', async (t) => {
  const ses = await startFakeSes((req) => (req.method === 'POST' && req.body.Destination.ToAddresses[0] === 'two@example.com'
    ? { status: 400, headers: { 'x-amzn-errortype': 'MessageRejected' }, body: { message: 'Address is on the account-level suppression list.' } }
    : null));
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-ses-'));
  t.after(async () => { await ses.close(); rmSync(dir, { recursive: true, force: true }); });
  const mailer = createMailer(resolveSmtpConfig(sesEnv(ses.url)));
  const suppressionPath = join(dir, 'suppressed.csv');
  const run = await runCampaign({
    recipients: ['one', 'two', 'three'].map((n) => ({ _email: n + '@example.com', _name: n, _company: '' })),
    templateHtml: '<p>Hi</p>',
    subjectTemplate: 'Hi',
    assetsDir: null,
    campaignId: 'ses-campaign',
    suppressionPath,
    logPath: join(dir, 'sent.jsonl'),
    limits: { perHour: 0, perDomainPerHour: 0, perDay: 0 },
    delayMs: 0,
    mailer,
    shouldStop: () => false,
    onEvent: () => {},
  });
  mailer.close();
  assert.equal(run.sent, 2);
  assert.equal(ses.requests.length, 3);
  assert.match(readFileSync(suppressionPath, 'utf8'), /two@example\.com/);
  assert.doesNotMatch(readFileSync(suppressionPath, 'utf8'), /one@example\.com|three@example\.com/);
});

test('the server sends through SES when chosen, and through SMTP when it is not', async (t) => {
  const ses = await startFakeSes();
  const sink = await startSmtpSink();
  const chosen = await startServer({ env: sesEnv(ses.url) });
  const notChosen = await startServer({
    env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'Desk <desk@local.test>', SES_REGION: 'eu-west-1', ...KEYS, SES_ENDPOINT: ses.url },
  });
  t.after(async () => { await chosen.stop(); await notChosen.stop(); await ses.close(); await sink.close(); });
  const draft = { csv: CSV, html: 'templates/example-newsletter.html', subject: 'Hi', to: 'me@example.test' };

  assert.equal((await get(chosen.base, '/api/state')).data.setup.configured, true);
  assert.equal((await post(chosen.base, '/api/verify', {})).data.ok, true);
  const viaSes = await post(chosen.base, '/api/test', draft);
  assert.equal(viaSes.status, 200, JSON.stringify(viaSes.data));
  assert.equal(viaSes.data.ok, true);
  assert.deepEqual(ses.requests.filter((r) => r.method === 'POST').map((r) => r.body.Destination.ToAddresses), [['me@example.test']]);
  assert.equal(sink.messages.length, 0);

  const before = ses.requests.length;
  const viaSmtp = await post(notChosen.base, '/api/test', draft);
  assert.equal(viaSmtp.data.ok, true, JSON.stringify(viaSmtp.data));
  assert.equal(sink.messages.length, 1);
  assert.equal(ses.requests.length, before, 'AWS keys in the environment alone never reach SES');
});

// ── bounces and complaints through SNS ───────────────────────────────
const secret = 'sns-webhook-secret-123456';
const basic = (password) => 'Basic ' + Buffer.from('mailroom:' + password).toString('base64');
const sns = (event) => JSON.stringify(snsMessage({ Message: JSON.stringify(event) }));
const sendToHook = (server, body, authorization) => fetch(server.base + '/api/webhooks/bounces', {
  method: 'POST',
  headers: { 'content-type': 'text/plain; charset=UTF-8', ...(authorization ? { authorization } : {}) },
  body,
});

test('SES bounces and complaints arrive through SNS with the endpoint password as Basic auth', async (t) => {
  const fake = await startFakeSns();
  t.after(fake.close);
  const server = await startServer({ env: { MAILROOM_WEBHOOK_SECRET: secret, ...fake.env } });
  t.after(server.stop);
  const bounce = (kind, address) => ({ notificationType: 'Bounce', bounce: { bounceType: kind, bouncedRecipients: [{ emailAddress: address }] } });

  assert.equal((await sendToHook(server, sns(bounce('Permanent', 'gone@example.com')))).status, 401);
  assert.equal((await sendToHook(server, sns(bounce('Permanent', 'gone@example.com')), basic('wrong'))).status, 401);
  assert.equal((await get(server.base, '/api/suppression')).data.emails.length, 0);

  assert.equal((await sendToHook(server, sns(bounce('Permanent', 'gone@example.com')), basic(secret))).status, 200);
  assert.equal((await sendToHook(server, sns(bounce('Transient', 'full@example.com')), basic(secret))).status, 200);
  assert.equal((await sendToHook(server, sns(bounce('Undetermined', 'odd@example.com')), basic(secret))).status, 200);
  assert.equal((await sendToHook(server, sns({
    eventType: 'Complaint',
    complaint: { complainedRecipients: [{ emailAddress: 'upset@example.com' }] },
  }), basic(secret))).status, 200);
  assert.equal((await sendToHook(server, sns({ eventType: 'Delivery', delivery: { recipients: ['fine@example.com'] } }), basic(secret))).status, 200);
  // Not valid JSON inside the envelope: ignored, nothing suppressed.
  assert.equal((await sendToHook(server, JSON.stringify(snsMessage({ Message: 'not json' })), basic(secret))).status, 200);

  const list = await get(server.base, '/api/suppression');
  assert.deepEqual(list.data.entries.map((e) => [e.email, e.reason]).sort(), [['gone@example.com', 'hard-bounce'], ['upset@example.com', 'complaint']]);
});

test('an SNS subscription is confirmed only at an https SNS address', async (t) => {
  const server = await startServer({ env: { MAILROOM_WEBHOOK_SECRET: secret } });
  t.after(server.stop);
  let fetched = 0;
  const trap = createServer((req, res) => { fetched++; res.end('ok'); });
  await new Promise((resolve) => trap.listen(0, '127.0.0.1', resolve));
  t.after(() => trap.close());

  for (const url of [
    'http://127.0.0.1:' + trap.address().port + '/confirm',
    'http://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription',
    'https://sns.eu-west-1.amazonaws.com.evil.example/?Action=ConfirmSubscription',
    'https://evil.example/sns.eu-west-1.amazonaws.com',
    'https://user@sns.eu-west-1.amazonaws.com/',
    'not a url',
  ]) {
    const res = await sendToHook(server, JSON.stringify({ Type: 'SubscriptionConfirmation', SubscribeURL: url }), basic(secret));
    assert.equal(res.status, 400, url);
  }
  assert.equal((await sendToHook(server, JSON.stringify({ Type: 'SubscriptionConfirmation', SubscribeURL: 'https://sns.eu-west-1.amazonaws.com/' }))).status, 401);
  assert.equal(fetched, 0);
});

test('snsConfirmationUrl accepts SNS addresses only, and confirmation reports the outcome', async () => {
  assert.equal(snsConfirmationUrl('https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=t')?.hostname, 'sns.eu-west-1.amazonaws.com');
  assert.equal(snsConfirmationUrl('https://sns.cn-north-1.amazonaws.com.cn/?x=1')?.hostname, 'sns.cn-north-1.amazonaws.com.cn');
  assert.equal(snsConfirmationUrl('https://sns.eu-west-1.amazonaws.com:8443/'), null);
  assert.equal(snsConfirmationUrl('https://s3.eu-west-1.amazonaws.com/'), null);
  assert.equal(snsConfirmationUrl('https://sns.s3.amazonaws.com/'), null, 'a bucket named sns is not SNS');
  assert.equal(snsConfirmationUrl('https://sns.s3-website-us-east-1.amazonaws.com/'), null);
  assert.equal(snsConfirmationUrl(undefined), null);

  const url = snsConfirmationUrl('https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription');
  const seen = [];
  assert.equal(await confirmSnsSubscription(url, async (u, init) => { seen.push([String(u), init.redirect]); return { ok: true }; }), true);
  assert.deepEqual(seen, [[url.href, 'error']]);
  assert.equal(await confirmSnsSubscription(url, async () => ({ ok: false })), false);
  assert.equal(await confirmSnsSubscription(url, async () => { throw new Error('offline'); }), false);
});
