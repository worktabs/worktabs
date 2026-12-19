// The minimum release age (#368): code-server and the extensions are offered and installed only
// once a release has been public for some days, so that a compromised release has time to be
// noticed and withdrawn. The rule is "the newest release at least N days old", not "wait until
// the latest is N days old": the agents release almost daily, and the latter would never catch up.
const { AGENTS } = require('../agents/agents');

const DAY = 24 * 60 * 60 * 1000;
// Updating an agent is how new models arrive, so waiting costs more there.
const AGENT_DAYS = 2;
const DEFAULT_DAYS = 7;

/** @typedef {Record<string, number>} ReleaseAge Days by lowercase extension ID, "code-server", and "default". */

/** @returns {ReleaseAge} */
function defaultReleaseAge() {
  /** @type {ReleaseAge} */
  const ages = { default: DEFAULT_DAYS };
  for (const agent of Object.values(AGENTS)) ages[agent.extension.toLowerCase()] = AGENT_DAYS;
  return ages;
}

function days(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

// The `minimumReleaseAge` setting: a number of days for everything, or an object whose keys
// ("default", "code-server", or an extension ID) override the defaults one by one. Values that
// are not a number of days keep the default, so a typo never turns the delay off.
/** @returns {ReleaseAge} */
function normalizeReleaseAge(value) {
  const one = days(value);
  if (one !== null) return { default: one };
  const ages = defaultReleaseAge();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ages;
  for (const [key, each] of Object.entries(value)) {
    const valid = days(each);
    if (valid !== null && key) ages[key.toLowerCase()] = valid;
  }
  return ages;
}

// The days the settings file sets itself, by lowercase key, without the built-in defaults (#414).
// The number form sets every key the defaults name, so it reads the same as the object it becomes
// when Settings changes one of them.
/** @returns {ReleaseAge} */
function releaseAgeOverrides(value) {
  const one = days(value);
  if (one !== null) return Object.fromEntries(Object.keys(defaultReleaseAge()).map((key) => [key, one]));
  /** @type {ReleaseAge} */
  const own = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return own;
  for (const [key, each] of Object.entries(value)) {
    const valid = days(each);
    if (valid !== null && key) own[key.toLowerCase()] = valid;
  }
  return own;
}

// The `minimumReleaseAge` value of the settings file with `key` set to `value` days, or removed
// for null so the built-in default applies again. Every other entry is kept as it was written,
// including ones Worktabs cannot read, so a change in Settings loses nothing the user wrote.
/** @param {unknown} raw @param {string} key @param {number | null} value */
function editReleaseAge(raw, key, value) {
  /** @type {Record<string, unknown>} */
  const next = days(raw) !== null ? { ...releaseAgeOverrides(raw) }
    : raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  for (const each of Object.keys(next)) if (each.toLowerCase() === key) delete next[each];
  if (value !== null) next[key] = value;
  return next;
}

// The days `id` ("code-server" or an extension ID) must have been public. A setting that was
// never normalized (a config made in a test) takes the defaults.
/** @param {{ minimumReleaseAge?: ReleaseAge } | null | undefined} config @param {string} id */
function releaseAgeDays(config, id) {
  const ages = config?.minimumReleaseAge || defaultReleaseAge();
  const own = ages[String(id).toLowerCase()];
  return typeof own === 'number' ? own : ages.default ?? DEFAULT_DAYS;
}

// Whether a release published at `published` (an ISO time) is at least `minimumDays` old. With
// no minimum, any release is; otherwise one whose time is missing or unreadable never is, so a
// registry that stops reporting times holds updates back instead of letting them through.
/** @param {unknown} published @param {number} minimumDays @param {number} now */
function oldEnough(published, minimumDays, now) {
  if (!(minimumDays > 0)) return true;
  const time = typeof published === 'string' ? Date.parse(published) : NaN;
  return Number.isFinite(time) && now - time >= minimumDays * DAY;
}

module.exports = { DAY, defaultReleaseAge, editReleaseAge, normalizeReleaseAge, oldEnough, releaseAgeDays, releaseAgeOverrides };
