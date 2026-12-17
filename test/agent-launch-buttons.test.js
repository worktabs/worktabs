const test = require('node:test');
const assert = require('node:assert/strict');
const { menuDatabase, editLaunchButtons, applyLaunchButtons, launchButtonsScript } = require('../src/tabs/agent-launch-buttons');

const claude = 'claude-vscode.editor.openLast';
const codex = 'chatgpt.openSidebar';

test('the workbench uses the associated profile unless it shares the default UI state', () => {
  const base = 'vscode-web-state-db-global';
  const data = {};
  const storage = { getItem: (key) => data[key] };
  const href = 'http://127.0.0.1:6651/?folder=/c:/My%20Project';
  assert.equal(menuDatabase(href, storage), base);
  data.profileAssociations = JSON.stringify({ workspaces: {
    'vscode-remote://127.0.0.1:6651/home/demo': '__default__profile__',
    'vscode-remote://127.0.0.1:6651/c%3A/My%20Project': '-abcd',
  } });
  const profile = { location: { path: '/User/profiles/-abcd' } };
  assert.equal(menuDatabase(href, storage), null);
  data.userDataProfiles = JSON.stringify([profile]);
  assert.equal(menuDatabase(href, storage), base + '--abcd');
  assert.equal(menuDatabase('http://127.0.0.1:6651/?folder=/home/demo', storage), base);
  data.userDataProfiles = JSON.stringify([{ ...profile, useDefaultFlags: { globalState: true } }]);
  assert.equal(menuDatabase(href, storage), base);
});

test('only the two editor title commands change, preserving manual choices and absent providers', () => {
  const other = ['markdown.showPreviewToSide', 'workbench.action.splitEditor', 'claude-vscode.terminal.open',
    'claude-vscode.resolveMergeConflicts', 'claude-vscode.acceptProposedDiff', 'claude-vscode.rejectProposedDiff',
    'chatgpt.unknown', 'vendor.newCommand'];
  for (const hidden of [[], [claude], [codex], [claude, codex]]) {
    const original = { EditorTitle: [...other, ...hidden], EditorContext: [codex], Unrelated: ['test'] };
    const change = editLaunchButtons(JSON.stringify(original), undefined, false);
    if (hidden.length === 2) {
      assert.equal(change, null);
      continue;
    }
    const expected = [claude, codex].filter((id) => !hidden.includes(id));
    assert.deepEqual(JSON.parse(change.marker), expected);
    assert.deepEqual(JSON.parse(change.value), { ...original, EditorTitle: [...original.EditorTitle, ...expected] });
    assert.equal(editLaunchButtons(change.value, change.marker, false), null);
    const updated = JSON.parse(change.value);
    updated.EditorTitle.push('new.manual.choice');
    const restored = editLaunchButtons(JSON.stringify(updated), change.marker, true);
    assert.equal(restored.marker, null);
    assert.deepEqual(JSON.parse(restored.value), { ...original, EditorTitle: [...original.EditorTitle, 'new.manual.choice'] });
  }
});

test('empty and unrecognized profiles never trigger a menu reset', () => {
  const hidden = editLaunchButtons(undefined, undefined, false);
  assert.deepEqual(JSON.parse(hidden.value), { EditorTitle: [claude, codex] });
  assert.equal(editLaunchButtons(hidden.value, hidden.marker, true).value, '{}');
  assert.equal(editLaunchButtons(hidden.value, undefined, true), null);
  for (const raw of ['broken', '[]', 'null', '{"EditorTitle":null}', '{"EditorTitle":[9]}']) {
    assert.equal(editLaunchButtons(raw, undefined, false), null);
  }
  assert.equal(editLaunchButtons(hidden.value, '["other.action"]', true), null);
});

test('suspended pages wait until a workbench loads and closed pages get no script', () => {
  const scripts = [];
  let url = 'data:text/html,asleep', closed = false;
  const tab = { view: { webContents: {
    isDestroyed: () => closed, getURL: () => url, executeJavaScript: async (script) => scripts.push(script),
  } } };
  applyLaunchButtons(tab, {});
  url = 'http://127.0.0.1:6767/?folder=sample';
  applyLaunchButtons(tab, {});
  applyLaunchButtons(tab, { agentLaunchButtons: 'show' });
  closed = true;
  applyLaunchButtons(tab, {});
  assert.deepEqual(scripts, [launchButtonsScript(false), launchButtonsScript(true)]);
});
