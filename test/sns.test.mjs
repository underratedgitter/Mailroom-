// Amazon SNS messages through POST /api/webhooks/bounces: signature, signing
// certificate, topics, age and repeats. Nothing here reaches Amazon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configProblems } from '../src/lib/config.mjs';
import { expectStartupFailure, get, post, startServer } from './helpers/server.mjs';
import { CERT_URL, HOST, TOPIC, makeCertificate, snsMessage, startFakeSns } from './helpers/sns.mjs';

const SECRET = 'sns-signature-test-secret';
const HOUR = 60 * 60 * 1000;
const bounce = (email) => JSON.stringify({ notificationType: 'Bounce', bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: email }] } });
const certAt = (name, host = HOST) => `https://${host}/SimpleNotificationService-${name}.pem`;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

async function setup(t, { paths, env = {} } = {}) {
  const fake = await startFakeSns(paths);
  t.after(fake.close);
  const server = await startServer({ env: { MAILROOM_WEBHOOK_SECRET: SECRET, ...fake.env, ...env } });
  t.after(server.stop);
  return {
    fake,
    server,
    send: (body, headers = {}) => post(server.base, '/api/webhooks/bounces', body, { authorization: `Bearer ${SECRET}`, ...headers }),
    suppressed: async () => (await get(server.base, '/api/suppression')).data.emails.sort(),
  };
}

test('signed messages of both signature versions are accepted, with one certificate download', async (t) => {
  const { fake, send, suppressed } = await setup(t);
  for (const [email, fields] of [
    ['v1@example.com', { SignatureVersion: '1' }],
    ['v1-subject@example.com', { SignatureVersion: '1', Subject: 'Amazon SES Email Event Notification' }],
    ['v2@example.com', { SignatureVersion: '2' }],
    ['v2-subject@example.com', { SignatureVersion: '2', Subject: 'Zustellung fehlgeschlagen: für Zoë' }],
  ]) {
    const res = await send(snsMessage({ Message: bounce(email), ...fields }));
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(res.data.added, [email]);
  }
  assert.equal((await suppressed()).length, 4);
  assert.deepEqual(fake.asked, [CERT_URL]);
});

test('a subscription is confirmed only from a signed message, and an unsubscribe notice is never undone', async (t) => {
  const { fake, server, send } = await setup(t);
  for (const SignatureVersion of ['1', '2']) {
    const message = snsMessage({ Type: 'SubscriptionConfirmation', SignatureVersion });
    const res = await send(message);
    assert.deepEqual([res.status, res.data], [200, { ok: true, subscribed: true }]);
    assert.equal(fake.asked.at(-1), message.SubscribeURL);
  }
  assert.equal(fake.asked.length, 3, 'one certificate and two confirmations');

  // Fields Amazon does not sign must not be read as an event either.
  const notice = { ...snsMessage({ Type: 'UnsubscribeConfirmation' }), notificationType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: 'extra@example.com' }] } };
  const res = await send(notice);
  assert.deepEqual([res.status, res.data.added, res.data.ignoredUnknown], [200, [], 1]);
  assert.equal(fake.asked.length, 3);
  assert.match(server.output(), /unsubscribed from arn:aws:sns:eu-west-1:123456789012:bounces/);
});

