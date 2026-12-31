const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { mountReact } = require('./fixtures/react-tree');
const { shownConversationScript } = require('../src/conversations/seen-conversations');
const { reactAncestors } = require('../src/conversations/webview-react');
const { visibleCodexThread, codexNavigationScript, confirmCodexThread } = require('../src/conversations/conversation-navigation');

// A page's globals for the scripts that wait in it, with a MutationObserver that `change()` calls
// back.
function pageContext(document) {
  let observer = null;
  const page = { document, setTimeout, clearTimeout, setInterval, clearInterval,
    MutationObserver: class { constructor(callback) { observer = callback; } observe() {} disconnect() {} },
    change: () => observer?.([]) };
  page.window = page;
  return page;
}

test('navigation identifies the mounted local thread even while permission controls are disabled', async () => {
  const node = { disabled: true, checkVisibility: () => true };
  const props = { hostId: 'local', conversationId: 'thread' };
  const root = { memoizedProps: props, child: { stateNode: node } };
  root.stateNode = { current: root };
  node.__reactFiber$test = { return: root };
  const document = { querySelectorAll: () => [node] };
  assert.equal(visibleCodexThread(document, () => [props]), 'thread');
  assert.equal(await vm.runInNewContext(codexNavigationScript('thread'), pageContext(document)), 'thread');
  for (const invalid of [{ hostId: 'remote', conversationId: 'thread' }, { hostId: 'local', conversationId: null }, {}]) {
    assert.equal(visibleCodexThread(document, () => [invalid]), null);
  }
  node.checkVisibility = () => false;
  assert.equal(visibleCodexThread(document, () => [props]), null);
});

test('a pending Codex question hides or replaces the picker but leaves the thread in view', async () => {
  const context = (id) => ({ hostId: 'local', conversationId: id });
  const transcript = mountReact({ checkVisibility: () => true }, [context('current')], { alternateProps: [context('old')] });
  const hidden = mountReact({ checkVisibility: () => false }, [context('old')]);
  for (const pickers of [[hidden.element], []]) {
    const document = { querySelectorAll: (selector) => ({
      '[data-composer-navigation-target="permissions"]': pickers,
      '[data-thread-find-target="conversation"]': [hidden.element, transcript.element],
    })[selector] || [] };
    assert.equal(await vm.runInNewContext(codexNavigationScript('current', 20), pageContext(document)), 'current');
    const shown = new Function('document', `return ${shownConversationScript('codex')}`)(document);
    assert.deepEqual(shown, { agent: 'codex', id: 'current' });
  }
});

test('the transcript cannot override an ambiguous picker or identify a hidden, remote or ambiguous thread', () => {
  const node = (hostId, visible = true) => mountReact({ checkVisibility: () => visible },
    [{ hostId, conversationId: 'thread', triggerButton: {} }]).element;
  const local = node('local');
  for (const [pickers, transcripts] of [
    [[], [node('local', false)]], [[], [node('remote')]], [[], [local, node('local')]],
    [[local, node('local')], [local]], [[node('remote')], [local]],
  ]) {
    const document = { querySelectorAll: (selector) => selector.includes('permissions') ? pickers : transcripts };
    assert.equal(visibleCodexThread(document, reactAncestors), null);
    assert.equal(new Function('document', `return ${shownConversationScript('codex')}`)(document), null);
  }
});

test('the check waits in the page for the requested thread, and gives the one shown after its wait', async () => {
  const props = { hostId: 'local', conversationId: 'previous' };
  const node = { checkVisibility: () => true };
  const root = { memoizedProps: props, child: { stateNode: node } };
  root.stateNode = { current: root };
  node.__reactFiber$test = { return: root };
  const document = { querySelectorAll: () => [node] };
  const page = pageContext(document);
  const shown = vm.runInNewContext(codexNavigationScript('thread', 5000), page);
  props.conversationId = 'thread';
  page.change();
  assert.equal(await shown, 'thread');
  props.conversationId = 'previous';
  assert.equal(await vm.runInNewContext(codexNavigationScript('thread', 30), pageContext(document)), 'previous');
});

test('navigation waits for the exact thread instead of accepting another thread or a page without one', async () => {
  const reads = [[], ['previous'], ['previous', null], [null], ['thread']];
  assert.equal(await confirmCodexThread({ threadId: 'thread', current: () => true,
    read: async () => reads.shift(), pause: async () => {} }), true);
  assert.equal(reads.length, 0);
});

// Codex Diff, Codex Plan and Codex Settings are pages of the same extension on editor tabs, and
// never show a thread.
test('the thread in view is confirmed at once beside another page of the Codex extension', async () => {
  let reads = 0;
  const neverAnswers = new Promise(() => {});
  for (const pages of [['thread', null], [null, 'thread'], ['thread', 'thread'], [neverAnswers, Promise.resolve('thread')]]) {
    assert.equal(await confirmCodexThread({ threadId: 'thread', current: () => true, timeout: 200,
      read: async () => { reads++; return pages; },
      pause: () => new Promise((resolve) => setTimeout(resolve, 10)) }), true);
  }
  assert.equal(reads, 4);
});

test('a blank, rejected, or stuck renderer reaches the deadline without marking navigation successful', async () => {
  for (const read of [async () => [null], async () => { throw Error('Gone'); }, () => new Promise(() => {})]) {
    assert.equal(await confirmCodexThread({ threadId: 'thread', current: () => true, read,
      pause: () => new Promise((resolve) => setTimeout(resolve, 1)), timeout: 5, readTimeout: 2 }), false);
  }
});

test('a read never answered is made again', async () => {
  let reads = 0;
  assert.equal(await confirmCodexThread({ threadId: 'thread', current: () => true, readTimeout: 5,
    read: () => (++reads === 1 ? new Promise(() => {}) : Promise.resolve(['thread'])), pause: async () => {} }), true);
  assert.equal(reads, 2);
});

test('a fresh official webview can finish loading before navigation falls back', async () => {
  let elapsed = 0, timer;
  const confirmed = await confirmCodexThread({ threadId: 'thread', current: () => true,
    read: async () => elapsed >= 7000 ? ['thread'] : [null],
    pause: async () => {
      elapsed += 1000;
      if (timer && elapsed >= timer.delay) timer.callback(timer.value);
    },
    setTimer: (callback, delay, value) => (timer = { callback, delay, value }),
    clearTimer: () => { timer = null; },
  });
  assert.equal(confirmed, true);
  assert.equal(timer, null);
});

test('switching tabs or replacing a reveal ignores late answers and stops polling', async () => {
  let current = true, finish, reads = 0;
  const result = confirmCodexThread({ threadId: 'thread', current: () => current,
    read: () => { reads++; return new Promise((resolve) => { finish = resolve; }); }, pause: async () => {} });
  current = false;
  finish(['thread']);
  assert.equal(await result, false);
  assert.equal(reads, 1);
});
