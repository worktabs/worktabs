'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createPrompts } = require('../src/network/prompts');
const { parsePolicy } = require('../src/network/policy');
const { createSecurityActions } = require('../src/network/security-actions');

const REPO = 'C:/repos/api';
const FIX = 'C:/repos/api-fix';
const STRICT = JSON.stringify({ version: 1, mode: 'strict', rules: [{ id: 'npm', action: 'allow', host: 'registry.npmjs.org' }] });

/** @param {{ text?: string | null, pending?: any, enforced?: boolean }} [options] */
function setup({ text = STRICT, pending = null, enforced = true } = {}) {
  const store = { text, /** @type {string[]} */ written: [], pending, /** @type {any} */ refuse: null };
  const rules = {
    current: () => /** @type {any} */ ({ status: store.text === null ? 'default' : 'trusted', policy: parsePolicy(store.text || '{"version":1}').policy, text: store.text, pending: store.pending }),
    text: () => store.text,
    write: (/** @type {string} */ next) => {
      if (store.refuse) return store.refuse;
      store.written.push(next);
      store.text = next;
      return /** @type {true} */ (true);
    },
  };
  const prompts = createPrompts({ schedule: () => 0, cancel: () => {} });
  /** @type {Map<string, any>} */
  const rows = new Map([
    ['live:7', { path: 'electron-tabs', unresolved: true, protocol: 'https', host: 'pypi.org', port: 443, reason: 'not-allowed', matched: null, source: { kind: 'workload', repository: REPO, worktree: FIX } }],
    ['report:3', { protocol: 'https', host: 'db.internal', port: 5432, reason: 'internal-address', matched: null, source: { kind: 'workload', repository: REPO, worktree: FIX } }],
    ['live:8', { protocol: 'https', host: 'user.github.io', port: 443, reason: 'not-allowed', matched: null, source: { kind: 'workload', repository: REPO, worktree: FIX } }],
    ['report:5', { protocol: 'https', host: 'db.corp.example', port: 443, reason: 'monitor', matched: { action: 'deny', reason: 'offline' }, source: { kind: 'workload', repository: REPO, worktree: FIX } }],
    ['host:evil.example', { path: 'core-local', protocol: 'https', host: 'evil.example', port: 443, reason: 'monitor', matched: null, source: { kind: 'workload', repository: REPO, worktree: FIX } }],
    ['report:4', { protocol: 'mailto', host: null, port: null, reason: 'default-allow', matched: null, source: { kind: 'app', repository: null, worktree: null } }],
  ]);
  /** @type {any[]} */
  const asked = [];
  const actions = createSecurityActions({
    rules, prompts, enforced: (from) => { asked.push(from.path); return enforced; },
    row: (ref) => rows.get('live' in ref ? `live:${ref.live}` : 'report' in ref ? `report:${ref.report}` : `host:${ref.newHost}`) || null,
  });
  return { actions, prompts, store, asked };
}

const choice = { action: 'allow', host: 'exact', protocol: 'this', port: 'this', scope: 'worktree' };

/** The rule the dialog showed for these choices, which the page sends along with a save. @param {any} actions @param {any} ref @param {any} picked */
const shownRule = (actions, ref, picked) => actions.preview(ref, picked).rule;

/** @param {ReturnType<typeof createPrompts>} prompts @param {number} [timeoutMs] */
function hold(prompts, timeoutMs = 60000) {
  const answer = prompts.ask({
    tabId: 1, timeoutMs, signal: new AbortController().signal,
    source: { kind: 'workload', repository: REPO, worktree: FIX, launch: 'L1' }, destination: { protocol: 'https', host: 'pypi.org', port: 443 },
  }, { environment: 'windows', mode: 'strict', scope: 'app' });
  return { answer, id: prompts.list()[0].id };
}

