// Claude Code's usage limits, as the shared usage modules ask about them (providers.js): the
// tracker that keeps them (usage.js), and how claude is asked for them (usage-refresh.js).
const path = require('path');
const { t } = require('../../i18n');
const { UsageTracker, isSpend } = require('../usage');

function claudeWindows(value, now = Date.now()) {
  const windows = {};
  for (const key of ['five_hour', 'seven_day']) {
    const window = value?.rate_limits?.[key];
    const resetsAt = typeof window?.resets_at === 'string' ? Date.parse(window.resets_at) / 1000 : NaN;
    if (Number.isFinite(window?.utilization) && window.utilization >= 0 && Number.isFinite(resetsAt) && resetsAt * 1000 > now) {
      windows[key] = { utilization: window.utilization / 100, resetsAt: Math.round(resetsAt) };
    }
  }
  return windows;
}

const isPlaces = (value) => Number.isInteger(value) && value >= 0 && value <= 6;

// The amounts of one spend limit, or null. Amounts come in minor units with their number of
// decimal places (USD 100.00 is 10000 and 2). Both are put in the larger of the two, so that they
// are shown with the same number of decimals.
function spendLimit(used, usedPlaces, limit, limitPlaces, currency, reached) {
  // Checked before scaling them, which would turn null or "9" into a number.
  if (!Number.isSafeInteger(used) || !Number.isSafeInteger(limit) || !isPlaces(usedPlaces) || !isPlaces(limitPlaces)) return null;
  const places = Math.max(usedPlaces, limitPlaces);
  const spend = { used: used * 10 ** (places - usedPlaces), limit: limit * 10 ** (places - limitPlaces), places, currency, reached };
  return isSpend(spend) ? spend : null;
}

// The monthly spend limit that accounts with extra usage (Enterprise, and Pro and Max with extra
// usage turned on) have: { used, limit, places, currency, reached }, used and limit in minor units,
// or null when the account has none. `spend` is the newer shape; `extra_usage` is read when spend
// is missing or no longer has the fields read here. The API is experimental: anything unexpected
// gives null, and the footer then shows no row for it.
function claudeSpend(value) {
  const limits = value?.rate_limits;
  const extra = limits?.extra_usage;
  const reached = extra?.spend_limit_reached === true;
  const spend = limits?.spend;
  if (spend && typeof spend === 'object') {
    if (spend.enabled === false) return null;
    const { used, limit } = spend;
    const currencies = [...new Set([used?.currency, limit?.currency].filter((currency) => currency != null))];
    const result = spend.enabled === true && currencies.length < 2 && spendLimit(used?.amount_minor, used?.exponent,
      limit?.amount_minor, limit?.exponent, currencies[0] ?? null, reached);
    if (result) return result;
  }
  if (extra?.is_enabled !== true) return null;
  return spendLimit(extra.used_credits, extra.decimal_places, extra.monthly_limit, extra.decimal_places, extra.currency ?? null, reached);
}

module.exports = {
  // What the footer calls it.
  label: () => t('Claude'),
  // The tracker of one sign-in. The default sign-in's keeps its limits in <dataDir>/usage.json.
  tracker: (dataDir) => new UsageTracker(dataDir ? path.join(dataDir, 'usage.json') : null),
  // A read's arguments keep the user's hooks, MCP servers, tools and settings out of it.
  args: [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--tools', '',
  ],
  // One read's talk with the CLI: `start` sends the first message, `receive` takes each of its
  // messages, and `finish` ends the read with a failure's category or with the result.
  converse({ send, finish, now }) {
    return {
      start: () => send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } }),
      receive(message) {
        if (message.type !== 'control_response') return;
        const response = message.response;
        if (!['init', 'quota'].includes(response?.request_id)) return;
        if (response.subtype !== 'success') return finish(response.request_id === 'init' ? 'initialization' : 'quota-read');
        if (response.request_id === 'init') {
          // Experimental SDK control API used by the installed Claude Code extension.
          send({ type: 'control_request', request_id: 'quota', request: { subtype: 'get_usage', skip_behaviors: true } });
        } else {
          if (response.response?.rate_limits_available !== true) return finish('quota-read');
          finish(null, { windows: claudeWindows(response.response, now()), spend: claudeSpend(response.response) });
        }
      },
    };
  },
  claudeSpend,
  claudeWindows,
};
