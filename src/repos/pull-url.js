// The address of a pull request on GitHub or a GitHub Enterprise server, as agents record it. It
// comes from files and output that Worktabs does not write, and a click opens it, so only an address
// of exactly this form is taken.
const PULL_URL = /^https:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?)\/([\w-]+)\/([\w.-]+)\/pull\/([1-9]\d{0,8})$/i;
const MAX_LENGTH = 300;

/**
 * @param {unknown} text
 * @returns {{ url: string, host: string, repo: string, name: string, number: number } | null}
 *   `repo`: owner/name. `name`: the repository's alone.
 */
function parsePullUrl(text) {
  if (typeof text !== 'string' || text.length > MAX_LENGTH) return null;
  const [, host, owner, name, number] = PULL_URL.exec(text) || [];
  if (!host) return null;
  const url = `https://${host.toLowerCase()}/${owner}/${name}/pull/${number}`;
  // As a browser reads it too: not a port past the last, a number for a host, or `..` for a name.
  if (!URL.canParse(url) || new URL(url).href !== url) return null;
  return {
    url,
    host: host.toLowerCase(), repo: `${owner}/${name}`, name, number: Number(number),
  };
}

// GitHub takes owners and repositories in any case.
const pullKey = (/** @type {string} */ url) => url.toLowerCase();

module.exports = { parsePullUrl, pullKey };