test('changing any signed field, the signature or its version has no effect', async (t) => {
  const { fake, server, send, suppressed } = await setup(t);
  const other = {
    Message: bounce('forged@example.com'),
    MessageId: '00000000-0000-4000-8000-000000000000',
    Subject: 'changed',
    Timestamp: ago(1000),
    TopicArn: 'arn:aws:sns:eu-west-1:123456789012:other',
    Token: 'changed',
    SubscribeURL: `https://${HOST}/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=changed`,
  };
  for (const SignatureVersion of ['1', '2']) {
    const signed = {
      Notification: snsMessage({ SignatureVersion, Subject: 'Hello', Message: bounce('real@example.com') }),
      SubscriptionConfirmation: snsMessage({ SignatureVersion, Type: 'SubscriptionConfirmation' }),
      UnsubscribeConfirmation: snsMessage({ SignatureVersion, Type: 'UnsubscribeConfirmation' }),
    };
    for (const [type, message] of Object.entries(signed)) {
      const names = type === 'Notification'
        ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn']
        : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn'];
      for (const name of names) {
        const res = await send({ ...message, [name]: other[name] });
        assert.equal(res.status, 403, `v${SignatureVersion} ${type} ${name}: ${JSON.stringify(res.data)}`);
      }
      assert.equal((await send({ ...message, SignatureVersion: SignatureVersion === '1' ? '2' : '1' })).status, 403);
      assert.equal((await send({ ...message, Signature: 'AAAA' })).status, 403);
      for (const missing of [...names.filter((name) => name !== 'Subject'), 'Signature', 'SignatureVersion', 'SigningCertURL']) {
        assert.equal((await send({ ...message, [missing]: undefined })).status, 400, `${type} without ${missing}`);
      }
      assert.equal((await send({ ...message, SignatureVersion: '3' })).status, 400);
    }
    const { Subject: _dropped, ...withoutSubject } = signed.Notification;
    assert.equal((await send(withoutSubject)).status, 403, 'a signed Subject cannot be removed');
    // The two confirmation types sign the same fields; only Type tells them apart.
    assert.equal((await send({ ...signed.UnsubscribeConfirmation, Type: 'SubscriptionConfirmation' })).status, 403);
    assert.equal((await send({ ...withoutSubject, MessageId: `${signed.Notification.MessageId}\nSubject\nHello` })).status, 400, 'no field can absorb the next');
  }
  assert.deepEqual(await suppressed(), []);
  assert.deepEqual(fake.asked, [CERT_URL], 'no confirmation link was opened');
  assert.match(server.output(), /\[sns\] message refused \(403\): SNS signature does not match the message/);
});

test('hostile certificate and confirmation addresses are refused without any request', async (t) => {
  const { fake, send, suppressed } = await setup(t);
  const file = '/SimpleNotificationService-0123456789abcdef.pem';
  for (const url of [
    `http://${HOST}${file}`,
    `${fake.origin}${file}`,
    `https://evil.example${file}`,
    `https://${HOST}.evil.example${file}`,
    `https://evil.example/${HOST}${file}`,
    `https://user@${HOST}${file}`,
    `https://user:pass@${HOST}${file}`,
    `https://${HOST}:8443${file}`,
    `https://${HOST}:443${file}`,
    `https://${HOST}@evil.example${file}`,
    `https://evil.example\\@${HOST}${file}`,
    `https://sns.s3.amazonaws.com${file}`,
    `https://sns.s3-us-west-2.amazonaws.com${file}`,
    `https://sns.zz-fake-1.amazonaws.com${file}`,
    `https://sns.us-east-1.amazonaws.com${file}`, // real, but not this topic's region
    `https://sns.eu-west-1.amazonaws.com.cn${file}`,
    `https://${HOST}/?Action=GetEndpointAttributes&x=.pem`,
    `https://${HOST}${file}?x=1`,
    `https://${HOST}${file}?`,
    `https://${HOST}${file}#x`,
    `https://${HOST}/other/..${file}`,
    ` https://${HOST}${file}`,
    'https://169.254.169.254/latest/meta-data',
    'file:///etc/hosts',
    'not a url',
    42,
    null,
  ]) {
    const res = await send(snsMessage({ Message: bounce('hostile@example.com'), SigningCertURL: url }));
    assert.equal(res.status, 400, `certificate ${url}: ${JSON.stringify(res.data)}`);
  }
  const query = `?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=token123`;
  for (const url of [
    `http://${HOST}/${query}`,
    `${fake.origin}/${query}`,
    `https://${HOST}.evil.example/${query}`,
    `https://user:pass@${HOST}/${query}`,
    `https://${HOST}:8443/${query}`,
    `https://sns.us-east-1.amazonaws.com/${query}`,
    `https://${HOST}/elsewhere${query}`,
    `https://${HOST}/?Action=Unsubscribe`,
  ]) {
    // Signed by the trusted key, so only the address rule can refuse it.
    const res = await send(snsMessage({ Type: 'SubscriptionConfirmation', SubscribeURL: url }));
    assert.equal(res.status, 400, `confirmation ${url}: ${JSON.stringify(res.data)}`);
  }
  assert.deepEqual(fake.asked, []);
  assert.deepEqual(await suppressed(), []);
});

