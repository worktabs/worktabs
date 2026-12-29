const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// docs/agents/adding-an-agent.md lists the sections of an agent's module, which the typedef in
// providers.js declares.
test('the page about adding an agent lists each section of an agent module, and which are required', () => {
  const [, shape] = read('src/agents/providers.js').match(/@type \{Record<string, \{ (.*) \}>\} \*\/\r?\nconst PROVIDERS/);
  const declared = [...shape.matchAll(/(\w+)(\??):/g)].map(([, name, optional]) => [name, !optional]);
  const listed = [...read('docs/agents/adding-an-agent.md').matchAll(/^\| `(\w+)` \| (Yes|No)\b/gm)]
    .map(([, name, required]) => [name, required === 'Yes']);
  assert.deepEqual(listed, declared);
});

// Agents follow these links on their own, so a moved page or heading would drop a rule unnoticed.
test('links between the agent instructions lead to existing files and headings', () => {
  const files = ['AGENTS.md', ...['.agents/playbooks', 'docs/agents'].flatMap((dir) =>
    fs.readdirSync(path.join(__dirname, '..', dir)).filter((name) => name.endsWith('.md')).map((name) => `${dir}/${name}`))];
  const anchors = (file) => [...read(file).matchAll(/^#+ (.+?)\r?$/gm)]
    .map(([, title]) => title.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));
  const broken = [];
  for (const file of files) {
    for (const [, target, anchor] of read(file).matchAll(/\]\((?!https?:)([^)#\s]*)(?:#([^)\s]+))?\)/g)) {
      const to = target ? path.posix.join(path.posix.dirname(file), target) : file;
      const found = fs.existsSync(path.join(__dirname, '..', to)) && (!anchor || anchors(to).includes(anchor));
      if (!found) broken.push(`${file}: ${target}${anchor ? `#${anchor}` : ''}`);
    }
  }
  assert.deepEqual(broken, []);
});
