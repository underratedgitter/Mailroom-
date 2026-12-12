import { h, hooks, setHidden, setText, state, toast, ui } from './api.mjs';
import {
  COLUMN_BLOCK_TYPES,
  MAX_BLOCKS,
  blockProblem,
  newBlock,
  newDoc,
  parseEmail,
  renderEmail,
} from './email-blocks.mjs';
import { saveStudioTemplate, setStudioStatus } from './template-studio.mjs';

const LABELS = { heading: 'Heading', text: 'Text', image: 'Image', button: 'Button', divider: 'Divider', columns: 'Columns' };
const PROSE_FIELDS = new Set(['text', 'label', 'alt']);
const ALIGNS = [['left', 'Left'], ['center', 'Center'], ['right', 'Right']];

/** Runs when the notice button is clicked; null when there is nothing to start. */
let startAction = null;

// The raw HTML box is the single copy of the template, so every edit here
// re-renders into it and Save HTML, Save design and the preview all agree.
function commit() {
  ui.studioHtml.value = renderEmail(state.visualDoc);
  state.studioDirty = true;
  setStudioStatus('Unsaved changes');
}

function rerender() {
  ui.visualBlocks.replaceChildren(...cards(state.visualDoc.blocks, false));
  commit();
}

function control(tag, block, key, attrs = {}) {
  const node = h(tag, attrs);
  node.value = block[key];
  return node;
}

function alignSelect(block, onChange) {
  const select = h('select', {}, ...ALIGNS.map(([value, label]) => h('option', { value }, label)));
  select.value = block.align;
  select.addEventListener('change', () => { block.align = select.value; onChange(); });
  return select;
}

function labelled(label, node) {
  return h('label', { class: 'field' }, h('span', { class: 'label' }, label), node);
}

function blockFields(block, onChange) {
  const text = (key, label, attrs, tag = 'input') => {
    const node = control(tag, block, key, tag === 'input' ? { type: 'text', ...attrs } : attrs);
    node.spellcheck = PROSE_FIELDS.has(key);
    node.addEventListener('input', () => { block[key] = node.value; onChange(); });
    return labelled(label, node);
  };
  const align = labelled('Alignment', alignSelect(block, onChange));
  switch (block.type) {
    case 'heading': return [text('text', 'Heading text', {}), align];
    case 'text': return [text('text', 'Text', { rows: 5 }, 'textarea'), align];
    case 'image': {
      const src = text('src', 'Image (uploaded file or https:// address)', { placeholder: 'cid:logo or https://…' });
      src.querySelector('input').setAttribute('list', 'visualImages');
      const width = labelled('Width (px)', control('input', block, 'width', { type: 'number', min: 40, max: 600 }));
      width.querySelector('input').addEventListener('input', (event) => { block.width = Number(event.target.value); onChange(); });
      return [src, text('alt', 'Description for screen readers', {}), width, align];
    }
    case 'button': return [text('label', 'Button text', {}), text('url', 'Button link', { placeholder: 'https://…' }), align];
    default: return [];
  }
}

function addMenu(list, label, types) {
  const select = h('select', { 'aria-label': label },
    h('option', { value: '' }, 'Add a block…'),
    ...types.map((type) => h('option', { value: type }, LABELS[type])));
  select.addEventListener('change', () => addBlock(list, select.value));
  return select;
}

function addBlock(list, type) {
  if (!type) return;
  if (list.length >= MAX_BLOCKS) return toast('A design holds up to ' + MAX_BLOCKS + ' blocks.', 'bad');
  list.push(newBlock(type));
  rerender();
}

