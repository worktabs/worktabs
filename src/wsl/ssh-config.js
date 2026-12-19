// The SSH hosts the Locations pane in Settings offers (#367): the `Host` aliases in
// ~/.ssh/config, following `Include`. Reading the file only lists names; a host is connected to
// only after it is chosen (see ssh.js). Runs no Electron code, so the tests can load it.
const fs = require('fs');
const os = require('os');
const path = require('path');

// The aliases Worktabs accepts in "ssh:<alias>" (ALIAS in ssh.js).
const ALIAS = /^[a-z0-9][a-z0-9._-]*$/i;
// OpenSSH stops at 16 nested includes (READCONF_MAX_DEPTH); a loop must not run forever.
const MAX_DEPTH = 16;
// A config file is small; anything larger is not one.
const MAX_BYTES = 1024 * 1024;

/**
 * The words of a config line as OpenSSH splits them: by spaces or tabs, a "=" after the keyword,
 * double quotes around a word with spaces, and "#" starting a comment at the start of a word.
 * @param {string} line
 * @returns {string[]}
 */
function words(line) {
  const out = [];
  const text = line.replace(/^\s*(\S+?)\s*=\s*/, '$1 ');
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length || text[i] === '#') break;
    if (text[i] === '"') {
      const end = text.indexOf('"', i + 1);
      out.push(text.slice(i + 1, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end + 1;
    } else {
      let j = i;
      while (j < text.length && !/\s/.test(text[j])) j++;
      out.push(text.slice(i, j));
      i = j;
    }
  }
  return out;
}

/**
 * What one config file says, in order: the patterns of its `Host` lines, and the paths of its
 * `Include` lines (as written).
 * @param {string} text
 * @returns {{ kind: 'host' | 'include', values: string[] }[]}
 */
function parseSshConfig(text) {
  const entries = [];
  for (const line of String(text).split(/\r?\n/)) {
    const [keyword, ...values] = words(line);
    if (!keyword || !values.length) continue;
    const key = keyword.toLowerCase();
    if (key === 'host' || key === 'include') entries.push({ kind: key, values });
  }
  return entries;
}

// Whether a Host pattern names one host: no wildcard and no negation.
const isPlainHost = (pattern) => !/[*?!]/.test(pattern);

/**
 * The files an Include path names, as OpenSSH finds them: `~` is the home folder, a path that is
 * not absolute is under ~/.ssh, and "*", "?" and "[...]" match names in any part of it (glob(3),
 * in name order).
 * @param {string} pattern
 * @param {{ home: string, readdir: (dir: string) => string[], api: typeof path }} deps
 * @returns {string[]}
 */
function includeFiles(pattern, { home, readdir, api }) {
  let full = pattern;
  if (full === '~' || /^~[\\/]/.test(full)) full = api.join(home, full.slice(1));
  else if (!api.isAbsolute(full)) full = api.join(home, '.ssh', full);
  const { root } = api.parse(full);
  const parts = full.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let found = [root];
  for (const part of parts) {
    if (!/[*?[]/.test(part)) {
      found = found.map((dir) => api.join(dir, part));
      continue;
    }
    const match = globPart(part);
    found = found.flatMap((dir) => {
      let names;
      try {
        names = readdir(dir);
      } catch {
        return [];
      }
      return names.filter((name) => !name.startsWith('.') && match.test(name)).sort().map((name) => api.join(dir, name));
    });
  }
  return found;
}

// A RegExp for one path part with glob wildcards.
function globPart(part) {
  let source = '';
  for (let i = 0; i < part.length; i++) {
    const c = part[i];
    if (c === '*') source += '[^/\\\\]*';
    else if (c === '?') source += '[^/\\\\]';
    else if (c === '[') {
      const end = part.indexOf(']', i + 1);
      if (end < 0) source += '\\[';
      else {
        const body = part.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\');
        source += `[${body}]`;
        i = end;
      }
    } else source += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

/**
 * The aliases of the `Host` entries in the user's SSH config that name one host (no wildcard or
 * negation) and that Worktabs accepts as "ssh:<alias>", lowercase as ssh.js keeps them, each
 * once, in the order the files list them. Includes are followed where they appear. A missing
 * config gives no hosts; a file that cannot be read is passed over.
 * @param {{ home?: string, readFile?: (file: string) => string, readdir?: (dir: string) => string[], platform?: string }} [deps]
 * @returns {string[]}
 */
function readSshHosts({ home = os.homedir(), platform = process.platform,
  readFile = (file) => {
    if (fs.statSync(file).size > MAX_BYTES) throw new Error('too large');
    return fs.readFileSync(file, 'utf8');
  },
  readdir = (dir) => fs.readdirSync(dir) } = {}) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const hosts = new Map();
  const visit = (file, depth) => {
    if (depth > MAX_DEPTH) return;
    let text;
    try {
      text = readFile(file);
    } catch {
      return;
    }
    for (const { kind, values } of parseSshConfig(text)) {
      if (kind === 'include') {
        for (const pattern of values) for (const found of includeFiles(pattern, { home, readdir, api })) visit(found, depth + 1);
        continue;
      }
      for (const pattern of values) {
        const alias = pattern.toLowerCase();
        if (isPlainHost(pattern) && ALIAS.test(alias) && !hosts.has(alias)) hosts.set(alias, alias);
      }
    }
  };
  visit(api.join(home, '.ssh', 'config'), 0);
  return [...hosts.values()];
}

module.exports = { includeFiles, parseSshConfig, readSshHosts, words };
