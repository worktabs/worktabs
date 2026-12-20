// What the Security view reads and asks for (docs/outbound.md#security-view), in one place the
// main process wires to IPC: the history of outbound decisions, the approvals that wait for the
// user, the coverage of each way out, and rules made from a connection.
//
// - Every request names a record or a prompt by its id. The connection a rule is made from is
//   always the one Worktabs recorded, never fields the page sends, so a page cannot make a rule for
//   a destination it never saw.
// - Saving a rule writes the rules file as a change Worktabs made itself (the rules store's
//   trusted write). It applies to connections from then on; nothing is sent again.
// - Only the IPC routes guarded to the Security view's main frame reach these functions.
// Testable without Electron.
const { t } = require('../i18n');
const { draftOptions, previewRule } = require('./rule-draft');

/** @typedef {import('./history').HistoryRecord} HistoryRecord */
/** @typedef {import('./prompts').PromptView} PromptView */
/** @typedef {import('./rule-draft').DraftFrom} DraftFrom */
/** @typedef {import('./rule-draft').DraftChoice} DraftChoice */
/** @typedef {import('./coverage').Capability} Capability */
/**
 * The decision of one connection, as the outbound module recorded it (src/network/activity.js).
 * @typedef {{ time?: number, path: string, source: { kind: string, repository?: string, worktree?: string },
 *   protocol: string, host: string | null, port: number | null, action: 'allow' | 'deny', reason: string, rule: string | null,
 *   mode: string | null, scope: string | null, via: string | null, unresolved: boolean,
 *   matched: { action: string, reason: string, rule: string | null } | null,
 *   prompt?: string | null, handoff: string | null, seq?: number }} Decided
 */
/**
 * The rules file, as the rules store gives it. `text` is the policy applied now, as text, or null
 * for the defaults. `write` saves a new version as trusted and applies it.
 * @typedef {{ current: () => { status: string, policy: import('./policy').Policy | null, pending: unknown },
 *   text: () => string | null, write: (text: string) => true | { error: string } }} Rules
 */
/**
 * One way out, for the coverage strip. `group` joins paths shown as one chip.
 * @typedef {{ path: string, group: string, environment: string, level: Capability['level'], state: Capability['state'],
 *   requested: string, effective: string, handoff: string | null }} CoveragePath
 */

const FEED = 300;
// Connections not ended yet that are tracked. Electron reports every end, but a lost one must
// not keep an entry forever.
const MAX_OPEN = 2000;

/** The chip a path is shown in. Paths of the tabs stay apart per environment. */
function pathGroup(path, environment) {
  if (path === 'external-links') return 'browser';
  if (path.startsWith('electron-')) return 'pages';
  if (path === 'app-node' || path === 'app-commands') return 'commands';
  return environment;
}

/**
 * The coverage strip: each way out in each environment the open tabs use, at the level it has.
 * @param {string} mode the app's mode
 * @param {Capability[]} capabilities
 * @param {string[]} environments the environments of the open tabs (`windows`, `wsl:Ubuntu`, ...)
 * @returns {CoveragePath[]}
 */
function coveragePaths(mode, capabilities, environments) {
  const needed = mode === 'monitor' ? 'observe' : 'enforce';
  const rank = { none: 0, observe: 1, enforce: 2 };
  const list = [];
  for (const capability of capabilities) {
    const places = capability.environment === 'tabs' ? (environments.length ? environments : ['tabs']) : [capability.environment];
    for (const environment of places) {
      const enough = capability.state !== 'interrupted' && rank[capability.level] >= rank[needed];
      list.push({
        path: capability.path, group: pathGroup(capability.path, environment), environment, level: capability.level, state: capability.state,
        requested: mode, effective: enough ? mode : 'unavailable', handoff: capability.handoff || null,
      });
    }
  }
  return list;
}

