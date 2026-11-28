import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { state } from '../public/js/api.mjs';
import { initSettings } from '../public/js/settings.mjs';

test('SMTP field error opens its disclosure, moves focus and clears when edited', async (t) => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  let focused;
  const controls = new Map();

  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    const attributes = new Map();
    const classes = new Set();
    controls.set(id, {
      id,
      value: '',
      handlers: {},
      classList: {
        contains: (name) => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      },
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name),
      addEventListener(name, handler) { this.handlers[name] = handler; },
      closest: () => id === 'setPort' ? controls.get('setServerOptions') : null,
      insertAdjacentElement(_position, note) { this.inlineError = note; },
      focus() { focused = this; },
    });
  }

  const priorDocument = globalThis.document;
  globalThis.document = { getElementById: (id) => controls.get(id) };
  t.after(() => {
    if (priorDocument === undefined) delete globalThis.document;
    else globalThis.document = priorDocument;
  });

  const port = controls.get('setPort');
  const disclosure = controls.get('setServerOptions');
  const note = controls.get('settingsFieldError');
  const status = controls.get('settingsStatus');
  const form = controls.get('settingsForm');
  const testButton = controls.get('settingsTestBtn');
  const error = 'SMTP port must be a whole number between 1 and 65535';
  port.setAttribute('aria-describedby', 'port-hint');
  port.value = '65536';
  disclosure.open = false;
  note.hidden = true;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, '/api/settings/test');
    assert.equal(JSON.parse(opts.body).port, 65536);
    return Response.json({ error, field: 'port' }, { status: 400 });
  });

  initSettings();
  await testButton.handlers.click();
  assert.equal(disclosure.open, true);
  assert.equal(focused, port);
  assert.equal(port.getAttribute('aria-invalid'), 'true');
  assert.equal(port.getAttribute('aria-describedby'), 'port-hint settingsFieldError');
  assert.equal(port.inlineError, note);
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, error);
  assert.equal(status.textContent, error);

  port.value = '587';
  form.handlers.input({ target: port });
  assert.equal(port.getAttribute('aria-invalid'), null);
  assert.equal(port.getAttribute('aria-describedby'), 'port-hint');
  assert.equal(note.hidden, true);
  assert.equal(status.textContent, '');

  let deliverResponse;
  fetchMock.mock.mockImplementation(() => new Promise((resolve) => { deliverResponse = resolve; }));
  port.value = '65536';
  const pending = testButton.handlers.click();
  port.value = '587';
  form.handlers.input({ target: port });
  deliverResponse(Response.json({ error, field: 'port' }, { status: 400 }));
  await pending;
  assert.equal(note.hidden, true, 'response for the old value must stay hidden');

  const pass = controls.get('setPass');
  pass.value = 'submitted-test-value';
  const saving = form.handlers.submit({ preventDefault() {} });
  pass.value = 'new-edit-during-save';
  form.handlers.input({ target: pass });
  deliverResponse(Response.json({ ok: true, smtp: { host: '', user: '', passwordSet: true } }));
  await saving;
  assert.equal(pass.value, 'new-edit-during-save');
  assert.equal(state.settingsDirty, true);
  assert.match(status.textContent, /newer edits are unsaved/);
});
