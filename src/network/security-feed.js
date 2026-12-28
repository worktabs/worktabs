// @ts-check
'use strict';

// What the Security view reads (docs/outbound.md#security-view): for the Live tab, the decisions
// kept in memory (activity.js) as rows with their outcome, and the connections the core relays
// that have not ended (connections.js); for the Report tab, the records added to the history
// (history.js) and its clearing. The page gets a snapshot when it opens, reads the history of a
// period when it asks, and then gets batches of what changed. Rows carry the activity event's number, so a batch that overlaps a snapshot adds
// nothing twice, and open connections are sent whole each time, so nothing adds up across
// reconnects.
// Testable without Electron.

/** @typedef {import('./activity').ActivityEvent} ActivityEvent */
/** @typedef {import('./connections').OpenConnection} OpenConnection */
/**
 * Where a source's programs run, as the view names it: `windows`, `macos`, `linux`,
 * `wsl:<distro>` or `ssh:<host>`.
 * @typedef {(source: ActivityEvent['source']) => string} EnvironmentOf
 */
/**
 * The source as the view shows and filters it. The agent is not known yet for any
 * path, and the process only for a connection around the core; they stay null rather than guessed.
 * @typedef {{ kind: ActivityEvent['source']['kind'], repository: string | null, worktree: string | null,
 *   environment: string, agent: string | null, process: string | null, direct?: import('./direct').Direct }} FeedSource
 */
/**
 * One row of the feed. `outcome` is how the connection ended: the core reports it for what it
 * relayed; an Electron request is REJECTED when denied, HANDOFF when it went to another app, and
 * otherwise OK, since Electron does not say how it ended. A connection through the user's own
 * proxy is a HANDOFF unless it was refused or failed: what the proxy connects to is outside
 * Worktabs. Bytes and duration are null where they are not measured.
 * @typedef {{
 *   id: number, time: number, path: string, outcome: 'ok' | 'closed' | 'rejected' | 'error' | 'handoff',
 *   action: 'allow' | 'deny', reason: string, rule: string | null, mode: string | null, matched: ActivityEvent['matched'],
 *   via: string | null, handoff: string | null, unresolved: boolean, first: boolean, prompt: string | null,
 *   protocol: string, host: string | null, port: number | null, kind: string | null,
 *   source: FeedSource, result: string | null, bytesUp: number | null, bytesDown: number | null, duration: number | null,
 * }} FeedRecord
 */
/** @typedef {Omit<OpenConnection, 'source'> & { source: FeedSource }} FeedOpen */

const { parseSshPath } = require('../wsl/ssh');
const { parseWslPath } = require('../wsl/wsl');

const BATCH_MS = 100;

/**
 * Where a source's programs run: a tab's by its worktree's folder; Worktabs' own and unknown
 * sources on this machine.
 * @param {ActivityEvent['source']} source
 * @param {NodeJS.Platform} [platform]
 */
function environmentOf(source, platform = process.platform) {
  const folder = source.kind === 'workload' ? source.worktree : null;
  if (folder) {
    const wsl = parseWslPath(folder);
    if (wsl) return `wsl:${wsl.distro}`;
    if (/^ssh:/i.test(folder)) {
      try {
        return /** @type {{ distro: string }} */ (parseSshPath(folder)).distro;
      } catch {
        return 'ssh:?';
      }
    }
  }
  return /** @type {Record<string, string>} */ ({ win32: 'windows', darwin: 'macos' })[platform] || 'linux';
}

/**
 * @param {ActivityEvent} event
 * @returns {FeedRecord['outcome']}
 */
function outcomeOf(event) {
  if (event.outcome) {
    const result = event.outcome.result;
    return event.via === 'upstream-proxy' && (result === 'ok' || result === 'closed') ? 'handoff' : result;
  }
  return event.action === 'deny' ? 'rejected' : event.handoff ? 'handoff' : 'ok';
}

/**
 * @param {ActivityEvent['source']} source
 * @param {EnvironmentOf} where
 * @returns {FeedSource}
 */
function feedSource(source, where) {
  return {
    kind: source.kind, repository: source.repository || null, worktree: source.worktree || null,
    environment: where(source), agent: null, process: source.process || null,
    ...(source.direct ? { direct: source.direct } : {}),
  };
}

/**
 * @param {ActivityEvent} event
 * @param {EnvironmentOf} where
 * @returns {FeedRecord}
 */
