import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText, render } from '../src/lib/core.mjs';
import {
  BLOCK_TYPES,
  blockProblem,
  newBlock,
  newDoc,
  normalizeDoc,
  parseEmail,
  renderEmail,
  safeImage,
  safeLink,
} from '../public/js/email-blocks.mjs';

const doc = (...blocks) => ({ accent: '#2563eb', footer: '', blocks });
const RECIPIENT = { _name: 'Ada', _company: 'Acme', _email: 'ada@example.test' };

test('every block type renders table-based, email-safe HTML', () => {
  const html = renderEmail(doc(
    { type: 'heading', text: 'Hello', align: 'center' },
    { type: 'text', text: 'One\n\nTwo', align: 'left' },
    { type: 'image', src: 'cid:logo', alt: 'Logo', width: 200, align: 'center' },
    { type: 'button', label: 'Go', url: 'https://example.test/go', align: 'center' },
    { type: 'divider' },
    { type: 'columns', cells: [[newBlock('text')], [newBlock('button')]] },
  ));
  for (const type of BLOCK_TYPES) assert.ok(newBlock(type), type);
  assert.match(html, /<h2 [^>]*>Hello<\/h2>/);
  assert.match(html, /<p [^>]*>One<\/p><p [^>]*>Two<\/p>/);
  assert.match(html, /<img src="cid:logo" alt="Logo" width="200"/);
  assert.match(html, /<a href="https:\/\/example.test\/go"/);
  assert.match(html, /class="mr-col"/);
  assert.match(html, /<table role="presentation"/);
  assert.doesNotMatch(html, /<(script|iframe|form|link|object|embed)\b/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
});

test('user text is escaped in text, attributes and the footer', () => {
  const evil = '<script>alert(1)</script> "quoted" & \'single\'';
  const html = renderEmail({
    accent: '#2563eb',
    footer: evil,
    blocks: [
      { type: 'heading', text: evil, align: 'left' },
      { type: 'text', text: evil, align: 'left' },
      { type: 'image', src: 'cid:logo', alt: evil, width: 100, align: 'left' },
      { type: 'button', label: evil, url: 'https://example.test/?a=1&b=2', align: 'left' },
    ],
  });
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &quot;quoted&quot; &amp; &#39;single&#39;/);
  assert.match(html, /href="https:\/\/example.test\/\?a=1&amp;b=2"/);
  assert.doesNotMatch(html, /alt="[^"]*<[^"]*"/);
});

test('unsafe links and image sources are never emitted', () => {
  const links = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x', '//evil.test', 'https://a.test/x y',
    'https://a.test/"onmouseover="x', 'https://example.test/?e={{email}}', 'ftp://a.test', '', '   '];
  for (const url of links) {
    assert.equal(safeLink(url), '', url);
    const html = renderEmail(doc({ type: 'button', label: 'Go', url, align: 'left' }));
    assert.doesNotMatch(html.replace(/<!--[\s\S]*?-->/g, ''), /<a href="(?!\{\{unsubscribe_url\}\})/, url);
    assert.notEqual(blockProblem({ type: 'button', label: 'Go', url }), '', url);
  }
  for (const src of ['http://a.test/x.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)', 'cid:a b', 'cid:"x', '', 'file:///etc/passwd']) {
    assert.equal(safeImage(src), '', src);
    assert.doesNotMatch(renderEmail(doc({ type: 'image', src, alt: '', width: 100, align: 'left' })), /<img/, src);
  }
  assert.equal(safeLink('https://example.test/a?b=1'), 'https://example.test/a?b=1');
  assert.equal(safeLink('mailto:hello@example.test'), 'mailto:hello@example.test');
  assert.equal(safeLink('{{unsubscribe_url}}'), '{{unsubscribe_url}}');
  assert.equal(safeImage('cid:logo-1.png'), 'cid:logo-1.png');
  assert.equal(safeImage('https://cdn.example.test/logo.png'), 'https://cdn.example.test/logo.png');
});

test('the email carries no tracking: no pixels and links exactly as written', () => {
  const html = renderEmail(doc(
    { type: 'text', text: 'Hi', align: 'left' },
    { type: 'button', label: 'Read', url: 'https://example.test/post', align: 'left' },
  ));
  assert.doesNotMatch(html, /<img/i);
  assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]), ['https://example.test/post', '{{unsubscribe_url}}']);
});

