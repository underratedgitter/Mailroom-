import { api, h, hooks, reconcile, setAttr, setClass, setHidden, setText, state, toast, ui } from './api.mjs';
import { refreshPreview } from './compose.mjs';
import { setConn } from './overview.mjs';

export const WEBHOOK_PATH = '/api/webhooks/bounces';

const SETTINGS_FIELDS = {
  host: 'setHost',
  port: 'setPort',
  secure: 'setSecure',
  user: 'setUser',
  pass: 'setPass',
  from: 'setFrom',
  replyTo: 'setReplyTo',
  unsubscribeUrl: 'setUnsubUrl',
  publicUrl: 'setPublicUrl',
  maxPerHour: 'setMaxPerHour',
  maxPerDomainPerHour: 'setMaxPerDomainPerHour',
  maxPerDay: 'setMaxPerDay',
};

// Presets only fill the server fields; credentials stay with the user.
const PROVIDER_PRESETS = {
  gmail: {
    host: 'smtp.gmail.com',
    port: '465',
    secure: 'true',
    hint: 'Gmail and Google Workspace use an app password. Use your full address as the mailbox address.',
  },
  microsoft: {
    host: 'smtp.office365.com',
    port: '587',
    secure: 'false',
    hint: 'Microsoft 365 and Outlook.com use STARTTLS on port 587 with your mailbox address and password.',
  },
  fastmail: {
    host: 'smtp.fastmail.com',
    port: '465',
    secure: 'true',
    hint: 'Fastmail needs an app password with SMTP access enabled.',
  },
  postmark: {
    host: 'smtp.postmarkapp.com',
    port: '587',
    secure: 'false',
    hint: 'Use your Postmark Server API token as both the mailbox address and the SMTP password.',
  },
  sendgrid: {
    host: 'smtp.sendgrid.net',
    port: '587',
    secure: 'false',
    hint: 'Use apikey as the mailbox address and your SendGrid API key as the SMTP password.',
  },
  mailgun: {
    host: 'smtp.mailgun.org',
    port: '587',
    secure: 'false',
    hint: 'Use the SMTP username and password from your Mailgun domain settings.',
  },
  ses: {
    host: 'email-smtp.us-east-1.amazonaws.com',
    port: '465',
    secure: 'true',
    hint: 'Amazon SES SMTP uses SMTP credentials, not AWS access keys. Change the region in the host to match your SES region.',
  },
  custom: {
    hint: 'Use the host, port and connection mode from your provider or relay.',
  },
};

export function providerForHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!value) return 'custom';
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    if (preset.host === value) return id;
  }
  if (value === 'smtp-mail.outlook.com') return 'microsoft';
  if (/^email-smtp\.[a-z0-9-]+\.amazonaws\.com$/.test(value)) return 'ses';
  if (/^smtp\.(?:[a-z0-9-]+\.)?mailgun\.org$/.test(value)) return 'mailgun';
  return 'custom';
}

let savedMailbox = null;
let fieldError = null;
let formRevision = 0;

function updateProviderHint() {
  const preset = PROVIDER_PRESETS[ui.setProvider.value] || PROVIDER_PRESETS.custom;
  setText(ui.setProviderHint, preset.hint || '');
}

function syncProviderFromHost() {
  ui.setProvider.value = providerForHost(ui.setHost.value);
  updateProviderHint();
}

function applyProviderPreset() {
  const preset = PROVIDER_PRESETS[ui.setProvider.value] || PROVIDER_PRESETS.custom;
  if (preset.host) {
    ui.setHost.value = preset.host;
    ui.setPort.value = preset.port;
    ui.setSecure.value = preset.secure;
  }
  updateProviderHint();
  updatePasswordHint();
  formRevision++;
  state.settingsDirty = true;
  setSettingsStatus('');
}

function rememberSavedMailbox(settings) {
  savedMailbox = settings.passwordSet
    ? { host: String(settings.host || '').toLowerCase(), user: String(settings.user || '') }
    : null;
}

function updatePasswordHint() {
  const host = ui.setHost.value.trim().toLowerCase();
  const user = ui.setUser.value.trim();
  const canReuse = savedMailbox?.host === host && savedMailbox?.user === user;
  setHidden(ui.setGmailHelp, host !== 'smtp.gmail.com');
  setText(ui.setPassHint, canReuse
    ? 'Leave blank to keep the saved password.'
    : host === 'localhost' || host === '127.0.0.1'
      ? 'Leave blank if your relay requires no sign-in.'
      : 'Enter the password provided for SMTP sign-in.');
}

