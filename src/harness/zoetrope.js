// Zoetrope reads the agents' own transcripts. Only the provider and session ID go to its CLI.
const fs = require('fs');
const path = require('path');
const { downloadPrompt, install, runBridge } = require('./visualizer-tools');
const { t } = require('../i18n');
const { cleanVersions } = require('./visualizer-cache');
const { zoetrope } = require('../tool-credits').toolCredits;

const { version: VERSION, platforms } = require('./visualizers.json').zoetrope;

function releaseFor(platform, arch) {
  const asset = platforms[`${platform}-${arch}`];
  if (!asset) throw new Error(t('Zoetrope is unavailable for this platform.'));
  const { target, archive: hash, executable: executableHash } = asset;
  const name = `zoetrope-${VERSION}-${target}`;
  const file = name + (platform === 'win32' ? '.zip' : '.tar.gz');
  return { name, hash, executableHash, exe: platform === 'win32' ? 'zoe.exe' : 'zoe',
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
    const { response } = await ask(downloadPrompt('zoetrope'));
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
