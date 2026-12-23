import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { firefox, webkit } from 'playwright';
import { startServer } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

// Starting a browser and opening its first page can take longer than a whole
// test on a busy machine. Do both once, before any test's time limit starts.
/** @type {Map<import('playwright').BrowserType, import('playwright').Browser>} */
const browsers = new Map();
before(async () => {
  for (const engine of [firefox, webkit]) {
    const browser = await engine.launch();
    browsers.set(engine, browser);
    await (await browser.newPage()).close();
  }
});
after(() => Promise.all([...browsers.values()].map((browser) => browser.close())));

/** A page in its own context, closed when the test ends. */
async function openPage(t, options = {}, engine = firefox) {
  const page = await browsers.get(engine).newPage(options);
  t.after(() => page.close());
  return page;
}

test('a step chosen while the page is still loading stays open', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-step-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = await startServer({ dir, env: { MAILROOM_STATE_DIR: dir } });
  t.after(() => server.stop());
  const page = await openPage(t);
  page.setDefaultTimeout(15_000);
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((done) => { release = () => done(undefined); });
  await page.route('**/api/health', async (route) => { await held; await route.continue(); });
  await page.goto(server.base);
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Message/ }).click();
  await page.locator('#subject').waitFor();
  release();
  await page.locator('body:not(.is-loading)').waitFor();
  assert.equal(await page.locator('#subject').isVisible(), true);
});

test('uploading an image preserves unsaved template edits', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-image-editor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = await startServer({ dir, env: { MAILROOM_STATE_DIR: dir } });
  t.after(() => server.stop());
  const page = await openPage(t);
  // Report the stalled action before the test runner cancels the entire flow.
  page.setDefaultTimeout(15_000);
  await page.goto(server.base);
  // Without SMTP settings the flow opens on the mailbox step; this test is about the editor.
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Message/ }).click();
  await page.locator('#templateUpload').setInputFiles({ name: 'editor.html', mimeType: 'text/html', buffer: Buffer.from('<p>Original</p>') });
  await page.locator('#template option:checked[value="templates/editor.html"]').waitFor({ state: 'attached' });
  await page.locator('#subject').fill('Image preview');
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Recipients/ }).click();
  await page.locator('#pasteBox').fill('person@example.test');
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Message/ }).click();
  await page.getByText('More template options', { exact: true }).click();
  await page.getByRole('tab', { name: 'Template studio', exact: true }).click();
  await page.locator('#studioFile').filter({ hasText: 'templates/editor.html' }).waitFor();
  assert.equal(await page.locator('#studioHtml').inputValue(), '<p>Original</p>');
  await page.locator('#studioHtml').fill('<p>Unsaved edit</p>');
  await page.locator('#assetInput').setInputFiles({ name: 'badge.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=', 'base64') });
  await page.locator('#studioStatus').filter({ hasText: 'Image uploaded. Unsaved changes.' }).waitFor();
  await page.locator('#assetList').getByText('badge.png', { exact: true }).waitFor();
  assert.equal(await page.locator('#studioHtml').inputValue(), '<p>Unsaved edit</p>');
  await page.getByRole('tab', { name: 'Message', exact: true }).click();
  await page.getByRole('tab', { name: 'Template studio', exact: true }).click();
  assert.equal(await page.locator('#studioHtml').inputValue(), '<p>Unsaved edit</p>');
  await page.locator('#assetList').getByRole('button', { name: 'Insert' }).click();
  await page.locator('#studioSaveBtn').click();
  await page.locator('#studioStatus').filter({ hasText: 'Saved' }).waitFor();
  await page.frameLocator('#preview').locator('img[src^="data:image/png;base64,"]').waitFor();
});

