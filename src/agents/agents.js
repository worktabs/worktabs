// Agent providers Worktabs knows how to install and open.
const { AGENT_NAMES } = require('./agent-names');

const AGENTS = {
  claude: {
    id: 'claude',
    ...AGENT_NAMES.claude,
    extension: 'Anthropic.claude-code',
    pack: [],
  },
  codex: {
    id: 'codex',
    ...AGENT_NAMES.codex,
    extension: 'OpenAI.chatgpt',
    // The rest of its extension pack (its manifest's extensionPack, and Open VSX's bundled
    // extensions), which is of no use without it.
    pack: ['openai.codex-audio'],
  },
  antigravity: {
    id: 'antigravity',
    ...AGENT_NAMES.antigravity,
    extension: 'Google.google-antigravity',
    pack: [],
    localOnly: true,
  },
};

// Audio requires the desktop UI extension host, which code-server does not provide.
const UNSUPPORTED_EXTENSIONS = ['openai.codex-audio'];

const DEFAULT_AGENT = 'claude';

function unique(list) {
  return [...new Set(list)];
}

function validAgent(id) {
  return typeof id === 'string' && Object.hasOwn(AGENTS, id) ? id : null;
}

// The agent of `id`, for a lookup that must not fall back to another: an unknown one is refused.
function requireAgent(id) {
  if (!validAgent(id)) throw new Error(`Unknown agent: ${id}`);
  return AGENTS[id];
}

function normalizeAgents(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const agents = unique(list.map(validAgent).filter(Boolean));
  return agents.length ? agents : [DEFAULT_AGENT];
}

// Keep an empty remote selection empty. Falling back to Claude could enable it without consent.
/** @param {string[]} agents @param {boolean} remote */
function agentsForLocation(agents, remote) {
  return remote ? agents.filter(id => !AGENTS[id].localOnly) : agents;
}

function normalizeAgent(value, agents, fallback = DEFAULT_AGENT) {
  const enabled = normalizeAgents(agents);
  const agent = validAgent(value);
  if (agent && enabled.includes(agent)) return agent;
  const next = validAgent(fallback);
  return next && enabled.includes(next) ? next : enabled[0];
}

function agentExtensions(agents) {
  return normalizeAgents(agents).map((id) => AGENTS[id].extension);
}

// Changing agents replaces their entries but keeps the user's other extensions in order.
function extensionListForAgents(agents, extensions) {
  const extras = Array.isArray(extensions) ? extensions.filter((id) => !isAgentExtension(id)) : [];
  return unique([...agentExtensions(agents), ...extras]);
}

function isAgentExtension(id) {
  const value = String(id || '').toLowerCase();
  return Object.values(AGENTS).some((agent) => agent.extension.toLowerCase() === value);
}

// The extensions (lowercase IDs) of the agents that `agents` leaves out, with the rest of their
// extension packs, and extensions unsupported by code-server.
function leftOutExtensions(agents, remote = false) {
  const enabled = agentsForLocation(normalizeAgents(agents), remote);
  return unique([...UNSUPPORTED_EXTENSIONS, ...Object.values(AGENTS).filter((agent) => !enabled.includes(agent.id))
    .flatMap((agent) => [agent.extension, ...agent.pack].map((id) => id.toLowerCase()))]);
}

// The agent whose extension and the rest of its pack hold every one of `ids`, or null.
function agentFor(ids) {
  const lowered = (ids || []).map((id) => String(id).toLowerCase());
  if (!lowered.length) return null;
  const agent = Object.values(AGENTS).find((each) => {
    const own = [each.extension, ...each.pack].map((id) => id.toLowerCase());
    return lowered.every((id) => own.includes(id));
  });
  return agent ? agent.id : null;
}

function extensionAgents(ids) {
  const lowered = new Set((ids || []).map((id) => String(id).toLowerCase()));
  return Object.values(AGENTS).filter((agent) => lowered.has(agent.extension.toLowerCase())).map((agent) => agent.id);
}

/**
 * @param {{ agents?: string[], wrapper?: string, permissionMode?: string, locale?: string }} [options]
 */
function managedAgentSettings({ agents, wrapper, permissionMode, locale } = {}) {
  const enabled = normalizeAgents(agents);
  const settings = {};
  if (enabled.includes('claude')) {
    // claude-wrap adds the app's hooks (--settings) to the sessions it manages only.
    settings['claudeCode.claudeProcessWrapper'] = wrapper;
    // undefined drops the key, so clearing permissionMode also clears an earlier value.
    settings['claudeCode.initialPermissionMode'] = permissionMode || undefined;
  }
  if (enabled.includes('codex')) {
    // Worktabs opens and sizes the panel itself, and decides Windows vs WSL by the tab's folder.
    settings['chatgpt.openOnStartup'] = false;
    settings['chatgpt.runCodexInWindowsSubsystemForLinux'] = false;
    settings['chatgpt.localeOverride'] = locale && locale !== 'en' ? locale : undefined;
  }
  return settings;
}

/**
 * Codex suggests branch names when it is the default agent (#517), which needs its CLI.
 * @param {{ agents?: string[], defaultAgent?: string, extensionsDir?: string,
 *   resolve?: typeof import('./agent-cli').resolveAgentCli }} [options]
 * @returns {Promise<string[]>}
 */
async function codexSetupWarnings({ agents, defaultAgent, extensionsDir, resolve } = {}) {
  const enabled = normalizeAgents(agents);
  if (!enabled.includes('codex') || normalizeAgent(defaultAgent, enabled) !== 'codex') return [];
  // Authentication is checked by the suggestion itself, in the repository's environment.
  const { resolveAgentCli, cliFailureMessage } = require('./agent-cli');
  try {
    await (resolve || resolveAgentCli)('', 'codex', { extensionsDir });
    return [];
  } catch (error) {
    return [cliFailureMessage('codex', '', error)];
  }
}

module.exports = {
  AGENTS,
  DEFAULT_AGENT,
  UNSUPPORTED_EXTENSIONS,
  agentExtensions,
  agentsForLocation,
  extensionListForAgents,
  agentFor,
  codexSetupWarnings,
  extensionAgents,
  isAgentExtension,
  leftOutExtensions,
  managedAgentSettings,
  normalizeAgent,
  normalizeAgents,
  requireAgent,
};