function feedRecord(event, where) {
  const measured = event.outcome;
  return {
    id: event.seq, time: event.time, path: event.path, outcome: outcomeOf(event), action: event.action,
    reason: event.reason, rule: event.rule, mode: event.mode, matched: event.matched ? { ...event.matched } : null,
    via: event.via, handoff: event.handoff, unresolved: event.unresolved, first: event.first, prompt: event.prompt,
    protocol: event.protocol, host: event.host, port: event.port, kind: event.kind,
    source: feedSource(event.source, where),
    result: measured ? measured.reason : null,
    bytesUp: measured ? measured.up : null, bytesDown: measured ? measured.down : null, duration: measured ? measured.ms : null,
  };
}

/**
 * @param {{
 *   activity: ReturnType<typeof import('./activity').createActivity>,
 *   connections: ReturnType<typeof import('./connections').createConnections>,
 *   history?: ReturnType<typeof import('./history').createHistory>,
 *   environmentOf?: EnvironmentOf,
 *   recording: () => { state: string },
 *   prompts?: { list: () => import('./prompts').PromptView[], subscribe: (listener: () => void) => unknown },
 *   newHosts?: { list: () => import('./new-hosts').NewHosts, subscribe: (listener: () => void) => unknown },
 *   status?: () => unknown,
 *   send: (type: 'update', data: any) => void,
 *   schedule?: (fn: () => void, ms: number) => any,
 * }} options
 * `recording`: the core's state (core-service.js status), so the page can say when workloads are
 * not recorded. `prompts`: the approval cards (prompts.js), sent whole when they change.
 * `newHosts`: the destinations not checked yet (new-hosts.js), sent whole when they change.
 * `status`: the mode, rules and coverage chips (security-status.js), sent when they change.
 * `send` reaches the page; it may drop what it gets while the view is closed, since the page
 * reads a snapshot when it opens.
 */
function createSecurityFeed({ activity, connections, history, environmentOf: where = environmentOf, recording, prompts, newHosts, status = () => null, send, schedule = setTimeout }) {
  /** @type {FeedRecord[]} */
  let queued = [];
  /** @type {FeedRecord[]} records the history added, numbered by it */
  let added = [];
  let cleared = false;
  let openChanged = false;
  let promptsChanged = false;
  let hostsChanged = false;
  let timer = null;
  // The chips last sent, as text, so only a change is sent again.
  let sentStatus = '';
  // The recording state last sent, so a change alone (the core exited or came back with no
  // traffic) still reaches the page.
  let sentState = '';

  const openRows = () => connections.list().map((item) => ({ ...item, source: feedSource(item.source, where) }));

  function flush() {
    timer = null;
    const core = recording();
    sentState = core.state;
    const chips = status();
    const chipsText = JSON.stringify(chips);
    const data = {
      records: queued, core, ...(openChanged ? { open: openRows() } : {}),
      ...(promptsChanged && prompts ? { prompts: prompts.list() } : {}),
      ...(hostsChanged && newHosts ? { newHosts: newHosts.list() } : {}),
      ...(chipsText !== sentStatus ? { status: chips } : {}),
      // A clearing comes before what was added after it, in the same batch.
      ...(cleared ? { historyCleared: true } : {}), ...(added.length ? { history: added } : {}),
    };
    queued = [];
    added = [];
    cleared = false;
    openChanged = false;
    promptsChanged = false;
    hostsChanged = false;
    sentStatus = chipsText;
    send('update', data);
  }

  // One message for what happened together: a connection that ends leaves the open list and
  // joins the feed in the same batch, so the page never counts it twice.
  function soon() {
    if (!timer) timer = schedule(flush, BATCH_MS);
  }

  activity.subscribe((event) => {
    queued.push(feedRecord(event, where));
    soon();
  });
  connections.subscribe(() => {
    openChanged = true;
    soon();
  });
  prompts?.subscribe(() => {
    promptsChanged = true;
    soon();
  });
  newHosts?.subscribe(() => {
    hostsChanged = true;
    soon();
  });
  history?.subscribe((change) => {
    if (change.type === 'clear') {
      added = [];
      cleared = true;
    } else {
      added.push(change.record);
    }
    soon();
  });

  /** Everything the page shows, at once. */
  function snapshot() {
    const core = recording();
    sentState = core.state;
    const chips = status();
    sentStatus = JSON.stringify(chips);
    return { records: activity.recent().map((event) => feedRecord(event, where)), open: openRows(), core, prompts: prompts ? prompts.list() : [], newHosts: newHosts ? newHosts.list() : null, status: chips };
  }

  // The recording state or the chips may have changed: send them if they did.
  function refresh() {
    if (recording().state !== sentState || JSON.stringify(status()) !== sentStatus) soon();
  }

  return { snapshot, refresh };
}

module.exports = { createSecurityFeed, environmentOf, feedRecord, feedSource, outcomeOf };