test('a certificate that cannot be fetched makes Amazon retry, and the retry is processed', async (t) => {
  const certFile = (name) => `/SimpleNotificationService-${name}.pem`;
  let trapped = 0;
  const { fake, send, suppressed } = await setup(t, {
    paths: {
      '/trap': (_req, res) => { trapped++; res.end(makeCertificate()); },
      [certFile('redirect')]: (_req, res) => { res.writeHead(302, { location: '/trap' }); res.end(); },
      [certFile('missing')]: (_req, res) => { res.writeHead(404); res.end(makeCertificate()); },
      [certFile('large')]: (_req, res) => res.end(makeCertificate() + ' '.repeat(70 * 1024)),
      [certFile('junk')]: '<html>not a certificate</html>',
      [certFile('chain')]: makeCertificate() + makeCertificate(),
      [certFile('silent')]: () => {},
      [certFile('drip')]: (_req, res) => {
        res.write('-----BEGIN');
        const timer = setInterval(() => res.write('A'), 200);
        res.on('close', () => clearInterval(timer));
      },
    },
  });
  // The slow answers share one wait; three at a time stays under the download limit.
  const attempt = async (name) => {
    const message = snsMessage({ Message: bounce(`${name}@example.com`), SigningCertURL: certAt(name) });
    const started = Date.now();
    const res = await send(message);
    assert.equal(res.status, 503, `${name}: ${JSON.stringify(res.data)}`);
    assert.ok(Date.now() - started < 10_000, `${name} answered within the 15 seconds Amazon waits`);
    return message;
  };
  const slow = Promise.all(['silent', 'drip'].map(attempt));
  const failed = [];
  for (const name of ['redirect', 'missing', 'large', 'junk', 'chain']) failed.push(await attempt(name));
  failed.push(...await slow);
  assert.equal(trapped, 0, 'redirects are not followed');
  assert.deepEqual(await suppressed(), []);

  for (const name of Object.keys(fake.paths)) delete fake.paths[name];
  for (const message of failed) assert.equal((await send(message)).status, 200);
  assert.equal((await suppressed()).length, failed.length);
});

test('downloads are shared and limited, and the certificate cache is bounded', async (t) => {
  const waiting = [];
  const { fake, send } = await setup(t);
  const hold = (_req, res) => waiting.push(res);
  for (let i = 0; i < 4; i++) fake.paths[`/SimpleNotificationService-held${i}.pem`] = hold;
  const held = [0, 0, 1, 2, 3].map((i) => send(snsMessage({ SigningCertURL: certAt(`held${i}`) })));
  while (waiting.length < 4) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await send(snsMessage({ SigningCertURL: certAt('extra') }))).status, 503, 'a fifth download is put off');
  for (const res of waiting) res.end(makeCertificate());
  for (const res of await Promise.all(held)) assert.equal(res.status, 200);
  assert.equal(fake.asked.length, 4, 'two messages shared one download');

  for (let i = 0; i < 10; i++) assert.equal((await send(snsMessage({ SigningCertURL: certAt(`next${i}`) }))).status, 200);
  const before = fake.asked.length;
  await send(snsMessage({ SigningCertURL: certAt('next9') }));
  assert.equal(fake.asked.length, before);
  delete fake.paths['/SimpleNotificationService-held0.pem'];
  assert.equal((await send(snsMessage({ SigningCertURL: certAt('held0') }))).status, 200);
  assert.equal(fake.asked.length, before + 1, 'the oldest certificate was dropped');
});