export async function loadSettingsForm() {
  if (state.settingsDirty) return;
  try {
    const settings = await api('/api/settings');
    if (state.settingsDirty) return;
    clearSettingsFieldError();
    ui.setHost.value = settings.host || '';
    ui.setPort.value = settings.port || 465;
    ui.setSecure.value = String(Boolean(settings.secure));
    ui.setUser.value = settings.user || '';
    ui.setFrom.value = settings.from || '';
    ui.setReplyTo.value = settings.replyTo || '';
    ui.setUnsubUrl.value = settings.unsubscribeUrl || '';
    ui.setPublicUrl.value = settings.publicUrl || '';
    ui.setMaxPerHour.value = settings.maxPerHour || '';
    ui.setMaxPerDomainPerHour.value = settings.maxPerDomainPerHour || '';
    ui.setMaxPerDay.value = settings.maxPerDay || '';
    ui.setPass.value = '';
    rememberSavedMailbox(settings);
    if (ui.setHost.value.toLowerCase() !== 'smtp.gmail.com' || settings.port !== 465 || !settings.secure) {
      ui.setServerOptions.open = true;
    }
    syncProviderFromHost();
    updatePasswordHint();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function settingsPayload() {
  return {
    host: ui.setHost.value.trim(),
    port: ui.setPort.value === '' ? undefined : Number(ui.setPort.value),
    secure: ui.setSecure.value === 'true',
    user: ui.setUser.value.trim(),
    pass: ui.setPass.value,
    from: ui.setFrom.value.trim(),
    replyTo: ui.setReplyTo.value.trim(),
    unsubscribeUrl: ui.setUnsubUrl.value.trim(),
    publicUrl: ui.setPublicUrl.value.trim(),
    maxPerHour: ui.setMaxPerHour.value.trim(),
    maxPerDomainPerHour: ui.setMaxPerDomainPerHour.value.trim(),
    maxPerDay: ui.setMaxPerDay.value.trim(),
  };
}

function setSettingsStatus(text, kind = '') {
  setText(ui.settingsStatus, text);
  setClass(ui.settingsStatus, 'is-ok', kind === 'ok');
  setClass(ui.settingsStatus, 'is-bad', kind === 'bad');
}

function clearSettingsFieldError() {
  if (!fieldError) return;
  const { input, description } = fieldError;
  input.removeAttribute('aria-invalid');
  if (description) setAttr(input, 'aria-describedby', description);
  else input.removeAttribute('aria-describedby');
  setHidden(ui.settingsFieldError, true);
  fieldError = null;
}

function showSettingsError(message, field, revision) {
  if (revision !== formRevision) return;
  setSettingsStatus(message, 'bad');
  if (!Object.hasOwn(SETTINGS_FIELDS, field)) return;

  const input = ui[SETTINGS_FIELDS[field]];
  const details = input.closest('details');
  if (details) details.open = true;
  const note = ui.settingsFieldError;
  const description = input.getAttribute('aria-describedby');
  fieldError = { input, description };
  input.insertAdjacentElement('afterend', note);
  setText(note, message);
  setHidden(note, false);
  setAttr(input, 'aria-invalid', 'true');
  setAttr(input, 'aria-describedby', [description, note.id].filter(Boolean).join(' '));
  input.focus();
}

function settingsBusy(busy) {
  ui.settingsTestBtn.disabled = busy;
  ui.settingsSaveBtn.disabled = busy;
}

async function testSettings() {
  const revision = formRevision;
  clearSettingsFieldError();
  settingsBusy(true);
  setSettingsStatus('Connecting…');
  try {
    const data = await api('/api/settings/test', settingsPayload());
    if (revision !== formRevision) return;
    if (data.ok) {
      setSettingsStatus('Connected to ' + data.smtp.host + ':' + data.smtp.port + ' as ' + (data.smtp.user || 'local') + '.', 'ok');
    } else {
      showSettingsError(data.error || 'Connection failed.', data.field, revision);
    }
  } catch (err) {
    showSettingsError(err.message, err.field, revision);
  } finally {
    settingsBusy(false);
  }
}

async function saveSettings(event) {
  event.preventDefault();
  const revision = formRevision;
  clearSettingsFieldError();
  const firstRun = !state.setup.configured;
  settingsBusy(true);
  setSettingsStatus('Checking the connection…');
  try {
    const data = await api('/api/settings', settingsPayload());
    if (!data.ok) {
      showSettingsError(data.error || 'Those settings did not work.', data.field, revision);
      return;
    }
    if (revision !== formRevision) {
      rememberSavedMailbox(data.smtp);
      updatePasswordHint();
      setSettingsStatus('The submitted settings were saved. Your newer edits are unsaved.', 'ok');
      await hooks.loadState();
      return;
    }
    state.settingsDirty = false;
    ui.setPass.value = '';
    setSettingsStatus('Saved. Mailroom signed in successfully.', 'ok');
    setConn('ok');
    toast('Mailbox connected — settings saved.', 'ok');

    await hooks.loadState();
    await loadSettingsForm();
    await refreshPreview({ resetIndex: true });
    if (firstRun && revision === formRevision) hooks.afterMailboxSaved();
  } catch (err) {
    showSettingsError(err.message, err.field, revision);
  } finally {
    settingsBusy(false);
  }
}

async function signOut() {
  try { await api('/api/logout', {}); } catch { /* already signed out */ }
  window.location.replace('/login.html');
}

const DNS_LABELS = [
  ['mx', 'MX'],
  ['spf', 'SPF'],
  ['dmarc', 'DMARC'],
  ['dkim', 'DKIM'],
];

const DNS_TAG = { pass: 'sent', warn: 'skip', fail: 'failed' };

function renderDnsReport(report) {
  if (!report?.checks) {
    setHidden(ui.dnsList, true);
    return;
  }
  const items = DNS_LABELS.map(([key, label]) => ({
    key,
    label,
    ...(report.checks[key] || { status: 'fail', detail: 'Not checked' }),
  }));
  reconcile(ui.dnsList, items, (item) => item.key,
    () => h('li', { class: 'dns-item' },
      h('div', {}, h('div', { class: 'dns-item__label' }), h('div', { class: 'dns-item__detail' })),
      h('span', { class: 'tag' })),
    (li, item) => {
      const [info, tag] = li.children;
      setText(info.children[0], item.label);
      setText(info.children[1], item.detail || '');
      setText(tag, item.status || '');
      setAttr(tag, 'class', 'tag' + (DNS_TAG[item.status] ? ' tag--' + DNS_TAG[item.status] : ''));
    });
  setHidden(ui.dnsList, false);
}

async function checkDns() {
  ui.dnsCheckBtn.disabled = true;
  setText(ui.dnsStatus, 'Looking up DNS records…');
  setClass(ui.dnsStatus, 'is-ok', false);
  setClass(ui.dnsStatus, 'is-bad', false);
  try {
    const report = await api('/api/settings/dns', {
      from: ui.setFrom.value.trim(),
      selector: ui.dnsSelector.value.trim(),
    });
    state.dns = report;
    setText(ui.dnsStatus, report.summary || 'DNS check complete.');
    setClass(ui.dnsStatus, 'is-ok', Boolean(report.ok));
    setClass(ui.dnsStatus, 'is-bad', !report.ok);
    renderDnsReport(report);
  } catch (err) {
    setHidden(ui.dnsList, true);
    setText(ui.dnsStatus, err.message);
    setClass(ui.dnsStatus, 'is-ok', false);
    setClass(ui.dnsStatus, 'is-bad', true);
  } finally {
    ui.dnsCheckBtn.disabled = false;
  }
}

export function initSettings() {
  ui.signOutBtn.addEventListener('click', signOut);
  ui.signOutBtn2.addEventListener('click', signOut);
  ui.settingsForm.addEventListener('submit', saveSettings);
  ui.settingsForm.addEventListener('input', (event) => {
    formRevision++;
    state.settingsDirty = true;
    setSettingsStatus('');
    if (event.target === fieldError?.input) clearSettingsFieldError();
    if (event.target === ui.setHost) syncProviderFromHost();
    if (event.target === ui.setHost || event.target === ui.setUser) updatePasswordHint();
  });
  ui.setProvider.addEventListener('change', applyProviderPreset);
  // The two common ports each imply a mode; pick it so the selector starts right.
  ui.setPort.addEventListener('change', () => {
    const port = Number(ui.setPort.value);
    if (port === 465) ui.setSecure.value = 'true';
    else if (port === 587 || port === 25) ui.setSecure.value = 'false';
  });
  ui.settingsTestBtn.addEventListener('click', testSettings);
  ui.dnsCheckBtn.addEventListener('click', checkDns);
}
