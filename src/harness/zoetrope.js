// Zoetrope reads the agents' own transcripts. Only the provider and session ID go to its CLI.
const fs = require('fs');
const path = require('path');
const { install, runBridge } = require('./visualizer-tools');
const { t } = require('../i18n');
const { cleanVersions } = require('./visualizer-cache');
const { zoetrope } = require('../tool-credits').toolCredits;

const VERSION = zoetrope.version;
// SHA-256 of each GitHub release archive and of the program we run from it.
const EXECUTABLES = {
  'win32-x64': '5d6815b828e039fba5a14c4e92e7f03f40752332ce7b22fe5b4b17734cc00348',
  'darwin-arm64': '256d9b06e9aff1f7e1f5c8a108cec4be8ca9cf1b4704cd87822566eb39d276fc',
  'darwin-x64': 'eecd2fd5b0e8fae9b974528143bfad8b2439345cd726a6bc0dd9d68b33282a0f',
  'linux-arm64': 'f8cf93b1625aac93e000c1313f7259e772423274be8c7077507642e06242ed6d',
  'linux-x64': '88342bd8f4eca33da276f635c9b7c934ba0c8471b92df2762a03cc3a8ac07413',
};
const ARCHIVES = {
  'win32-x64': ['x86_64-pc-windows-msvc', '75c7477b3366a97337584d93cec1030b9fbea4c8fd0f8e0b8660be7d455f030c'],
  'darwin-arm64': ['aarch64-apple-darwin', '4b47f7b440a8314a18735a8964a5137ea3ea7c53bde5cca031cf8d1a4c15e413'],
  'darwin-x64': ['x86_64-apple-darwin', '920d506c081dfa621325e994ec45cf490f7572b371f39e56a87b4e8bb6caebd2'],
  'linux-arm64': ['aarch64-unknown-linux-musl', '364142829c15beed1c81695b85433e3994fd8b5b2c49ccd326b3d4722e9f331b'],
  'linux-x64': ['x86_64-unknown-linux-musl', '62e73697984c1228c55367a224598374a241d3638881af88949929ea33eb5bef'],
};

function releaseFor(platform, arch) {
  const asset = ARCHIVES[`${platform}-${arch}`];
  if (!asset) throw new Error(t('Zoetrope is unavailable for this platform.'));
  const [target, hash] = asset;
  const name = `zoetrope-${VERSION}-${target}`;
  const file = name + (platform === 'win32' ? '.zip' : '.tar.gz');
  return { name, hash, executableHash: EXECUTABLES[`${platform}-${arch}`], exe: platform === 'win32' ? 'zoe.exe' : 'zoe',
    url: `https://github.com/${zoetrope.repo}/releases/download/v${VERSION}/${file}` };
}

// The sidebar identifies Codex rows by their store IDs. The CLI takes thread IDs.
// Rank only eligible rows, with the newest session first when activity times tie.
function graphSessions(rows, shown = []) {
  return rows.flatMap((row) => {
    if (row.ephemeral || row.subagent) return [];
    const provider = row.agent === 'codex' ? 'codex' : 'claude';
    const id = provider === 'codex' ? row.threadId : row.id;
    // zoe also accepts prefixes, paths and flags. Only offer complete IDs from this tab.
    if (typeof id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return [];
    const state = row.state === 'done' && !row.unread ? 'idle' : row.state || 'idle';
    const rank = shown.includes(row.id) ? 2 : state === 'working' ? 1 : 0;
    const session = { provider, id, title: (row.title || row.prompt || '').slice(0, 100), state };
    return [{ session, rank, since: row.since || 0 }];
  }).reverse().sort((a, b) => b.rank - a.rank || b.since - a.since).map(({ session }) => session);
}

function releaseOf(manager) {
  return manager.wsl ? releaseFor('linux', manager.arch === 'amd64' ? 'x64' : manager.arch)
    : releaseFor(process.platform, process.arch);
}

// Like code-server, download through the desktop proxy even for a WSL tab.
async function prepareZoetrope(dataDir, manager, ask, net) {
  const exe = await ensureZoetrope(dataDir, manager, ask, net);
  if (exe) await cleanVersions(dataDir, manager, 'zoetrope', releaseOf(manager).name);
  return exe;
}

async function ensureZoetrope(dataDir, manager, ask, net) {
  if (!manager?.codeServerDir) throw new Error(t('Wait for code-server to start, then try again.'));
  const linux = manager.wsl;
  const asset = releaseOf(manager);
  const dir = path.join(dataDir, 'zoetrope');
  const local = path.join(dir, asset.name, asset.exe);
  const remote = `${manager.base}/zoetrope/${asset.name}`;
  if (linux && await manager.exists(`${remote}/zoe`)) return `${remote}/zoe`;
  if (!fs.existsSync(local)) {
    const { response } = await ask({
      project: 'zoetrope', type: 'question', message: t('Download and run Zoetrope {version}?', { version: VERSION }),
      detail: t('Worktabs downloads Zoetrope from GitHub and checks its SHA-256. Zoetrope reads local Claude Code and Codex transcripts, which can include prompts and tool output. It adds no hooks.'),
      buttons: [t('Download and run'), t('Cancel')], cancelId: 1,
    });
    if (response !== 0) return null;
    await install(dir, asset, net);
  }
  if (!linux) return local;
  await linux.writeDirect(`${remote}/LICENSE`, fs.readFileSync(path.join(dir, asset.name, 'LICENSE')));
  await linux.writeDirect(`${remote}/zoe`, fs.readFileSync(local), '755');
  return `${remote}/zoe`;
}

// Run node-pty with the Node it was built for. Passing the bridge source to Node also works
// when Worktabs is in an asar archive or code-server is in a WSL distribution.
function startZoetrope(manager, exe, { provider, id, follow, cols, rows }, output, exit, launch = undefined) {
  return runBridge(manager, 'zoetrope-pty.js', { exe, hash: releaseOf(manager).executableHash,
    dir: manager.codeServerDir, provider, id, follow, cols, rows }, output, exit, launch);
}

module.exports = { graphSessions, prepareZoetrope, releaseFor, startZoetrope };
