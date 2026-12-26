const assert = require('node:assert/strict');
const test = require('node:test');
const { setReviewLayout } = require('../helper-extension/review-layout');
const { fakeVsCode } = require('./support/vscode');

const WAITS = { open: 50, status: 10, step: 1, saved: 20 };
const review = (code, body) => setReviewLayout(code.vscode, code.state, body, WAITS);
const enter = (code, was = { sidebar: code.workbench.sidebar, panel: code.workbench.panel }) => review(code, { shown: true, ...was });
const leave = (code) => review(code, { shown: false });

test('Review shows Source Control and both diffs without the panel', async () => {
  const code = fakeVsCode({ panel: true, staged: 1, unstaged: 2 });
  assert.deepEqual(await enter(code), { diffs: true });
  assert.deepEqual([code.workbench.sidebar, code.workbench.panel], ['workbench.view.scm', false]);
  assert.deepEqual(code.tabs(), ['staged', 'changes']);
});

test('with nothing to show no git.view command runs', async () => {
  const code = fakeVsCode();
  assert.deepEqual(await enter(code), { diffs: false });
  assert.deepEqual(code.commands.filter((command) => command.startsWith('git.')), []);
  assert.equal(code.workbench.sidebar, 'workbench.view.scm');
});

test('untracked files that Git lists apart get their own diffs, also without other changes', async () => {
  const alone = fakeVsCode({ untracked: 1 });
  assert.deepEqual(await enter(alone), { diffs: true });
  assert.deepEqual(alone.tabs(), ['untracked']);
  const all = fakeVsCode({ staged: 1, untracked: 1, unstaged: 1 });
  await enter(all);
  assert.deepEqual(all.tabs(), ['staged', 'untracked', 'changes']);
});

test('a repository that opens late is waited for, and one that never does still gets the layout', async () => {
  const late = fakeVsCode({ unstaged: 1, opensAfter: 3 });
  assert.deepEqual(await enter(late), { diffs: true });
  const never = fakeVsCode({ unstaged: 1, opensAfter: Infinity });
  assert.deepEqual(await enter(never), { diffs: false });
  assert.equal(never.workbench.sidebar, 'workbench.view.scm');
});

test('leaving puts back what the first entry found, however often Review was entered', async () => {
  for (const was of [{ sidebar: 'workbench.view.explorer', panel: true }, { sidebar: null, panel: false }]) {
    const code = fakeVsCode({ ...was, unstaged: 1 });
    await enter(code);
    await enter(code);
    // The person opens the terminal meanwhile.
    code.workbench.panel = true;
    await leave(code);
    assert.deepEqual({ sidebar: code.workbench.sidebar, panel: code.workbench.panel }, was);
    assert.deepEqual(code.tabs(), []);
  }
});

test('Code comes back after a stop before VS Code saved it, and a later Review takes the new layout', async () => {
  const code = fakeVsCode({ panel: true });
  await enter(code);
  await leave(code);
  // VS Code starts again in the layout it had saved.
  Object.assign(code.workbench, { sidebar: 'workbench.view.scm', panel: false });
  await leave(code);
  assert.deepEqual([code.workbench.sidebar, code.workbench.panel], ['workbench.view.explorer', true]);
  code.workbench.panel = false;
  await enter(code);
  await leave(code);
  assert.equal(code.workbench.panel, false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  code.commands.length = 0;
  await leave(code);
  assert.deepEqual(code.commands, []);
});

test('leaving closes the diffs it opened, but not a dirty one', async () => {
  const code = fakeVsCode({ staged: 1, unstaged: 1 });
  await enter(code);
  code.group.tabs[1].isDirty = true;
  await leave(code);
  assert.deepEqual(code.tabs(), ['changes']);
});

test('leaving keeps a diff that was already open in Code, however often Review was entered', async () => {
  const code = fakeVsCode({ staged: 1, unstaged: 1 });
  await code.vscode.commands.executeCommand('git.viewChanges');
  await code.vscode.commands.executeCommand('workbench.action.keepEditor');
  await enter(code);
  await enter(code);
  assert.deepEqual(code.tabs(), ['changes', 'staged']);
  await leave(code);
  assert.deepEqual(code.tabs(), ['changes']);
  // Closed in Code, the next one is Review's.
  await code.vscode.window.tabGroups.close([...code.group.tabs]);
  await enter(code);
  await leave(code);
  assert.deepEqual(code.tabs(), []);
});

test('a file open as a preview in Code is still there after Review, in front or not', async () => {
  const front = fakeVsCode({ staged: 1, unstaged: 1 });
  front.openFile('file');
  await enter(front);
  assert.deepEqual(front.tabs(), ['file', 'staged', 'changes']);
  await leave(front);
  assert.deepEqual(front.tabs(), ['file']);
  const behind = fakeVsCode({ unstaged: 1 });
  behind.openFile('pinned', { pinned: true });
  behind.group.tabs.unshift({ label: 'preview', isPreview: true, isDirty: false });
  await enter(behind);
  await enter(behind);
  await leave(behind);
  assert.deepEqual(behind.tabs(), ['preview', 'pinned']);
});

test('without changes a preview stays one', async () => {
  const code = fakeVsCode();
  code.openFile('file');
  await enter(code);
  assert.equal(code.group.activeTab.isPreview, true);
});

test('leaving without anything kept changes nothing, and a view that is not one is not run', async () => {
  const code = fakeVsCode();
  await leave(code);
  assert.deepEqual(code.commands, []);
  await enter(code, { sidebar: 'workbench.action.quit', panel: false });
  code.commands.length = 0;
  await leave(code);
  assert.deepEqual(code.commands, ['workbench.action.closePanel', 'workbench.action.focusActiveEditorGroup']);
});