test('the visual editor builds, saves and reopens an escaped, link-safe email', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-visual-editor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = await startServer({ dir, env: { MAILROOM_STATE_DIR: dir } });
  t.after(() => server.stop());
  const page = await openPage(t);
  await page.goto(server.base);
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Message/ }).click();
  await page.locator('#templateUpload').setInputFiles({ name: 'visual.html', mimeType: 'text/html', buffer: Buffer.from('<p>Plain HTML</p>') });
  await page.locator('#template option:checked[value="templates/visual.html"]').waitFor({ state: 'attached' });
  await page.locator('#subject').fill('Visual');
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Recipients/ }).click();
  await page.locator('#pasteBox').fill('person@example.test');
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Message/ }).click();
  await page.getByText('More template options', { exact: true }).click();
  await page.getByRole('tab', { name: 'Visual editor', exact: true }).click();

  await page.locator('#visualNoticeText').filter({ hasText: 'plain HTML' }).waitFor();
  await page.locator('#visualStartBtn').click();
  await page.locator('#visualBlocks').getByLabel('Heading text').fill('<b>Hi</b> {{name}}');
  await page.locator('#visualBlocks').getByLabel('Button link').fill('javascript:alert(1)');
  await page.locator('.vblock__problem').filter({ hasText: 'https://' }).waitFor();
  await page.locator('#visualBlocks').getByLabel('Button link').fill('https://example.test/go');
  await page.locator('#visualFooter').fill('1 Main St');
  await page.locator('#visualSaveBtn').click();
  await page.locator('#visualStatus').filter({ hasText: 'Saved' }).waitFor();

  const preview = page.frameLocator('#preview');
  await preview.getByRole('heading', { name: '<b>Hi</b>' }).waitFor();
  assert.equal(await preview.locator('h2 b').count(), 0);
  assert.equal(await preview.locator('a[href="https://example.test/go"]').count(), 1);
  assert.equal(await preview.locator('script, img').count(), 0);

  await page.reload();
  await page.getByRole('navigation', { name: 'Send steps' }).getByRole('button', { name: /^Message/ }).click();
  await page.getByText('More template options', { exact: true }).click();
  await page.getByRole('tab', { name: 'Visual editor', exact: true }).click();
  await page.locator('#visualEditor').waitFor();
  assert.equal(await page.locator('#visualBlocks').getByLabel('Heading text').inputValue(), '<b>Hi</b> {{name}}');
  assert.equal(await page.locator('#visualFooter').inputValue(), '1 Main St');
});

