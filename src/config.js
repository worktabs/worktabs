// App settings. Read from WORKTABS_CONFIG if set; otherwise from config.local.json next to
// package.json during development, and from <userData>/config.json in the packaged app.
const fs = require('fs');
const path = require('path');
const { replaceFileSync } = require('./replace-file');
const { t } = require('./i18n');
const { AGENTS, extensionAgents, extensionListForAgents, normalizeAgent, normalizeAgents } = require('./agents/agents');
const { normalizeCodexApproval } = require('./codex/codex-approval');
const { editorOverrides } = require('./code-server/editor-defaults');
const { defaultReleaseAge, editReleaseAge, normalizeReleaseAge, releaseAgeOverrides } = require('./code-server/release-age');
const { stalledDays } = require('./repos/stalled');

const DEFAULTS = {
  // Where the side bar's repository list comes from, besides `repos`: "ghq" (ghq's roots here,
  // with `ghq list` or scanned without ghq), "wsl:<distribution>" (the same in that WSL
  // distribution) and "ssh:<alias>" (the same on a trusted SSH host). "wsl" (every distribution,
  // as versions before read it) is replaced at start by the distributions the last list had
  // repositories from (migrateWslSource in repo-sources.js); left over, it reads nothing.
  // Remove after 2027-01-20 (about v0.30): settings from v0.24 and earlier. Then make this
  // ['ghq'] and treat a bare "wsl" as unknown. See #485.
  repoSources: ['ghq', 'wsl'],
  // Opt in per alias. This setting never authorizes SSH connections.
  persistentSshHosts: [],
  hostedSshHosts: [],
  // WSL distributions answered "Don't scan" in the side bar ("wsl:<distribution>"): not read,
  // and not asked about again.
  ignoredRepoSources: [],
  // Repositories added by hand, including ssh://alias/absolute/path entries.
  repos: [],
  // The code-server release the tabs run. The app downloads it into <userData>/code-server, and
  // puts its Linux release into ~/.worktabs/code-server in a WSL distribution on the first tab
  // there, checking each against its SHA-256 (code-server-sha256.js).
  codeServerVersion: '4.139.1',
  // Look for newer code-server and extension versions at start (GitHub and Open VSX) and offer
  // them in the side bar. Nothing is updated without asking.
  updateCheck: true,
  previewReleases: false,
  // Days a release of code-server or an extension must have been public before it is offered or
  // installed: the newest release at least that old is taken (release-age.js). A number for all,
  // or { default, "code-server", <extension ID>: days } over these defaults. 0 takes new releases
  // at once, the way out for an urgent fix.
  minimumReleaseAge: defaultReleaseAge(),
  // Installed from Open VSX into <userData>/extensions, which every code-server shares, when
  // missing, with the language pack of VS Code's display language (withLanguagePack in i18n).
  extensions: [],
  editorSettings: {},
  // Agent providers to install and show in Worktabs. The default keeps the old behavior.
  agents: ['claude'],
  // The provider new tabs open by default. It also suggests branch names.
  defaultAgent: 'claude',
  // The display language of the app (English or Japanese; English for any other) and of VS Code
  // (code-server --locale). '' follows the system's preferred languages (resolveLanguage in i18n).
  locale: '',
  // claudeCode.initialPermissionMode for new conversations. '' starts in Manual: with a process
  // wrapper the extension passes --permission-mode default instead of letting the CLI pick Auto.
  permissionMode: 'auto',
  // Codex's own permission picker checks availability before selecting automatic review.
  codexApprovalMode: 'auto-review',
  // Suspend a background tab after this many idle minutes (0 = never). Only tabs whose Claude
  // sessions are not working, waiting or unread are suspended; selecting the tab resumes it.
  idleSuspendMinutes: 0,
  // Days without a prompt, a commit or a file change after which the Dashboard lists a
  // conversation or worktree as stalled (src/repos/stalled.js).
  stalledDays: 7,
  usageFromLogs: false,
  antigravityHistory: false,
  // Hosts of GitHub Enterprise Server whose remotes are on GitHub, besides github.com, the hosts
  // named github.*, <tenant>.ghe.com and the hosts gh is signed in to (see readRemote in
  // github.js).
  githubHosts: [],
  // Show the repositories of the accounts gh is signed in to (their own and their organizations')
  // that are not cloned, in a section of the side bar that clones them. false: gh is not asked.
  unclonedRepos: true,
  // Owners whose repositories that section leaves out: "<owner>" (on any host) or
  // "<host>/<owner>". "Hide this owner" on an owner's row adds one.
  hiddenGithubOwners: [],
  // Preview: local tabs started while this is true send their proxy-aware connections through
  // Worktabs' core, which records where each goes and blocks nothing (docs/outbound.md#the-core).
  outboundRecording: false,
  // Development only: loopback port for scripted checks (0 = off).
  controlPort: 0,
};

