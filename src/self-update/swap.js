// The swap that runs after the app quits: wait for it and for everything started from its folder
// to exit, move the app aside, move the new one into its place, and start it. Windows does not
// let a folder be renamed while a program in it runs (claude-wrap.exe runs for every
// conversation), so it cannot happen while the app runs. It is a script of the system's own
// shell, as neither version of the app can run while their folders are renamed.
//
// The script writes { version, ok, error } to `result` for the next start to show. On Windows it
// adds { step, log, processes } for updates.log (readSwapResult).

const { LINUX_EXE } = require('./target');

const POWERSHELL = String.raw`
$ErrorActionPreference = 'Stop'
# The values (swapCommand), which the app it starts does not get.
$values = $env:WORKTABS_SWAP | ConvertFrom-Json
Remove-Item -LiteralPath Env:WORKTABS_SWAP
$AppPid = $values.pid; $AppDir = $values.appPath; $Staged = $values.staged; $Container = $values.container
$Old = $values.old; $Version = $values.version; $Result = $values.result; $Relaunch = $values.relaunch; $Tries = $values.tries; $Wait = $values.wait
# What the next start writes to updates.log (readSwapResult): the step that failed, what happened
# when, and the processes still running from the app's folder. Lines are prefixed with the time
# since the swap started, which gives how long each wait took.
$Step = ''; $Log = New-Object Collections.ArrayList; $Procs = New-Object Collections.ArrayList
$Clock = [Diagnostics.Stopwatch]::StartNew()
function Note($text) { try { [void]$Log.Add("$($Clock.ElapsedMilliseconds) ms: $text") } catch {} }
function Write-Result($ok, $message) {
  $out = @{ version = $Version; ok = $ok; error = $message }
  $json = $out | ConvertTo-Json -Compress
  # The diagnostics never take the place of the result.
  try { $out.step = $Step; $out.log = $Log; $out.processes = $Procs; $json = $out | ConvertTo-Json -Compress -Depth 4 } catch {}
  Set-Content -LiteralPath $Result -Value $json -Encoding UTF8
}
function Move-Retrying($from, $to) {
  # Antivirus and the search indexer hold files for a moment after a program exits. A rename
  # moves the whole folder or nothing. Move-Item moves the files one by one when the folder
  # cannot be renamed, stops at the one held, and on the next try moves the rest into the
  # half-filled destination, which leaves neither version whole.
  for ($i = 1; $i -lt $Tries; $i++) {
    try { [IO.Directory]::Move($from, $to); return } catch { Start-Sleep -Milliseconds 500 }
  }
  try { [IO.Directory]::Move($from, $to) } catch { throw $_.Exception.GetBaseException() }
}
function Start-App {
  if ($Relaunch) { Start-Process -FilePath (Join-Path $AppDir 'Worktabs.exe') -WorkingDirectory $AppDir }
}
function Fail($message) {
  Write-Result $false $message
  Remove-Item -LiteralPath $Container -Recurse -Force -ErrorAction SilentlyContinue
  Start-App
  exit 1
}
function Alive { try { [bool](Get-Process -Id $AppPid -ErrorAction SilentlyContinue) } catch { 'unknown' } }
# The start time tells processes started during the swap from those left over.
Note "started $((Get-Date).ToUniversalTime().ToString('o')), app pid $AppPid running: $(Alive)"
$Step = 'wait'
try { Wait-Process -Id $AppPid -Timeout $Wait -ErrorAction SilentlyContinue } catch {}
Note "app running after its wait: $(Alive)"
$prefix = $AppDir.TrimEnd('\') + '\'
$deadline = (Get-Date).AddSeconds($Wait)
while ($true) {
  $left = @(Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
  if ($left.Count -eq 0) { break }
  if ((Get-Date) -gt $deadline) {
    Note "timed out: $($left.Count) processes left in the app folder"
    # Each one, as the app's processes share one name. Of the command line only the Electron
    # process type: the rest holds paths and settings.
    foreach ($p in $left) {
      try {
        $type = $null
        if ($null -ne $p.CommandLine) { $type = ''; if ($p.CommandLine -match '--type=([\w-]+)') { $type = $Matches[1] } }
        $created = $null
        if ($p.CreationDate) { $created = $p.CreationDate.ToUniversalTime().ToString('o') }
        [void]$Procs.Add(@{ name = $p.Name; pid = $p.ProcessId; parent = $p.ParentProcessId; created = $created; type = $type })
      } catch {}
    }
    Fail ('Still running: ' + (($left | ForEach-Object { $_.Name } | Sort-Object -Unique) -join ', '))
  }
  Start-Sleep -Seconds 1
}
Note 'app folder free'
$Step = 'remove-old'
try { if (Test-Path -LiteralPath $Old) { Remove-Item -LiteralPath $Old -Recurse -Force } } catch { Fail $_.Exception.Message }
$Step = 'move-app'
try { Move-Retrying $AppDir $Old } catch { Fail $_.Exception.Message }
Note 'app moved aside'
$Step = 'move-new'
try { Move-Retrying $Staged $AppDir } catch {
  $message = $_.Exception.Message
  try { Move-Retrying $Old $AppDir } catch { $message += ' ' + $_.Exception.Message; $Step = 'move-back' }
  Fail $message
}
Note 'new version moved in'
$Step = ''
# The installer's entry in "Apps & features" shows the version it installed. The new version is
# in place, so a failure here only goes to the log.
try {
  Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {
    $entry = Get-ItemProperty -LiteralPath $_.PSPath
    $location = [string]$entry.InstallLocation
    $uninstall = [string]$entry.UninstallString
    if (($location -and $location.TrimEnd('\') -ieq $AppDir.TrimEnd('\')) -or $uninstall.ToLower().Contains($prefix.ToLower())) {
      Set-ItemProperty -LiteralPath $_.PSPath -Name DisplayVersion -Value $Version
    }
  }
} catch { Note "registry: $($_.Exception.Message)" }
Write-Result $true ''
Start-App
Remove-Item -LiteralPath $Old -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $Container -Recurse -Force -ErrorAction SilentlyContinue
`;

