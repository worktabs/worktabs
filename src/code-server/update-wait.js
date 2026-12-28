const { t, listText } = require('../i18n');

// What an update's card says while tabs hold it up. `busy`: the names of all those tabs.
// `unobserved`: the ones among them where Codex may be working out of Worktabs' sight, which only
// closing settles. `wait`: what to say of the others. Each reason shows only if a tab has it (#661).
/**
 * @param {string[]} busy
 * @param {string[]} unobserved
 * @param {string} wait
 */
function waitDetail(busy, unobserved, wait) {
  const lines = busy.length > unobserved.length ? [wait] : [];
  if (unobserved.length) lines.push(t('Close the tabs where Worktabs cannot see whether Codex is working: {tabs}', { tabs: listText(unobserved) }));
  return lines.join('\n');
}

module.exports = { waitDetail };
