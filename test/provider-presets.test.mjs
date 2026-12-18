import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { initSettings, providerForHost } from '../public/js/settings.mjs';

test('host detection maps known provider hosts, including regional SES and Mailgun', () => {
  assert.equal(providerForHost('SMTP.GMAIL.COM'), 'gmail');
  assert.equal(providerForHost('smtp-mail.outlook.com'), 'microsoft');
  assert.equal(providerForHost('email-smtp.eu-west-1.amazonaws.com'), 'ses');
  assert.equal(providerForHost('smtp.eu.mailgun.org'), 'mailgun');
  assert.equal(providerForHost('mail.example.test'), 'custom');
});

test('mail provider presets fill the server fields and follow manual host edits', async (t) => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const controls = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    const attributes = new Map();
    const classes = new Set();
    controls.set(id, {
      id,
      value: '',
      textContent: '',
      hidden: false,
      handlers: {},
      classList: {
        contains: (name) => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      },
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name),
      addEventListener(name, handler) { this.handlers[name] = handler; },
      closest: () => null,
      insertAdjacentElement(_position, note) { this.inlineError = note; },
      focus() {},
    });
  }

  const priorDocument = globalThis.document;
  globalThis.document = { getElementById: (id) => controls.get(id) };
  t.after(() => {
    if (priorDocument === undefined) delete globalThis.document;
    else globalThis.document = priorDocument;
  });

  initSettings();
  const provider = controls.get('setProvider');
  const host = controls.get('setHost');
  const port = controls.get('setPort');
  const secure = controls.get('setSecure');
  const hint = controls.get('setProviderHint');
  const form = controls.get('settingsForm');

  provider.value = 'postmark';
  provider.handlers.change();
  assert.equal(host.value, 'smtp.postmarkapp.com');
  assert.equal(String(port.value), '587');
  assert.equal(secure.value, 'false');
  assert.match(hint.textContent, /Server API token/);

  host.value = 'smtp.eu.mailgun.org';
  form.handlers.input({ target: host });
  assert.equal(provider.value, 'mailgun');
  assert.match(hint.textContent, /Mailgun/);

  host.value = 'email-smtp.eu-west-1.amazonaws.com';
  form.handlers.input({ target: host });
  assert.equal(provider.value, 'ses');

  provider.value = 'custom';
  provider.handlers.change();
  assert.equal(host.value, 'email-smtp.eu-west-1.amazonaws.com');
  assert.match(hint.textContent, /provider or relay/);
});
