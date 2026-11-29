import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { firefox, webkit } from 'playwright';
import { startServer } from './helpers/server.mjs';
import { startSmtpSink } from './helpers/smtp-sink.mjs';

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
    const browser = await engine.launch();
    t.after(() => browser.close());
    t.diagnostic(`${engine.name()} ${browser.version()}`);

    const page = await browser.newPage({ timezoneId: 'UTC' });
    page.setDefaultTimeout(10_000);
    await page.goto(`${server.base}/#/recipients`);
    await page.getByRole('tab', { name: 'Paste', exact: true }).click();
    await page.locator('#pasteBox').fill('ada@example.test, Ada\nheld@example.test, Held');
    await page.locator('#pasteCount').filter({ hasText: /^2 addresses$/ }).waitFor();

    await page.locator('.nav__link[data-route="compose"]').click();
    await page.getByLabel('Template', { exact: true }).selectOption('templates/smoke.html');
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
