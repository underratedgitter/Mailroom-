// Mailroom — browser front end.
// Talks only to the server in src/gui.mjs, which owns all credentials,
// rendering, scheduling, and delivery.

const $ = (id) => document.getElementById(id);

const el = {
  metaFrom: $('metaFrom'),
  metaServer: $('metaServer'),
  metaLog: $('metaLog'),
  verifyBtn: $('verifyBtn'),
  stamp: $('stampResult'),
  settingsBtn: $('settingsBtn'),
  signOutBtn: $('signOutBtn'),

  reportsBtn: $('reportsBtn'),
  reportsModal: $('reportsModal'),
  reportsLead: $('reportsLead'),
  reportsList: $('reportsList'),
  reportsEmpty: $('reportsEmpty'),
  reportsClose: $('reportsClose'),

  suppressionsBtn: $('suppressionsBtn'),
  suppressionsCount: $('suppressionsCount'),
  suppressionsModal: $('suppressionsModal'),
  supAddBox: $('supAddBox'),
  supReason: $('supReason'),
  supAddBtn: $('supAddBtn'),
  supList: $('supList'),
  supEmpty: $('supEmpty'),
  supClose: $('supClose'),

  queueBtn: $('queueBtn'),
  queueCount: $('queueCount'),
  scheduleBtn: $('scheduleBtn'),
  scheduleModal: $('scheduleModal'),
  scheduleSummary: $('scheduleSummary'),
  scheduleAt: $('scheduleAt'),
  scheduleZone: $('scheduleZone'),
  scheduleStatus: $('scheduleStatus'),
  scheduleCancel: $('scheduleCancel'),
  scheduleConfirm: $('scheduleConfirm'),
  queueModal: $('queueModal'),
  queueList: $('queueList'),
  queueEmpty: $('queueEmpty'),
  queueClose: $('queueClose'),

  settingsModal: $('settingsModal'),
  settingsTitle: $('settingsTitle'),
  settingsLead: $('settingsLead'),
  setProvider: $('setProvider'),
  setProviderHint: $('setProviderHint'),
  setHost: $('setHost'),
  setPort: $('setPort'),
  setSecure: $('setSecure'),
  setUser: $('setUser'),
  setPass: $('setPass'),
  setFrom: $('setFrom'),
  setReplyTo: $('setReplyTo'),
  setUserHint: $('setUserHint'),
  setPassHint: $('setPassHint'),
  settingsStatus: $('settingsStatus'),
  settingsPath: $('settingsPath'),
  settingsTestBtn: $('settingsTestBtn'),
  settingsSaveBtn: $('settingsSaveBtn'),
  settingsCancel: $('settingsCancel'),

  form: $('compose'),
  template: $('template'),
  manageTemplatesBtn: $('manageTemplatesBtn'),
  templateHint: $('templateHint'),
  recipientsField: $('recipientsField'),
  csv: $('csv'),
  csvBar: $('csvBar'),
  uploadCsvBtn: $('uploadCsvBtn'),
  deleteCsvBtn: $('deleteCsvBtn'),
  csvFileInput: $('csvFileInput'),
  csvHint: $('csvHint'),
  modeSaved: $('modeSaved'),
  modePaste: $('modePaste'),
  roster: $('roster'),
  rosterCount: $('rosterCount'),
  rosterNote: $('rosterNote'),
  rosterFilter: $('rosterFilter'),
  rosterList: $('rosterList'),
  pastePanel: $('pastePanel'),
  pasteBox: $('pasteBox'),
  pasteCount: $('pasteCount'),
  saveCsvBtn: $('saveCsvBtn'),
  subject: $('subject'),
  tokens: $('tokens'),
  campaign: $('campaign'),
  limit: $('limit'),
  delay: $('delay'),
  testTo: $('testTo'),
  slipNo: $('slipNo'),

  sendBtn: $('sendBtn'),
  testBtn: $('testBtn'),
  previewBtn: $('previewBtn'),

  proofTo: $('proofTo'),
  proofFlag: $('proofFlag'),
  proofEnvelope: $('proofEnvelope'),
  proofSubject: $('proofSubject'),
  proofAlerts: $('proofAlerts'),
  proofIndex: $('proofIndex'),
  proofImages: $('proofImages'),
  proofTotal: $('proofTotal'),
  proofEmpty: $('proofEmpty'),
  preview: $('preview'),
  previewText: $('previewText'),
  viewDesktop: $('viewDesktop'),
  viewMobile: $('viewMobile'),
  viewText: $('viewText'),
  prevBtn: $('prevBtn'),
  nextBtn: $('nextBtn'),

  runCounts: $('runCounts'),
  runEta: $('runEta'),
  runBar: $('runBar'),
  runFill: $('runFill'),
  ledger: $('ledger'),
  cancelBtn: $('cancelBtn'),

  modal: $('modal'),
  modalBody: $('modalBody'),
  modalCheck: $('modalCheck'),
  modalCancel: $('modalCancel'),
  modalConfirm: $('modalConfirm'),

  schedulePresets: $('schedulePresets'),

  templateModal: $('templateModal'),
  tplSelect: $('tplSelect'),
  tplNewBtn: $('tplNewBtn'),
  tplDupBtn: $('tplDupBtn'),
  tplDeleteBtn: $('tplDeleteBtn'),
  tplEditor: $('tplEditor'),
  tplSizeBadge: $('tplSizeBadge'),
  tplUploadAssetBtn: $('tplUploadAssetBtn'),
  tplAssetInput: $('tplAssetInput'),
  tplAssetList: $('tplAssetList'),
  tplCloseBtn: $('tplCloseBtn'),
  tplSaveBtn: $('tplSaveBtn'),

  dialogModal: $('dialogModal'),
  dialogTitle: $('dialogTitle'),
  dialogMessage: $('dialogMessage'),
  dialogField: $('dialogField'),
  dialogLabel: $('dialogLabel'),
  dialogInput: $('dialogInput'),
  dialogError: $('dialogError'),
  dialogCancel: $('dialogCancel'),
  dialogConfirm: $('dialogConfirm'),

  notice: $('notice'),
};

const state = {
  smtp: null,
  setup: { configured: false, configPath: '', authRequired: false },
  firstRun: false,
  queue: [],
  csvs: [],
  templates: [],
  mode: 'saved',
  proofView: 'desktop',
  rescheduleId: null,
  roster: null,
  index: 0,
  total: 0,
  willSend: 0,
  sending: false,
  stream: null,
  jobId: null,
  runTotal: 0,
  runDelay: 4000,
  lastPreview: null,
  toastTimer: null,
};

const store = {
  get(key, fallback = '') {
    try {
      return localStorage.getItem(`mailroom:${key}`)
        ?? localStorage.getItem(`ams:${key}`)
        ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(`mailroom:${key}`, value); } catch { /* private mode */ }
  },
};

// ── Plumbing ─────────────────────────────────────────────────────────
async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(message, kind = '') {
  el.notice.textContent = message;
  el.notice.className = `notice is-on${kind ? ` is-${kind}` : ''}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.notice.className = 'notice';
  }, 6000);
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}

function formatDuration(ms) {
  if (!ms || ms < 1000) return '<1 min';
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `~${Math.max(1, mins)} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `~${hrs}h ${rem}m` : `~${hrs}h`;
}

function options(select, items, current) {
  select.innerHTML = '';
  for (const item of items) {
    const option = document.createElement('option');
    option.value = item.value;
    option.textContent = item.label;
    select.append(option);
  }
  if (current && items.some((i) => i.value === current)) select.value = current;
}