for (const engine of [firefox, webkit]) {
  test(`${engine.name()} composes, suppresses and sends through the SMTP sink`, { timeout: 60_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'mailroom-browser-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const templates = join(dir, 'templates');
    await mkdir(templates);
    await writeFile(join(templates, 'smoke.html'), '<!doctype html><p>Hello, {{name}}!</p>');

    const sink = await startSmtpSink();
    t.after(() => sink.close());
    const server = await startServer({ dir, env: {
      MAILROOM_STATE_DIR: dir,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(sink.port),
      EMAIL_FROM: 'Mailroom Smoke <news@example.test>',
    } });
    t.after(() => server.stop());
    t.diagnostic(`${engine.name()} ${browsers.get(engine).version()}`);

    const page = await openPage(t, { timezoneId: 'UTC' }, engine);
    page.setDefaultTimeout(10_000);
    await page.goto(`${server.base}/#/recipients`);
    await page.getByRole('tab', { name: 'Paste', exact: true }).click();
    await page.locator('#pasteBox').fill('ada@example.test, Ada\nheld@example.test, Held');
    await page.locator('#pasteCount').filter({ hasText: /^2 addresses$/ }).waitFor();

    await page.locator('.nav__more summary').click();
    await page.locator('.nav__link[data-route="compose"]').click();
    await page.locator('#template').selectOption('templates/smoke.html');
    await page.locator('#subject').fill('Mailroom browser smoke');
    await page.locator('#campaign').fill('browser-smoke');
    await page.frameLocator('#preview').getByText('Hello, Ada!', { exact: true }).waitFor();

    await page.locator('.nav__link[data-route="suppression"]').click();
    await page.locator('#suppressEmails').fill('held@example.test');
    await page.getByRole('button', { name: 'Add to suppression list' }).click();
    await page.locator('#suppressList').getByText('held@example.test', { exact: true }).waitFor();

    await page.locator('.nav__link[data-route="schedule"]').click();
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16);
    await page.getByLabel('Send at', { exact: true }).fill(tomorrow);
    await page.getByRole('button', { name: 'Schedule send', exact: true }).click();
    await page.locator('#queueList').getByText(/browser-smoke/).waitFor();

    await page.locator('.nav__link[data-route="send"]').click();
    await page.getByLabel('Test address', { exact: true }).fill('test@example.test');
    await page.getByRole('button', { name: 'Send test', exact: true }).click();
    await page.locator('#testResult').filter({ hasText: /SMTP accepted the test to test@example\.test/ }).waitFor();

    await page.getByRole('button', { name: 'Send 1 message', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Send this campaign for real?' });
    await dialog.getByText('1 recipient is eligible', { exact: true }).waitFor();
    await dialog.getByText(/Held back: 1 on the suppression list/).waitFor();
    const confirm = dialog.getByRole('button', { name: 'Send to 1 recipient', exact: true });
    assert.equal(await confirm.isDisabled(), true);
    await dialog.getByRole('checkbox').check();
    await confirm.click();
    await page.locator('#runState').filter({ hasText: /^Finished$/ }).waitFor();

    assert.deepEqual(sink.messages.map(({ to }) => to), [['<test@example.test>'], ['<ada@example.test>']]);
    assert.ok(sink.messages.every(({ data }) => data.includes('Subject: Mailroom browser smoke')));
  });
}

test('a first-run Recipients page offers the example list', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-example-list-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = await startServer({ dir, env: { MAILROOM_STATE_DIR: dir } });
  t.after(() => server.stop());
  const page = await openPage(t);
  await page.goto(server.base + '/#/recipients');

  const example = page.getByRole('button', { name: 'Try the two-address example list' });
  await example.click();
  await page.locator('#rosterList').getByText('priya@example.com', { exact: true }).waitFor();
  assert.equal(await page.locator('#rosterSource').textContent(), 'recipients.example.csv');
  assert.equal(await example.isVisible(), false);
});