/**
 * The history record of a decision. A deny is final (REJECTED); an allowed connection is OK until
 * it ends; a handoff went to another app. In Monitor, the rule a connection broke without being
 * stopped is its violation.
 * @param {Decided} event
 * @param {{ environment: string, agent?: string | null, level?: 'enforce' | 'observe' | null }} where
 */
function recordInput(event, { environment, agent = null, level = null }) {
  // A denied link was never handed over: it is REJECTED, whatever it would have been handed to.
  const outcome = event.action === 'deny' ? 'rejected' : event.handoff ? 'handoff' : 'ok';
  const broke = event.action === 'allow' && event.matched && event.matched.action === 'deny';
  // A denied approval says how it ended: the user's no, or the prompt's end without an answer.
  const asked = event.action === 'deny' && event.prompt ? { denied: 'user-deny', expired: 'expired', dismissed: 'dismissed', ended: 'ended' }[event.prompt] : null;
  return {
    time: event.time, path: event.path, outcome, action: event.action, reason: asked || event.reason, rule: event.rule, mode: event.mode,
    scope: event.scope, via: event.via, handoff: event.handoff, unresolved: event.unresolved, level,
    protocol: event.protocol, host: event.host, port: event.port,
    source: { kind: event.source.kind, repository: event.source.repository || null, worktree: event.source.worktree || null, environment, agent, process: null },
    violation: broke ? { reason: event.matched.reason, rule: event.matched.rule } : null,
    bytesUp: null, bytesDown: null, duration: null,
  };
}

/**
 * The rule-draft module's errors, in the UI language. A problem in the rules file is shown as
 * the policy parser words it (a JSON path and a message).
 * @param {string} message
 */
function errorText(message) {
  switch (message) {
    case 'The rules file has problems. Fix or remove it first.': return t('The rules file has problems. Fix or remove it first.');
    case 'The rules file is not valid JSON. Fix or remove it first.': return t('The rules file is not valid JSON. Fix or remove it first.');
    case 'The rules file is not valid. Fix or remove it first.': return t('The rules file is not valid. Fix or remove it first.');
    case 'This connection has no destination a rule can name.': return t('This connection has no destination a rule can name.');
    default: return message;
  }
}

/**
 * @param {{ history: ReturnType<typeof import('./history').createHistory>,
 *   prompts: ReturnType<typeof import('./prompts').createPrompts>, rules: Rules,
 *   capabilities?: () => Capability[], environments?: () => string[],
 *   send?: (type: string, data: unknown) => void, notify?: (prompt: PromptView) => void,
 *   confirmClear?: () => Promise<boolean>, now?: () => number }} options
 * `send`: an event for the Security view. `notify`: a new prompt, for an OS notification, as
 * approvals expire. `confirmClear`: asks before the history is cleared.
 */
