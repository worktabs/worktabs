const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRulesStore } = require('../src/network/rules-store');

const STRICT = JSON.stringify({ version: 1, mode: 'strict' });
const OFFLINE = JSON.stringify({ version: 1, mode: 'offline' });

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'outbound-rules.json');
  const trustedFile = path.join(dir, 'outbound-trusted.json');
  const asked = [];
  let answer = 1;
  const states = [];
  const make = () => createRulesStore({
    file, trustedFile,
    ask: async (options) => { asked.push(options); return { response: answer }; },
    changed: state => states.push(state.status),
  });
  return { dir, file, trustedFile, asked, states, make, answer: (value) => { answer = value; } };
}

test('without a rules file the policy is Monitor, and nothing is asked', async (t) => {
  const { make, asked, states } = setup(t);
  const store = make();
  const state = store.load();
  assert.equal(state.status, 'default');
  assert.equal(state.policy.mode, 'monitor');
  // The core reads the rules itself, from the text of what is applied.
  assert.equal(state.text, '{"version":1}');
  assert.equal(store.current(), state);
  await store.review();
  assert.equal(asked.length, 0);
  assert.equal(store.confirm(), false);
  // Confirming reads the file again first, and there is nothing to confirm.
  assert.deepEqual(states, ['default', 'default']);
});

test('a file Worktabs never trusted applies only after the user confirms it', async (t) => {
  const { make, file, trustedFile, asked, answer } = setup(t);
  fs.writeFileSync(file, STRICT);
  const store = make();
  const state = store.load();
  // Nothing was applied before, so nothing but the tabs' local services goes out meanwhile.
  assert.equal(state.status, 'changed');
  assert.equal(state.policy, null);
  assert.equal(state.text, null);
  await store.review();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].message, 'Apply the changed outbound rules?');
  // Neither Enter nor closing the dialog applies it.
  assert.deepEqual([asked[0].buttons[asked[0].defaultId], asked[0].buttons[asked[0].cancelId]], ['Not now', 'Not now']);
  assert.match(asked[0].detail, /blocks connections other than the tabs’ own local services/);
  assert.equal(store.current().policy, null);
  // A declined version is not asked about again.
  await store.review();
  assert.equal(asked.length, 1);
  answer(0);
  fs.writeFileSync(file, `${STRICT}\n`);
  store.load();
  await store.review();
  assert.equal(asked.length, 2);
  assert.equal(store.current().status, 'trusted');
  assert.equal(store.current().policy.mode, 'strict');
  assert.equal(store.current().text, `${STRICT}\n`);
  assert.equal(JSON.parse(fs.readFileSync(trustedFile, 'utf8')).text, `${STRICT}\n`);
});

test('a change outside Worktabs keeps the last applied policy, also after a restart', async (t) => {
  const { make, file, asked, answer } = setup(t);
  fs.writeFileSync(file, STRICT);
  const first = make();
  first.load();
  assert.equal(first.confirm(), true);
  assert.equal(first.current().policy.mode, 'strict');
  fs.writeFileSync(file, OFFLINE);
  assert.equal(first.load().policy.mode, 'strict');
  assert.equal(first.current().text, STRICT);
  const restarted = make();
  const state = restarted.load();
  assert.equal(state.status, 'changed');
  assert.equal(state.policy.mode, 'strict');
  assert.equal(state.text, STRICT);
  answer(1);
  await restarted.review();
  assert.match(asked[0].detail, /keeps the outbound rules it applied last/);
  assert.equal(restarted.current().policy.mode, 'strict');
});

test('an invalid file applies in no part, and its problems are shown', async (t) => {
  const { make, file, asked } = setup(t);
  fs.writeFileSync(file, STRICT);
  const store = make();
  store.load();
  store.confirm();
  fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'offline', rules: [1, 2, 3, 4, 5, 6] }));
  const state = store.load();
  assert.equal(state.status, 'invalid');
  assert.equal(state.policy.mode, 'strict');
  assert.ok(state.pending.errors.length > 5);
  await store.review();
  assert.equal(asked[0].message, 'The outbound rules file has problems');
  assert.match(asked[0].detail, /And \d+ more\./);
  assert.match(asked[0].detail, /Worktabs did not apply any of it\./);
  assert.equal(store.confirm(), false);
});

