// @ts-check
'use strict';

// What the Security view's buttons do in the main process (docs/outbound.md#approvals): answer an
// approval card, and preview and save a rule made from a card, a Live row or a Report row. The
// page names what it acts on (a card's id, a row's number); the destination and source come from
// what the main process holds, never from the page. A saved rule goes through the rules store as
// a change Worktabs made itself, and applies to connections from then on: nothing is sent again.
// Testable without Electron.

const { t } = require('../i18n');
const { draftOptions, previewRule } = require('./rule-draft');

/** @typedef {import('./rule-draft').DraftFrom} DraftFrom */
/** @typedef {import('./rule-draft').DraftChoice} DraftChoice */
/**
 * What a button acts on: an approval card, a row of the Live feed or of the Report, or a new
 * destination (new-hosts.js) by its host.
 * @typedef {{ prompt: string } | { live: number } | { report: number } | { newHost: string }} Ref
 */
/**
 * A row as the feed and the history keep it (security-feed.js FeedRecord, history.js).
 * @typedef {{ path: string, protocol: string, host: string | null, port: number | null, reason: string, unresolved?: boolean,
 *   matched?: { reason: string } | null, source: { kind: string, repository: string | null, worktree: string | null } }} Row
 */

/**
 * @param {{
 *   rules: { current: () => import('./rules-store').RulesState, text: () => string | null, write: (text: string) => true | { error: string } },
 *   prompts: ReturnType<typeof import('./prompts').createPrompts>,
 *   row: (ref: { live: number } | { report: number } | { newHost: string }) => Row | null,
 *   enforced: (from: { path: string | null, source: DraftFrom['source'] }) => boolean,
 * }} options
 * `row`: the row a number or a host names, or null. `enforced`: whether the way the connection went can
 * block, so a rule there does more than record. `path` is the row's (an Electron path, or the
 * core's), or null for a card, which the core holds only where it enforces.
 */
function createSecurityActions({ rules, prompts, row, enforced }) {
  /**
   * The connection a rule is made from.
   * @param {unknown} ref
   * @returns {(DraftFrom & { path: string | null }) | { error: string }}
   */
  function fromRef(ref) {
    const value = ref && typeof ref === 'object' ? /** @type {Record<string, unknown>} */ (ref) : {};
    if (typeof value.prompt === 'string') {
      const card = prompts.get(value.prompt);
      if (!card) return { error: t('This approval has ended. Make a rule from its row instead.') };
      return { path: null, protocol: card.protocol, host: card.host, port: card.port, source: card.source };
    }
    const named = Number.isSafeInteger(value.live) ? { live: /** @type {number} */ (value.live) }
      : Number.isSafeInteger(value.report) ? { report: /** @type {number} */ (value.report) }
        : typeof value.newHost === 'string' ? { newHost: value.newHost } : null;
    const found = named && row(named);
    if (!found) return { error: t('This row is no longer kept. Make the rule from a newer one.') };
    // A link handed to another app by its scheme has no destination a rule can name.
    if (found.host === null || found.port === null) return { error: t('This connection has no destination a rule can name.') };
    const reason = (/** @type {string} */ code) => found.reason === code || found.matched?.reason === code;
    return {
      path: found.path, protocol: found.protocol, host: found.host, port: found.port,
      internal: reason('internal-address'), offline: reason('offline'), unresolved: found.unresolved === true, source: found.source,
    };
  }

  /**
   * The choices the dialog sends, checked: anything else is refused rather than read as "all".
   * @param {unknown} choice
   * @returns {DraftChoice | null}
   */
  function checked(choice) {
    const value = choice && typeof choice === 'object' ? /** @type {Record<string, unknown>} */ (choice) : {};
    const one = (/** @type {unknown} */ item, /** @type {string[]} */ allowed) => typeof item === 'string' && allowed.includes(item);
    if (!one(value.action, ['allow', 'deny']) || !one(value.host, ['exact', 'domain']) || !one(value.protocol, ['this', 'all'])
      || !one(value.port, ['this', 'all']) || !one(value.scope, ['worktree', 'repository', 'app'])) return null;
    return /** @type {DraftChoice} */ ({
      action: value.action, host: value.host, protocol: value.protocol, port: value.port, scope: value.scope, internal: value.internal === true,
    });
  }

  /**
   * What the dialog shows: the connection, the choices it offers, the rule the choice makes and
   * what it changes. Refused while a version of the rules file waits for the user.
   * @param {unknown} ref
   * @param {unknown} choice
   */
  function preview(ref, choice) {
    const from = fromRef(ref);
    if ('error' in from) return from;
    const options = draftOptions(from);
    if (rules.current().pending) return { from, options, error: t('The rules file changed outside Worktabs. Review it before you add a rule.') };
    const picked = checked(choice);
    if (!picked) return { from, options, error: t('Choose what the rule does.') };
    const result = previewRule(rules.text(), from, picked);
    if ('error' in result) return { from, options, error: result.error };
    const notes = [...result.notes];
    const prompt = isPrompt(ref);
    if (prompt) notes.unshift({ code: picked.action === 'allow' ? 'held-allow' : 'held-deny' });
    if (!enforced({ path: from.path, source: from.source })) notes.push({ code: 'records-only' });
    return { from, options, rule: result.rule, notes };
  }

  /**
   * Saves the rule. From a card, the connections it still holds then get the matching answer:
   * the core checks the rules again before it lets one go, so a deny rule still wins. Those that
   * ran out meanwhile were refused, and only a retry by hand sends them again.
   * `shown` is the rule the dialog showed: a rule that differs from it is not saved.
   * @param {unknown} ref
   * @param {unknown} choice
   * @param {unknown} shown
   */
  function save(ref, choice, shown) {
    const previewed = preview(ref, choice);
    if ('error' in previewed) return { error: previewed.error };
    const from = /** @type {DraftFrom} */ (previewed.from);
    const result = previewRule(rules.text(), from, /** @type {DraftChoice} */ (checked(choice)));
    if ('error' in result) return { error: result.error };
    if (ruleKey(shown) !== ruleKey(result.rule)) return { error: t('The rule is no longer the one shown. Check the preview again before you save.') };
    const written = rules.write(result.text);
    if (written !== true) return written;
    if (!isPrompt(ref)) return { saved: true, rule: result.rule.id };
    const answer = result.rule.action === 'allow' ? 'allowOnce' : 'deny';
    const answered = prompts.answer(/** @type {{ prompt: string }} */ (ref).prompt, answer);
    return { saved: true, rule: result.rule.id, answered };
  }

  /**
   * The answer to a card: deny, or allow once for every connection it holds.
   * @param {unknown} id
   * @param {unknown} answer
   */
  function answer(id, answer) {
    return { answered: prompts.answer(id, answer) };
  }

  return { preview, save, answer };
}

/**
 * What a rule does, as the dialog shows it; the id is left out, since it only names the rule.
 * @param {unknown} rule
 */
function ruleKey(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const value = /** @type {Record<string, unknown>} */ (rule);
  return JSON.stringify(['action', 'host', 'cidr', 'protocols', 'ports', 'internal', 'worktree', 'repository'].map((key) => value[key] ?? null));
}

/** @param {unknown} ref */
function isPrompt(ref) {
  return Boolean(ref && typeof ref === 'object' && typeof (/** @type {Record<string, unknown>} */ (ref)).prompt === 'string');
}

module.exports = { createSecurityActions };
