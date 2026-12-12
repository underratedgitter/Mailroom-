import {
  api,
  confirmDialog,
  h,
  hooks,
  nameDialog,
  plural,
  reconcile,
  setAttr,
  setClass,
  setHidden,
  setText,
  state,
  store,
  toast,
  ui,
} from './api.mjs';
import { describeTemplate, insertHtmlAtCursor, refreshPreview } from './compose.mjs';

const DEFAULT_TEMPLATE_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>{{subject}}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.6; color: #1f2430;">
  <p>Hi {{name}},</p>
  <p>Write your message here.</p>
  <p style="font-size: 12px; color: #667085;">
    <a href="{{unsubscribe_url}}">Unsubscribe</a>
  </p>
</body>
</html>
`;

// The two editors share one template, so both load it when opened.
const COMPOSE_PANELS = { message: 'panelComposeMessage', visual: 'panelComposeVisual', studio: 'panelComposeStudio' };

function setComposeTab(tab, { focus = false } = {}) {
  const next = Object.hasOwn(COMPOSE_PANELS, tab) ? tab : 'message';
  state.composeTab = next;
  if (next !== 'message') ui.templateTools.open = true;
  for (const button of ui.composeTabs.querySelectorAll('[role="tab"]')) {
    const on = button.dataset.tab === next;
    setAttr(button, 'aria-selected', String(on));
    button.tabIndex = on ? 0 : -1;
    setHidden(ui[COMPOSE_PANELS[button.dataset.tab]], !on);
    if (on && focus) button.focus();
  }
  if (next !== 'message') loadStudioTemplate();
}

function selectedTemplate() {
  return state.templates.find((x) => x.path === ui.template.value);
}

export function renderTemplateControls() {
  const t = selectedTemplate();
  const hasSelection = Boolean(t);
  const editable = Boolean(t && !t.bundled);
  ui.duplicateTemplateBtn.disabled = !hasSelection;
  ui.deleteTemplateBtn.disabled = !editable;
  ui.studioHtml.disabled = !hasSelection;
  ui.studioHtml.readOnly = Boolean(t?.bundled);
  ui.studioSaveBtn.disabled = !editable;
  ui.assetBtn.disabled = !editable;
  ui.visualSaveBtn.disabled = !editable;
  ui.visualUploadBtn.disabled = !editable;
}

export function setStudioStatus(text, kind = '') {
  for (const node of [ui.studioStatus, ui.visualStatus]) {
    setText(node, text);
    setClass(node, 'is-ok', kind === 'ok');
    setClass(node, 'is-bad', kind === 'bad');
  }
}

function renderAssets() {
  const readOnly = Boolean(selectedTemplate()?.bundled);
  setHidden(ui.assetEmpty, state.studioAssets.length > 0);
  reconcile(ui.assetList, state.studioAssets, (a) => a.filename,
    () => h('li', { class: 'asset-item' },
      h('div', { class: 'asset-item__meta' },
        h('span', { class: 'asset-item__name' }),
        h('span', { class: 'asset-item__cid mono' })),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn--ghost btn--sm', type: 'button', dataset: { action: 'insert' } }, 'Insert'),
        h('button', { class: 'btn btn--ghost btn--danger-quiet btn--sm', type: 'button', dataset: { action: 'delete' } }, 'Delete'))),
    (li, asset) => {
      const kb = asset.size < 1024 ? asset.size + ' B' : Math.max(1, Math.round(asset.size / 1024)) + ' KB';
      setText(li.firstElementChild.firstElementChild, asset.filename);
      setText(li.firstElementChild.lastElementChild, 'cid:' + asset.cid + ' · ' + kb);
      for (const btn of li.lastElementChild.children) btn.disabled = readOnly;
    });
}

async function readStudioTemplate({ force = false, preserveEdits = false } = {}) {
  const path = ui.template.value;
  if (!path) {
    state.studioPath = '';
    state.studioDirty = false;
    state.studioAssets = [];
    ui.studioHtml.value = '';
    setText(ui.studioFile, 'No template selected');
    setStudioStatus('');
    renderAssets();
    renderTemplateControls();
    return;
  }
  if (!force && state.studioPath === path && state.studioDirty) return;

  const seq = ++state.studioSeq;
  try {
    const data = await api('/api/templates/read?path=' + encodeURIComponent(path));
    if (seq !== state.studioSeq) return;
    const keepEdits = preserveEdits && state.studioPath === data.path && state.studioDirty;
    state.studioPath = data.path;
    if (!keepEdits) state.studioDirty = false;
    state.studioAssets = data.assets || [];
    if (!keepEdits) ui.studioHtml.value = data.html || '';
    setText(ui.studioFile, data.path);
    setStudioStatus(keepEdits ? 'Unsaved changes' : data.bundled ? 'Bundled template (read-only) — click Duplicate to edit a copy.' : '');
    renderAssets();
    renderTemplateControls();
  } catch (err) {
    if (seq !== state.studioSeq) return;
    setStudioStatus(err.message, 'bad');
  }
}

export async function loadStudioTemplate(options) {
  await readStudioTemplate(options);
  hooks.syncVisualEditor();
}

async function selectTemplateAndSync(path) {
  store.set('template', path);
  await hooks.loadState();
  ui.template.value = path;
  describeTemplate();
  await refreshPreview({ resetIndex: true });
  if (state.composeTab !== 'message') await loadStudioTemplate({ force: true });
}

async function uploadTemplate(file) {
  if (!/\.html?$/i.test(file.name)) return toast('Choose an HTML file (.html or .htm).', 'bad');
  if (file.size > 1024 * 1024) return toast('Template must be 1 MB or smaller.', 'bad');
  try {
    const html = await file.text();
    if (!html.trim()) return toast('The template file is empty.', 'bad');
    const data = await api('/api/templates/save', { name: file.name, html });
    await selectTemplateAndSync(data.path);
    toast('Uploaded ' + data.name, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function createTemplate() {
  const name = await nameDialog({
    title: 'New template',
    hint: 'Created in templates/ as a .html file with unsubscribe and greeting placeholders.',
    confirmLabel: 'Create',
  });
  if (!name) return;
  try {
    const data = await api('/api/templates/save', { name, html: DEFAULT_TEMPLATE_HTML });
    await selectTemplateAndSync(data.path);
    setComposeTab('studio');
    toast('Created ' + data.name, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function duplicateTemplate() {
  const path = ui.template.value;
  if (!path) return;
  const stem = path.replace(/^.*\//, '').replace(/\.html?$/i, '');
  const name = await nameDialog({
    title: 'Duplicate template',
    hint: 'Copies both the template HTML and its inline images folder.',
    value: stem + '-copy',
    confirmLabel: 'Duplicate',
  });
  if (!name) return;
  try {
    const data = await api('/api/templates/duplicate', { path, name });
    await selectTemplateAndSync(data.path);
    toast('Duplicated as ' + data.name, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function deleteTemplate() {
  const path = ui.template.value;
  if (!path) return;
  const t = state.templates.find((x) => x.path === path);
  const note = t?.assets
    ? 'This removes the template file and its ' + plural(t.assets, 'inline image') + '.'
    : 'This removes the template file from templates/.';
  const ok = await confirmDialog({
    title: 'Delete template?',
    body: [h('p', {}, 'Delete ', h('strong', {}, t?.name || path), '?'), h('p', {}, note)],
    confirmLabel: 'Delete template',
    danger: true,
  });
  if (!ok) return;

  try {
    await api('/api/templates/delete', { path });
    if (store.get('template') === path) store.set('template', '');
    state.studioPath = '';
    state.studioDirty = false;
    await hooks.loadState();
    if (!state.templates.length) ui.template.value = '';
    store.set('template', ui.template.value || '');
    describeTemplate();
    await refreshPreview({ resetIndex: true });
    await loadStudioTemplate({ force: true });
    toast('Deleted ' + (t?.name || path), 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

export async function saveStudioTemplate() {
  const path = ui.template.value;
  if (!path) return;
  ui.studioSaveBtn.disabled = true;
  setStudioStatus('Saving…');
  try {
    await api('/api/templates/save', { path, html: ui.studioHtml.value });
    state.studioDirty = false;
    setStudioStatus('Saved', 'ok');
    await hooks.loadState();
    await refreshPreview();
  } catch (err) {
    setStudioStatus(err.message, 'bad');
  } finally {
    renderTemplateControls();
  }
}

const readFileAsDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || ''));
  reader.onerror = () => reject(new Error('Could not read ' + file.name));
  reader.readAsDataURL(file);
});

async function handleAssetFile(file) {
  const path = ui.template.value;
  if (!file || !path) return;
  if (file.size > 5 * 1024 * 1024) {
    toast('Images must be 5 MB or smaller.', 'bad');
    ui.assetInput.value = '';
    return;
  }
  ui.assetBtn.disabled = true;
  setStudioStatus('Uploading image…');
  try {
    const dataBase64 = await readFileAsDataUrl(file);
    await api('/api/templates/assets', { template: path, filename: file.name, dataBase64 });
    await hooks.loadState();
    await loadStudioTemplate({ force: true, preserveEdits: true });
    await refreshPreview();
    setStudioStatus(state.studioDirty ? 'Image uploaded. Unsaved changes.' : 'Image uploaded.', 'ok');
    toast('Image uploaded. Click Insert, then Save HTML to update the preview.', 'ok');
  } catch (err) {
    setStudioStatus(err.message, 'bad');
    toast(err.message, 'bad');
  } finally {
    ui.assetInput.value = '';
    renderTemplateControls();
  }
}

async function deleteAsset(filename) {
  const path = ui.template.value;
  if (!path || !filename) return;
  const ok = await confirmDialog({
    title: 'Delete image?',
    body: h('p', {}, 'Remove ', h('strong', {}, filename), ' from this template?'),
    confirmLabel: 'Delete image',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/templates/assets/delete', { template: path, filename });
    await hooks.loadState();
    await loadStudioTemplate({ force: true, preserveEdits: true });
    await refreshPreview();
    toast('Removed ' + filename, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

export function initTemplateStudio() {
  ui.templateTools.addEventListener('toggle', () => {
    if (!ui.templateTools.open && state.composeTab !== 'message') setComposeTab('message');
  });
  ui.composeTabs.addEventListener('click', (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (tab) setComposeTab(tab.dataset.tab);
  });
  ui.composeTabs.addEventListener('keydown', (event) => {
    const tabs = [...ui.composeTabs.querySelectorAll('[role="tab"]')];
    const at = tabs.indexOf(document.activeElement);
    if (at === -1) return;
    const next = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setComposeTab(tabs[next].dataset.tab, { focus: true });
  });
  ui.templateUpload.addEventListener('change', () => {
    const file = ui.templateUpload.files?.[0];
    ui.templateUpload.value = '';
    if (file) uploadTemplate(file);
  });
  ui.newTemplateBtn.addEventListener('click', createTemplate);
  ui.duplicateTemplateBtn.addEventListener('click', duplicateTemplate);
  ui.deleteTemplateBtn.addEventListener('click', deleteTemplate);
  ui.studioHtml.addEventListener('input', () => {
    state.studioDirty = true;
    setStudioStatus('Unsaved changes');
  });
  ui.studioSaveBtn.addEventListener('click', saveStudioTemplate);
  ui.assetBtn.addEventListener('click', () => ui.assetInput.click());
  ui.assetInput.addEventListener('change', () => {
    if (ui.assetInput.files?.[0]) handleAssetFile(ui.assetInput.files[0]);
  });
  ui.assetList.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const filename = button.closest('li')?.dataset.key;
    const asset = state.studioAssets.find((a) => a.filename === filename);
    if (!asset) return;
    if (button.dataset.action === 'insert') {
      insertHtmlAtCursor(ui.studioHtml, '<img src="cid:' + asset.cid + '" alt="">');
      state.studioDirty = true;
      setStudioStatus('Unsaved changes');
    } else if (button.dataset.action === 'delete') {
      deleteAsset(asset.filename);
    }
  });
}
