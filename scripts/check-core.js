// Checks a built core binary: it starts, answers hello with the protocol version the app speaks,
// and exits when its input closes. CI runs it on the copy inside the packaged app.
// Usage: node scripts/check-core.js <path to worktabs-core>
const { CoreProcess, PROTOCOL_VERSION } = require('../src/network/core-process');

async function main() {
  const exe = process.argv[2];
  if (!exe) throw new Error('usage: node scripts/check-core.js <path to worktabs-core>');
  const core = new CoreProcess({ exe });
  const exited = new Promise((resolve) => core.once('exit', resolve));
  const hello = await core.start();
  core.stop();
  const code = await exited;
  if (code !== 0) throw new Error(`the core exited with ${code}`);
  console.log(`${exe}: protocol ${hello.version} (app ${PROTOCOL_VERSION}), ${hello.capabilities.join(', ')}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