function currentLimit() {
  const n = Number(el.limit.value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function currentDelay() {
  const n = Number(el.delay.value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 4000;
}

function body(extra = {}) {
  const base = {
    html: el.template.value,
    subject: el.subject.value,
    campaign: el.campaign.value.trim(),
    limit: currentLimit(),
    ...extra,
  };
  return state.mode === 'paste'
    ? { ...base, raw: el.pasteBox.value }
    : { ...base, csv: el.csv.value };
}

// ── Recipient source: saved CSV or a pasted list ─────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function inspectPaste(text = el.pasteBox.value) {
  const seen = new Set();
  let valid = 0, invalid = 0, duplicates = 0;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const angled = line.match(/^(.*?)<([^>]+)>\s*$/);
    const email = angled ? angled[2].trim() : (line.split(/\s*[,;\t]\s*/)[0] || '').trim();
    if (!EMAIL_RE.test(email)) { invalid++; continue; }
    const key = email.toLowerCase();
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    valid++;
  }
  return { valid, invalid, duplicates };
}

function updatePasteCount() {
  const { valid, invalid, duplicates } = inspectPaste();
  if (!valid && !invalid) {
    el.pasteCount.textContent = 'One address per line; name and company optional.';
    return;
  }
  const parts = [plural(valid, 'address', 'addresses')];
  if (duplicates) parts.push(`${duplicates} duplicate${duplicates === 1 ? '' : 's'}`);
  if (invalid) parts.push(`${invalid} unusable`);
  el.pasteCount.textContent = parts.join(' · ');
}

// ── Recipient roster (the saved CSV, made visible) ────────────────────
async function loadRoster() {
  if (state.mode !== 'saved' || !el.csv.value) { el.roster.hidden = true; return; }
  try {
    const data = await api('/api/roster', {
      csv: el.csv.value,
      campaign: el.campaign.value.trim(),
      limit: currentLimit(),
    });
    renderRoster(data);
  } catch (err) {
    el.roster.hidden = true;
    el.rosterList.innerHTML = '';
    el.rosterCount.textContent = err.message;
  }
}

function renderRoster(data = state.roster) {
  if (!data) return;
  state.roster = data;
  el.roster.hidden = false;

  const bits = [plural(data.total, 'address', 'addresses')];
  if (data.sentCount) bits.push(`${data.sentCount} sent`);
  if (data.suppressedCount) bits.push(`${data.suppressedCount} suppressed`);
  if (data.truncated) bits.push(`${data.truncated} held by cap`);
  if (data.duplicates) bits.push(`${data.duplicates} duplicate${data.duplicates === 1 ? '' : 's'}`);
  if (data.invalid) bits.push(`${data.invalid} unusable`);
  el.rosterCount.textContent = bits.join(' · ');
  el.rosterNote.textContent = data.capped
    ? `First ${data.shown} shown · click to preview`
    : 'Click one to preview it';

  const query = el.rosterFilter.value.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  data.recipients.forEach((rec, i) => {
    if (query) {
      const hay = `${rec.email} ${rec.name} ${rec.company}`.toLowerCase();
      if (!hay.includes(query)) return;
    }

    const li = document.createElement('li');
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'roster__row';
    row.dataset.index = String(i);
    row.title = `${rec.email} — click to preview`;

    const no = document.createElement('span');
    no.className = 'roster__no';
    no.textContent = String(i + 1).padStart(2, '0');

    const content = document.createElement('span');
    content.className = 'roster__content';
    const mail = document.createElement('span');
    mail.className = 'roster__mail';
    mail.textContent = rec.email;
    content.append(mail);

    const meta = [rec.name, rec.company].filter(Boolean).join(' · ');
    if (meta) {
      const metaEl = document.createElement('span');
      metaEl.className = 'roster__meta';
      metaEl.textContent = meta;
      content.append(metaEl);
    }

    const tag = document.createElement('span');
    tag.className = 'roster__tag';
    if (rec.sent) {
      tag.textContent = 'sent';
      tag.hidden = false;
    } else if (rec.suppressed) {
      tag.textContent = 'suppressed';
      tag.classList.add('roster__tag--sup');
      tag.hidden = false;
    } else if (!rec.inBatch) {
      tag.textContent = 'held';
      tag.classList.add('roster__tag--held');
      tag.hidden = false;
    } else {
      tag.hidden = true;
    }

    const wrap = document.createElement('div');
    wrap.className = 'roster__row-wrap';

    row.append(no, content, tag);
    row.addEventListener('click', () => {
      state.index = i;
      refreshPreview();
    });
    wrap.append(row);

    if (!rec.suppressed) {
      const supBtn = document.createElement('button');
      supBtn.type = 'button';
      supBtn.className = 'roster__suppress';
      supBtn.textContent = '×';
      supBtn.title = `Suppress ${rec.email}`;
      supBtn.setAttribute('aria-label', `Suppress ${rec.email}`);
      supBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        await quickSuppress(rec.email);
      });
      wrap.append(supBtn);
    }

    li.append(wrap);
    frag.append(li);
  });

  el.rosterList.replaceChildren(frag);
  markRosterCurrent(state.index);
}