test('removing a trusted file returns to the defaults only once the user confirms', async (t) => {
  const { make, file, trustedFile, asked, answer } = setup(t);
  fs.writeFileSync(file, STRICT);
  const store = make();
  store.load();
  store.confirm();
  fs.rmSync(file);
  const state = store.load();
  assert.equal(state.status, 'changed');
  assert.equal(state.policy.mode, 'strict');
  answer(0);
  await store.review();
  assert.equal(asked[0].message, 'Use the default outbound rules?');
  assert.equal(store.current().status, 'default');
  assert.equal(store.current().policy.mode, 'monitor');
  assert.equal(fs.existsSync(trustedFile), false);
});

test('a declined removal is asked about again after the file came back and went again', async (t) => {
  const { make, file, asked } = setup(t);
  fs.writeFileSync(file, STRICT);
  const store = make();
  store.load();
  store.confirm();
  fs.rmSync(file);
  store.load();
  await store.review();
  fs.writeFileSync(file, STRICT);
  assert.equal(store.load().status, 'trusted');
  fs.rmSync(file);
  store.load();
  await store.review();
  assert.deepEqual(asked.map(options => options.message), ['Use the default outbound rules?', 'Use the default outbound rules?']);
  // Declined twice, it is not asked again until the file changes.
  store.load();
  await store.review();
  assert.equal(asked.length, 2);
});

test('a file that changes again while the dialog is open is not applied', async (t) => {
  const { file, trustedFile, asked } = setup(t);
  fs.writeFileSync(file, STRICT);
  const store = createRulesStore({
    file, trustedFile,
    ask: async (options) => {
      asked.push(options);
      if (asked.length === 1) fs.writeFileSync(file, OFFLINE);
      return { response: asked.length === 1 ? 0 : 1 };
    },
  });
  store.load();
  await store.review();
  // The second version is asked about in its turn, and was declined.
  assert.equal(asked.length, 2);
  assert.equal(store.current().status, 'changed');
  assert.equal(store.current().policy, null);
});

test('a file fixed while its problems are shown is asked about once the warning closes', async (t) => {
  const { file, trustedFile } = setup(t);
  fs.writeFileSync(file, '{ "version": 1, "mode": ');
  const asked = [];
  const store = createRulesStore({
    file, trustedFile,
    ask: async (options) => {
      asked.push(options.message);
      if (asked.length === 1) {
        // The watcher sees the fix while the warning is open: its review finds a dialog open.
        fs.writeFileSync(file, STRICT);
        store.load();
        await store.review();
      }
      return { response: 0 };
    },
  });
  store.load();
  assert.equal(store.current().status, 'invalid');
  await store.review();
  assert.deepEqual(asked, ['The outbound rules file has problems', 'Apply the changed outbound rules?']);
  assert.equal(store.current().status, 'trusted');
  assert.equal(store.current().policy.mode, 'strict');
});

test('a damaged trusted copy trusts nothing, and an unreadable file applies in no part', async (t) => {
  const { make, file, trustedFile, dir } = setup(t);
  fs.writeFileSync(file, STRICT);
  fs.writeFileSync(trustedFile, JSON.stringify({ version: 1, digest: 'not the digest', text: STRICT }));
  assert.equal(make().load().policy, null);
  fs.writeFileSync(trustedFile, '{');
  assert.equal(make().load().status, 'changed');
  const logs = [];
  const folder = path.join(dir, 'a-folder');
  fs.mkdirSync(folder);
  const store = createRulesStore({ file: folder, trustedFile, ask: async () => ({ response: 1 }), log: line => logs.push(line) });
  assert.equal(store.load().status, 'invalid');
  assert.equal(logs.length, 1);
});