// Without its comments and indentation, as the environment holds at most 32767 characters for
// each value.
const POWERSHELL_TEXT = POWERSHELL.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).join('\n');

// What -EncodedCommand runs: the script, from the environment (swapCommand). Invoke-Expression
// runs it in this scope, so its `exit` ends PowerShell as the script's own would.
const LOADER = Buffer.from(
  '$s = $env:WORKTABS_SWAP_SCRIPT; Remove-Item -LiteralPath Env:WORKTABS_SWAP_SCRIPT; Invoke-Expression $s', 'utf16le',
).toString('base64');

// On macOS and Linux a running program does not hold its folder, so only the app's own exit is waited for.
// Errors are a step's name: sh has no JSON, and the app words them. `open` does not pass this
// environment on, so a separate data folder (WORKTABS_DATA_DIR) goes with --env, and -n starts
// this app even when another copy of Worktabs runs from elsewhere. On Linux `exe` names the program
// in the app's folder, which starts directly and takes this environment. There `mv -T` fails when a
// folder has appeared at the destination, where plain `mv` moves into it: the program started
// would be that folder's, which another user may have made. Nothing starts if the app cannot go back.
const SH = String.raw`
pid=$1 app=$2 staged=$3 container=$4 old=$5 version=$6 result=$7 relaunch=$8 exe=$9
start_app() {
  [ "$relaunch" = 1 ] || return 0
  if [ -n "$exe" ]; then "$app/$exe" > /dev/null 2>&1 < /dev/null &
  elif [ -n "$WORKTABS_DATA_DIR" ]; then open -n --env "WORKTABS_DATA_DIR=$WORKTABS_DATA_DIR" "$app"; else open -n "$app"; fi
}
move() {
  if [ -n "$exe" ]; then mv -T "$1" "$2"; else mv "$1" "$2"; fi
}
finish() {
  printf '{"version":"%s","ok":%s,"error":"%s"}\n' "$version" "$1" "$2" > "$result"
}
fail() {
  finish false "$1"
  rm -rf "$container"
  start_app
  exit 1
}
i=0
while kill -0 "$pid" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -gt 240 ] && fail wait
  sleep 0.5
done
rm -rf "$old"
move "$app" "$old" || fail move
if ! move "$staged" "$app"; then
  move "$old" "$app" || relaunch=0
  fail move
fi
[ -n "$exe" ] || xattr -dr com.apple.quarantine "$app" 2>/dev/null
finish true ""
start_app
rm -rf "$old" "$container"
`;

