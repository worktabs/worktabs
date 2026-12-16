const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('node:vm');
const { slide, banner } = require('./fixtures/codex-guidance');
const { mountReact } = require('./fixtures/react-tree');
const { mainWorktree, repoRoot } = require('../src/repos/worktrees');
const { ONBOARDING_SETTINGS, isOtherWorktree, onboardingSettings, createCodexGuidance, codexOnboardingScript } = require('../src/agents/agent-onboarding');
const { git, makeRepo, tempDir } = require('./support');

test('only linked worktrees and their subfolders skip Claude onboarding, even before primary opens', async (t) => {
  const dir = tempDir(t), primary = makeRepo(dir), linked = path.join(dir, 'linked');
  git(primary, 'worktree', 'add', '-b', 'feature', linked);
  for (const [folder, expected] of [[linked, true], [primary, false], [dir, false]]) {
    const subfolder = path.join(folder, 'subfolder');
    fs.mkdirSync(subfolder);
    for (const location of [folder, subfolder]) {
      assert.equal(isOtherWorktree(await repoRoot(location), await mainWorktree(location)), expected);
    }
  }
  assert.deepEqual(onboardingSettings(false), {});
  assert.deepEqual(onboardingSettings(true), { 'claudeCode.hideOnboarding': true });
  assert.deepEqual(ONBOARDING_SETTINGS, ['claudeCode.hideOnboarding']);
});

function environment(version = '26.1209.41427') {
  const timers = new Set();
  let listener, mutation;
  const document = {
    scripts: [{ src: 'https://example.test/extensions/openai.chatgpt-' + version + '/webview/assets/main.js' }],
    elements: [],
    querySelectorAll: () => document.elements,
    querySelector: () => document.elements[0],
    addEventListener: (name, fn) => { listener = fn; },
    removeEventListener: (name, fn) => { if (listener === fn) listener = null; },
  };
  const env = {
    document,
    MutationObserver: class { constructor(callback) { mutation = callback; } observe() {} disconnect() { mutation = null; } },
    setTimeout: (callback) => { timers.add(callback); return callback; },
    clearTimeout: (callback) => timers.delete(callback),
  };
  const context = vm.createContext({ window: env });
  return {
    run: (kind, seen) => vm.runInContext(codexOnboardingScript(kind, seen), context),
    click: (isTrusted = true) => listener?.({ isTrusted, target: { closest: () => document.elements[0] } }),
    show(props, label = '閉じる') {
      const button = { getAttribute: (name) => name === 'aria-label' ? label : null };
      mountReact(button, props);
      document.elements = [button];
      mutation?.();
    },
    tick() { for (const fn of [...timers]) { timers.delete(fn); fn(); } },
    dispose: (kind) => env['worktabsCodexGuidance_' + kind]?.(),
    watching: () => Boolean(mutation || listener),
  };
}

test('only a trusted last information step is remembered, independently of banner dismissal', async (t) => {
  const file = path.join(tempDir(t), 'guidance.json');
  let shared = createCodexGuidance(file);
  const deny = () => assert.fail('the first visit belongs to the user');
  for (const kind of ['intro', 'banner']) {
    const first = environment();
    const result = first.run(kind, shared.seen(kind));
    first.show(slide('intro', deny));
    first.click();
    assert.ok(first.watching());
    first.show(kind === 'intro' ? slide('todo', deny) : banner(deny));
    first.click(false);
    assert.ok(first.watching());
    first.click();
    assert.equal(await result, true);
    assert.equal(first.watching(), false);
    shared.remember(kind);
    shared = createCodexGuidance(file);
    assert.equal(shared.seen('intro'), true);
    assert.equal(shared.seen('banner'), kind === 'banner');
  }
  shared.remember('other');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { intro: true, banner: true });
  assert.equal(createCodexGuidance(path.join(tempDir(t), 'different-profile')).seen('intro'), false);
});

test('a fresh frame advances only informational steps in both known walkthrough layouts', async () => {
  for (const version of ['26.1007.21434', '26.1021.22027-win32-x64', '26.1209.41427']) {
    const fixture = environment(version);
    const events = [];
    const pending = fixture.run('intro', true);
    fixture.tick();
    const steps = version === '26.1209.41427' ? ['intro', 'todo'] : ['intro', 'cloud', 'todo'];
    for (const step of steps) {
      fixture.show(slide(step, () => events.push(step), { hasCloudAccess: true, onAccept: () => events.push('consent') }));
      fixture.tick();
      fixture.tick();
    }
    assert.equal(await pending, false);
    assert.deepEqual(events, steps);
    assert.equal(fixture.watching(), false);
  }
});