function cards(list, nested) {
  return list.map((block, index) => {
    const problem = h('p', { class: 'vblock__problem' });
    const refresh = () => {
      setText(problem, blockProblem(block));
      setHidden(problem, !problem.textContent);
    };
    const onChange = () => { refresh(); commit(); };
    const move = (by) => { list.splice(index + by, 0, ...list.splice(index, 1)); rerender(); };
    const button = (label, disabled, onClick) => {
      const node = h('button', { class: 'btn btn--ghost btn--sm', type: 'button', disabled, 'aria-label': label + ' ' + LABELS[block.type].toLowerCase() + ' block' }, label);
      node.addEventListener('click', onClick);
      return node;
    };
    const body = block.type === 'columns'
      ? [h('div', { class: 'vcells' }, ...block.cells.map((cell, i) => h('div', { class: 'vcell' },
        h('span', { class: 'label' }, 'Column ' + (i + 1)),
        h('ol', { class: 'vblocks' }, ...cards(cell, true)),
        addMenu(cell, 'Add a block to column ' + (i + 1), COLUMN_BLOCK_TYPES))))]
      : blockFields(block, onChange);
    refresh();
    return h('li', { class: 'vblock' },
      h('div', { class: 'vblock__bar' },
        h('strong', {}, LABELS[block.type]),
        h('div', { class: 'actions' },
          button('Up', index === 0, () => move(-1)),
          button('Down', index === list.length - 1, () => move(1)),
          button('Remove', false, () => { list.splice(index, 1); rerender(); }))),
      ...body,
      problem);
  }).concat(nested && !list.length ? [h('li', { class: 'hint' }, 'Empty column')] : []);
}

function openDoc(doc) {
  state.visualDoc = doc;
  ui.visualAccent.value = doc.accent;
  ui.visualFooter.value = doc.footer;
  ui.visualBlocks.replaceChildren(...cards(doc.blocks, false));
}

function showNotice(text, startLabel = '', action = null) {
  state.visualDoc = null;
  startAction = action;
  setText(ui.visualNoticeText, text);
  setText(ui.visualStartBtn, startLabel);
  setHidden(ui.visualStartBtn, !action);
  setHidden(ui.visualNotice, false);
  setHidden(ui.visualEditor, true);
}

/** Shows the template now in the HTML box as a design when it is one. */
export function syncVisualEditor() {
  ui.visualImages.replaceChildren(...state.studioAssets.map((asset) => h('option', { value: 'cid:' + asset.cid }, asset.filename)));
  const template = state.templates.find((x) => x.path === ui.template.value);
  if (!template) return showNotice('Select or create a template to design it.');
  if (template.bundled) return showNotice('Bundled templates are read-only. Duplicate this template to design a copy.');
  if (state.studioPath !== template.path) return showNotice('The template could not be loaded.');

  const html = ui.studioHtml.value;
  const doc = parseEmail(html);
  const start = (next) => () => { openDoc(next); commit(); setHidden(ui.visualNotice, true); setHidden(ui.visualEditor, false); };
  if (!doc) {
    return showNotice('This template is plain HTML. Starting a visual design replaces its HTML when you save.', 'Start visual design', start(newDoc()));
  }
  if (renderEmail(doc).trimEnd() !== html.trimEnd()) {
    return showNotice('The HTML was edited outside the visual editor. Opening the design replaces those edits when you save.', 'Open the design', start(doc));
  }
  openDoc(doc);
  setHidden(ui.visualNotice, true);
  setHidden(ui.visualEditor, false);
}

export function initVisualEditor() {
  ui.visualAdd.addEventListener('click', (event) => {
    const type = event.target.closest('[data-block]')?.dataset.block;
    if (type && state.visualDoc) addBlock(state.visualDoc.blocks, type);
  });
  ui.visualAccent.addEventListener('input', () => { state.visualDoc.accent = ui.visualAccent.value; commit(); });
  ui.visualFooter.addEventListener('input', () => { state.visualDoc.footer = ui.visualFooter.value; commit(); });
  ui.visualStartBtn.addEventListener('click', () => startAction?.());
  ui.visualUploadBtn.addEventListener('click', () => ui.assetInput.click());
  ui.visualSaveBtn.addEventListener('click', saveStudioTemplate);
  hooks.syncVisualEditor = syncVisualEditor;
}