test('the certificate itself must be current, issued to SNS and strong enough', async (t) => {
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const cases = {
    expired: [{ to: Date.now() - HOUR }, /has expired/, undefined, 503],
    future: [{ from: Date.now() + HOUR }, /not valid yet/, undefined, 503],
    othername: [{ name: 'evil.example' }, /not issued to Amazon SNS/],
    wildcard: [{ name: '*.amazonaws.com' }, /not issued to Amazon SNS/],
    weak: [{ keys: weak }, /2048 bits/, weak],
    ec: [{ keys: ec }, /2048 bits/, ec],
    stranger: [{ keys: stranger }, /signature does not match/],
  };
  const paths = Object.fromEntries(Object.entries(cases).map(([name, [options]]) => [`/SimpleNotificationService-${name}.pem`, makeCertificate(options)]));
  const { send, suppressed } = await setup(t, { paths });
  for (const [name, [, reason, keys, status = 403]] of Object.entries(cases)) {
    const res = await send(snsMessage({ Message: bounce(`${name}@example.com`), SigningCertURL: certAt(name) }, { keys }));
    assert.equal(res.status, status, name);
    assert.match(res.data.error, reason, name);
  }
  assert.deepEqual(await suppressed(), []);
});

test('newer, GovCloud and China regions use their own hosts and certificate names', async (t) => {
  const regions = [
    ['aws', 'ap-east-1', 'amazonaws.com', 'sns-signing.ap-east-1.amazonaws.com'],
    ['aws-us-gov', 'us-gov-east-1', 'amazonaws.com', 'sns-us-gov-west-1.amazonaws.com'],
    ['aws-cn', 'cn-north-1', 'amazonaws.com.cn', 'sns-cn-north-1.amazonaws.com.cn'],
  ];
  const paths = Object.fromEntries(regions.map(([, region, , name]) => [`/SimpleNotificationService-${region.replaceAll('-', '')}.pem`, makeCertificate({ name })]));
  const { fake, send } = await setup(t, { paths });
  for (const [partition, region, suffix] of regions) {
    const host = `sns.${region}.${suffix}`;
    const fields = {
      TopicArn: `arn:${partition}:sns:${region}:123456789012:bounces`,
      SigningCertURL: certAt(region.replaceAll('-', ''), host),
      Message: bounce(`${region}@example.com`),
    };
    assert.equal((await send(snsMessage(fields))).status, 200, region);
    const SubscribeURL = `https://${host}/?Action=ConfirmSubscription&Token=token123`;
    assert.equal((await send(snsMessage({ ...fields, Type: 'SubscriptionConfirmation', SubscribeURL }))).status, 200, region);
    assert.equal(fake.asked.at(-1), SubscribeURL);
  }
  const wrong = await send(snsMessage({ TopicArn: 'arn:aws-cn:sns:cn-north-1:123456789012:bounces', SigningCertURL: certAt('commercial', 'sns.cn-north-1.amazonaws.com.cn') }));
  assert.equal(wrong.status, 403, 'a China topic is not signed with the commercial certificate');
});

test('MAILROOM_SNS_TOPIC_ARNS limits the topics; without it any topic works and the log says so', async (t) => {
  const second = 'arn:aws:sns:eu-west-1:123456789012:complaints';
  const limited = await setup(t, { env: { MAILROOM_SNS_TOPIC_ARNS: `${TOPIC}, ${second}` } });
  const open = await setup(t);

  const wrong = 'arn:aws:sns:eu-west-1:999999999999:bounces';
  for (const Type of ['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation']) {
    assert.equal((await limited.send(snsMessage({ Type, TopicArn: wrong, Message: bounce('wrong@example.com') }))).status, 403, Type);
  }
  assert.deepEqual(limited.fake.asked, [], 'an unlisted topic causes no request');
  for (const TopicArn of [TOPIC, second]) assert.equal((await limited.send(snsMessage({ TopicArn, Message: bounce('ok@example.com') }))).status, 200);
  assert.deepEqual(await limited.suppressed(), ['ok@example.com']);
  assert.match(limited.server.output(), /webhook +on; Amazon SNS topics allowed: 2/);

  for (let i = 0; i < 2; i++) assert.equal((await open.send(snsMessage({ TopicArn: wrong }))).status, 200);
  assert.match(open.server.output(), /Amazon SNS topics allowed: any \(list yours in MAILROOM_SNS_TOPIC_ARNS\)/);
  assert.equal(open.server.output().split('any Amazon SNS topic is accepted until').length, 2, 'said once per topic');

  // Raw delivery has no signature or topic to check.
  const raw = [JSON.parse(bounce('raw@example.com')), { 'x-amz-sns-rawdelivery': 'true' }];
  assert.equal((await limited.send(...raw)).status, 403);
  assert.deepEqual(await limited.suppressed(), ['ok@example.com']);
  assert.equal((await open.send(...raw)).status, 200, 'an existing raw subscription keeps working');
  assert.match(open.server.output(), /raw message delivery is on/);
});