test('dismiss only the known upsell, never invoke download or another announcement', async () => {
  let dismissals = 0;
  const fixture = environment();
  const result = fixture.run('banner', true);
  const dismiss = () => { dismissals++; };
  fixture.show(banner(dismiss, true), 'Download');
  fixture.tick();
  const unrelated = banner(dismiss);
  unrelated[1].title.props.id = 'unrelated';
  fixture.show(unrelated);
  fixture.tick();
  assert.equal(dismissals, 0);
  fixture.show(banner(dismiss));
  fixture.tick();
  assert.equal(await result, false);
  assert.equal(dismissals, 1);
  const user = environment();
  const seen = user.run('banner', false);
  user.show(banner(dismiss, true), 'Download');
  user.click();
  assert.equal(await seen, true);
  assert.equal(dismissals, 1);
});

test('unsupported versions, changed controls and consent steps keep the original UI', async () => {
  let calls = 0;
  const action = () => { calls++; };
  const stale = slide('intro', action);
  stale[1].children[1] = slide('todo', action)[1].children[1];
  const final = slide('intro', action);
  final[1].children[0] = null;
  const back = slide('todo', action);
  back[0] = { onClick: action };
  for (const props of [stale, final, back, slide('login', action), slide('intro', action, { initialStep: 2 }),
    slide('intro', action, { isUsingCopilotAuth: true }), slide('intro', action, { isChatGptAuth: false })]) {
    const fixture = environment();
    fixture.show(props);
    const pending = fixture.run('intro', true);
    fixture.tick();
    fixture.dispose('intro');
    assert.equal(await pending, false);
  }
  for (const kind of ['intro', 'banner']) {
    const fixture = environment('26.9999.99999');
    fixture.show(kind === 'intro' ? slide('todo', action) : banner(action));
    const passive = fixture.run(kind, false);
    fixture.click();
    const pending = fixture.run(kind, true);
    assert.equal(await passive, false);
    fixture.tick();
    fixture.dispose(kind);
    assert.equal(await pending, false);
  }
  assert.equal(calls, 0);
});

test('reinjection and disposal ignore a late failure and never retry a failed callback', async () => {
  const fixture = environment();
  let reject;
  let calls = 0;
  fixture.show(slide('intro', () => { calls++; return new Promise((_, fail) => { reject = fail; }); }));
  const previous = fixture.run('intro', true);
  fixture.tick();
  fixture.tick();
  const next = fixture.run('intro', false);
  reject(new Error('unmounted'));
  assert.equal(await previous, false);
  assert.equal(calls, 1);
  fixture.show(slide('todo', () => {}));
  fixture.click();
  assert.equal(await next, true);
  fixture.show(slide('intro', () => { throw new Error('unsupported'); }));
  const pending = fixture.run('intro', true);
  fixture.tick();
  assert.equal(await pending, false);
  assert.equal(fixture.watching(), false);
});

test('remembered guidance stops looking after a bounded number of late renders', async () => {
  const fixture = environment();
  const pending = fixture.run('banner', true);
  for (let i = 0; i < 125; i++) {
    fixture.show([]);
    fixture.tick();
  }
  assert.equal(fixture.watching(), false);
  assert.equal(await pending, false);
  fixture.show(banner(() => assert.fail('observer should be disconnected')));
  fixture.tick();
});

test('invalid guidance data and an unwritable profile leave the first choice local', (t) => {
  const folder = tempDir(t);
  const file = path.join(folder, 'guidance.json');
  for (const content of ['{', '{"intro":"true","banner":1}']) {
    fs.writeFileSync(file, content);
    const shared = createCodexGuidance(file);
    assert.equal(shared.seen('intro'), false);
    assert.equal(shared.seen('banner'), false);
  }
  const unsaved = createCodexGuidance(folder);
  unsaved.remember('intro');
  assert.equal(unsaved.seen('intro'), true);
  assert.equal(createCodexGuidance(folder).seen('intro'), false);
});