test('every email ends with an unsubscribe link, and the footer text sits above it', () => {
  const html = renderEmail({ accent: '#2563eb', footer: '1 Main St\nSpringfield', blocks: [] });
  assert.match(html, /1 Main St<br>Springfield<br><a href="\{\{unsubscribe_url\}\}"[^>]*>Unsubscribe<\/a>/);
  assert.match(renderEmail(newDoc()), /<a href="\{\{unsubscribe_url\}\}"/);
});

test('merge fields are kept and filled in escaped when the mail is sent', () => {
  const html = renderEmail(doc({ type: 'text', text: 'Hi {{name}} from {{company}}', align: 'left' }));
  assert.match(html, /Hi \{\{name\}\} from \{\{company\}\}/);
  const sent = render(html, { ...RECIPIENT, _name: '<b>Ada</b>' });
  assert.match(sent, /Hi &lt;b&gt;Ada&lt;\/b&gt; from Acme/);
  assert.doesNotMatch(sent, /\{\{/);
});

test('a design survives a save and reopen, whatever the text contains', () => {
  const original = {
    accent: '#ff8800',
    footer: 'Footer --> <!-- cid:x {{email}}',
    blocks: [
      { type: 'heading', text: 'Quote --> "x" <!-- é 日本 😀 cid:logo {{name}}', align: 'right' },
      { type: 'text', text: 'a--b\n\n--->', align: 'center' },
      { type: 'image', src: 'cid:logo', alt: 'a', width: 300, align: 'center' },
      { type: 'button', label: 'Go', url: 'https://example.test/', align: 'left' },
      { type: 'divider' },
      { type: 'columns', cells: [[{ type: 'text', text: 'L', align: 'left' }], [{ type: 'heading', text: 'R', align: 'left' }]] },
    ],
  };
  const html = renderEmail(original);
  assert.deepEqual(parseEmail(html), normalizeDoc(original));
  assert.equal(renderEmail(parseEmail(html)), html);
  const comment = html.match(/<!--mailroom-visual:([\s\S]*?)-->/)[1];
  assert.doesNotMatch(comment, /--|>|\{\{|cid:/);
  assert.equal(html.match(/<!--/g).length, 1);
});

test('the saved design stays out of the plain-text part and of merge-field filling', () => {
  const html = renderEmail(doc({ type: 'text', text: 'Hello {{name}}', align: 'left' }));
  const text = htmlToText(render(html, RECIPIENT));
  assert.match(text, /Hello Ada/);
  assert.doesNotMatch(text, /mailroom-visual|%7B/);
});

test('plain HTML and damaged designs are not mistaken for a design', () => {
  assert.equal(parseEmail('<p>Hello</p>'), null);
  assert.equal(parseEmail(''), null);
  assert.equal(parseEmail('<!--mailroom-visual:%7Bnot-json-->'), null);
  assert.equal(parseEmail('<!--mailroom-visual:%E0%A4%A-->'), null);
});

test('hand-edited or hostile designs are normalised before they are rendered', () => {
  const html = renderEmail({
    accent: 'red;background:url(x)',
    footer: 42,
    blocks: [
      { type: 'nope' },
      null,
      'text',
      { type: 'text', text: { toString: 'x' }, align: 'justify' },
      { type: 'image', src: 'cid:a', alt: 'a', width: '9999', align: 'left' },
      { type: 'columns', cells: [[{ type: 'columns', cells: [] }, { type: 'text', text: 'ok', align: 'left' }]] },
      ...Array.from({ length: 150 }, () => ({ type: 'divider' })),
    ],
  });
  assert.doesNotMatch(html, /red;background|url\(x\)/);
  assert.match(html, /width="600"/);
  assert.equal(html.match(/>ok<\/p>/g).length, 1);
  assert.equal(normalizeDoc(undefined).blocks.length, 0);
  assert.equal(normalizeDoc({ blocks: Array.from({ length: 150 }, () => ({ type: 'divider' })) }).blocks.length, 100);
  const columns = normalizeDoc({ blocks: [{ type: 'columns', cells: [[{ type: 'columns', cells: [[]] }]] }] }).blocks[0];
  assert.equal(columns.cells.length, 2);
  assert.deepEqual(columns.cells[0], []);
});

test('button text stays readable on a light or dark accent', () => {
  const button = { type: 'button', label: 'Go', url: 'https://example.test/', align: 'left' };
  assert.match(renderEmail({ accent: '#ffee00', blocks: [button] }), /color:#111827;text-decoration:none/);
  assert.match(renderEmail({ accent: '#102a43', blocks: [button] }), /color:#ffffff;text-decoration:none/);
});
