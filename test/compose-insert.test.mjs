import assert from 'node:assert/strict';
import test from 'node:test';
import { insertHtmlAtCursor } from '../public/js/compose.mjs';

/** A textarea stand-in: value, selection and the calls the insert helper makes. */
function field(value, start = value.length, end = start) {
  return {
    value,
    selectionStart: start,
    selectionEnd: end,
    focus() {},
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
  };
}

const IMG = '<img src="cid:logo" alt="">';
const PAGE = '<!doctype html><html><body><p>Hi</p></body></html>';

test('an image inserted with the caret at the end goes before </body>, not after </html>', () => {
  const input = field(PAGE + '\n');
  insertHtmlAtCursor(input, IMG);
  assert.equal(input.value, '<!doctype html><html><body><p>Hi</p>' + IMG + '</body></html>\n');
  assert.equal(input.selectionStart, input.value.indexOf('</body>'));
});

test('a caret between </body> and </html> is also moved inside the body', () => {
  const input = field(PAGE, PAGE.indexOf('</html>'));
  insertHtmlAtCursor(input, IMG);
  assert.equal(input.value, '<!doctype html><html><body><p>Hi</p>' + IMG + '</body></html>');
});

test('a caret inside the body inserts exactly where it is', () => {
  const at = PAGE.indexOf('<p>');
  const input = field(PAGE, at);
  insertHtmlAtCursor(input, IMG);
  assert.equal(input.value, PAGE.slice(0, at) + IMG + PAGE.slice(at));
  assert.equal(input.selectionStart, at + IMG.length);
});

test('an uppercase </BODY> is honoured and a fragment keeps the caret position', () => {
  const upper = field('<BODY>x</BODY>');
  insertHtmlAtCursor(upper, IMG);
  assert.equal(upper.value, '<BODY>x' + IMG + '</BODY>');

  const fragment = field('<p>x</p>');
  insertHtmlAtCursor(fragment, IMG);
  assert.equal(fragment.value, '<p>x</p>' + IMG);
});
