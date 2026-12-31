// Builds the files the app needs besides its JavaScript: the Windows wrappers (the C#
// compiler of .NET Framework 4, which comes with Windows), the Rust core with the licenses of
// the crates it links (cargo, see docs/development.md#rust) and the helper extension's VSIX (tar).
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { tarCommand } = require('../src/code-server/install');

const appDir = path.join(__dirname, '..');
const nativeDir = path.join(appDir, 'native');
const windir = process.env.WINDIR || 'C:\\Windows';

function buildWrapper() {
  // Elsewhere the wrapper is JavaScript, which the app writes out when it starts
  // (src/agents/mac-claude-wrap.js); there is nothing to build here.
  if (process.platform !== 'win32') {
    console.log('skipped: native Windows wrappers are built on Windows');
    return;
  }
  const csc = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(csc)) {
    console.error(`csc.exe not found at ${csc}`);
    process.exit(1);
  }
  for (const [name, binary, refs] of [['ClaudeWrap.cs', 'claude-wrap.exe', []], ['CodexWrap.cs', 'codex-wrap.exe', ['-r:System.Web.Extensions.dll']]]) {
    buildWindowsWrapper(csc, name, binary, refs);
  }
}

function buildWindowsWrapper(csc, name, binary, refs) {
  const sources = [name, 'ChildProcess.cs'];
  const output = path.join(nativeDir, binary);
  // Skip when up to date: a running app keeps the exe open, so it could not be replaced anyway.
  if (fs.existsSync(output) && sources.every((source) => fs.statSync(output).mtimeMs >= fs.statSync(path.join(nativeDir, source)).mtimeMs)) {
    console.log(`up to date: ${output}`);
    return;
  }
  execFileSync(
    csc,
    ['-nologo', '-target:exe', '-platform:x64', ...refs, `-out:${binary}`, ...sources],
    { cwd: nativeDir, stdio: 'inherit' },
  );
  console.log(`built ${output}`);
}

// A VSIX is a zip with the extension under extension/. The file is named <id>-<version>.vsix,
// the same as the folder it installs to, so the app can tell whether it is installed.
function buildHelperExtension() {
  const source = path.join(appDir, 'helper-extension');
  const { publisher, name, version } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  const prefix = `${publisher}.${name}-`;
  for (const file of fs.readdirSync(nativeDir)) {
    if (file.startsWith(prefix) && file.endsWith('.vsix')) fs.rmSync(path.join(nativeDir, file));
  }
  const output = path.join(nativeDir, `${prefix}${version}.vsix`);
  // GNU tar, Linux's usual one, does not write zips.
  if (process.platform === 'linux') {
    const zip = new AdmZip();
    zip.addLocalFolder(source, 'extension');
    zip.writeZip(output);
    console.log(`built ${output}`);
    return;
  }
  // Windows' bsdtar cannot rename entries (-s), so the folder is staged as extension/.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-vsix-'));
  try {
    fs.cpSync(source, path.join(staging, 'extension'), { recursive: true });
    execFileSync(tarCommand(), ['--format', 'zip', '-cf', output, 'extension'], {
      cwd: staging,
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  console.log(`built ${output}`);
}

const CORE = process.platform === 'win32' ? 'worktabs-core.exe' : 'worktabs-core';

// In the crate's folder, so rustup takes the toolchain its rust-toolchain.toml names.
function cargo(args) {
  return execFileSync('cargo', [...args, '--locked'], {
    cwd: path.join(nativeDir, 'core'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024,
  });
}

// The core for this machine's platform and architecture, which is what the packaged app runs:
// release.yml and mac.yml build on a runner of each packaged target.
function buildCore() {
  try {
    cargo(['build', '--release']);
  } catch (error) {
    console.error(`cargo build failed (${error.message}). Install Rust: docs/development.md#rust`);
    process.exit(1);
  }
  const output = path.join(nativeDir, CORE);
  fs.copyFileSync(path.join(nativeDir, 'core', 'target', 'release', CORE), output);
  // Stripping can leave the linker's ad-hoc signature invalid, and Apple silicon runs nothing
  // unsigned. electron-builder signs the app again around it.
  if (process.platform === 'darwin') execFileSync('codesign', ['--force', '--sign', '-', output], { stdio: 'inherit' });
  console.log(`built ${output}`);
  writeCoreLicenses();
}

// The license texts of every crate linked into the core (not the build-time macros), which the
// MIT, Apache-2.0 and Unicode licenses ask to ship with the binary.
function writeCoreLicenses() {
  const linked = new Set(cargo(['tree', '-e', 'normal,no-proc-macro', '--prefix', 'none', '--format', '{p}'])
    .split(/\r?\n/).map((line) => line.replace(/ \(.*$/, '').trim()).filter(Boolean));
  const { packages } = JSON.parse(cargo(['metadata', '--format-version', '1']));
  const sections = packages
    .filter((pkg) => linked.has(`${pkg.name} v${pkg.version}`) && pkg.name !== 'worktabs-core')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((pkg) => {
      const dir = path.dirname(pkg.manifest_path);
      const files = fs.readdirSync(dir).filter((file) => /^(licen[cs]e|copying|notice)/i.test(file)).sort();
      const texts = files.map((file) => `--- ${file} ---\n${fs.readFileSync(path.join(dir, file), 'utf8').trim()}`);
      return [`=== ${pkg.name} ${pkg.version} (${pkg.license}) ${pkg.repository || ''}`.trim(), ...texts].join('\n\n');
    });
  const output = path.join(nativeDir, 'worktabs-core-licenses.txt');
  fs.writeFileSync(output, `Crates linked into worktabs-core, with their licenses.\n\n${sections.join('\n\n')}\n`);
  console.log(`wrote ${output} (${sections.length} crates)`);
}

buildWrapper();
buildCore();
buildHelperExtension();