// Keys written back when the app saves the file (e.g. after "Add repository").
const SAVED_KEYS = [
  'repoSources',
  'ignoredRepoSources',
  'repos',
  'githubHosts',
  'unclonedRepos',
  'hiddenGithubOwners',
  'agents',
  'defaultAgent',
  'locale',
  'permissionMode',
  'codexApprovalMode',
  'idleSuspendMinutes',
  'stalledDays',
  'usageFromLogs',
  'antigravityHistory',
  'updateCheck',
  'previewReleases',
  'editorSettings',
  'outboundRecording',
];

// The loaded settings: DEFAULTS overlaid with the file, plus what is worked out from them.
// resolvedLocale and resolvedExtensions are set later by main.js.
/**
 * @typedef {typeof DEFAULTS & {
 *   file: string,
 *   needsAgentChoice: boolean,
 *   unsetApprovals: string[],
 *   devCodeServerDir: string,
 *   resolvedExtensionsDir: string,
 *   resolvedLocale?: string,
 *   resolvedExtensions?: string[],
 *   releaseAgeOverrides?: Record<string, number>,
 * }} Config
 */

function configFile(appDir, userDataDir, isPackaged) {
  if (process.env.WORKTABS_CONFIG) return process.env.WORKTABS_CONFIG;
  return isPackaged ? path.join(userDataDir, 'config.json') : path.join(appDir, 'config.local.json');
}

/** @returns {Config} */
function loadConfig(appDir, userDataDir, isPackaged) {
  const file = configFile(appDir, userDataDir, isPackaged);
  let user = {};
  if (fs.existsSync(file)) user = JSON.parse(fs.readFileSync(file, 'utf8'));
  // devCodeServerDir and resolvedExtensionsDir are filled in below.
  const config = /** @type {Config} */ ({ ...DEFAULTS, ...user, file });
  // Copies, so adding a repository never changes DEFAULTS.
  config.repos = [...config.repos];
  config.repoSources = [...config.repoSources];
  config.persistentSshHosts = Array.isArray(user.persistentSshHosts)
    ? user.persistentSshHosts.filter(host => typeof host === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(host)).map(host => host.toLowerCase())
    : [];
  const hosted = Array.isArray(user.hostedSshHosts) ? user.hostedSshHosts : [];
  config.hostedSshHosts = config.persistentSshHosts.filter(alias =>
    hosted.some(host => typeof host === 'string' && host.toLowerCase() === alias));
  config.ignoredRepoSources = Array.isArray(config.ignoredRepoSources) ? config.ignoredRepoSources.filter((source) => typeof source === 'string') : [];
  // Read the user's choices before filling in Claude for older profiles. A saved
  // session predating the agent settings must still restore without a prompt. A branchAgent left
  // from before #517 is ignored: Settings always saved it with agents and defaultAgent.
  const configuredAgents = extensionAgents(Array.isArray(user.extensions) ? user.extensions : []);
  config.needsAgentChoice = !user.agents?.length && !user.defaultAgent
    && !configuredAgents.length
    && !fs.existsSync(path.join(userDataDir, 'tabs.json'));
  // A compatibility default is not a choice for an agent the user has yet to enable.
  config.unsetApprovals = ['permissionMode', 'codexApprovalMode'].filter(key => !Object.hasOwn(user, key));
  config.agents = normalizeAgents(config.agents);
  // Before the agent picker supported Antigravity, users enabled it as an extra extension.
  if (configuredAgents.includes('antigravity') && !config.agents.includes('antigravity')) config.agents.push('antigravity');
  config.defaultAgent = normalizeAgent(config.defaultAgent, config.agents);
  config.codexApprovalMode = normalizeCodexApproval(config.codexApprovalMode);
  config.editorSettings = editorOverrides(config.editorSettings);
  config.minimumReleaseAge = normalizeReleaseAge(user.minimumReleaseAge);
  // Which of them the file sets itself, for Settings to tell them from the defaults.
  config.releaseAgeOverrides = releaseAgeOverrides(user.minimumReleaseAge);
  config.extensions = extensionListForAgents(config.agents, config.extensions);
  config.previewReleases = user.previewReleases === true;
  config.stalledDays = stalledDays(config.stalledDays);
  config.usageFromLogs = user.usageFromLogs === true;
  config.antigravityHistory = user.antigravityHistory === true;
  config.outboundRecording = config.outboundRecording === true;
  config.githubHosts = Array.isArray(config.githubHosts) ? [...config.githubHosts] : [];
  config.hiddenGithubOwners = Array.isArray(config.hiddenGithubOwners) ? config.hiddenGithubOwners.filter((owner) => typeof owner === 'string') : [];
  // Development only (docs/development.md): a code-server and an extensions folder that scripted
  // checks bring along, used as they are, without a download or a SHA-256 check. A settings file
  // has no say in either.
  config.devCodeServerDir = process.env.WORKTABS_CODE_SERVER_DIR || '';
  config.resolvedExtensionsDir = process.env.WORKTABS_EXTENSIONS_DIR || path.join(userDataDir, 'extensions');
  if (process.env.WORKTABS_CONTROL_PORT) config.controlPort = Number(process.env.WORKTABS_CONTROL_PORT);
  return config;
}