test('a change to the file is picked up while the app runs', async (t) => {
  const { make, file, asked } = setup(t);
  const store = make();
  store.load();
  store.watch(20);
  store.watch(20);
  t.after(() => store.close());
  // The watcher takes its first look in the background: on a busy machine the file may already be
  // there by then, and that is no change. Written again until it is seen; the same text is asked
  // about once.
  for (let i = 0; i < 500 && !asked.length; i++) {
    if (i % 10 === 0) fs.writeFileSync(file, STRICT);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(asked.length, 1);
  assert.equal(store.current().status, 'changed');
  store.close();
  store.close();
});

test('a rule saved from the Security view applies as Worktabs’ own change, never along with an outside one', async (t) => {
  const { make, file, asked } = setup(t);
  const store = make();
  store.load();
  assert.equal(store.text(), null);
  assert.equal(store.write(STRICT), true);
  assert.equal(store.current().status, 'trusted');
  assert.equal(store.current().policy.mode, 'strict');
  assert.equal(store.text(), STRICT);
  assert.equal(fs.readFileSync(file, 'utf8'), STRICT);
  // Read again at the next start, it is still trusted: nothing is asked.
  assert.equal(make().load().status, 'trusted');
  assert.deepEqual(asked, []);
  // An outside change waits; the view cannot add a rule over it, and the applied text stays.
  fs.writeFileSync(file, OFFLINE);
  store.load();
  assert.match(store.write(JSON.stringify({ version: 1, mode: 'monitor' })).error, /changed outside Worktabs/);
  assert.equal(store.text(), STRICT);
  assert.equal(fs.readFileSync(file, 'utf8'), OFFLINE);
  assert.equal(store.current().policy.mode, 'strict');
  // A text the parser refuses is not written.
  const other = setup(t);
  const fresh = other.make();
  fresh.load();
  assert.ok(fresh.write('{"version":1,"mode":"loud"}').error);
  assert.equal(fs.existsSync(other.file), false);
});

// Fails one call of `fs` for one file. ENOSPC, because replaceFileSync waits and tries again
// after EPERM, EACCES or EBUSY on Windows.
function refuse(t, name, file) {
  const real = fs[name];
  return t.mock.method(fs, name, (...args) => {
    if (args.includes(file)) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
    return real(...args);
  });
}

// Answers each dialog in turn. One dialog too many throws, so a store that never stops asking fails
// the test rather than hang it.
function answering(answers) {
  const asked = [];
  return { asked, ask: async (options) => { asked.push(options); return { response: answers[asked.length - 1]() }; } };
}

// A store that applied STRICT.
function confirmedStrict(t, answers) {
  const { file, trustedFile, make, asked: askedAtNextStart } = setup(t);
  fs.writeFileSync(file, STRICT);
  const { ask, asked } = answering(answers);
  const logs = [];
  const store = createRulesStore({ file, trustedFile, ask, log: line => logs.push(line) });
  store.load();
  store.confirm();
  const strictStillApplies = () => {
    assert.equal(store.current().status, 'changed');
    assert.equal(store.current().policy.mode, 'strict');
    assert.equal(store.current().text, STRICT);
    assert.equal(JSON.parse(fs.readFileSync(trustedFile, 'utf8')).text, STRICT);
  };
  return { file, trustedFile, store, asked, logs, strictStillApplies, nextStart: make, askedAtNextStart };
}

test('a confirmed change that cannot be saved is reported each time, and applies once it is saved', async (t) => {
  const answers = [];
  const { file, trustedFile, store, asked, logs, strictStillApplies, nextStart } = confirmedStrict(t, answers);
  fs.writeFileSync(file, OFFLINE);
  store.load();
  const refused = refuse(t, 'renameSync', trustedFile);
  const tryAgain = () => { strictStillApplies(); return 0; };
  answers.push(() => 0, tryAgain, tryAgain, () => { refused.mock.restore(); return tryAgain(); });
  await store.review();
  assert.equal(asked.length, 4);
  assert.deepEqual(logs, Array(3).fill('outbound rules: ENOSPC: no space left'));
  for (const failure of asked.slice(1)) {
    assert.equal(failure.message, 'The changed outbound rules were not applied');
    assert.match(failure.detail, /could not save its copy/);
    assert.match(failure.detail, /keeps the outbound rules it applied last/);
    assert.match(failure.detail, /ENOSPC: no space left/);
    assert.deepEqual(failure.buttons, ['Try again', 'Not now']);
    assert.equal(failure.cancelId, 1);
  }
  assert.equal(store.current().status, 'trusted');
  assert.equal(store.current().policy.mode, 'offline');
  assert.equal(store.current().text, OFFLINE);
  assert.equal(nextStart().load().status, 'trusted');
});

test('a change left after its save failed is asked about when the file changes and at the next start', async (t) => {
  const { file, trustedFile, store, asked, strictStillApplies, nextStart, askedAtNextStart } = confirmedStrict(t, [() => 0, () => 1, () => 0]);
  fs.writeFileSync(file, OFFLINE);
  store.load();
  const refused = refuse(t, 'renameSync', trustedFile);
  await store.review();
  refused.mock.restore();
  store.load();
  await store.review();
  assert.equal(asked.length, 2);
  strictStillApplies();

  const restarted = nextStart();
  assert.equal(restarted.load().policy.mode, 'strict');
  await restarted.review();
  assert.deepEqual(askedAtNextStart.map(options => options.message), ['Apply the changed outbound rules?']);

  fs.writeFileSync(file, `${OFFLINE}\n`);
  store.load();
  await store.review();
  assert.equal(asked.length, 3);
  assert.equal(asked[2].message, 'Apply the changed outbound rules?');
  assert.equal(store.current().status, 'trusted');
  assert.equal(store.current().policy.mode, 'offline');
});

test('a version whose copy can be neither saved nor read does not apply later on its own', async (t) => {
  const { file, trustedFile, store, asked } = confirmedStrict(t, [() => 0, () => 1]);
  fs.writeFileSync(file, OFFLINE);
  store.load();
  // As while another program holds the copy without sharing it.
  refuse(t, 'renameSync', trustedFile);
  unreadable(t, trustedFile, () => true);
  await store.review();
  assert.equal(asked.length, 2);
  assert.equal(store.load().status, 'changed');
  assert.equal(store.current().policy.mode, 'strict');
});

test('the first rules stay blocked while they cannot be saved', async (t) => {
  const { file, trustedFile } = setup(t);
  fs.writeFileSync(file, STRICT);
  const { ask, asked } = answering([() => 0, () => 1]);
  const store = createRulesStore({ file, trustedFile, ask });
  store.load();
  refuse(t, 'renameSync', trustedFile);
  await store.review();
  assert.equal(asked.length, 2);
  assert.match(asked[1].detail, /blocks connections other than the tabs’ own local services/);
  assert.equal(store.current().status, 'changed');
  assert.equal(store.current().policy, null);
  assert.equal(store.current().text, null);
  assert.equal(fs.existsSync(trustedFile), false);
});

test('a confirmed removal that fails is reported, and the rules applied last stay', async (t) => {
  const answers = [];
  const { file, trustedFile, store, asked, strictStillApplies, nextStart, askedAtNextStart } = confirmedStrict(t, answers);
  fs.rmSync(file);
  store.load();
  const refused = refuse(t, 'rmSync', trustedFile);
  const tryAgain = () => { strictStillApplies(); return 0; };
  answers.push(() => 0, tryAgain, () => 1);
  await store.review();
  assert.equal(asked.length, 3);
  assert.equal(asked[2].message, 'The default outbound rules were not applied');
  assert.match(asked[2].detail, /could not remove its copy/);
  assert.match(asked[2].detail, /keeps the outbound rules it applied last/);
  assert.match(asked[2].detail, /ENOSPC: no space left/);
  assert.deepEqual(asked[2].buttons, ['Try again', 'Not now']);
  store.load();
  await store.review();
  assert.equal(asked.length, 3);
  strictStillApplies();

  const restarted = nextStart();
  assert.equal(restarted.load().policy.mode, 'strict');
  await restarted.review();
  assert.deepEqual(askedAtNextStart.map(options => options.message), ['Use the default outbound rules?']);

  // Removed once more after it came back, it is a new change.
  fs.writeFileSync(file, STRICT);
  store.load();
  fs.rmSync(file);
  store.load();
  answers.push(() => 0, () => { refused.mock.restore(); return tryAgain(); });
  await store.review();
  assert.equal(asked.length, 5);
  assert.equal(store.current().status, 'default');
  assert.equal(store.current().policy.mode, 'monitor');
  assert.equal(fs.existsSync(trustedFile), false);
});

// The watcher may or may not see the change while the dialog is open.
for (const [name, response, watched] of [['trying again', 0, false], ['trying again once the watcher saw it', 0, true], ['leaving it', 1, true]]) {
  test(`a file that changes after its save failed is not applied by ${name}, but asked about in its turn`, async (t) => {
    const answers = [];
    const { file, trustedFile, store, asked, strictStillApplies } = confirmedStrict(t, answers);
    fs.writeFileSync(file, OFFLINE);
    store.load();
    const refused = refuse(t, 'renameSync', trustedFile);
    answers.push(() => 0, () => {
      refused.mock.restore();
      fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'standard' }));
      if (watched) {
        store.load();
        void store.review();
      }
      return response;
    }, () => { strictStillApplies(); return 1; });
    await store.review();
    assert.deepEqual(asked.map(options => options.message), [
      'Apply the changed outbound rules?', 'The changed outbound rules were not applied', 'Apply the changed outbound rules?',
    ]);
    strictStillApplies();
  });
}

