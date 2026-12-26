// docs/agents/adding-an-agent.md lists the sections of an agent's module, which the typedef in
// providers.js declares.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the page about adding an agent lists each section of an agent module, and which are required', () => {
  const [, shape] = read('src/agents/providers.js').match(/@type \{Record<string, \{ (.*) \}>\} \*\/\r?\nconst PROVIDERS/);
  const declared = [...shape.matchAll(/(\w+)(\??):/g)].map(([, name, optional]) => [name, !optional]);
  const listed = [...read('docs/agents/adding-an-agent.md').matchAll(/^\| `(\w+)` \| (Yes|No)\b/gm)]
    .map(([, name, required]) => [name, required === 'Yes']);
  assert.deepEqual(listed, declared);
});