test('a rule from a new destination is made by its host, from what the main process holds', () => {
  const { actions, store } = setup();
  const deny = { ...choice, action: 'deny', scope: 'app' };
  const { from, rule } = /** @type {any} */ (actions.preview({ newHost: 'evil.example' }, deny));
  assert.deepEqual([from.host, from.port, from.source.worktree, rule.action], ['evil.example', 443, FIX, 'deny']);
  assert.equal(/** @type {any} */ (actions.save({ newHost: 'evil.example' }, deny, rule)).saved, true);
  assert.match(store.written[0], /evil\.example/);
  assert.ok('error' in actions.preview({ newHost: 'other.example' }, deny));
});

test('a rule from a Live row: the main process reads the row, previews the rule and saves it', () => {
  const { actions, store } = setup();
  const first = /** @type {any} */ (actions.preview({ live: 7 }, null));
  assert.deepEqual(first.options, { scopes: ['worktree', 'repository', 'app'], domain: null, internal: false });
  assert.equal(first.from.host, 'pypi.org');
  assert.equal(first.error, 'Choose what the rule does.');
  const shown = /** @type {any} */ (actions.preview({ live: 7 }, choice));
  assert.deepEqual(shown.rule, { id: 'allow-pypi.org', action: 'allow', host: 'pypi.org', protocols: ['https'], ports: [443], worktree: FIX });
  // An Electron row's name is resolved by Chromium: the preview does not promise public addresses only.
  assert.deepEqual(shown.notes.map((/** @type {any} */ note) => note.code), ['future-only', 'unresolved-name']);
  assert.deepEqual(actions.save({ live: 7 }, choice, shownRule(actions, { live: 7 }, choice)), { saved: true, rule: 'allow-pypi.org' });
  assert.equal(store.written.length, 1);
  assert.match(store.written[0], /"id": "allow-pypi.org"/);
});

test('whether a rule blocks is asked with the way the connection went: the row’s path, or none for a held card', () => {
  const { actions, prompts, asked } = setup();
  actions.preview({ live: 7 }, choice);
  const held = hold(prompts);
  actions.preview({ prompt: held.id }, choice);
  assert.deepEqual(asked, ['electron-tabs', null]);
});

test('choices other than those offered are refused, never read as "all"', () => {
  const { actions, store } = setup();
  for (const bad of [{ ...choice, action: 'allowOnce' }, { ...choice, port: '*' }, { ...choice, scope: 'everything' }, { ...choice, host: 'any' }, 'allow']) {
    assert.equal(/** @type {any} */ (actions.preview({ live: 7 }, bad)).error, 'Choose what the rule does.');
    assert.equal(/** @type {any} */ (actions.save({ live: 7 }, bad, shownRule(actions, { live: 7 }, bad))).error, 'Choose what the rule does.');
  }
  assert.equal(store.written.length, 0);
});

test('rows that are gone or name no destination, and an unknown ref, make no rule', () => {
  const { actions } = setup();
  for (const ref of [{ live: 99 }, { report: 4 }, { live: '7' }, null, { prompt: 'gone' }]) {
    const result = /** @type {any} */ (actions.preview(ref, choice));
    assert.ok(result.error);
    assert.equal(result.from, undefined);
  }
  assert.match(/** @type {any} */ (actions.preview({ prompt: 'gone' }, choice)).error, /approval has ended/);
  assert.match(/** @type {any} */ (actions.preview({ live: 99 }, choice)).error, /no longer kept/);
  assert.match(/** @type {any} */ (actions.preview({ report: 4 }, choice)).error, /no destination a rule can name/);
});

test('an internal address offers "internal addresses too"; a records-only environment says the rule blocks nothing there', () => {
  const { actions } = setup({ enforced: false });
  const shown = /** @type {any} */ (actions.preview({ report: 3 }, { ...choice, internal: true }));
  assert.equal(shown.options.internal, true);
  assert.equal(shown.rule.internal, true);
  assert.equal(shown.notes.at(-1).code, 'records-only');
});

test('a name Offline refused, or would have, offers internal addresses too', () => {
  const { actions } = setup();
  assert.equal(/** @type {any} */ (actions.preview({ report: 5 }, choice)).options.internal, true);
  assert.equal(/** @type {any} */ (actions.preview({ live: 7 }, choice)).options.internal, false);
});

