// A rule made from a connection in the Security view (docs/outbound.md#rules-from-a-row): the
// choices the dialog offers, the rule they make, a preview of what it changes, and the rules file
// with it added. Saving goes through the rules store as a change Worktabs made itself.
// A rule applies to connections from then on; nothing is sent again.
// Testable without Electron.
const { t } = require('../i18n');
const { parseIp } = require('./addresses');
const { normalizeHost } = require('./destinations');
const { evaluate, parsePolicy } = require('./policy');

/** @typedef {import('./policy').Policy} Policy */
/**
 * The connection the rule is made from: where it went and who opened it. `internal`: the name led
 * to an internal address. `offline`: Offline refused it, which a name's internal address needs an
 * `internal` rule to pass, and whose addresses the row does not keep. `unresolved`: the name was
 * not resolved where it was decided (Chromium resolves it itself), so no address check applies.
 * @typedef {{ protocol: string, host: string, port: number, internal?: boolean, offline?: boolean, unresolved?: boolean,
 *   source: { kind: string, repository?: string | null, worktree?: string | null } }} DraftFrom
 */
/**
 * What the user chose. `host`: the exact name, or, for a deny rule, the names under its parent
 * domain. `internal`
 * opens a name's internal addresses too, for an allow rule (Strict and Offline need it).
 * @typedef {{ action: 'allow' | 'deny', host: 'exact' | 'domain', protocol: 'this' | 'all',
 *   port: 'this' | 'all', scope: 'worktree' | 'repository' | 'app', internal?: boolean }} DraftChoice
 */

/**
 * The parent domain whose names `*.` would cover, or null for an address or a name too short to
 * have one that is not a public suffix guess (`*.com`). Two labels at least remain. Without a
 * public suffix list that can still be one (`co.uk`, `github.io`), so only a deny rule may use it:
 * a deny that reaches too far blocks more, an allow would open other people's names.
 * @param {string} host
 */
function parentDomain(host) {
  if (parseIp(host)) return null;
  const labels = host.split('.');
  return labels.length >= 3 ? labels.slice(1).join('.') : null;
}

/**
 * The choices this connection allows: scopes need the source's worktree or repository, and only
 * a name has a parent domain, which only a deny rule may cover.
 * @param {DraftFrom} from
 */
function draftOptions(from) {
  const scopes = /** @type {DraftChoice['scope'][]} */ ([]);
  if (from.source.kind === 'workload' && from.source.worktree) scopes.push('worktree');
  if (from.source.kind === 'workload' && from.source.repository) scopes.push('repository');
  scopes.push('app');
  return { scopes, domain: parentDomain(from.host), internal: Boolean(from.internal || from.offline) && !parseIp(from.host) };
}

/**
 * The rule the choices make, or an error message in the UI language.
 * @param {DraftFrom} from
 * @param {DraftChoice} choice
 * @param {string[]} ids the ids already in the file, so the new one is unique
 * @returns {{ rule: Record<string, unknown> } | { error: string }}
 */
function draftRule(from, choice, ids = []) {
  const host = normalizeHost(from.host);
  if (!host || !Number.isInteger(from.port)) return { error: t('This connection has no destination a rule can name.') };
  if (!['allow', 'deny'].includes(choice.action)) return { error: t('Choose allow or deny.') };
  const options = draftOptions({ ...from, host });
  if (!options.scopes.includes(choice.scope)) return { error: t('This connection has no such scope.') };
  if (choice.host === 'domain' && !options.domain) return { error: t('This destination has no parent domain to cover.') };
  // Checked here, not only in the page: what the page sends is not trusted to shape a rule.
  if (choice.host === 'domain' && choice.action === 'allow') return { error: t('An allow rule names the exact host only.') };
  const ip = parseIp(host);
  /** @type {Record<string, unknown>} */
  const rule = { id: '', action: choice.action };
  // An address is a range of one: an internal one needs it to be named (docs/outbound.md#matching).
  if (ip) rule.cidr = host;
  else rule.host = choice.host === 'domain' ? `*.${options.domain}` : host;
  if (choice.protocol === 'this') rule.protocols = [from.protocol];
  if (choice.port === 'this') rule.ports = [from.port];
  if (choice.internal && choice.action === 'allow' && !ip) rule.internal = true;
  if (choice.scope === 'worktree') rule.worktree = from.source.worktree;
  if (choice.scope === 'repository') rule.repository = from.source.repository;
  const base = `${choice.action}-${(choice.host === 'domain' ? options.domain : host) || 'host'}`.replace(/[^a-z0-9.-]+/gi, '-').slice(0, 100);
  let id = base;
  for (let n = 2; ids.includes(id); n++) id = `${base}-${n}`;
  rule.id = id;
  return { rule };
}

