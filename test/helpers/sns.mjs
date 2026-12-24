// Signs SNS messages with a key and certificate made here, and stands in for
// the host that serves the certificate and confirms subscriptions.
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';

export const TOPIC = 'arn:aws:sns:eu-west-1:123456789012:bounces';
export const HOST = 'sns.eu-west-1.amazonaws.com';
const CERT_PATH = '/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem';
export const CERT_URL = `https://${HOST}${CERT_PATH}`;
const DAY = 24 * 60 * 60 * 1000;

// ── A minimal X.509 v3 certificate, written as DER ───────────────────
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length]
    : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const seq = (...parts) => der(0x30, ...parts);
const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'));
const SHA256_RSA = seq(oid('2a864886f70d01010b'), der(0x05));
const commonName = (name) => seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(name)))));
const time = (ms) => der(0x18, Buffer.from(new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, '')));

const issuer = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A PEM certificate for `keys`, issued to `name` (both as CN and as a DNS name). */
export function makeCertificate({ keys = signer, name = 'sns.amazonaws.com', from = Date.now() - DAY, to = Date.now() + DAY } = {}) {
  const dnsNames = der(0x04, seq(der(0x82, Buffer.from(name))));
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    SHA256_RSA,
    commonName('Test issuer'),
    seq(time(from), time(to)),
    commonName(name),
    keys.publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(seq(oid('551d11'), dnsNames))),
  );
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, issuer.privateKey));
  const text = seq(body, SHA256_RSA, signature).toString('base64').replace(/.{64}/g, '$&\n');
  return `-----BEGIN CERTIFICATE-----\n${text}\n-----END CERTIFICATE-----\n`;
}

export const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const goodCertificate = makeCertificate();

// Written out per type, not shared with the code under test.
const signedText = {
  Notification: (m) => `Message\n${m.Message}\nMessageId\n${m.MessageId}\n${'Subject' in m ? `Subject\n${m.Subject}\n` : ''}`
    + `Timestamp\n${m.Timestamp}\nTopicArn\n${m.TopicArn}\nType\n${m.Type}\n`,
  SubscriptionConfirmation: (m) => `Message\n${m.Message}\nMessageId\n${m.MessageId}\nSubscribeURL\n${m.SubscribeURL}\n`
    + `Timestamp\n${m.Timestamp}\nToken\n${m.Token}\nTopicArn\n${m.TopicArn}\nType\n${m.Type}\n`,
};
signedText.UnsubscribeConfirmation = signedText.SubscriptionConfirmation;

/** An SNS message as Amazon posts it, signed after `fields` are applied. */
export function snsMessage(fields = {}, { keys = signer } = {}) {
  const topic = fields.TopicArn ?? TOPIC;
  const message = {
    Type: 'Notification',
    MessageId: randomUUID(),
    TopicArn: topic,
    Message: '{}',
    Timestamp: new Date().toISOString(),
    SignatureVersion: '2',
    SigningCertURL: CERT_URL,
    ...(fields.Type && fields.Type !== 'Notification'
      ? { Token: 'token123', SubscribeURL: `https://${HOST}/?Action=ConfirmSubscription&TopicArn=${topic}&Token=token123` } : {}),
    ...fields,
  };
  const digest = message.SignatureVersion === '1' ? 'sha1' : 'sha256';
  return { ...message, Signature: sign(digest, Buffer.from(signedText[message.Type](message)), keys.privateKey).toString('base64') };
}

/**
 * The stand-in for Amazon's SNS hosts. `asked` lists every address the server
 * under test tried to reach. `paths` maps a path to a PEM text or a handler;
 * anything else gets the good certificate.
 */
export async function startFakeSns(paths = {}) {
  const asked = [];
  const server = createServer((req, res) => {
    asked.push(req.headers['x-asked-for'] ?? `direct ${req.url}`);
    const answer = paths[req.url.split('?')[0]] ?? goodCertificate;
    return typeof answer === 'function' ? answer(req, res) : res.end(answer);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    asked,
    paths,
    origin,
    env: { NODE_OPTIONS: `--import=${new URL('./sns-preload.mjs', import.meta.url).href}`, TEST_FAKE_SNS_ORIGIN: origin },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
