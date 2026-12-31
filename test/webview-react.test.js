const assert = require('node:assert/strict');
const test = require('node:test');
const { mountReact } = require('./fixtures/react-tree');
const { reactAncestors, reactElementProps, reactMountedProps, webviewReactScript } = require('../src/conversations/webview-react');
const { shownConversation } = require('../src/conversations/seen-conversations');
const { pickerSnapshot, applyCodexApproval } = require('../src/codex/codex-approval');
const { onboardingProbe } = require('../src/agents/agent-onboarding');
const element = (props) => ({ props });
const shownIn = (agent, node) => shownConversation(agent, { querySelectorAll: () => [node] }, reactAncestors, reactMountedProps);
const picker = (select) => ({ triggerButton: element({ id: 'composer.permissionsDropdown.default.shortLabel' }), children: [element({ disabled: false, onClick: select, children: element({ id: 'composer.permissionsDropdown.guardianApproval.optionLabel' }) })] });
const { slide } = require('./fixtures/codex-guidance');
const onboarding = (action) => slide('intro', action);

test('shared mounted discovery ignores alternate props for identity, selection and onboarding callbacks', async () => {
  const trigger = { checkVisibility: () => true }; let selected = 0;
  const currentContext = { conversationId: 'new', hostId: 'local' };
  const tree = mountReact(trigger, [picker(() => selected++), currentContext], { alternateProps: [picker(() => assert.fail('alternate selection')), { conversationId: 'old', hostId: 'local' }] });
  assert.deepEqual(shownIn('codex', trigger), { agent: 'codex', id: 'new' });
  currentContext.conversationId = null;
  assert.deepEqual(await applyCodexApproval(pickerSnapshot(trigger), 'auto-review'), { reason: 'selected' }); assert.equal(selected, 1);
  tree.contexts[1].memoizedProps = { conversationId: 'switched', hostId: 'local' };
  assert.equal(pickerSnapshot(trigger).conversationId, 'switched');
  assert.deepEqual(await applyCodexApproval(pickerSnapshot(trigger), 'auto-review'), { reason: 'existing-conversation' });
  let completed = 0; const intro = {};
  mountReact(intro, onboarding(() => completed++), { alternateProps: onboarding(() => assert.fail('alternate completion')) });
  await onboardingProbe(intro, 'intro', '26.1209.41427').action(); assert.equal(completed, 1);
});

test('detached and replaced DOM nodes cannot supply semantic snapshots from their old tree', () => {
  const old = { checkVisibility: () => true }; const tree = mountReact(old, [picker(() => assert.fail()), { conversationId: 'old', hostId: 'local' }]);
  const replacement = { checkVisibility: () => true }; const next = mountReact(replacement, [picker(() => {}), { conversationId: 'new', hostId: 'local' }]);
  tree.root.stateNode.current = next.root;
  assert.deepEqual(reactAncestors(old), []);
  assert.equal(pickerSnapshot(old), null); assert.equal(shownIn('codex', old), null);
  assert.equal(pickerSnapshot(replacement).conversationId, 'new');
  replacement.isConnected = false;
  assert.equal(pickerSnapshot(replacement), null);
  assert.equal(onboardingProbe(replacement, 'intro', '26.1209.41427'), null);
});

test('deep official-style provider trees keep mounted conversation, permission and onboarding context', async () => {
  const providers = Array.from({ length: 340 }, () => ({ children: null }));
  const trigger = { checkVisibility: () => true };
  let selected = 0;
  mountReact(trigger, [picker(() => selected++), { conversationId: 'deep-thread', hostId: 'local' }, ...providers],
    { alternateProps: [{ conversationId: 'stale-thread', hostId: 'local' }, ...providers] });
  assert.deepEqual(shownIn('codex', trigger), { agent: 'codex', id: 'deep-thread' });
  assert.equal(pickerSnapshot(trigger).conversationId, 'deep-thread');
  assert.equal(new Function('node', `return ${webviewReactScript('return reactAncestors(node);')}`)(trigger)
    .find((p) => p.conversationId).conversationId, 'deep-thread');
  // Reading a deep tree must still respect the existing-thread approval guard.
  assert.deepEqual(await applyCodexApproval(pickerSnapshot(trigger), 'auto-review'), { reason: 'existing-conversation' });
  assert.equal(selected, 0);
  const intro = {};
  let completed = 0;
  mountReact(intro, [...onboarding(() => completed++), ...providers],
    { alternateProps: [...onboarding(() => assert.fail('alternate completion')), ...providers] });
  await onboardingProbe(intro, 'intro', '26.1209.41427').action();
  assert.equal(completed, 1);
  const excessive = {};
  mountReact(excessive, Array.from({ length: 600 }, () => ({})));
  assert.deepEqual(reactAncestors(excessive), []);
});