test('the send flow walks mailbox, message, recipients and send one step at a time', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-simple-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sink = await startSmtpSink();
  t.after(() => sink.close());
  const server = await startServer({ dir, env: {
    MAILROOM_STATE_DIR: dir, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), EMAIL_FROM: 'news@example.test',
  } });
  t.after(() => server.stop());
  const page = await openPage(t, { colorScheme: 'dark' });
  await page.goto(server.base);
  await page.locator('#wizardCount').filter({ hasText: 'Step 2 of 4' }).waitFor();

  const visible = (id) => page.locator('#' + id).isVisible();
  assert.equal(await visible('viewCompose'), true);
  assert.equal(await visible('viewSettings'), false);
  assert.equal(await visible('viewRecipients'), false);
  assert.equal(await visible('viewSend'), false);
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.locator('body').evaluate((el) => el.ownerDocument.defaultView.getComputedStyle(el).backgroundColor), 'rgb(245, 246, 248)');

  const steps = page.getByRole('navigation', { name: 'Send steps' });
  await steps.getByRole('button', { name: /^Mailbox/ }).click();
  assert.equal(await visible('viewSettings'), true);
  assert.equal(await visible('viewCompose'), false);
  assert.equal(await page.locator('#wizardBack').isDisabled(), true);
  assert.equal(await page.locator('#setServerOptions').getAttribute('open'), '');

  await steps.getByRole('button', { name: /^Message/ }).click();
  assert.equal(await visible('viewCompose'), true);
  await page.getByRole('heading', { name: 'Template', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Duplicate', exact: true }).isVisible(), false);
  assert.equal(await page.getByRole('tab', { name: 'Template studio', exact: true }).isVisible(), false);
  await page.getByText('More template options', { exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Duplicate', exact: true }).isVisible(), true);
  await page.getByRole('tab', { name: 'Template studio', exact: true }).click();
  assert.equal(await page.locator('#studioHtml').isVisible(), true);
  await page.getByText('More template options', { exact: true }).click();
  assert.equal(await page.locator('#subject').isVisible(), true);
  assert.equal(await page.locator('#wizardNext').isDisabled(), true);

  await page.locator('#templateUpload').setInputFiles({ name: 'welcome.html', mimeType: 'text/html', buffer: Buffer.from('<p>Hello {{name}}</p>') });
  await page.locator('#template option:checked[value="templates/welcome.html"]').waitFor({ state: 'attached' });
  await page.locator('#subject').fill('Welcome');
  await page.locator('#wizardNext').click();
  assert.equal(await visible('viewRecipients'), true);
  assert.equal(await visible('viewCompose'), false);
  assert.equal(await page.getByRole('tab', { name: 'Paste', exact: true }).getAttribute('aria-selected'), 'true');

  await page.getByRole('tab', { name: 'Upload', exact: true }).click();
  await page.locator('#fileInput').setInputFiles({ name: 'people.csv', mimeType: 'text/csv', buffer: Buffer.from('email,name\nada@example.test,Ada\n') });
  await page.getByRole('button', { name: 'Save and use' }).click();
  await page.locator('#rosterList').getByText('ada@example.test', { exact: true }).waitFor();
  await page.locator('#wizardHint').filter({ hasText: '1 address ready.' }).waitFor();

  await steps.getByRole('button', { name: /^Message/ }).click();
  await page.frameLocator('#preview').getByText('Hello Ada', { exact: true }).waitFor();
  await steps.getByRole('button', { name: /^Recipients/ }).click();
  await page.locator('#wizardNext').click();
  assert.equal(await visible('viewSend'), true);
  assert.equal(await page.locator('#wizardNext').isVisible(), false);
  await page.locator('#chkRecipients').filter({ hasText: '1 message to send' }).waitFor();
  assert.equal(await page.locator('#delay').inputValue(), '4000');
  await page.getByRole('button', { name: 'Send 1 message', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Send this campaign for real?' });
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Send to 1 recipient', exact: true }).click();
  await page.locator('#runState').filter({ hasText: /^Finished$/ }).waitFor();
  assert.equal(sink.messages.length, 1);
  assert.deepEqual(sink.messages[0].to, ['<ada@example.test>']);
});

test('reconnecting to a campaign replays each progress record once', { timeout: 30_000 }, async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const page = await openPage(t);
  await page.goto(server.base);
  await page.route('**/api/jobs/active', route => route.fulfill({ json: { jobId: 'fixture' } }));
  const counts = await page.evaluate(async () => {
    const streams = [];
    let reconnected;
    const ready = new Promise(resolve => { reconnected = resolve; });
    globalThis.EventSource = class {
      constructor() {
        streams.push(this);
        if (streams.length === 2) reconnected();
      }
      close() {}
    };
    const { listen, lockControls } = await import('/js/send.mjs');
    const { state } = await import('/js/api.mjs');
    lockControls();
    listen('fixture');
    const replay = (stream) => {
      stream.onmessage({ data: JSON.stringify({ type: 'start', total: 3 }) });
      stream.onmessage({ data: JSON.stringify({ type: 'progress', index: 1, status: 'sent', email: 'one@example.test' }) });
      return state.run.sent;
    };
    const before = replay(streams[0]);
    await streams[0].onerror();
    await ready;
    return [before, replay(streams[1])];
  });
  assert.deepEqual(counts, [1, 1]);
});

test('administrators sign in, add an editor and see the activity log', { timeout: 40_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-team-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = await startServer({ dir, env: { MAILROOM_PASSWORD: 'first-admin-pass' } });
  t.after(() => server.stop());
  const page = await openPage(t);

  await page.goto(server.base + '/login.html');
  assert.equal(await page.locator('#username').inputValue(), 'admin');
  await page.locator('#password').fill('first-admin-pass');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(server.base + '/');

  await page.goto(server.base + '/#/settings');
  await page.locator('#teamCard').waitFor();
  await page.locator('#accessText').filter({ hasText: 'Signed in as admin (Administrator)' }).waitFor();
  await page.locator('#teamName').fill('edith');
  await page.locator('#teamPass').fill('editor-pass-123');
  await page.locator('#teamSaveBtn').click();
  await page.locator('#teamBody tr', { hasText: 'edith' }).waitFor();
  await page.locator('#auditBody tr', { hasText: 'user.created' }).waitFor();

  const editor = await openPage(t);
  await editor.goto(server.base + '/login.html');
  await editor.locator('#username').fill('edith');
  await editor.locator('#password').fill('editor-pass-123');
  await editor.getByRole('button', { name: 'Sign in' }).click();
  await editor.waitForURL(server.base + '/');
  await editor.goto(server.base + '/#/settings');
  await editor.locator('#passwordForm').waitFor();
  assert.equal(await editor.locator('#teamCard').isVisible(), false);
  assert.equal(await editor.locator('#auditCard').isVisible(), false);
});

test('a segment combines saved lists and narrows them by tag', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-segment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'data'));
  await writeFile(join(dir, 'data', 'customers.csv'), 'email,name,tags\nann@example.test,Ann,vip\nbob@example.test,Bob,\ncy@example.test,Cy,press\n');
  await writeFile(join(dir, 'data', 'event.csv'), 'email,name,tags\ncy@example.test,Cy,vip\ndee@example.test,Dee,vip;press\neve@example.test,Eve,\n');
  const server = await startServer({ dir, env: { MAILROOM_STATE_DIR: dir } });
  t.after(() => server.stop());
  const page = await openPage(t);
  page.setDefaultTimeout(10_000);
  await page.goto(server.base + '/#/recipients');

  await page.getByRole('tab', { name: 'Saved list', exact: true }).click();
  await page.locator('#csv').selectOption('data/customers.csv');
  await page.locator('#rosterList').getByText('bob@example.test', { exact: true }).waitFor();
  await page.locator('#segmentSummary').click();
  await page.locator('#segmentLists').getByLabel('event.csv').check();
  await page.locator('#rosterList').getByText('eve@example.test', { exact: true }).waitFor();
  await page.locator('#segmentTags').getByLabel('vip').check();
  await page.locator('#rosterList').getByText('dee@example.test', { exact: true }).waitFor();
  await page.locator('#rosterList').getByText('eve@example.test', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('#rosterList').getByText('bob@example.test', { exact: true }).count(), 0);
  assert.equal(await page.locator('#rosterSource').textContent(), 'customers.csv, event.csv');
  assert.equal(await page.locator('#segmentSummary').textContent(), 'Segment: +1 more list, tagged vip');
});

