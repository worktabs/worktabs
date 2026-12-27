const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Document } = require('./support/sidebar-dom');
const { translator } = require('../src/i18n/translate');

function dialog(document) {
  const directory = path.join(__dirname, '..', 'src', 'dialog');
  const html = fs.readFileSync(path.join(directory, 'index.html'), 'utf8');
  const context = vm.createContext({ document, t: translator() });
  for (const [, script] of html.matchAll(/<script src="([^"]+)"/g)) {
    if (!['../text-element.js', 'local-mcp.js', 'repo-sources.js'].includes(script)) continue;
    const filename = path.resolve(directory, script);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  return context;
}

test('page elements assign literal text unless it was omitted and set only nonempty classes', () => {
  const document = new Document();
  document.createElement = tag => ({ tag });
  const page = dialog(document);
  for (const name of ['mcpEl', 'srcEl']) {
    const make = vm.runInContext(name, page);
    assert.deepEqual(make('input'), { tag: 'input' });
    assert.deepEqual(make('span', '', undefined), { tag: 'span' });
    for (const text of [null, '', 0, '<b>1 & 2</b>']) {
      assert.deepEqual(make('span', 'hint error', text), { tag: 'span', className: 'hint error', textContent: text });
    }
  }
});

test('Locations keeps markup in a repository path literal and the remove action on its own button', () => {
  const document = new Document();
  const page = dialog(document);
  const repo = '/work/<b>sample</b>';
  const [, list] = page.srcReposSection({ repos: [repo] });
  const label = list.querySelector('.path');
  assert.equal(label.localName, 'span');
  assert.equal(label.textContent, repo);
  const button = list.querySelector('button');
  assert.equal(button.type, 'button');
  assert.equal(button.getAttribute('aria-label'), 'Remove from list: ' + repo);
});