test('a long conversation rendered before the input does not hide the mounted session (#75)', () => {
  const session = (id) => ({ session: { isLoading: { value: false }, loadFailed: { value: false }, sessionId: { value: id } } });
  const input = { checkVisibility: () => true };
  const tree = mountReact(input, [session('long')], { alternateProps: [session('stale')] });
  // The messages: a sibling before the composer, with more fibers than the search may visit.
  const messages = { return: tree.root, sibling: tree.root.child };
  let previous = null;
  for (let i = 0; i < 20000; i++) {
    const message = { memoizedProps: { index: i }, return: messages };
    if (previous) previous.sibling = message; else messages.child = message;
    previous = message;
  }
  tree.root.child = messages;
  assert.deepEqual(shownIn('claude', input), { agent: 'claude', id: 'long' });
  assert.equal(reactAncestors(input).find((p) => p.session).session.sessionId.value, 'long');
  // Without the path from the input (no alternate to match), the search of the tree stops.
  delete tree.alternate.contexts[0].alternate; delete tree.context.alternate;
  assert.deepEqual(reactAncestors(input), []);
});

test('missing and malformed roots give no props within traversal bounds', () => {
  assert.deepEqual(reactAncestors({}), []);
  const missing = { __reactFiber$test: {} }; assert.deepEqual(reactAncestors(missing), []);
  const cycle = {}; cycle.return = cycle; assert.deepEqual(reactAncestors({ __reactFiber$test: cycle }), []);
  // The root has props too: what was read before a stop must not come back as the result.
  const node = {}; const tree = mountReact(node, [{ id: 'known' }]); tree.root.memoizedProps = { id: 'root' };
  assert.equal(reactAncestors(node)[0].id, 'known');
  assert.deepEqual(reactAncestors(node, { maxNodes: 1 }), []);
  assert.deepEqual(reactAncestors(node, { maxDepth: 0 }), []);
  tree.root.child = {}; tree.root.child.sibling = tree.root.child;
  assert.deepEqual(reactAncestors(node), []);
  const unreadable = {}; Object.defineProperty(unreadable, '__reactFiber$test', { enumerable: true, get() { throw new Error('unsupported'); } });
  assert.deepEqual(reactAncestors(unreadable), []);
});

test('element-prop traversal bounds cycles, width, depth and unavailable getters', () => {
  const cycle = element({}); cycle.props.children = cycle;
  assert.equal(reactElementProps(cycle), null);
  assert.equal(reactElementProps(Array.from({ length: 20 }, () => element({})), { maxNodes: 10 }), null);
  const nested = element({ children: element({ children: element({ id: 'deep' }) }) });
  assert.equal(reactElementProps(nested, { maxDepth: 1 }), null);
  assert.deepEqual(reactElementProps(element({ children: element({ id: 'child' }), selectedValue: element({ id: 'selected' }) })).map((p) => p.id).filter(Boolean), ['child', 'selected']);
  assert.deepEqual(reactElementProps(element({ selectedValue: element({ id: 'selected' }) }), { includeSelected: false }).map((p) => p.id).filter(Boolean), []);
  const unreadable = {}; Object.defineProperty(unreadable, 'props', { get() { throw new Error('unsupported'); } });
  assert.equal(reactElementProps(unreadable), null);
});

test('unknown feature shapes remain unavailable even when React discovery succeeds', () => {
  const node = { checkVisibility: () => true }; mountReact(node, [{ id: 'unrelated' }]);
  assert.equal(pickerSnapshot(node), null);
  assert.deepEqual(onboardingProbe(node, 'intro', '26.1209.41427'), null);
  assert.equal(shownIn('claude', node), null);
  const bad = picker(() => assert.fail('malformed props must not select')); bad.children.push(bad.children);
  mountReact(node, [bad, { conversationId: null, hostId: 'local' }]);
  assert.equal(pickerSnapshot(node), null);
});

test('serialized common discovery executes without Node', () => {
  const node = {}; mountReact(node, [{ id: 'current' }], { alternateProps: [{ id: 'old' }] });
  const script = webviewReactScript('return reactAncestors(node);');
  assert.equal(new Function('node', `return ${script}`)(node)[0].id, 'current');
  assert.deepEqual(new Function('node', `return ${script}`)({}), []);
});
