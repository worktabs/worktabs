const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'src', 'dialog', 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'src', 'dialog', 'settings.js'), 'utf8');

// The script switches pages by these names, so each needs its tab and panel in the page.
function sections() {
  const list = /const settingsSections = \[([^\]]+)\]/.exec(script);
  assert.ok(list, 'settings.js lists its sections');
  return [...list[1].matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
}

function panel(name) {
  const open = `<div id="settings-${name}" role="tabpanel"`;
  const start = html.indexOf(open);
  assert.notEqual(start, -1, `panel ${name}`);
  const next = html.indexOf('role="tabpanel"', start + open.length);
  return html.slice(start, next === -1 ? undefined : next);
}

test('every settings section has a tab and a panel', () => {
  const names = sections();
  assert.ok(names.includes('network'));
  for (const name of names) {
    assert.match(html, new RegExp(`id="settings-${name}-tab"[^>]*aria-controls="settings-${name}"`), name);
    panel(name);
  }
});

test('outbound recording is set on the Network page, after Local MCP', () => {
  assert.match(panel('network'), /id="settings-outbound-recording"/);
  assert.doesNotMatch(panel('general'), /settings-outbound-recording/);
  const names = sections();
  assert.equal(names.indexOf('network'), names.indexOf('mcp') + 1);
});