test('a malformed topic list stops the start', async () => {
  const problems = (value) => configProblems({ MAILROOM_SNS_TOPIC_ARNS: value });
  for (const value of ['', ' ', TOPIC, `${TOPIC},arn:aws-cn:sns:cn-north-1:123456789012:b`]) assert.deepEqual(problems(value), [], value);
  for (const value of [',', 'bounces', `${TOPIC},bounces`, 'arn:aws:sqs:eu-west-1:123456789012:q', 'arn:aws:sns:cn-north-1:123456789012:b', `${TOPIC}:subscription-id`]) {
    assert.equal(problems(value).length, 1, value);
  }
  // A secret pasted into the wrong setting must not end up in the log.
  const { code, output } = await expectStartupFailure({ env: { MAILROOM_SNS_TOPIC_ARNS: `${TOPIC}, pasted-secret` } });
  assert.notEqual(code, 0);
  assert.match(output, /MAILROOM_SNS_TOPIC_ARNS must list topic ARNs.*entry 2 /);
  assert.doesNotMatch(output, /pasted-secret|123456789012:bounces, /);
});

test('a wrong clock makes Amazon retry, with one warning, and the same message works once it is right', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mailroom-clock-'));
  const clockFile = join(dir, 'skew');
  const setClock = (ms) => writeFileSync(clockFile, String(ms));
  setClock(0);
  const paths = {
    '/SimpleNotificationService-expired.pem': makeCertificate({ to: Date.now() + HOUR }),
    '/SimpleNotificationService-notyet.pem': makeCertificate({ from: Date.now() - HOUR }),
  };
  const { server, send, suppressed } = await setup(t, { paths, env: { TEST_CLOCK_FILE: clockFile } });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warnings = () => server.output().split("check this computer's clock").length - 1;

  const early = snsMessage({ Message: bounce('early@example.com') });
  const expired = snsMessage({ Message: bounce('expired@example.com'), SigningCertURL: certAt('expired') });
  // Dated behind the wrong clock, so that only the certificate is out of range.
  const notYet = snsMessage({ Message: bounce('notyet@example.com'), SigningCertURL: certAt('notyet'), Timestamp: ago(3 * HOUR) });
  for (const [skew, reason, message] of [
    [-16 * 60 * 1000, /dated in the future/, early],
    [-16 * 60 * 1000, /dated in the future/, snsMessage({ Type: 'SubscriptionConfirmation' })],
    [2 * HOUR, /has expired/, expired],
    [-2 * HOUR, /not valid yet/, notYet],
  ]) {
    setClock(skew);
    const res = await send(message);
    assert.equal(res.status, 503, JSON.stringify(res.data));
    assert.match(res.data.error, reason);
  }
  assert.deepEqual(await suppressed(), []);
  assert.equal(warnings(), 1, server.output());

  setClock(0);
  for (const message of [early, expired, notYet]) assert.equal((await send(message)).data.added?.length, 1);
  setClock(-HOUR);
  assert.equal((await send(snsMessage())).status, 503);
  assert.equal(warnings(), 2, 'a clock that goes wrong again is reported again');
});