test('a removed file does not return to the defaults while the trusted copy cannot be read', async (t) => {
  const answers = [];
  const { file, trustedFile, store, asked, nextStart, askedAtNextStart } = confirmedStrict(t, answers);
  fs.rmSync(file);
  // A folder can be neither read nor removed as a file, on any system.
  fs.rmSync(trustedFile);
  fs.mkdirSync(trustedFile);
  const strictStillApplies = () => {
    assert.equal(store.current().status, 'changed');
    assert.equal(store.current().policy.mode, 'strict');
    assert.equal(store.current().text, STRICT);
  };
  store.load();
  strictStillApplies();

  const restarted = nextStart();
  assert.equal(restarted.load().status, 'changed');
  assert.equal(restarted.current().policy, null);
  assert.equal(restarted.current().text, null);
  await restarted.review();
  assert.equal(askedAtNextStart[0].message, 'Use the default outbound rules?');
  assert.match(askedAtNextStart[0].detail, /blocks connections other than the tabs’ own local services/);

  answers.push(() => 0, () => { strictStillApplies(); fs.rmdirSync(trustedFile); return 0; });
  await store.review();
  assert.deepEqual(asked.map(options => options.message), ['Use the default outbound rules?', 'The default outbound rules were not applied']);
  assert.equal(store.current().status, 'default');
  assert.equal(store.current().policy.mode, 'monitor');
});