test('campaign reports count unconfirmed deliveries and keep unnamed sends apart', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mailroom-reports-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = '2026-12-01T00:00:00Z';
  await writeFile(join(dir, 'sent.jsonl'), [
    { email: 'a@example.test', status: 'sent', campaign: '(untagged)', at },
    { email: 'b@example.test', status: 'uncertain', campaign: '(untagged)', at },
    { email: 'c@example.test', status: 'uncertain', campaign: '(untagged)', at },
    { email: 'd@example.test', status: 'sent', campaign: null, at: '2026-11-01T00:00:00Z' },
  ].map((entry) => JSON.stringify(entry) + '\n').join(''));
  const server = await startServer({ dir, env: { MAILROOM_STATE_DIR: dir } });
  t.after(() => server.stop());
  const page = await openPage(t);
  await page.goto(server.base + '/#/overview');
  const rows = page.locator('#campaignsBody tr');
  await rows.nth(1).waitFor();
  assert.deepEqual(await rows.locator('td.num').allTextContents(), ['1', '0', '0', '1', '0', '0']);
  assert.equal(await rows.nth(0).getByText('2 unconfirmed', { exact: true }).isVisible(), true);
  assert.equal(await rows.nth(1).getByText('unconfirmed').isVisible(), false);
  assert.match(await rows.nth(1).locator('.queue__meta').textContent(), /No campaign name/);
  assert.match(await rows.nth(1).getByRole('link', { name: 'Sent' }).getAttribute('href'), /untagged=1/);
  assert.doesNotMatch(await rows.nth(0).getByRole('link', { name: 'Sent' }).getAttribute('href'), /untagged=1/);
});