function createSecurityService({ history, prompts, rules, capabilities = () => [], environments = () => [], send = () => {}, notify = () => {}, confirmClear = async () => true, now = Date.now }) {
  /** @type {Set<number>} ids of allowed connections not ended yet, oldest first */
  const open = new Set();
  /** @type {Set<string>} prompts already notified */
  let notified = new Set();
  // Set while track() adds an allowed connection, so it is announced as open.
  let opening = false;

  /** @param {number} id */
  function markOpen(id) {
    open.add(id);
    if (open.size > MAX_OPEN) open.delete(/** @type {number} */ (open.values().next().value));
  }

  history.subscribe(change => {
    if (change.type === 'clear') {
      open.clear();
      send('clear', null);
      return;
    }
    if (change.type === 'add' && opening) markOpen(change.record.id);
    send(change.type, { record: change.record, open: open.has(change.record.id) });
  });

  prompts.subscribe(list => {
    send('prompts', list);
    const ids = new Set(list.map(prompt => prompt.id));
    for (const prompt of list) if (!notified.has(prompt.id)) notify(prompt);
    notified = ids;
  });

  function policySummary() {
    const state = rules.current();
    if (!state.policy) return null;
    return { mode: state.policy.mode, status: state.status, rules: state.policy.rules.length, scopes: state.policy.scopes.length, pending: Boolean(state.pending) };
  }

  function coverage() {
    const policy = policySummary();
    const mode = policy ? policy.mode : 'offline';
    return { mode, paths: coveragePaths(mode, capabilities(), environments()) };
  }

  /** The coverage or the rules changed: a tab opened or closed, or the file was applied. */
  function refresh() {
    send('coverage', { coverage: coverage(), policy: policySummary() });
  }

  /**
   * Records a decision. An allowed connection stays open until end() names it.
   * @param {Decided} event
   * @param {{ environment: string, agent?: string | null, level?: 'enforce' | 'observe' | null, pending?: boolean }} where
   * @returns {HistoryRecord | null}
   */
  function track(event, where) {
    const input = recordInput(event, where);
    if (where.pending) input.outcome = 'pending';
    const live = input.outcome === 'ok';
    opening = live;
    try {
      return history.add(/** @type {any} */ (input), { settle: live });
    } finally {
      opening = false;
    }
  }

  /** @type {Map<number, number>} history ids by activity seq, for the ends that follow */
  const bySeq = new Map();

  /**
   * Records what the outbound modules decide (src/network/activity.js), and how it ends.
   * @param {ReturnType<typeof import('./activity').createActivity>} activity
   * @param {(event: Decided) => { environment: string, agent?: string | null, level?: 'enforce' | 'observe' | null }} whereOf
   */
  function attach(activity, whereOf) {
    activity.subscribe(event => {
      const record = track(/** @type {Decided} */ (/** @type {unknown} */ (event)), whereOf(/** @type {Decided} */ (/** @type {unknown} */ (event))));
      if (!record || record.outcome !== 'ok') return;
      bySeq.set(event.seq, record.id);
      if (bySeq.size > MAX_OPEN) bySeq.delete(/** @type {number} */ (bySeq.keys().next().value));
    });
    activity.onEnd((seq, change) => {
      const id = bySeq.get(seq);
      if (id === undefined) return;
      bySeq.delete(seq);
      end(id, { ...change, ...(change.outcome === 'error' ? { reason: 'network-error' } : {}) });
    });
  }

  /**
   * The end of a connection (`ok`, `closed` or `error`, with its duration), or the answer to a
   * pending one: allowed, it is open (`open`) until it ends; denied, it is `rejected`.
   * @param {number} id
   * @param {Parameters<ReturnType<typeof import('./history').createHistory>['finish']>[1]} change
   * @param {{ open?: boolean }} [options]
   */
  function end(id, change, { open: still = false } = {}) {
    if (still) markOpen(id);
    else open.delete(id);
    return history.finish(id, change);
  }

  /** What the view shows when it opens. */
  function get() {
    const since = now() - 24 * 60 * 60 * 1000;
    // Open connections come whole, as the feed may no longer hold one that started long ago.
    const active = history.list().filter(record => open.has(record.id));
    return { records: history.list({ since }).slice(-FEED), open: [...open], active, prompts: prompts.list(), coverage: coverage(), policy: policySummary() };
  }

  /** @param {unknown} range */
  function list(range) {
    const value = range && typeof range === 'object' ? /** @type {Record<string, unknown>} */ (range) : {};
    const since = Number.isFinite(value.since) ? /** @type {number} */ (value.since) : now() - 7 * 24 * 60 * 60 * 1000;
    const until = Number.isFinite(value.until) ? /** @type {number} */ (value.until) : now();
    return history.list({ since, until });
  }

  /**
   * The connection a rule is made from: a recorded one, or one waiting for the user.
   * @param {unknown} ref
   * @returns {{ from: DraftFrom, prompt: PromptView | null } | null}
   */
  function resolve(ref) {
    if (!ref || typeof ref !== 'object') return null;
    const { record: recordId, prompt: promptId } = /** @type {Record<string, unknown>} */ (ref);
    if (typeof promptId === 'string') {
      const prompt = prompts.list().find(item => item.id === promptId);
      if (!prompt) return null;
      return { prompt, from: { protocol: prompt.protocol, host: prompt.host, port: prompt.port, internal: prompt.reason === 'internal-address', source: prompt.source } };
    }
    if (!Number.isSafeInteger(recordId)) return null;
    const record = history.list().find(item => item.id === recordId);
    // A link handed to another app keeps only its scheme: no rule can name it.
    if (!record || record.host === null || record.port === null) return null;
    const internal = record.reason === 'internal-address' || record.violation?.reason === 'internal-address';
    return { prompt: null, from: { protocol: record.protocol, host: record.host, port: record.port, internal, source: record.source } };
  }

  /**
   * Only the choices the dialog offers, with the action fixed to allow for a prompt.
   * @param {unknown} value
   * @param {{ from: DraftFrom, prompt: PromptView | null }} target
   * @returns {DraftChoice | null}
   */
  function choiceOf(value, target) {
    if (!value || typeof value !== 'object') return null;
    const input = /** @type {Record<string, unknown>} */ (value);
    const options = draftOptions(target.from);
    const action = target.prompt ? 'allow' : input.action;
    if (action !== 'allow' && action !== 'deny') return null;
    if (input.host !== 'exact' && !(input.host === 'domain' && options.domain)) return null;
    if (input.protocol !== 'this' && input.protocol !== 'all') return null;
    if (input.port !== 'this' && input.port !== 'all') return null;
    if (!options.scopes.includes(/** @type {any} */ (input.scope))) return null;
    return { action, host: input.host, protocol: input.protocol, port: input.port, scope: /** @type {DraftChoice['scope']} */ (input.scope),
      internal: action === 'allow' && options.internal && input.internal === true };
  }

  /** @param {unknown} ref */
  function draft(ref) {
    const target = resolve(ref);
    if (!target) return { error: t('This connection is no longer in the history or waiting for an answer.') };
    return { from: target.from, options: draftOptions(target.from) };
  }

  /** @param {unknown} ref @param {unknown} value */
  function preview(ref, value) {
    const target = resolve(ref);
    if (!target) return { error: t('This connection is no longer in the history or waiting for an answer.') };
    const choice = choiceOf(value, target);
    if (!choice) return { error: t('Choose what the rule covers.') };
    if (rules.current().pending) return { error: t('The rules file changed outside Worktabs. Review it before you add a rule.') };
    const result = previewRule(rules.text(), target.from, choice);
    return 'error' in result ? { error: errorText(result.error) } : { rule: result.rule, notes: result.notes };
  }

  /**
   * Saves the rule. For a prompt, its connection is decided again with the rule: the caller's
   * prompt ends as `allow-rule`.
   * @param {unknown} ref @param {unknown} value
   */
  function save(ref, value) {
    const target = resolve(ref);
    if (!target) return { error: t('This connection is no longer in the history or waiting for an answer.') };
    const choice = choiceOf(value, target);
    if (!choice) return { error: t('Choose what the rule covers.') };
    if (rules.current().pending) return { error: t('The rules file changed outside Worktabs. Review it before you add a rule.') };
    const result = previewRule(rules.text(), target.from, choice);
    if ('error' in result) return { error: errorText(result.error) };
    const written = rules.write(result.text);
    if (written !== true) return { error: written.error };
    if (target.prompt) prompts.respond(target.prompt.id, 'allow-rule');
    refresh();
    return { ok: true, rule: result.rule.id };
  }

  /** @param {unknown} id @param {unknown} answer */
  function respond(id, answer) {
    // A saved rule answers `allow-rule` through save(), never from the page directly.
    if (answer !== 'allow-once' && answer !== 'deny') return false;
    return prompts.respond(id, answer);
  }

  async function clear() {
    if (!await confirmClear()) return false;
    history.clear();
    return true;
  }

  return { attach, track, end, get, list, draft, preview, save, respond, clear, refresh, coverage };
}

module.exports = { coveragePaths, createSecurityService, pathGroup, recordInput };