function markRosterCurrent(index) {
  let active = null;
  for (const row of el.rosterList.querySelectorAll('.roster__row')) {
    const current = Number(row.dataset.index) === index;
    row.classList.toggle('is-current', current);
    if (current) active = row;
  }
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function setMode(mode, { refresh = true, focus = false } = {}) {
  state.mode = mode === 'paste' ? 'paste' : 'saved';
  store.set('mode', state.mode);
  const pasting = state.mode === 'paste';

  el.modeSaved.classList.toggle('is-on', !pasting);
  el.modePaste.classList.toggle('is-on', pasting);
  el.modeSaved.setAttribute('aria-pressed', String(!pasting));
  el.modePaste.setAttribute('aria-pressed', String(pasting));

  el.csv.hidden = pasting;
  el.csvBar.hidden = pasting;
  el.csvHint.hidden = pasting;
  el.roster.hidden = pasting;
  el.pastePanel.hidden = !pasting;
  el.sendBtn.disabled = true;

  updatePasteCount();
  if (pasting) {
    if (focus) el.pasteBox.focus();
  } else {
    loadRoster();
  }
  if (refresh) refreshPreview({ resetIndex: true });
}

// ── Boot ─────────────────────────────────────────────────────────────
async function loadState() {
  const data = await api('/api/state');
  state.smtp = data.smtp;
  state.csvs = data.csvs;
  state.templates = data.templates;
  state.setup = data.setup || state.setup;

  el.metaFrom.textContent = data.smtp.from || '(not set)';
  const localRelay = data.smtp.isLocal;
  const transport = data.smtp.secure ? '' : localRelay ? ' plain' : ' starttls';
  el.metaServer.textContent = `${data.smtp.host}:${data.smtp.port}${transport}`;
  el.metaLog.textContent = data.log.path;
  el.signOutBtn.hidden = !state.setup.authRequired;

  const supCount = data.suppressions?.count || 0;
  el.suppressionsCount.textContent = String(supCount);
  el.suppressionsCount.hidden = supCount === 0;

  const templateItems = data.templates.map((t) => ({
    value: t.path,
    label: t.name,
  }));
  const csvItems = data.csvs.map((c) => ({
    value: c.path,
    label: c.error ? `${c.name} (unreadable)` : `${c.name} — ${plural(c.recipients, 'recipient')}`,
  }));

  options(el.template, templateItems, store.get('template') || templateItems[0]?.value);
  options(el.csv, csvItems, store.get('csv') || csvItems[0]?.value);

  if (!el.campaign.value) el.campaign.value = store.get('campaign') || data.defaults.campaign;
  if (!el.delay.value) el.delay.value = data.defaults.delay;

  describeTemplate();
  describeCsv();
}

function describeTemplate() {
  const t = state.templates.find((x) => x.path === el.template.value);
  if (!t) { el.templateHint.textContent = ''; return; }
  el.templateHint.textContent = t.assets
    ? `${plural(t.assets, 'file')} in ${t.assetsDir} — attached inline via cid:`
    : 'No asset folder beside this template; images would not be embedded.';
}

function describeCsv() {
  const c = state.csvs.find((x) => x.path === el.csv.value);
  el.csvHint.textContent = c?.error || '';
}

// ── Preview & Preflight ──────────────────────────────────────────────
function setProofView(mode) {
  state.proofView = mode;
  el.viewDesktop.classList.toggle('is-on', mode === 'desktop');
  el.viewMobile.classList.toggle('is-on', mode === 'mobile');
  el.viewText.classList.toggle('is-on', mode === 'text');

  el.preview.classList.toggle('is-mobile', mode === 'mobile');
  const showText = mode === 'text';
  el.preview.hidden = showText;
  el.previewText.hidden = !showText || !state.lastPreview;
}

function clearProof(message) {
  el.proofEmpty.hidden = false;
  el.proofEmpty.textContent = message;
  el.preview.srcdoc = '';
  el.previewText.textContent = '';
  el.previewText.hidden = true;
  el.proofTo.textContent = 'No recipient';
  el.proofFlag.hidden = true;
  el.proofEnvelope.textContent = '';
  el.proofSubject.textContent = '';
  el.proofAlerts.hidden = true;
  el.proofAlerts.replaceChildren();
  el.proofIndex.textContent = '0 / 0';
  el.proofImages.textContent = '0 inline images';
  el.proofTotal.textContent = '';
  el.sendBtn.textContent = 'Send';
  el.sendBtn.disabled = true;
  el.scheduleBtn.disabled = true;
  state.willSend = 0;
  state.lastPreview = null;
}

async function refreshPreview({ resetIndex = false } = {}) {
  if (!el.template.value) {
    clearProof('Create or select a template to preview.');
    return;
  }
  if (state.mode === 'paste' && !el.pasteBox.value.trim()) {
    clearProof('Paste one address per line — name and company are optional.');
    return;
  }
  if (state.mode === 'saved' && !el.csv.value) {
    clearProof('Upload or select a recipient list to preview.');
    return;
  }
  if (!el.subject.value.trim()) {
    clearProof('Add a subject line, then the preview appears here.');
    return;
  }

  const payload = resetIndex ? body() : body({ index: state.index });
  try {
    const data = await api('/api/preview', payload);
    applyPreview(data);
  } catch (err) {
    clearProof(err.message);
  }
}

function renderPreflight(preflight) {
  const notes = [];
  if (preflight?.missingUnsubscribeConfig) {
    notes.push({
      text: 'Template uses {{unsubscribe_url}}, but neither MAILROOM_PUBLIC_URL nor MAILROOM_UNSUBSCRIBE_MAILTO is configured.',
      bad: true,
    });
  }
  if (preflight?.missingAssets?.length) {
    notes.push({ text: `Missing cid image(s): ${preflight.missingAssets.join(', ')}`, bad: true });
  }
  if (preflight?.placeholderLinks?.length) {
    notes.push({ text: `Placeholder link in template: ${preflight.placeholderLinks.join(', ')}`, bad: true });
  }
  if (preflight?.gmailClipRisk) {
    notes.push({ text: `HTML is ${formatBytes(preflight.htmlBytes)} — Gmail clips messages over 102 KB`, bad: false });
  }
  if (preflight?.blankVariables?.length) {
    const list = preflight.blankVariables.map((v) => `{{${v.name}}} (${v.missingCount})`).join(', ');
    notes.push({ text: `Blank merge field(s) with no fallback: ${list} — try {{field|fallback}}`, bad: false });
  }

  el.proofAlerts.replaceChildren();
  el.proofAlerts.hidden = notes.length === 0;
  for (const n of notes) {
    const li = document.createElement('li');
    if (n.bad) li.className = 'is-bad';
    li.textContent = n.text;
    el.proofAlerts.append(li);
  }
}

function applyPreview(data) {
  state.index = data.index;
  state.total = data.total;
  state.willSend = data.willSend;
  state.lastPreview = data;

  el.preview.srcdoc = data.html;
  el.previewText.textContent = data.text || '';
  el.proofEmpty.hidden = true;
  setProofView(state.proofView);
  el.proofTo.textContent = data.to;

  const envParts = [];
  if (data.from) envParts.push(`From: ${data.from}`);
  if (data.replyTo) envParts.push(`Reply-To: ${data.replyTo}`);
  el.proofEnvelope.textContent = envParts.join(' · ');

  el.proofFlag.className = 'proof__flag';
  if (data.suppressed) {
    el.proofFlag.textContent = 'suppressed';
    el.proofFlag.classList.add('is-suppressed');
    el.proofFlag.hidden = false;
  } else if (data.alreadySent) {
    el.proofFlag.textContent = 'already sent';
    el.proofFlag.hidden = false;
  } else {
    el.proofFlag.hidden = true;
  }

  el.proofSubject.textContent = data.subject;
  el.proofIndex.textContent = `${data.index + 1} / ${data.total}`;

  const preflight = data.preflight || {};
  const totalBytes = (preflight.htmlBytes || 0) + (preflight.assetsBytes || 0);
  el.proofImages.textContent = totalBytes
    ? `${plural(data.inline, 'inline image')} · ~${formatBytes(totalBytes)}`
    : plural(data.inline, 'inline image');

  const eta = data.willSend > 1 ? formatDuration((data.willSend - 1) * currentDelay()) : null;
  el.proofTotal.textContent = [
    `${data.willSend} to send`,
    eta,
    data.skipped ? `${data.skipped} already sent` : null,
    data.suppressedCount ? `${data.suppressedCount} suppressed` : null,
    data.truncated ? `${data.truncated} held back by cap` : null,
  ].filter(Boolean).join(' · ');

  renderPreflight(preflight);
  buildTokens(data.variables);
  markRosterCurrent(data.index);

  el.slipNo.textContent = el.campaign.value.trim() || 'no campaign';
  el.sendBtn.textContent = data.willSend ? `Send ${plural(data.willSend, 'message')}` : 'Nothing left to send';
  el.sendBtn.disabled = state.sending || data.willSend === 0;
  el.scheduleBtn.disabled = data.willSend === 0;

  el.prevBtn.disabled = data.index <= 0;
  el.nextBtn.disabled = data.index >= data.total - 1;
}

// ── Mailbox settings ─────────────────────────────────────────────────
const PROVIDERS = {
  gmail: {
    host: 'smtp.gmail.com', port: 465, secure: 'true',
    hint: 'Use your Gmail/Workspace address and a 16-character App Password (2FA required).',
    passHint: 'Gmail needs an App Password, not your Google account password.',
  },
  fastmail: {
    host: 'smtp.fastmail.com', port: 465, secure: 'true',
    hint: 'Use your Fastmail address and an App Password with SMTP permission.',
    passHint: 'Create an App Password in Fastmail Settings → Privacy & Security.',
  },
  outlook: {
    host: 'smtp.office365.com', port: 587, secure: 'false',
    hint: 'Uses STARTTLS on port 587 (Microsoft 365 requires SMTP AUTH enabled).',
    passHint: 'Enter your Microsoft 365 password or App Password.',
  },
  postmark: {
    host: 'smtp.postmarkapp.com', port: 587, secure: 'false',
    hint: 'Postmark Server API token goes in BOTH Mailbox address and App password.',
    passHint: 'Paste your Postmark Server API token.',
  },
  resend: {
    host: 'smtp.resend.com', port: 465, secure: 'true',
    hint: 'Set Mailbox address to "resend" and paste your Resend API key as the password.',
    passHint: 'Paste your Resend API key (re_...).',
  },
  ses: {
    host: 'email-smtp.us-east-1.amazonaws.com', port: 587, secure: 'false',
    hint: 'Adjust region in SMTP host if not us-east-1; use SES SMTP credentials.',
    passHint: 'Paste your Amazon SES SMTP password.',
  },
  local: {
    host: '127.0.0.1', port: 1025, secure: 'false',
    hint: 'Local relay (Mailpit, MailHog, or localhost Postfix) — credentials optional.',
    passHint: 'Optional for localhost relays.',
  },
  custom: {
    host: '', port: 465, secure: 'auto',
    hint: 'Enter your SMTP server hostname, port, and TLS mode.',
    passHint: 'Password or API token for your SMTP server.',
  },
};

function detectProvider(host) {
  const h = String(host || '').toLowerCase();
  if (h.includes('gmail')) return 'gmail';
  if (h.includes('fastmail')) return 'fastmail';
  if (h.includes('office365') || h.includes('outlook')) return 'outlook';
  if (h.includes('postmark')) return 'postmark';
  if (h.includes('resend')) return 'resend';
  if (h.includes('amazonaws')) return 'ses';
  if (h === '127.0.0.1' || h === 'localhost') return 'local';
  return 'custom';
}

function applyProviderPreset(key, { populate = true } = {}) {
  const p = PROVIDERS[key] || PROVIDERS.custom;
  el.setProviderHint.textContent = p.hint;
  if (populate && key !== 'custom') {
    el.setHost.value = p.host;
    el.setPort.value = p.port;
    el.setSecure.value = p.secure;
    if (key === 'resend' && !el.setUser.value) el.setUser.value = 'resend';
  }
}

async function openSettings({ firstRun = false } = {}) {
  state.firstRun = firstRun && !state.setup.configured;

  el.settingsTitle.textContent = state.firstRun ? 'Connect your mailbox' : 'Mailbox settings';
  el.settingsLead.textContent = state.firstRun
    ? 'Mailroom sends through your own SMTP account, so mail comes from your address and lands in your sent folder. Nothing is shared with anyone else.'
    : 'Change where Mailroom sends from. The password is never shown again once saved.';
  el.settingsCancel.hidden = state.firstRun;
  el.settingsStatus.textContent = '';
  el.settingsStatus.className = 'settings__status';
  el.settingsPath.textContent = state.setup.configPath
    ? `Saved to ${state.setup.configPath}`
    : '';

  el.settingsModal.hidden = false;

  try {
    const settings = await api('/api/settings');
    el.setHost.value = settings.host || '';
    el.setPort.value = settings.port || 465;
    el.setSecure.value = settings.secure === undefined ? 'auto' : String(Boolean(settings.secure));
    el.setUser.value = settings.user || '';
    el.setFrom.value = settings.from || '';
    el.setReplyTo.value = settings.replyTo || '';
    el.setPass.value = '';
    const providerKey = detectProvider(settings.host);
    el.setProvider.value = providerKey;
    applyProviderPreset(providerKey, { populate: false });
    el.setPass.placeholder = settings.passwordSet ? 'Saved — leave blank to keep it' : '16 characters';
    el.setPassHint.textContent = settings.passwordSet
      ? 'A password is already saved. Leave blank unless you are changing it.'
      : (PROVIDERS[providerKey]?.passHint || 'Enter your SMTP password or App Password.');
  } catch (err) {
    toast(err.message, 'bad');
  }

  (el.setHost.value ? el.setUser : el.setHost).focus();
}

function closeSettings() {
  if (state.firstRun) return;
  el.settingsModal.hidden = true;
}

function settingsPayload() {
  const secureChoice = el.setSecure.value;
  return {
    host: el.setHost.value.trim(),
    port: Number(el.setPort.value) || undefined,
    secure: secureChoice === 'auto' ? undefined : secureChoice === 'true',
    user: el.setUser.value.trim(),
    pass: el.setPass.value,
    from: el.setFrom.value.trim(),
    replyTo: el.setReplyTo.value.trim(),
  };
}

function setSettingsStatus(text, kind = '') {
  el.settingsStatus.textContent = text;
  el.settingsStatus.className = `settings__status${kind ? ` is-${kind}` : ''}`;
}

async function testSettings() {
  el.settingsTestBtn.disabled = true;
  el.settingsSaveBtn.disabled = true;
  setSettingsStatus('Connecting…');
  try {
    const data = await api('/api/settings/test', settingsPayload());
    if (data.ok) {
      setSettingsStatus(`Connected to ${data.smtp.host}:${data.smtp.port} as ${data.smtp.user || 'local'}`, 'ok');
      setStamp('ok', 'connection ok');
    } else {
      setSettingsStatus(data.error || 'Connection failed', 'bad');
    }
  } catch (err) {
    setSettingsStatus(err.message, 'bad');
  } finally {
    el.settingsTestBtn.disabled = false;
    el.settingsSaveBtn.disabled = false;
  }
}

async function saveSettings() {
  el.settingsSaveBtn.disabled = true;
  el.settingsTestBtn.disabled = true;
  setSettingsStatus('Checking the connection…');
  try {
    const data = await api('/api/settings', settingsPayload());
    if (!data.ok) {
      setSettingsStatus(data.error || 'Those settings did not work', 'bad');
      return;
    }
    state.firstRun = false;
    el.settingsModal.hidden = true;
    el.setPass.value = '';
    setStamp('ok', 'connection ok');
    toast('Mailbox connected — settings saved.', 'ok');

    await loadState();
    await refreshPreview({ resetIndex: true });
    if (state.mode === 'saved') await loadRoster();
  } catch (err) {
    setSettingsStatus(err.message, 'bad');
  } finally {
    el.settingsSaveBtn.disabled = false;
    el.settingsTestBtn.disabled = false;
  }
}

async function signOut() {
  try { await api('/api/logout', {}); } catch { /* already signed out */ }
  window.location.replace('/login.html');
}

// ── Connection check ─────────────────────────────────────────────────
async function verify() {
  el.verifyBtn.disabled = true;
  setStamp('wait', 'checking');
  try {
    const data = await api('/api/verify', {});
    if (data.ok) {
      setStamp('ok', 'connection ok');
      toast(`Signed in to ${data.smtp.host}:${data.smtp.port} as ${data.smtp.user || 'local'}`, 'ok');
    } else {
      setStamp('bad', 'failed');
      toast(data.error || 'Connection failed', 'bad');
    }
  } catch (err) {
    setStamp('bad', 'failed');
    toast(err.message, 'bad');
  } finally {
    el.verifyBtn.disabled = false;
  }
}

function setStamp(kind, text) {
  el.stamp.dataset.state = kind;
  el.stamp.textContent = text;
}

// ── Test send ────────────────────────────────────────────────────────
async function sendTest() {
  const to = el.testTo.value.trim();
  if (!to) { el.testTo.focus(); toast('Enter an address for the test message', 'bad'); return; }
  if (state.sending) return;

  el.testBtn.disabled = true;
  el.testBtn.textContent = 'Sending test…';
  try {
    const data = await api('/api/test', body({ to }));
    if (data.ok) {
      toast(`Test delivered to ${to}`, 'ok');
      addLine({ n: 'test', tag: 'sent', tagLabel: 'test', addr: to, note: `${data.inline} inline` });
    } else {
      toast(data.error, 'bad');
      addLine({ n: 'test', tag: 'failed', tagLabel: 'test', addr: to, note: data.error });
    }
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    el.testBtn.disabled = false;
    el.testBtn.textContent = 'Send test';
  }
}

// ── Save a pasted list into data/ ────────────────────────────────────
async function savePastedList() {
  const text = el.pasteBox.value.trim();
  if (!text) { el.pasteBox.focus(); toast('Paste some addresses first', 'bad'); return; }
  if (!inspectPaste(text).valid) { toast('No usable addresses in that list yet', 'bad'); return; }

  el.saveCsvBtn.disabled = true;
  el.saveCsvBtn.textContent = 'Saving…';
  try {
    const data = await api('/api/recipients', { text, name: el.campaign.value.trim() });
    await loadState();

    setMode('saved', { refresh: false });
    if (state.csvs.some((c) => c.path === data.path)) {
      el.csv.value = data.path;
      store.set('csv', data.path);
    }
    describeCsv();

    el.pasteBox.value = '';
    updatePasteCount();
    toast(`Saved ${plural(data.recipients, 'address', 'addresses')} to ${data.path}`, 'ok');
    await refreshPreview({ resetIndex: true });
    await loadRoster();
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    el.saveCsvBtn.disabled = false;
    el.saveCsvBtn.textContent = 'Save as CSV';
  }
}

// ── Ledger ───────────────────────────────────────────────────────────
function clearLedger() {
  el.ledger.innerHTML = '';
}

function addLine({ n, tag, tagLabel, addr, note }) {
  const idle = el.ledger.querySelector('.ledger__idle');
  if (idle) idle.remove();

  const li = document.createElement('li');
  const num = document.createElement('span');
  num.className = 'n';
  num.textContent = n;

  const label = document.createElement('span');
  label.className = `tag tag--${tag}`;
  label.textContent = tagLabel;

  const who = document.createElement('span');
  who.className = 'addr';
  who.textContent = addr;

  const extra = document.createElement('span');
  extra.className = tag === 'failed' ? 'err' : '';
  extra.textContent = note || '';

  li.append(num, label, who, extra);
  el.ledger.append(li);
  el.ledger.scrollTop = el.ledger.scrollHeight;
}

function addSummary(text) {
  const li = document.createElement('li');
  li.className = 'ledger__summary';
  li.textContent = text;
  el.ledger.append(li);
  el.ledger.scrollTop = el.ledger.scrollHeight;
}

function setCounts({ sent = 0, failed = 0, bounced = 0, skipped = 0 }) {
  el.runCounts.innerHTML = '';
  const groups = [
    ['sent', sent, false],
    ['failed', failed, failed > 0],
    ['bounced', bounced, bounced > 0],
    ['skipped', skipped, false],
  ];
  for (const [name, value, bad] of groups) {
    const span = document.createElement('span');
    if (bad) span.className = 'is-bad';
    const b = document.createElement('b');
    b.textContent = String(value);
    span.append(document.createTextNode(`${name} `), b);
    el.runCounts.append(span);
  }
}

// ── Send ─────────────────────────────────────────────────────────────
function openConfirm() {
  if (!state.lastPreview) return;
  const p = state.lastPreview;
  el.modalBody.innerHTML = '';
  const lead = document.createElement('p');
  lead.append('This sends ');
  const count = document.createElement('strong');
  count.textContent = plural(p.willSend, 'message');
  const eta = p.willSend > 1 ? ` (${formatDuration((p.willSend - 1) * currentDelay())})` : '';
  lead.append(count, ` from ${state.smtp.from} through ${state.smtp.host}${eta}, starting with ${p.to}.`);
  const note = document.createElement('p');
  const parts = [];
  if (p.skipped) parts.push(`${p.skipped} already sent`);
  if (p.suppressedCount) parts.push(`${p.suppressedCount} suppressed`);
  if (p.truncated) parts.push(`${p.truncated} held by max/run`);
  note.textContent = parts.length
    ? `Excluded: ${parts.join(', ')}.`
    : 'Every recipient in this selection will receive it.';

  el.modalBody.append(lead, note);

  const pf = p.preflight || {};
  const warnings = [];
  if (pf.missingUnsubscribeConfig) warnings.push('{{unsubscribe_url}} has no MAILROOM_PUBLIC_URL or MAILROOM_UNSUBSCRIBE_MAILTO configured');
  if (pf.missingAssets?.length) warnings.push(`Missing cid image(s): ${pf.missingAssets.join(', ')}`);
  if (pf.placeholderLinks?.length) warnings.push(`Placeholder link: ${pf.placeholderLinks.join(', ')}`);
  if (pf.gmailClipRisk) warnings.push(`HTML is ${formatBytes(pf.htmlBytes)} (Gmail clips above 102 KB)`);
  if (warnings.length) {
    const warnEl = document.createElement('p');
    warnEl.className = 'queue__error';
    warnEl.textContent = `Preflight warning: ${warnings.join(' · ')}`;
    el.modalBody.append(warnEl);
  }

  el.modalCheck.checked = false;
  el.modalConfirm.disabled = true;
  el.modal.hidden = false;
  el.modalCheck.focus();
}

function closeConfirm() {
  el.modal.hidden = true;
}

function lockControls() {
  state.sending = true;
  el.sendBtn.disabled = true;
  el.testBtn.disabled = true;
  el.verifyBtn.disabled = true;
  el.cancelBtn.hidden = false;
  el.cancelBtn.disabled = false;
  el.cancelBtn.textContent = 'Stop after this one';
  el.runBar.hidden = false;
  el.runFill.style.width = '0%';
  el.runEta.textContent = '';
  clearLedger();
  setCounts({});
}

async function startSend() {
  closeConfirm();
  if (state.sending) return;

  lockControls();

  try {
    const data = await api('/api/send', body({ confirm: true, delay: currentDelay() }));
    listen(data.jobId);
  } catch (err) {
    unlockControls();
    toast(err.message, 'bad');
  }
}

async function resumeActiveJob({ quiet = false } = {}) {
  if (state.sending) return;
  try {
    const active = await api('/api/jobs/active');
    if (!active?.jobId) return;
    lockControls();
    listen(active.jobId);
    if (!quiet) {
      toast(`Showing a campaign that is still sending${active.total ? ` (${active.total} recipients)` : ''}.`, 'ok');
    }
  } catch { /* nothing running, or server restarting */ }
}

function listen(jobId, attempt = 0, lastSeq = 0, counts = { sent: 0, failed: 0, bounced: 0, skipped: 0 }) {
  if (state.stream) state.stream.close();
  const stream = new EventSource(`/api/jobs/${jobId}/events`);
  state.stream = stream;
  state.jobId = jobId;

  let seenSeq = lastSeq;
  let finished = false;

  stream.onmessage = (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    const seq = Number(data.seq || event.lastEventId || 0);
    if (seq && seq <= seenSeq) return;
    if (seq) seenSeq = seq;

    if (data.type === 'start') {
      state.runTotal = data.total || 0;
      state.runDelay = data.delay ?? currentDelay();
      el.runBar.hidden = !state.runTotal;
      el.runFill.style.width = '0%';
      el.runEta.textContent = state.runTotal > 1 ? `${formatDuration((state.runTotal - 1) * state.runDelay)} left` : '';
      addLine({ n: '—', tag: 'run', tagLabel: 'start', addr: plural(data.total, 'recipient'), note: data.campaign || 'untagged' });
    } else if (data.type === 'progress') {
      if (data.status === 'sent') counts.sent++;
      if (data.status === 'failed') {
        counts.failed++;
        if (data.bounce === 'hard') counts.bounced++;
      }
      if (data.status === 'skip') counts.skipped++;
      setCounts(counts);
      const total = data.total || state.runTotal || 1;
      const done = counts.sent + counts.failed + counts.skipped;
      el.runFill.style.width = `${Math.min(100, Math.round((done / total) * 100))}%`;
      const left = Math.max(0, total - done);
      el.runEta.textContent = left > 0 && state.runDelay ? `${formatDuration(left * state.runDelay)} left` : '';
      addLine({
        n: String(data.index).padStart(2, '0'),
        tag: data.status,
        tagLabel: data.status === 'skip' ? 'skip' : (data.bounce === 'hard' ? 'bounce' : data.status),
        addr: data.email,
        note: data.error || data.reason || '',
      });
    } else if (data.type === 'fatal') {
      addLine({ n: '!!', tag: 'failed', tagLabel: 'halt', addr: data.email, note: data.error });
    } else if (data.type === 'error') {
      addLine({ n: '!!', tag: 'failed', tagLabel: 'error', addr: '', note: data.error });
    } else if (data.type === 'done') {
      finished = true;
      state.jobId = null;
      el.runFill.style.width = '100%';
      el.runEta.textContent = '';
      const s = data.summary || {};
      addSummary(s.error
        ? `Stopped — ${s.error}`
        : `${s.stopped ? 'Stopped' : 'Done'} — sent ${s.sent || 0}, failed ${s.failed || 0}, hard-bounced ${s.hardBounced || 0}, skipped ${s.skipped || 0}.${s.failed ? ' Failures are in the log.' : ''}`);
      finishSend(s);
      stream.close();
    }
  };

  stream.onerror = async () => {
    if (finished) return;
    stream.close();
    if (!state.sending) return;

    if (attempt < 3) {
      try {
        const active = await api('/api/jobs/active');
        if (active?.jobId) {
          setTimeout(() => listen(active.jobId, attempt + 1, seenSeq, counts), 800);
          return;
        }
      } catch { /* server unreachable */ }
    }

    unlockControls();
    toast('Lost the progress stream — check the send log before re-running.', 'bad');
  };
}

function unlockControls() {
  state.sending = false;
  state.jobId = null;
  el.testBtn.disabled = false;
  el.verifyBtn.disabled = false;
  el.cancelBtn.hidden = true;
  el.runEta.textContent = '';
  if (state.lastPreview) {
    el.sendBtn.textContent = state.lastPreview.willSend ? `Send ${plural(state.lastPreview.willSend, 'message')}` : 'Nothing left to send';
    el.sendBtn.disabled = state.lastPreview.willSend === 0;
  }
}

async function finishSend(summary) {
  unlockControls();
  if (summary.error) toast(summary.error, 'bad');
  else if (summary.failed) {
    const bounceNote = summary.hardBounced ? ` (${summary.hardBounced} hard-bounced)` : '';
    toast(`${summary.failed} message${summary.failed === 1 ? '' : 's'} failed${bounceNote} — see the ledger and log.`, 'bad');
  } else if (summary.stopped) toast(`Stopped after ${plural(summary.sent || 0, 'message')} sent.`, 'ok');
  else toast(`Campaign finished: ${plural(summary.sent || 0, 'message')} sent.`, 'ok');

  try {
    await loadState();
    if (!el.suppressionsModal.hidden) await loadSuppressions();
    await refreshPreview({ resetIndex: true });
    await loadRoster();
  } catch { /* the summary above is enough */ }
}

async function cancelSend() {
  if (!state.jobId) return;
  el.cancelBtn.disabled = true;
  el.cancelBtn.textContent = 'Stopping…';
  try {
    await api(`/api/jobs/${state.jobId}/cancel`, {});
  } catch (err) {
    toast(err.message, 'bad');
    el.cancelBtn.disabled = false;
    el.cancelBtn.textContent = 'Stop after this one';
  }
}

// ── Scheduling ───────────────────────────────────────────────────────
const pad2 = (n) => String(n).padStart(2, '0');

function toLocalInput(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatWhen(iso) {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function relative(iso) {
  const diff = Date.parse(iso) - Date.now();
  if (diff <= 0) return 'due now';
  const minutes = Math.round(diff / 60000);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} d`;
}

async function loadQueue() {
  try {
    const data = await api('/api/schedule');
    state.queue = data.entries || [];
    const active = state.queue.filter((e) => e.status === 'pending' || e.status === 'sending').length;
    el.queueCount.textContent = String(active);
    el.queueCount.hidden = active === 0;
    if (!el.queueModal.hidden) renderQueue();
    return data;
  } catch {
    return null;
  }
}

function queueStatusLabel(status) {
  return status === 'pending' ? 'scheduled' : status;
}

function renderQueue() {
  el.queueList.replaceChildren();
  el.queueEmpty.hidden = state.queue.length > 0;

  for (const entry of state.queue) {
    const li = document.createElement('li');

    const content = document.createElement('div');
    content.className = 'queue__content';

    const line = document.createElement('div');
    line.className = 'queue__line';
    const when = document.createElement('span');
    when.className = 'queue__when';
    when.textContent = formatWhen(entry.at);
    const chip = document.createElement('span');
    chip.className = `tag-status tag-status--${entry.status}`;
    chip.textContent = queueStatusLabel(entry.status);
    line.append(when, chip);

    if (entry.status === 'pending') {
      const relEl = document.createElement('span');
      relEl.className = 'queue__meta';
      relEl.textContent = relative(entry.at);
      line.append(relEl);
    }

    const meta = document.createElement('div');
    meta.className = 'queue__meta';
    meta.textContent = [
      entry.campaign || 'no campaign',
      plural(entry.recipients, 'recipient'),
      entry.subject,
    ].filter(Boolean).join(' · ');

    content.append(line, meta);

    const note = entry.error
      || (entry.result
        ? `sent ${entry.result.sent}, failed ${entry.result.failed}${entry.result.hardBounced ? `, hard-bounced ${entry.result.hardBounced}` : ''}, skipped ${entry.result.skipped}`
        : '');
    if (note) {
      const noteEl = document.createElement('div');
      noteEl.className = entry.error ? 'queue__error' : 'queue__meta';
      noteEl.textContent = note;
      content.append(noteEl);
    }

    const actions = document.createElement('div');
    actions.className = 'queue__actions';

    if (entry.status === 'pending' || entry.status === 'missed' || entry.status === 'failed') {
      const run = document.createElement('button');
      run.type = 'button';
      run.className = 'btn';
      run.textContent = entry.status === 'failed' ? 'Retry now' : 'Send now';
      run.addEventListener('click', () => runScheduled(entry.id));
      actions.append(run);

      const resched = document.createElement('button');
      resched.type = 'button';
      resched.className = 'btn btn--quiet';
      resched.textContent = 'Reschedule';
      resched.addEventListener('click', () => openReschedule(entry));
      actions.append(resched);
    }

    if (entry.status === 'pending' || entry.status === 'missed') {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn--quiet';
      cancel.textContent = entry.status === 'missed' ? 'Discard' : 'Cancel';
      cancel.addEventListener('click', () => cancelScheduled(entry.id));
      actions.append(cancel);
    }

    li.append(content, actions);
    el.queueList.append(li);
  }
}

async function runScheduled(id) {
  try {
    await api(`/api/schedule/${id}/run`, {});
    el.queueModal.hidden = true;
    toast('Sending now.', 'ok');
    await loadQueue();
    await attachWhenStarted();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function attachWhenStarted(attempts = 16) {
  for (let i = 0; i < attempts; i++) {
    const active = await api('/api/jobs/active').catch(() => null);
    if (active?.jobId) {
      if (!state.sending) lockControls();
      listen(active.jobId);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function cancelScheduled(id) {
  try {
    await api(`/api/schedule/${id}/cancel`, {});
    toast('Scheduled campaign removed.');
    await loadQueue();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function openSchedule() {
  const preview = state.lastPreview;
  if (!preview) return;
  state.rescheduleId = null;

  const others = preview.willSend - 1;
  el.scheduleSummary.textContent = `${plural(preview.willSend, 'message')} to ${preview.to}${others > 0 ? ` and ${others} more` : ''} — “${preview.subject}”.`;
  el.scheduleAt.value = toLocalInput(new Date(Date.now() + 60 * 60 * 1000));
  el.scheduleZone.textContent = `Times are ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`;
  el.scheduleConfirm.textContent = 'Schedule send';
  el.scheduleStatus.textContent = '';
  el.scheduleStatus.className = 'settings__status';
  el.scheduleModal.hidden = false;
  el.scheduleAt.focus();
}

function openReschedule(entry) {
  state.rescheduleId = entry.id;
  el.queueModal.hidden = true;
  el.scheduleSummary.textContent = `Reschedule "${entry.subject}" (${plural(entry.recipients, 'recipient')}).`;
  el.scheduleAt.value = toLocalInput(new Date(Date.now() + 60 * 60 * 1000));
  el.scheduleZone.textContent = `Times are ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`;
  el.scheduleConfirm.textContent = 'Update schedule';
  el.scheduleStatus.textContent = '';
  el.scheduleStatus.className = 'settings__status';
  el.scheduleModal.hidden = false;
  el.scheduleAt.focus();
}

function closeSchedule() {
  state.rescheduleId = null;
  el.scheduleModal.hidden = true;
}

function applySchedulePreset(kind) {
  const now = new Date();
  let target;
  if (kind === '1h') {
    target = new Date(now.getTime() + 60 * 60 * 1000);
  } else if (kind === 'tomorrow9') {
    target = new Date(now);
    target.setDate(target.getDate() + 1);
    target.setHours(9, 0, 0, 0);
  } else {
    target = new Date(now);
    const daysToMon = ((1 - target.getDay() + 7) % 7) || 7;
    target.setDate(target.getDate() + daysToMon);
    target.setHours(9, 0, 0, 0);
  }
  el.scheduleAt.value = toLocalInput(target);
}

async function submitSchedule() {
  const when = el.scheduleAt.value ? new Date(el.scheduleAt.value) : null;
  if (!when || Number.isNaN(when.getTime())) {
    el.scheduleStatus.textContent = 'Pick a date and time';
    el.scheduleStatus.className = 'settings__status is-bad';
    return;
  }

  el.scheduleConfirm.disabled = true;
  el.scheduleStatus.textContent = state.rescheduleId ? 'Updating…' : 'Scheduling…';
  el.scheduleStatus.className = 'settings__status';
  try {
    if (state.rescheduleId) {
      await api(`/api/schedule/${state.rescheduleId}/reschedule`, { at: when.toISOString() });
      toast(`Rescheduled for ${formatWhen(when.toISOString())}.`, 'ok');
    } else {
      await api('/api/schedule', body({ at: when.toISOString(), delay: currentDelay() }));
      toast(`Scheduled for ${formatWhen(when.toISOString())}.`, 'ok');
    }
    closeSchedule();
    await loadQueue();
  } catch (err) {
    el.scheduleStatus.textContent = err.message;
    el.scheduleStatus.className = 'settings__status is-bad';
  } finally {
    el.scheduleConfirm.disabled = false;
  }
}

// ── Reports & CSV exports ────────────────────────────────────────────
async function openReports() {
  el.reportsModal.hidden = false;
  el.reportsList.replaceChildren();
  el.reportsEmpty.hidden = true;

  try {
    const data = await api('/api/campaigns');
    const campaigns = data.campaigns || [];
    el.reportsEmpty.hidden = campaigns.length > 0;
    const activeCsv = state.mode === 'saved' ? el.csv.value : '';
    el.reportsLead.textContent = activeCsv
      ? `Download Sent, Failed, or Unsent CSVs (Unsent compares against ${activeCsv}).`
      : 'Download Sent or Failed CSVs from your send log, or pick a Saved list to export Unsent addresses.';

    for (const c of campaigns) {
      const li = document.createElement('li');
      const content = document.createElement('div');
      content.className = 'queue__content';

      const line = document.createElement('div');
      line.className = 'queue__line';
      const title = document.createElement('strong');
      title.className = 'queue__when';
      title.textContent = c.id;
      line.append(title);

      if (c.last) {
        const when = document.createElement('span');
        when.className = 'queue__meta';
        when.textContent = formatWhen(c.last);
        line.append(when);
      }

      const meta = document.createElement('div');
      meta.className = 'queue__meta';
      meta.textContent = `${c.sent} sent · ${c.failed} failed · ${c.bounced || 0} hard-bounced${c.skipped ? ` · ${c.skipped} skipped` : ''}`;
      content.append(line, meta);

      if (c.lastError) {
        const errEl = document.createElement('div');
        errEl.className = 'queue__error';
        errEl.textContent = c.lastError;
        content.append(errEl);
      }

      const actions = document.createElement('div');
      actions.className = 'queue__actions';

      if (c.id !== '(untagged)') {
        const useBtn = document.createElement('button');
        useBtn.type = 'button';
        useBtn.className = 'btn';
        useBtn.textContent = 'Use';
        useBtn.title = 'Load this campaign name in Compose to resume';
        useBtn.addEventListener('click', () => {
          el.campaign.value = c.id;
          store.set('campaign', c.id);
          el.slipNo.textContent = c.id;
          el.reportsModal.hidden = true;
          refreshPreview({ resetIndex: true });
          loadRoster();
        });
        actions.append(useBtn);
      }

      const mkExport = (label, kind, enabled = true) => {
        const a = document.createElement('a');
        a.className = `btn btn--quiet${enabled ? '' : ' is-disabled'}`;
        a.textContent = label;
        if (enabled) {
          const qs = new URLSearchParams({ kind });
          if (activeCsv) qs.set('csv', activeCsv);
          a.href = `/api/campaigns/${encodeURIComponent(c.id)}/export?${qs.toString()}`;
          a.download = '';
        }
        return a;
      };

      actions.append(
        mkExport('Sent CSV', 'sent', c.sent > 0),
        mkExport('Failed CSV', 'failed', c.failed > 0),
        mkExport('Unsent CSV', 'unsent', Boolean(activeCsv)),
      );

      li.append(content, actions);
      el.reportsList.append(li);
    }
  } catch (err) {
    toast(err.message, 'bad');
  }
}

// ── Suppressions ─────────────────────────────────────────────────────
async function loadSuppressions() {
  try {
    const data = await api('/api/suppressions');
    const entries = data.entries || [];
    el.suppressionsCount.textContent = String(entries.length);
    el.suppressionsCount.hidden = entries.length === 0;
    renderSuppressions(entries);
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function renderSuppressions(entries) {
  el.supList.replaceChildren();
  el.supEmpty.hidden = entries.length > 0;
  for (const item of entries) {
    const li = document.createElement('li');
    const content = document.createElement('div');
    content.className = 'queue__content';

    const line = document.createElement('div');
    line.className = 'queue__line';
    const mail = document.createElement('span');
    mail.className = 'queue__when';
    mail.textContent = item.email;
    const tag = document.createElement('span');
    tag.className = 'tag-status tag-status--failed';
    tag.textContent = item.reason || 'manual';
    line.append(mail, tag);

    const meta = document.createElement('div');
    meta.className = 'queue__meta';
    meta.textContent = [item.at ? formatWhen(item.at) : '', item.note || ''].filter(Boolean).join(' · ');
    if (item.note) meta.title = item.note;
    content.append(line, meta);

    const actions = document.createElement('div');
    actions.className = 'queue__actions';
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn--quiet';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => removeSuppressed(item.email));
    actions.append(removeBtn);

    li.append(content, actions);
    el.supList.append(li);
  }
}

async function addSuppressed() {
  const text = el.supAddBox.value.trim();
  if (!text) { el.supAddBox.focus(); return; }
  el.supAddBtn.disabled = true;
  try {
    const res = await api('/api/suppressions', { text, reason: el.supReason.value });
    el.supAddBox.value = '';
    toast(`Suppressed ${plural(res.added, 'new address', 'new addresses')}.`, 'ok');
    await loadSuppressions();
    await refreshPreview();
    if (state.mode === 'saved') await loadRoster();
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    el.supAddBtn.disabled = false;
  }
}

async function removeSuppressed(email) {
  try {
    await api('/api/suppressions/remove', { email });
    toast(`Removed ${email} from suppressions.`);
    await loadSuppressions();
    await refreshPreview();
    if (state.mode === 'saved') await loadRoster();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function quickSuppress(email) {
  try {
    await api('/api/suppressions', { text: email, reason: 'manual' });
    toast(`Suppressed ${email}.`, 'ok');
    await loadState();
    await refreshPreview();
    if (state.mode === 'saved') await loadRoster();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

// ── CSV upload & delete ──────────────────────────────────────────────
async function uploadCsvFile(file) {
  if (!file) return;
  try {
    const content = await file.text();
    const res = await api('/api/csv/upload', { name: file.name, content });
    await loadState();
    setMode('saved', { refresh: false });
    el.csv.value = res.path;
    store.set('csv', res.path);
    describeCsv();
    toast(`Uploaded ${plural(res.recipients, 'address', 'addresses')} to ${res.path}`, 'ok');
    await refreshPreview({ resetIndex: true });
    await loadRoster();
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    el.csvFileInput.value = '';
  }
}

let pendingDialog = null;

function closeDialog(result) {
  if (!pendingDialog) return;
  const finish = pendingDialog.resolve;
  pendingDialog = null;
  el.dialogModal.hidden = true;
  finish(result);
}

function askDialog({
  title,
  message = '',
  prompt = false,
  label = '',
  placeholder = '',
  defaultValue = '',
  confirmText = 'OK',
  danger = false,
}) {
  if (pendingDialog) closeDialog(pendingDialog.prompt ? null : false);
  return new Promise((resolveDone) => {
    pendingDialog = { resolve: resolveDone, prompt };
    el.dialogTitle.textContent = title;
    el.dialogMessage.textContent = message;
    el.dialogMessage.hidden = !message;
    el.dialogField.hidden = !prompt;
    el.dialogLabel.textContent = label;
    el.dialogInput.placeholder = placeholder;
    el.dialogInput.value = defaultValue;
    el.dialogError.textContent = '';
    el.dialogError.hidden = true;
    el.dialogConfirm.textContent = confirmText;
    el.dialogConfirm.className = danger ? 'btn btn--danger' : 'btn btn--primary';
    el.dialogModal.hidden = false;
    if (prompt) {
      el.dialogInput.focus();
      el.dialogInput.select();
    } else {
      el.dialogCancel.focus();
    }
  });
}

function submitDialog() {
  if (!pendingDialog) return;
  if (!pendingDialog.prompt) {
    closeDialog(true);
    return;
  }
  const value = el.dialogInput.value.trim();
  if (!value) {
    el.dialogError.textContent = 'Enter a name first.';
    el.dialogError.className = 'settings__status is-bad';
    el.dialogError.hidden = false;
    el.dialogInput.focus();
    return;
  }
  closeDialog(value);
}

const askConfirm = (opts) => askDialog({ ...opts, prompt: false });
const askPrompt = (opts) => askDialog({ ...opts, prompt: true });

async function deleteSelectedCsv() {
  const path = el.csv.value;
  if (!path) return;
  const ok = await askConfirm({
    title: 'Delete CSV list?',
    message: `Delete ${path}? This removes the CSV file from disk.`,
    confirmText: 'Delete list',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/csv/delete', { path });
    store.set('csv', '');
    await loadState();
    toast(`Deleted ${path}.`);
    await refreshPreview({ resetIndex: true });
    await loadRoster();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

// ── Template studio ──────────────────────────────────────────────────
function updateTemplateSizeBadge() {
  const bytes = new TextEncoder().encode(el.tplEditor.value).length;
  el.tplSizeBadge.textContent = `${formatBytes(bytes)}${bytes > 102 * 1024 ? ' (>102 KB Gmail clip)' : ''}`;
  el.tplSizeBadge.style.color = bytes > 102 * 1024 ? 'var(--red)' : '';
}

function renderTemplateOptions(selectedPath) {
  options(el.tplSelect, state.templates.map((t) => ({ value: t.path, label: t.name })), selectedPath);
}

async function loadTemplateIntoStudio(path) {
  if (!path) {
    el.tplEditor.value = '';
    el.tplAssetList.replaceChildren();
    updateTemplateSizeBadge();
    return;
  }
  const data = await api(`/api/templates/read?path=${encodeURIComponent(path)}`);
  el.tplEditor.value = data.html;
  updateTemplateSizeBadge();

  el.tplAssetList.replaceChildren();
  if (!data.assets?.length) {
    const empty = document.createElement('li');
    empty.textContent = 'No inline images yet. Upload PNG/JPG to embed via cid:';
    empty.style.color = 'var(--ink-soft)';
    el.tplAssetList.append(empty);
    return;
  }
  for (const a of data.assets) {
    const li = document.createElement('li');
    const nameSpan = document.createElement('span');
    nameSpan.textContent = `${a.name} (cid:${a.cid})`;
    const sizeSpan = document.createElement('span');
    sizeSpan.textContent = formatBytes(a.size);
    sizeSpan.style.color = 'var(--ink-soft)';

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'btn';
    insertBtn.textContent = 'Insert <img>';
    insertBtn.addEventListener('click', () => {
      insertStudioSnippet(`<img src="cid:${a.cid}" alt="" style="max-width:100%;height:auto;display:block;">`);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn--quiet btn--danger-text';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      try {
        await api('/api/templates/assets/delete', { template: el.tplSelect.value, filename: a.name });
        await loadTemplateIntoStudio(el.tplSelect.value);
        await loadState();
        await refreshPreview();
      } catch (err) {
        toast(err.message, 'bad');
      }
    });

    li.append(nameSpan, sizeSpan, insertBtn, delBtn);
    el.tplAssetList.append(li);
  }
}

function insertStudioSnippet(snippet) {
  const ed = el.tplEditor;
  const start = ed.selectionStart ?? ed.value.length;
  const end = ed.selectionEnd ?? ed.value.length;
  ed.value = ed.value.slice(0, start) + snippet + ed.value.slice(end);
  ed.focus();
  ed.setSelectionRange(start + snippet.length, start + snippet.length);
  updateTemplateSizeBadge();
}

async function openTemplateStudio() {
  renderTemplateOptions(el.template.value || state.templates[0]?.path);
  el.templateModal.hidden = false;
  try {
    await loadTemplateIntoStudio(el.tplSelect.value);
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function saveStudioTemplate() {
  const path = el.tplSelect.value;
  if (!path) return;
  el.tplSaveBtn.disabled = true;
  try {
    await api('/api/templates/save', { path, html: el.tplEditor.value });
    await loadState();
    el.template.value = path;
    store.set('template', path);
    describeTemplate();
    await refreshPreview();
    toast('Template saved.', 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    el.tplSaveBtn.disabled = false;
  }
}

async function createStudioTemplate() {
  const name = await askPrompt({
    title: 'New template',
    label: 'Template filename',
    placeholder: 'e.g. newsletter-dec',
    confirmText: 'Create template',
  });
  if (!name) return;
  try {
    const res = await api('/api/templates/save', { name });
    await loadState();
    renderTemplateOptions(res.path);
    el.template.value = res.path;
    store.set('template', res.path);
    describeTemplate();
    await loadTemplateIntoStudio(res.path);
    await refreshPreview({ resetIndex: true });
    toast(`Created ${res.path}`, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function duplicateStudioTemplate() {
  const path = el.tplSelect.value;
  if (!path) return;
  const stem = path.split('/').pop().replace(/\.html?$/i, '');
  const name = await askPrompt({
    title: 'Duplicate template',
    label: 'New template filename',
    placeholder: 'e.g. newsletter-copy',
    defaultValue: `${stem}-copy`,
    confirmText: 'Duplicate',
  });
  if (!name) return;
  try {
    const res = await api('/api/templates/duplicate', { path, name });
    await loadState();
    renderTemplateOptions(res.path);
    el.template.value = res.path;
    store.set('template', res.path);
    describeTemplate();
    await loadTemplateIntoStudio(res.path);
    await refreshPreview({ resetIndex: true });
    toast(`Duplicated to ${res.path}`, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function deleteStudioTemplate() {
  const path = el.tplSelect.value;
  if (!path) return;
  const ok = await askConfirm({
    title: 'Delete template?',
    message: `Delete ${path} and its inline images?`,
    confirmText: 'Delete template',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/templates/delete', { path });
    store.set('template', '');
    await loadState();
    renderTemplateOptions(state.templates[0]?.path);
    await loadTemplateIntoStudio(el.tplSelect.value);
    describeTemplate();
    await refreshPreview({ resetIndex: true });
    toast(`Deleted ${path}.`);
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function fileToBase64(file) {
  return new Promise((resolveDone, rejectDone) => {
    const reader = new FileReader();
    reader.onload = () => resolveDone(String(reader.result || ''));
    reader.onerror = () => rejectDone(new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

async function uploadStudioAsset(file) {
  if (!file || !el.tplSelect.value) return;
  try {
    const dataBase64 = await fileToBase64(file);
    const res = await api('/api/templates/assets', {
      template: el.tplSelect.value,
      filename: file.name,
      dataBase64,
    });
    await loadTemplateIntoStudio(el.tplSelect.value);
    await loadState();
    await refreshPreview();
    toast(`Uploaded ${res.filename} (use cid:${res.cid})`, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    el.tplAssetInput.value = '';
  }
}

// ── Merge-field chips ────────────────────────────────────────────────
function buildTokens(extra = []) {
  const list = [...new Set(['name', 'company', 'email', ...(extra || [])])];
  el.tokens.innerHTML = '';
  for (const name of list) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'token';
    chip.textContent = `{{${name}}}`;
    chip.addEventListener('click', () => insertToken(`{{${name}}}`));
    el.tokens.append(chip);
  }
}

function insertToken(token) {
  const input = el.subject;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = input.value.slice(0, start) + token + input.value.slice(end);
  input.focus();
  input.setSelectionRange(start + token.length, start + token.length);
  store.set('subject', input.value);
  refreshPreview();
}

// ── Events ───────────────────────────────────────────────────────────
function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

el.verifyBtn.addEventListener('click', verify);

el.reportsBtn.addEventListener('click', openReports);
el.reportsClose.addEventListener('click', () => { el.reportsModal.hidden = true; });
el.reportsModal.addEventListener('click', (event) => {
  if (event.target === el.reportsModal) el.reportsModal.hidden = true;
});

el.suppressionsBtn.addEventListener('click', async () => {
  el.suppressionsModal.hidden = false;
  await loadSuppressions();
});
el.supClose.addEventListener('click', () => { el.suppressionsModal.hidden = true; });
el.suppressionsModal.addEventListener('click', (event) => {
  if (event.target === el.suppressionsModal) el.suppressionsModal.hidden = true;
});
el.supAddBtn.addEventListener('click', addSuppressed);

el.queueBtn.addEventListener('click', async () => {
  await loadQueue();
  renderQueue();
  el.queueModal.hidden = false;
});
el.queueClose.addEventListener('click', () => { el.queueModal.hidden = true; });
el.queueModal.addEventListener('click', (event) => {
  if (event.target === el.queueModal) el.queueModal.hidden = true;
});

el.scheduleBtn.addEventListener('click', openSchedule);
el.scheduleCancel.addEventListener('click', closeSchedule);
el.scheduleConfirm.addEventListener('click', submitSchedule);
el.schedulePresets.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-preset]');
  if (btn) applySchedulePreset(btn.dataset.preset);
});
el.scheduleModal.addEventListener('click', (event) => {
  if (event.target === el.scheduleModal) closeSchedule();
});

el.manageTemplatesBtn.addEventListener('click', openTemplateStudio);
el.tplCloseBtn.addEventListener('click', () => { el.templateModal.hidden = true; });
el.templateModal.addEventListener('click', (event) => {
  if (event.target === el.templateModal) el.templateModal.hidden = true;
});
el.tplSelect.addEventListener('change', () => loadTemplateIntoStudio(el.tplSelect.value));
el.tplEditor.addEventListener('input', updateTemplateSizeBadge);
el.tplSaveBtn.addEventListener('click', saveStudioTemplate);
el.tplNewBtn.addEventListener('click', createStudioTemplate);
el.tplDupBtn.addEventListener('click', duplicateStudioTemplate);
el.tplDeleteBtn.addEventListener('click', deleteStudioTemplate);
el.tplUploadAssetBtn.addEventListener('click', () => el.tplAssetInput.click());
el.tplAssetInput.addEventListener('change', () => uploadStudioAsset(el.tplAssetInput.files?.[0]));
el.templateModal.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-tpl-snippet]');
  if (btn) insertStudioSnippet(btn.dataset.tplSnippet);
});

el.uploadCsvBtn.addEventListener('click', () => el.csvFileInput.click());
el.csvFileInput.addEventListener('change', () => uploadCsvFile(el.csvFileInput.files?.[0]));
el.deleteCsvBtn.addEventListener('click', deleteSelectedCsv);

el.recipientsField.addEventListener('dragover', (event) => {
  event.preventDefault();
  el.recipientsField.classList.add('is-drop');
});
el.recipientsField.addEventListener('dragleave', () => el.recipientsField.classList.remove('is-drop'));
el.recipientsField.addEventListener('drop', (event) => {
  event.preventDefault();
  el.recipientsField.classList.remove('is-drop');
  const file = event.dataTransfer?.files?.[0];
  if (file) uploadCsvFile(file);
});

el.viewDesktop.addEventListener('click', () => setProofView('desktop'));
el.viewMobile.addEventListener('click', () => setProofView('mobile'));
el.viewText.addEventListener('click', () => setProofView('text'));

el.setProvider.addEventListener('change', () => applyProviderPreset(el.setProvider.value));

el.settingsBtn.addEventListener('click', () => openSettings());
el.signOutBtn.addEventListener('click', signOut);
el.settingsTestBtn.addEventListener('click', testSettings);
el.settingsSaveBtn.addEventListener('click', saveSettings);
el.settingsCancel.addEventListener('click', closeSettings);
el.testBtn.addEventListener('click', sendTest);
el.previewBtn.addEventListener('click', () => refreshPreview({ resetIndex: true }));
el.prevBtn.addEventListener('click', () => { state.index--; refreshPreview(); });
el.nextBtn.addEventListener('click', () => { state.index++; refreshPreview(); });
el.sendBtn.addEventListener('click', openConfirm);
el.modalCancel.addEventListener('click', closeConfirm);
el.cancelBtn.addEventListener('click', cancelSend);

el.modal.addEventListener('click', (event) => {
  if (event.target === el.modal) closeConfirm();
});

el.dialogCancel.addEventListener('click', () => closeDialog(pendingDialog?.prompt ? null : false));
el.dialogConfirm.addEventListener('click', submitDialog);
el.dialogModal.addEventListener('click', (event) => {
  if (event.target === el.dialogModal) closeDialog(pendingDialog?.prompt ? null : false);
});
el.dialogInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitDialog();
  }
});

el.settingsModal.addEventListener('click', (event) => {
  if (event.target === el.settingsModal) closeSettings();
});

for (const input of [el.setHost, el.setPort, el.setUser, el.setPass, el.setFrom, el.setReplyTo]) {
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveSettings();
    }
  });
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el.dialogModal.hidden) {
    closeDialog(pendingDialog?.prompt ? null : false);
    return;
  }
  if (event.key === 'Escape' && !el.modal.hidden) closeConfirm();
  if (event.key === 'Escape' && !el.settingsModal.hidden) closeSettings();
  if (event.key === 'Escape' && !el.scheduleModal.hidden) closeSchedule();
  if (event.key === 'Escape' && !el.queueModal.hidden) el.queueModal.hidden = true;
  if (event.key === 'Escape' && !el.reportsModal.hidden) el.reportsModal.hidden = true;
  if (event.key === 'Escape' && !el.suppressionsModal.hidden) el.suppressionsModal.hidden = true;
  if (event.key === 'Escape' && !el.templateModal.hidden) el.templateModal.hidden = true;
  if (event.key === 'Enter' && !el.scheduleModal.hidden && event.target === el.scheduleAt) {
    event.preventDefault();
    submitSchedule();
  }
  if (event.key === 'Enter' && !el.modal.hidden && !el.modalConfirm.disabled && document.activeElement === el.modalCheck) {
    startSend();
  }
});

el.modalCheck.addEventListener('change', () => {
  el.modalConfirm.disabled = !el.modalCheck.checked;
});
el.modalConfirm.addEventListener('click', startSend);

el.modeSaved.addEventListener('click', () => setMode('saved'));
el.modePaste.addEventListener('click', () => setMode('paste', { focus: true }));
el.saveCsvBtn.addEventListener('click', savePastedList);

el.rosterFilter.addEventListener('input', () => renderRoster());

el.pasteBox.addEventListener('input', debounce(() => {
  updatePasteCount();
  refreshPreview({ resetIndex: true });
}, 600));

el.template.addEventListener('change', () => {
  store.set('template', el.template.value);
  describeTemplate();
  refreshPreview({ resetIndex: true });
});

el.csv.addEventListener('change', () => {
  store.set('csv', el.csv.value);
  describeCsv();
  state.index = 0;
  refreshPreview({ resetIndex: true });
  loadRoster();
});

el.subject.addEventListener('input', debounce(() => {
  store.set('subject', el.subject.value);
  refreshPreview();
}, 420));

const refreshForCampaign = debounce(() => {
  refreshPreview({ resetIndex: true });
  loadRoster();
}, 450);

el.campaign.addEventListener('input', () => {
  store.set('campaign', el.campaign.value);
  el.slipNo.textContent = el.campaign.value.trim() || 'no campaign';
  refreshForCampaign();
});

el.limit.addEventListener('input', debounce(() => {
  refreshPreview({ resetIndex: true });
  loadRoster();
}, 420));
el.delay.addEventListener('change', () => {
  store.set('delay', el.delay.value);
  refreshPreview();
});
el.testTo.addEventListener('input', () => store.set('test', el.testTo.value));

el.subject.value = store.get('subject', el.subject.value);
el.testTo.value = store.get('test', '');
if (store.get('delay')) el.delay.value = store.get('delay');
buildTokens();
setMode(store.get('mode') === 'paste' ? 'paste' : 'saved', { refresh: false });

setInterval(async () => {
  await loadQueue();
  if (!state.sending) await resumeActiveJob({ quiet: true });
}, 15000);

loadState()
  .then(async () => {
    await refreshPreview({ resetIndex: true });
    if (state.mode === 'saved') await loadRoster();
    await loadQueue();
    await resumeActiveJob({ quiet: true });
    if (!state.setup.configured) openSettings({ firstRun: true });
  })
  .catch((err) => {
    el.proofEmpty.hidden = false;
    el.proofEmpty.textContent = `Could not reach the local server: ${err.message}`;
    toast('Could not reach the local server. Is `npm run gui` still running?', 'bad');
  });
