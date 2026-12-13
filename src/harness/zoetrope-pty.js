// Standalone, run with code-server's Node on the same host as the transcripts. It needs
// no extension or editor terminal. Only Zoetrope's terminal bytes go to stdout.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const { exe, hash, dir, provider, id, follow, cols, rows } = JSON.parse(process.argv[1]);
const digest = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
if (digest !== hash) throw new Error('Invalid Zoetrope executable');
const pty = require(path.join(dir, 'lib', 'vscode', 'node_modules', 'node-pty'));
const term = pty.spawn(exe, ['--provider', provider, id, ...(follow ? ['--follow'] : [])], {
  cwd: path.dirname(exe), cols, rows, name: 'xterm-256color',
  env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor',
    CODEX_HOME: process.env.CODEX_HOME || path.join(os.homedir(), '.codex') },
});
term.onData((data) => process.stdout.write(data));
term.onExit(({ exitCode }) => process.exit(exitCode));

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'resize') term.resize(message.cols, message.rows);
  if (message.type === 'input') term.write(message.data);
});
// EOF also covers the desktop process exiting unexpectedly.
input.on('close', () => term.kill());