test('while the rules file waits for review, nothing is added', () => {
  const { actions, store } = setup({ pending: { status: 'changed', digest: 'x', errors: [] } });
  assert.match(/** @type {any} */ (actions.preview({ live: 7 }, choice)).error, /changed outside Worktabs/);
  assert.match(/** @type {any} */ (actions.save({ live: 7 }, choice, shownRule(actions, { live: 7 }, choice))).error, /changed outside Worktabs/);
  assert.equal(store.written.length, 0);
});

test('an allow draft for a parent domain is refused, whatever the page sends', () => {
  const { actions, store } = setup();
  const named = { live: 8 };
  assert.match(/** @type {any} */ (actions.preview(named, { ...choice, host: 'domain' })).error, /exact host only/);
  assert.match(/** @type {any} */ (actions.save(named, { ...choice, host: 'domain' }, shownRule(actions, named, { ...choice, host: 'domain' }))).error, /exact host only/);
  assert.equal(store.written.length, 0);
  assert.deepEqual(actions.save(named, { ...choice, action: 'deny', host: 'domain' }, shownRule(actions, named, { ...choice, action: 'deny', host: 'domain' })), { saved: true, rule: 'deny-github.io' });
  assert.match(store.written[0], /"host": "\*\.github\.io"/);
});

test('a refused write is passed on', () => {
  const { actions, store } = setup({ text: null });
  store.refuse = { error: 'refused' };
  assert.deepEqual(actions.save({ live: 7 }, choice, shownRule(actions, { live: 7 }, choice)), { error: 'refused' });
});

test('saving from a card answers the connections it holds: allow for an allow rule, deny for a deny rule', async () => {
  const allowed = setup();
  const held = hold(allowed.prompts);
  const shown = /** @type {any} */ (allowed.actions.preview({ prompt: held.id }, choice));
  assert.equal(shown.notes[0].code, 'held-allow');
  assert.deepEqual(allowed.actions.save({ prompt: held.id }, choice, shownRule(allowed.actions, { prompt: held.id }, choice)), { saved: true, rule: 'allow-pypi.org', answered: 1 });
  assert.equal(await held.answer, 'allowOnce');

  const denied = setup();
  const other = hold(denied.prompts);
  const deny = { ...choice, action: 'deny' };
  assert.equal(/** @type {any} */ (denied.actions.preview({ prompt: other.id }, deny)).notes[0].code, 'held-deny');
  assert.deepEqual(denied.actions.save({ prompt: other.id }, deny, shownRule(denied.actions, { prompt: other.id }, deny)), { saved: true, rule: 'deny-pypi.org', answered: 1 });
  assert.equal(await other.answer, 'deny');
});

test('answers from the page go to the card; anything else answers nothing', async () => {
  const { actions, prompts } = setup();
  const held = hold(prompts);
  assert.deepEqual(actions.answer(held.id, 'allow'), { answered: 0 });
  assert.deepEqual(actions.answer(held.id, 'allowOnce'), { answered: 1 });
  assert.equal(await held.answer, 'allowOnce');
  assert.deepEqual(actions.answer(held.id, 'allowOnce'), { answered: 0 });
});

test('a rule is saved only while it is the one the dialog showed', () => {
  const { actions, store } = setup();
  const shown = /** @type {any} */ (actions.preview({ live: 7 }, choice)).rule;
  // The page showed the worktree rule, then sent the choices for the whole app.
  assert.match(/** @type {any} */ (actions.save({ live: 7 }, { ...choice, scope: 'app' }, shown)).error, /no longer the one shown/);
  assert.match(/** @type {any} */ (actions.save({ live: 7 }, choice, null)).error, /no longer the one shown/);
  assert.equal(store.written.length, 0);
  // Only the id may differ: it names the rule and does not change what it does.
  assert.deepEqual(actions.save({ live: 7 }, choice, { ...shown, id: 'other' }), { saved: true, rule: 'allow-pypi.org' });
});