// Resolve the containing directory at each hop. A linked settings file can
// name a new file, so realpath on the entire path would fail on first save.
function settingsTarget(file) {
  const seen = new Set();
  while (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const link = path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
    if (seen.has(link)) throw new Error('Circular settings link');
    seen.add(link);
    const target = fs.readlinkSync(link);
    if (target.endsWith(path.sep) || target.endsWith('/')) throw new Error('Settings must name a file');
    const dest = path.isAbsolute(target) ? target : path.dirname(link) + path.sep + target;
    file = path.join(fs.realpathSync.native(path.dirname(dest)), path.basename(dest));
  }
  return file;
}

// Writes settings back to the config file (creating it if needed): the user-editable ones, or
// only `keys`. codeServerVersion is written only by an update, so that until then a newer app
// brings its own tested version.
function saveConfig(config, keys = SAVED_KEYS) {
  let current = {};
  const file = settingsTarget(config.file);
  if (fs.existsSync(file)) current = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Move the legacy extra to agents when either list changes. Otherwise editing extras
  // would lose the choice, or clearing the checkbox would re-enable it at the next launch.
  if ((keys.includes('agents') || keys.includes('extensions')) && Array.isArray(current.extensions)) {
    const id = AGENTS.antigravity.extension.toLowerCase();
    const extras = current.extensions.filter(value => String(value).toLowerCase() !== id);
    if (extras.length !== current.extensions.length) {
      current.extensions = extras;
      current.agents = config.agents;
    }
  }
  for (const key of keys) {
    if (keys === SAVED_KEYS && config.unsetApprovals?.includes(key) && config[key] === DEFAULTS[key]) continue;
    current[key] = config[key];
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
}

// The keys Settings can set in minimumReleaseAge, and the most days it takes (#414).
const RELEASE_AGE_KEY = /^(default|code-server|[a-z0-9-]+\.[a-z0-9-]+)$/;
const MAX_RELEASE_AGE = 365;

// Sets `key` of minimumReleaseAge to `value` days, or back to its default for null, in the file
// as it is now, keeping everything else in it, and then in `config`.
/** @param {Config} config @param {string} key @param {number | null} value */
function saveReleaseAge(config, key, value) {
  key = typeof key === 'string' ? key.toLowerCase() : '';
  if (!RELEASE_AGE_KEY.test(key) ||
      (value !== null && !(Number.isInteger(value) && value >= 0 && value <= MAX_RELEASE_AGE))) {
    throw new Error(t('Enter a whole number of days from 0 to {max}.', { max: MAX_RELEASE_AGE }));
  }
  const file = settingsTarget(config.file);
  const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const next = editReleaseAge(current.minimumReleaseAge, key, value);
  saveConfig({ ...config, minimumReleaseAge: Object.keys(next).length ? next : undefined }, ['minimumReleaseAge']);
  config.minimumReleaseAge = normalizeReleaseAge(next);
  config.releaseAgeOverrides = releaseAgeOverrides(next);
}

module.exports = { DEFAULTS, MAX_RELEASE_AGE, loadConfig, saveConfig, saveReleaseAge };