/**
 * The command that swaps in the staged app, as { command, args, env, verbatim }: `env` goes into
 * its environment, and `verbatim` is spawn's windowsVerbatimArguments.
 * @param {{ platform?: string, pid: number, appPath: string, staged: string, container: string,
 *   old: string, version: string, result: string, relaunch: boolean, script?: string, tries?: number, wait?: number }} options
 *   `script`: on macOS and Linux, the file the shell script was written to (swapScript). `tries`: on
 *   Windows, how many times each folder is renamed before giving up, half a second apart. `wait`: on
 *   Windows, how many seconds it waits for the app, and then for what runs from its folder.
 * @returns {{ command: string, args: string[], env: Record<string, string>, verbatim: boolean }}
 */
function swapCommand({ platform = process.platform, pid, appPath, staged, container, old, version, result, relaunch, script, tries = 60, wait = 120 }) {
  if (platform === 'win32') {
    // Windows PowerShell started without a console (spawn's `detached`) exits at once and runs
    // nothing, and one started with the app's console is in the app's job, which ends it when the
    // app quits. cmd's `start` gives it a console of its own. The script runs from
    // -EncodedCommand: a policy that allows only signed script files does not apply to a command.
    // cmd takes at most 8191 characters, and -EncodedCommand is almost three times as long as
    // what it runs, so the script and its values go in the environment and the command only
    // starts the script. The arguments then need no quoting, and cmd does not read Node's quotes.
    return {
      command: 'cmd.exe',
      args: ['/d', '/c', 'start', '""', '/min', 'powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', LOADER],
      env: {
        WORKTABS_SWAP: JSON.stringify({ pid: Number(pid), appPath, staged, container, old, version, result, relaunch, tries, wait }),
        WORKTABS_SWAP_SCRIPT: POWERSHELL_TEXT,
      },
      verbatim: true,
    };
  }
  return { command: '/bin/sh', args: [script || '', String(pid), appPath, staged, container, old, version, result, relaunch ? '1' : '0', platform === 'linux' ? LINUX_EXE : ''], env: {}, verbatim: false };
}

// The shell script for macOS and Linux, written to a file for /bin/sh.
function swapScript() {
  return SH;
}

/**
 * What the swap wrote, or null when it wrote nothing readable. `details` are the lines for
 * updates.log: empty from the macOS script and from versions before the Windows one recorded them.
 * @param {unknown} text
 * @returns {{ version: string, ok: boolean, error: string, details: string[] } | null}
 */
function readSwapResult(text) {
  let result;
  try { result = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return null; }
  if (!result || typeof result.version !== 'string' || typeof result.ok !== 'boolean') return null;
  return { version: result.version, ok: result.ok, error: typeof result.error === 'string' ? result.error : '', details: swapDetails(result) };
}

// At most this many lines, so a damaged result cannot flood the log.
const MAX_DETAILS = 60;

// One line each, short, without the line breaks that would split an entry of the log.
function oneLine(value, length = 300) {
  return String(value).replace(/\s+/g, ' ').trim().slice(0, length);
}

/**
 * The step that failed, what happened when, and each process left in the app's folder. Whatever
 * is missing or not of its type is "unknown": reading these never hides the result itself.
 * @param {{ ok: boolean, step?: unknown, log?: unknown, processes?: unknown }} result
 * @returns {string[]}
 */
function swapDetails(result) {
  try {
    const lines = [];
    if (!result.ok && typeof result.step === 'string' && /^[a-z-]+$/.test(result.step)) lines.push(`failed at: ${result.step}`);
    // PowerShell writes a list of one as the item itself.
    const list = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);
    for (const line of list(result.log)) if (typeof line === 'string' && line.trim()) lines.push(oneLine(line));
    const text = (value) => (typeof value === 'string' && value.trim() ? oneLine(value, 80) : 'unknown');
    const id = (value) => (Number.isSafeInteger(value) && value >= 0 ? String(value) : 'unknown');
    for (const entry of list(result.processes)) {
      const item = entry && typeof entry === 'object' ? entry : {};
      // The executable's name, never a path.
      const name = text(typeof item.name === 'string' ? item.name.replace(/^.*[\\/]/, '') : null);
      // The type is the only part of the command line the script keeps: "" when it has none, and
      // null when the command line could not be read.
      const type = typeof item.type !== 'string' ? 'unknown' : !item.type ? 'none' : /^[\w-]{1,40}$/.test(item.type) ? item.type : 'unknown';
      lines.push(`still running: ${name}, pid ${id(item.pid)}, parent ${id(item.parent)}, started ${text(item.created)}, type ${type}`);
    }
    return lines.slice(0, MAX_DETAILS);
  } catch { return []; }
}

module.exports = { readSwapResult, swapCommand, swapScript };