// Fails reads of one file while `refused()` says so.
function unreadable(t, file, refused) {
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (args[0] === file && refused()) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    return real(...args);
  });
}

test('a saved version applies, and nothing waits, even if its copy cannot be read back', async (t) => {
  const { file, trustedFile, store, asked, nextStart } = confirmedStrict(t, [() => 0, () => 0]);
  let held = false;
  unreadable(t, trustedFile, () => held);
  // Another program opens the copy as soon as it is there.
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { rename(from, to); if (to === trustedFile) held = true; });
  const applies = (status, text) => {
    assert.equal(held, true);
    const state = store.current();
    assert.deepEqual([state.status, state.text, state.pending], [status, text, null]);
    assert.equal(state.policy.mode, JSON.parse(text).mode ?? 'monitor');
    held = false;
  };
  fs.writeFileSync(file, OFFLINE);
  store.load();
  await store.review();
  applies('trusted', OFFLINE);
  assert.equal(nextStart().load().status, 'trusted');

  // The same for a rule Worktabs saves itself, also while the copy is held before.
  held = true;
  assert.equal(store.write(STRICT), true);
  applies('trusted', STRICT);

  // And for a removal. On Windows, a file that another program has open can be gone but still refuse reads.
  fs.rmSync(file);
  store.load();
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (...args) => { remove(...args); if (args[0] === trustedFile) held = true; });
  await store.review();
  applies('default', '{"version":1}');
  assert.equal(store.write(STRICT), true);
  assert.equal(asked.length, 2);
});

test('a rule whose file cannot be saved leaves the applied rules, and their copy, as they are', (t) => {
  const { file, trustedFile, store } = confirmedStrict(t, []);
  const refused = refuse(t, 'renameSync', file);
  assert.match(store.write(OFFLINE).error, /ENOSPC/);
  refused.mock.restore();
  assert.equal(JSON.parse(fs.readFileSync(trustedFile, 'utf8')).text, STRICT);
  assert.equal(store.load().status, 'trusted');
  assert.equal(store.current().text, STRICT);
});

test('only the version that was checked is saved, though the file is replaced meanwhile', async (t) => {
  const { file, trustedFile, store, asked } = confirmedStrict(t, [() => 0, () => 1]);
  fs.writeFileSync(file, OFFLINE);
  store.load();
  // Replaced right after the check that follows the user's answer has read it.
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    const text = real(...args);
    if (args[0] === file && asked.length === 1 && text === OFFLINE) fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'monitor' }));
    return text;
  });
  await store.review();
  assert.equal(JSON.parse(real(trustedFile, 'utf8')).text, OFFLINE);
  assert.equal(store.current().policy.mode, 'offline');
  assert.equal(store.current().text, OFFLINE);
  assert.equal(store.current().status, 'changed');
  assert.deepEqual(asked.map(options => options.message), ['Apply the changed outbound rules?', 'Apply the changed outbound rules?']);
});

test('the text to add a rule to is the applied one, also while the copy cannot be read', (t) => {
  const { file, trustedFile, store, nextStart } = confirmedStrict(t, []);
  const restarted = nextStart();
  restarted.load();
  let held = true;
  unreadable(t, trustedFile, () => held);
  assert.equal(store.text(), STRICT);
  assert.equal(restarted.text(), STRICT);
  // Both files restored from a backup, and not looked at yet: a rule is added to those.
  held = false;
  const other = setup(t);
  assert.equal(other.make().write(OFFLINE), true);
  fs.copyFileSync(other.file, file);
  fs.copyFileSync(other.trustedFile, trustedFile);
  assert.equal(store.text(), OFFLINE);
});
