// The chat and side bar widths that all tabs share (panel-widths.js).
// Makes a repository with a worktree in <folder>, and checks that:
// - a drag of each divider in one tab is kept (tabs.json) and reaches the other tab;
// - a drag of the app's own is not kept;
// - a narrow window narrows the panels without changing what is kept, and they come back;
// - a tab opened again takes the kept widths.
// The window must be wide enough for both panels and the editor (1400 pixels or so). Puts the
// shared widths and the window back, removes the worktree and closes the tabs at the end; the
// repository stays in <folder>.
//
// usage: node scripts/dev-chat-width-check.js <folder> with WORKTABS_DATA_DIR set as for the app
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { PANEL_WIDTHS_SCRIPT } = require('../src/conversations/panel-widths');
const { EDITOR_PART, SECONDARY_VIEW_SCRIPT, resizeScript } = require('../src/conversations/secondary-sidebar');
const { call, dataDir, log, run, sleep, until } = require('./dev-lib');

const PARENT = path.resolve(process.argv[2]);
const CLAUDE = 'workbench.view.extension.claude-sidebar-secondary';
const stamp = Date.now();

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=Check', '-c', 'user.email=check@example.com', ...args], { cwd, encoding: 'utf8' }).trim();

function makeRepo() {
  const repo = path.join(PARENT, `chat-width-${stamp}`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'panel width check\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  return repo;
}

const kept = () => JSON.parse(fs.readFileSync(path.join(dataDir(), 'tabs.json'), 'utf8')).panelWidths?.code ?? {};
const widthsOf = (id) => call('eval', { id, js: PANEL_WIDTHS_SCRIPT });
const near = (got, want) => Math.abs(got.chat - want.chat) <= 2 && Math.abs(got.sidebar - want.sidebar) <= 2;
const tabOf = async (folder) => (await call('state')).tabs.find((tab) => tab.folder.toLowerCase() === folder.toLowerCase());

async function open(folder) {
  const id = await call('open', { folder });
  await until(`the Claude chat in ${id}`, async () => (await call('eval', { id, js: SECONDARY_VIEW_SCRIPT })) === CLAUDE, 90000, 500);
  return id;
}

async function expectWidths(what, id, want) {
  let got;
  await until(what, async () => near((got = await widthsOf(id)), want), 10000, 300)
    .catch(() => { throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); });
  log(`${what}: ${JSON.stringify(got)}`);
}

// Drags the divider on the editor's side of `part`, as the mouse would, making it `wider` pixels
// wider: to the right for a part on the editor's left, else to the left.
async function drag(id, part, wider) {
  const { x, y, sign } = await call('eval', { id, js: `(() => {
    const bar = document.querySelector('.monaco-workbench .part.${part}').getBoundingClientRect();
    const editor = document.querySelector('${EDITOR_PART}').getBoundingClientRect();
    const sign = bar.left >= editor.left ? -1 : 1;
    return { x: Math.round(sign < 0 ? bar.left : bar.right), y: Math.round(bar.top + bar.height / 2), sign };
  })()` });
  const to = x + sign * wider;
  const mouse = (type, at, extra = {}) => call('mouse', { id, event: { type, x: at, y, button: 'left', clickCount: 1, ...extra } });
  await mouse('mouseMove', x);
  await mouse('mouseDown', x);
  await mouse('mouseMove', to, { modifiers: ['leftButtonDown'] });
  await mouse('mouseUp', to);
  await sleep(500);
}

run(async () => {
  const repo = makeRepo();
  const worktree = path.join(PARENT, `chat-width-${stamp}-other`);
  git(repo, 'worktree', 'add', '-q', '-b', `other-${stamp}`, worktree);
  const other = await open(worktree);
  const id = await open(repo);
  await sleep(3000);
  const before = await widthsOf(id);
  log(`at the start: ${JSON.stringify(before)}`);

  await drag(id, 'sidebar', 40);
  await drag(id, 'auxiliarybar', 40);
  const shared = await widthsOf(id);
  if (shared.chat === before.chat || shared.sidebar === before.sidebar) throw new Error(`the drags moved nothing: ${JSON.stringify(shared)}`);
  if (!near(kept(), shared)) throw new Error(`tabs.json keeps ${JSON.stringify(kept())}, not ${JSON.stringify(shared)}`);
  log(`dragged and kept: ${JSON.stringify(shared)}`);
  await call('activate', { id: other });
  await expectWidths('the other tab', other, shared);

  await call('eval', { id: other, js: resizeScript(shared.sidebar + 60, 'sidebar') });
  await sleep(1000);
  if (!near(kept(), shared)) throw new Error(`a drag of the app's was kept: ${JSON.stringify(kept())}`);
  log('a drag of the app\'s own is not kept');

  const { bounds } = await call('window');
  await call('setWindowBounds', { bounds: { ...bounds, width: 800 } });
  await sleep(1500);
  log(`narrow window: ${JSON.stringify(await widthsOf(other))}`);
  if (!near(kept(), shared)) throw new Error(`a narrow window changed what is kept: ${JSON.stringify(kept())}`);
  await call('setWindowBounds', { bounds });
  await expectWidths('the window wide again', other, shared);

  await call('close', { id: other });
  const again = await open(worktree);
  await expectWidths('the worktree opened again', again, shared);

  // Back to the widths of before.
  await drag(again, 'sidebar', before.sidebar - (await widthsOf(again)).sidebar);
  await drag(again, 'auxiliarybar', before.chat - (await widthsOf(again)).chat);
  const failed = await call('removeWorktree', { folder: worktree, deleteBranch: true });
  if (failed) throw new Error(failed);
  const primary = await tabOf(repo);
  if (primary) await call('close', { id: primary.id });
  log('OK');
});