/**
 * The rule that decides a connection from this source, and its scope: in Monitor, the one that
 * would have.
 * @param {Policy} policy
 * @param {DraftFrom} from
 */
function decidingRule(policy, from) {
  /** @type {import('./policy').Source} */
  const source = from.source.kind === 'workload'
    ? { kind: 'workload', ...(from.source.repository ? { repository: from.source.repository } : {}), ...(from.source.worktree ? { worktree: from.source.worktree } : {}) }
    : { kind: from.source.kind === 'app' ? 'app' : 'unknown' };
  const decision = evaluate(policy, { source, destination: { protocol: from.protocol, host: from.host, port: from.port } });
  const rule = decision.matched ? decision.matched.rule : decision.rule;
  return { rule, scope: decision.scope, mode: decision.mode };
}

/**
 * The rule, the rules file with it added, and what the dialog says before it is saved: the rule
 * it takes over from, or the rule that still decides instead of it, and what it cannot do. Notes
 * are codes, for the page to put into words.
 * @param {string | null} text the rules file now, or null when there is none (the defaults)
 * @param {DraftFrom} from
 * @param {DraftChoice} choice
 * @returns {{ rule: Record<string, unknown>, text: string, notes: { code: string, rule?: string | null, scope?: string | null }[] } | { error: string }}
 */
function previewRule(text, from, choice) {
  const before = text === null ? { policy: null } : parsePolicy(text);
  if (text !== null && !before.policy) return { error: t('The rules file has problems. Fix or remove it first.') };
  const ids = before.policy ? before.policy.rules.map(rule => rule.id) : [];
  const drafted = draftRule(from, choice, ids);
  if ('error' in drafted) return drafted;
  const added = addRule(text, drafted.rule);
  if ('error' in added) return added;
  const after = /** @type {Policy} */ (parsePolicy(added.text).policy);
  const id = /** @type {string} */ (drafted.rule.id);
  const was = before.policy ? decidingRule(before.policy, from) : { rule: null, scope: null };
  const now = decidingRule(after, from);
  /** @type {{ code: string, rule?: string | null, scope?: string | null }[]} */
  const notes = [];
  // The preview has no addresses for a name. A rule for its internal addresses decides only once
  // the name resolves to one, which the preview cannot tell: say so rather than "changes nothing".
  if (now.rule === null && drafted.rule.internal) notes.push({ code: 'address-dependent' });
  else if (now.rule !== id) notes.push({ code: 'still-decided', rule: now.rule, scope: now.scope });
  else if (was.rule) notes.push({ code: 'overrides', rule: was.rule, scope: was.scope });
  notes.push({ code: 'future-only' });
  const rule = drafted.rule;
  // Where the name is not resolved before it is decided, nothing keeps it off internal addresses:
  // say so rather than promise public addresses only.
  if (rule.action === 'allow' && rule.host && !rule.internal) {
    notes.push({ code: from.internal ? 'internal-needed' : from.unresolved ? 'unresolved-name' : 'public-only' });
  }
  // The mode of the connection's own scope, which may differ from the app's.
  if (rule.action === 'allow' && now.mode === 'offline' && !rule.internal && !rule.cidr) notes.push({ code: 'offline-public' });
  if (now.mode === 'monitor') notes.push({ code: 'monitor' });
  return { rule, text: added.text, notes };
}

/**
 * The rules file with the rule added, checked as the app will read it. `text` is the file now,
 * or null when there is none (the defaults).
 * @param {string | null} text
 * @param {Record<string, unknown>} rule
 * @returns {{ text: string } | { error: string }}
 */
function addRule(text, rule) {
  let value;
  try {
    value = text === null ? { version: 1 } : JSON.parse(text);
  } catch {
    return { error: t('The rules file is not valid JSON. Fix or remove it first.') };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: t('The rules file is not valid. Fix or remove it first.') };
  const next = { ...value, rules: [...(Array.isArray(value.rules) ? value.rules : []), rule] };
  const result = JSON.stringify(next, null, 2) + '\n';
  const { policy, errors } = parsePolicy(result);
  if (!policy) return { error: errors.map(item => `${item.path}: ${item.message}`).join('\n') };
  return { text: result };
}

module.exports = { addRule, draftOptions, draftRule, parentDomain, previewRule };
