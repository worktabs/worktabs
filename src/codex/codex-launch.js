// Installs a proxy beside each instance, outside the packaged app's asar. It uses code-server's
// node and the selected extension's own CLI, so no separate Codex install is required.
const fs = require('fs');
const path = require('path');
const { shellQuote } = require('../wsl/wsl');
const { t } = require('../i18n');
const { extensionBinary } = require('../agents/agent-cli');

async function prepareCodex({ files, extensionsDir, dir, node, platform = process.platform, arch = process.arch, nativeLauncher, deliveryKey = undefined }) {
  const binary = await extensionBinary({ files, extensionsDir, agent: 'codex', platform, arch });
  if (!binary) return null;
  for (const name of ['codex-wrap.js', 'codex-events.js', 'codex-quota.js', 'codex-delivery.js']) {
    await files.write(files.join(dir, name), await fs.promises.readFile(path.join(__dirname, name), 'utf8'));
  }
  // The delivery key stays the user's own where others can read files (a WSL distribution).
  await files.write(files.join(dir, 'codex-launch.json'), `${JSON.stringify({ node, binary, deliveryKey })}\n`, deliveryKey ? 0o600 : undefined);
  let wrapper;
  if (platform === 'win32') {
    if (!nativeLauncher) throw new Error(t('Codex launcher is missing. Run npm run build:native.'));
    wrapper = files.join(dir, 'codex-wrap.exe');
    await files.write(wrapper, await fs.promises.readFile(nativeLauncher));
  } else {
    wrapper = files.join(dir, 'codex-wrap');
    await files.write(wrapper, `#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(files.join(dir, 'codex-wrap.js'))} "$@"\n`);
    await files.chmod(wrapper, 0o755);
  }
  return wrapper;
}

module.exports = { prepareCodex };