test('old, future and repeated messages change nothing, while late retries still count', async (t) => {
  const { server, send, suppressed } = await setup(t);
  for (const [Timestamp, status] of [[ago(25 * HOUR), 403], [ago(-HOUR), 503]]) {
    assert.equal((await send(snsMessage({ Timestamp, Message: bounce('stale@example.com') }))).status, status, Timestamp);
  }
  assert.equal((await send(snsMessage({ Timestamp: 'yesterday' }))).status, 400);
  assert.deepEqual(await suppressed(), []);

  const late = snsMessage({ Timestamp: ago(3 * HOUR), Message: bounce('late@example.com') });
  assert.deepEqual((await send(late)).data.added, ['late@example.com']);
  assert.equal((await post(server.base, '/api/unsuppress', { email: 'late@example.com' })).status, 200);
  const again = await send(late);
  assert.deepEqual([again.status, again.data], [200, { ok: true, duplicate: true }], 'Amazon must not retry a repeat');
  assert.deepEqual(await suppressed(), [], 'a replay does not suppress the address again');
});

test('a failed confirmation is tried again when Amazon repeats the message', async (t) => {
  const { fake, send } = await setup(t, { paths: { '/': (_req, res) => { res.writeHead(500); res.end(); } } });
  const message = snsMessage({ Type: 'SubscriptionConfirmation' });
  assert.equal((await send(message)).status, 502);
  delete fake.paths['/'];
  assert.deepEqual((await send(message)).data, { ok: true, subscribed: true });
  const asked = fake.asked.length;
  assert.deepEqual((await send(message)).data, { ok: true, duplicate: true });
  assert.equal(fake.asked.length, asked);
});

test('identical confirmations that arrive together make one request and share its result', async (t) => {
  const waiting = [];
  const { fake, server, send } = await setup(t, { paths: { '/': (_req, res) => waiting.push(res) } });
  const message = snsMessage({ Type: 'SubscriptionConfirmation' });
  const confirmations = () => fake.asked.filter((url) => url === message.SubscribeURL).length;
  const together = async (status) => {
    const answers = Promise.all([send(message), send(message), send(message)]);
    while (!waiting.length) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 300)); // time for the others to ask as well
    for (const res of waiting.splice(0)) { res.writeHead(status); res.end(); }
    return (await answers).map((res) => [res.status, res.data.subscribed]);
  };
  assert.deepEqual(await together(500), Array(3).fill([502, undefined]));
  assert.equal(confirmations(), 1);
  assert.deepEqual(await together(200), Array(3).fill([200, true]), 'a failure can be tried again');
  assert.equal(confirmations(), 2);
  assert.deepEqual((await send(message)).data, { ok: true, duplicate: true });
  assert.equal(server.output().split('confirmed').length, 2, 'logged once');
});

test('the shared secret still applies, batches cannot carry SNS messages, and logs stay clean', async (t) => {
  const { fake, server, send, suppressed } = await setup(t);
  const signed = () => snsMessage({ Message: bounce('person@example.com') });
  assert.equal((await post(server.base, '/api/webhooks/bounces', signed())).status, 401);
  assert.equal((await send(signed(), { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await send([{ type: 'hard-bounce', email: 'direct@example.com' }, signed()])).status, 400);
  assert.equal((await send({ events: [signed()] })).status, 400);
  assert.deepEqual(fake.asked, []);
  assert.deepEqual(await suppressed(), []);

  assert.equal((await send({ type: 'hard-bounce', email: 'direct@example.com' })).status, 200);
  assert.equal((await send(signed())).status, 200);
  assert.equal((await send({ ...signed(), Signature: 'AAAA' })).status, 403);
  assert.equal((await send(snsMessage({ TopicArn: 'person@example.com' }))).status, 400);
  assert.deepEqual(await suppressed(), ['direct@example.com', 'person@example.com']);
  assert.match(server.output(), /\[sns\] message refused/);
  assert.doesNotMatch(server.output(), /@example\.com|sns-signature-test-secret|token123/);
});
