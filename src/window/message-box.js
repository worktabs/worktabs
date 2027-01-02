// The app's dialogs, which it draws itself (src/dialog/) instead of Electron's
// dialog.showMessageBox: that one is a Windows task dialog, white whatever the VS Code theme or
// Windows' dark mode (electron#22231). What is here is apart from Electron, to be tested.
const path = require('path');
const { t } = require('../i18n');
const pins = require('../harness/visualizers.json');
const { editorFields } = require('../code-server/editor-defaults');
const { PROVIDERS, suggestsBranches } = require('../agents/providers');

const TYPES = ['none', 'info', 'warning', 'error', 'question'];
// Labels of a button that cancels, when cancelId does not say which does (as Electron does),
// lowercase.
const cancelLabels = () => [t('Cancel'), t('No'), 'cancel', 'no'].map((label) => label.toLowerCase());

const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));

// The options of dialog.showMessageBox the app uses, filled in as Electron does: { kind:
// 'message', type, message, detail, buttons, defaultId, cancelId, checkboxLabel,
// checkboxChecked }.
function dialogOptions(options = {}) {
  const buttons = Array.isArray(options.buttons) && options.buttons.length ? options.buttons.map(text) : ['OK'];
  const index = (value) => (Number.isInteger(value) && value >= 0 && value < buttons.length ? value : null);
  const cancels = cancelLabels();
  const labeled = buttons.findIndex((label) => cancels.includes(label.trim().toLowerCase()));
  const checkboxLabel = text(options.checkboxLabel);
  return {
    kind: 'message',
    type: TYPES.includes(options.type) ? options.type : 'none',
    message: text(options.message),
    detail: text(options.detail),
    buttons,
    defaultId: index(options.defaultId) ?? 0,
    cancelId: index(options.cancelId) ?? (labeled >= 0 ? labeled : 0),
    checkboxLabel,
    checkboxChecked: Boolean(checkboxLabel && options.checkboxChecked),
  };
}

const SUBMIT_OR_CANCEL = { defaultId: 0, cancelId: 1, checkboxLabel: '', checkboxChecked: false };

// The dialog that adds a worktree to the repository at `repo` (named `name`), with a form of its
// own (src/dialog/add-worktree.js). `github`: whether the repository is on GitHub, so that the form
// offers issues and pull requests. It waits its turn with the others. Its page answers 0 once it
// has made the worktree; closed without one, it answers 1.
/** @param {{ repo: string, name: string, github: boolean, accountLabel?: string, suggestionAgent?: string }} options */
function worktreeDialog({ repo, name, github, accountLabel, suggestionAgent }) {
  return {
    kind: 'worktree', repo, name, github,
    ...(suggestsBranches(suggestionAgent) ? { suggestionAgent } : {}),
    ...(accountLabel ? { accountLabel } : {}),
    buttons: [t('Create'), t('Cancel')],
    ...SUBMIT_OR_CANCEL,
  };
}

// The page of both clone dialogs (src/dialog/clone.js) answers 0 once the clone has started (or, by
// URL, ended), or the repository was shown in the list; closed without one, it answers 1.

// Asks, where there is no ghq, for the root to clone a repository of the accounts with git under in
// ghq's layout, the first time at a place: `url`: the repository's address on GitHub; `slug`:
// owner/name; `place`: where it goes ('Windows', 'WSL: Ubuntu', or '' on macOS); `root`: the root it
// starts with; `choices`: roots to pick from (count 0 for ~/ghq when it has no repository yet).
/** @param {{ url: string, slug: string, place: string, root: string, choices: { root: string, count: number }[] }} options */
function cloneRootDialog(options) {
  return { kind: 'clone', ...options, buttons: [t('Save and clone'), t('Cancel')], ...SUBMIT_OR_CANCEL };
}

// "Clone repository…": asks for a repository's URL and the place to clone it at (`places`: their
// labels, the first chosen), and for the root too when that place has none yet.
/** @param {string[]} places */
function cloneUrlDialog(places) {
  return { kind: 'clone', mode: 'url', places, buttons: [t('Clone'), t('Cancel')], ...SUBMIT_OR_CANCEL };
}

// The agents the settings page must leave out of something, under `key`, named only when there are
// any: the page itself lists every agent (agent-names.js).
function lacking(key, has) {
  const ids = Object.keys(PROVIDERS).filter((id) => !has(id));
  return ids.length ? { [key]: ids } : {};
}

// The settings dialog returns 0 when saved and 1 when closed without saving. The fields checked here
// are those that loadConfig takes from the settings file unchecked. `extensions`: only those the
// user added, not all of `config.extensions`.
/** @param {import('../config').Config} config
 * @param {{ extensions: string[], appVersion: string, canCheckApp: boolean, systemLanguage: string, section?: string, focus?: string, platform?: string,
 *   antigravityPermissionPreset?: string | null, accountProfiles?: { id: string, agent: string, name: string }[] }} options */
function settingsDialog(config, { extensions, appVersion, canCheckApp, systemLanguage, section, focus, platform = process.platform, accountProfiles, antigravityPermissionPreset = null }) {
  const { idleSuspendMinutes } = config;
  return {
    kind: 'settings',
    agents: config.agents,
    defaultAgent: config.defaultAgent,
    codexApprovalMode: config.codexApprovalMode,
    antigravityPermissionPreset,
    // As the settings file has them: the page shows a value it does not offer as it is.
    permissionMode: text(config.permissionMode),
    locale: text(config.locale),
    unsetApprovals: config.unsetApprovals,
    idleSuspendMinutes: Number.isFinite(idleSuspendMinutes) && idleSuspendMinutes >= 0 ? idleSuspendMinutes : 0,
    stalledDays: config.stalledDays,
    usageFromLogs: config.usageFromLogs,
    antigravityHistory: config.antigravityHistory,
    outboundRecording: config.outboundRecording,
    updateCheck: config.updateCheck !== false,
    previewReleases: config.previewReleases,
    codeServerVersion: text(config.codeServerVersion),
    editorSettings: config.editorSettings,
    platform, appVersion, canCheckApp, systemLanguage, extensions,
    visualizerVersions: Object.fromEntries(Object.entries(pins).map(([id, pin]) => [id, pin.version])),
    ...(section ? { section } : {}),
    ...(focus ? { focus } : {}),
    ...(platform === 'win32' && accountProfiles ? { accountProfiles: accountProfiles.map(({ id, agent, name }) => ({ id, agent, name })) } : {}),
    // Whether accounts are on or not: the page can turn them on.
    ...lacking('noAccounts', (id) => Boolean(PROVIDERS[id].accounts)),
    ...lacking('noBranchNames', suggestsBranches),
    editorFields: editorFields(),
    buttons: [t('Save'), t('Cancel')],
    ...SUBMIT_OR_CANCEL,
  };
}

// A list for a dialog: its first 20 lines, and how many more there are.
function capped(lines, max = 20) {
  return [...lines.slice(0, max), ...(lines.length > max ? [t('and {count} more', { count: lines.length - max })] : [])];
}

// What the confirmation says of the branch's pull request (readPulls in github-queries.js). `held`: it
// was merged at the branch's tip (mergedAtHead in github-queries.js).
function pullLine(pull, held) {
  const { number } = pull;
  if (pull.state === 'merged') {
    return held
      ? t('PR #{number} is merged.', { number })
      : t('PR #{number} is merged, but the tip of the branch is not the last commit of the PR.', { number });
  }
  if (pull.state === 'closed') return t('PR #{number} was closed without merging.', { number });
  return pull.state === 'draft' ? t('PR #{number} is not merged yet (draft).', { number }) : t('PR #{number} is not merged yet (open).', { number });
}

// What the confirmation says of the commits that removing the worktree (and deleting its branch,
// when it has one) would lose.
function lostLine(branch, count) {
  if (count === null) {
    return branch
      ? t('Could not check whether {branch} has commits that no other branch, remote, or tag has. Deleting the branch too may lose them.', { branch })
      : t('Could not check whether there are commits on no branch. Removing the worktree may lose them.');
  }
  if (branch) {
    return count === 1
      ? t('{branch} has 1 commit that no other branch, remote, or tag has. Deleting the branch too loses it.', { branch })
      : t('{branch} has {count} commits that no other branch, remote, or tag has. Deleting the branch too loses them.', { branch, count });
  }
  return count === 1
    ? t('1 commit is on no branch. Removing the worktree loses it.')
    : t('{count} commits are on no branch. Removing the worktree loses them.', { count });
}

// The confirmation of removing the worktree at `folder` (see askToRemoveWorktree in worktree-removal.js), as
// options of dialog.showMessageBox. `branch`: its branch, or null for a detached HEAD; deleting
// it too is offered. `missing`: its folder is gone. `unshared`: the commits only it holds
// (unsharedCommits in worktrees.js). `ignored`: the ignored files only the worktree has
// (ignoredOnlyHere). Either is null when it could not be checked. `pull`: the branch's pull
// request, or null when it has none or it could not be read. `held`: the pull request was merged
// at the branch's tip, so it holds those commits, counted or not, and they cause no warning.
// `open`: the worktree has a tab. Other commits or ignored files to lose, or a failed check for
// them, make it a warning that cancels on Enter. Such commits, or a failed check, also leave the
// branch unticked.
function removalDialog({ folder, branch = null, missing = false, unshared = 0, ignored = [], pull = null, held = false, open = false }) {
  const lost = held ? 0 : unshared;
  const detail = [folder];
  if (branch) detail.push(t('Branch: {branch}', { branch }));
  if (missing) detail.push('', t('The folder is gone. This removes the record of the worktree that git still keeps.'));
  if (pull) detail.push('', pullLine(pull, held));
  if (unshared && held) {
    const words = { branch, count: unshared, number: pull.number };
    detail.push(
      unshared === 1
        ? t('{branch} has 1 commit that no other branch, remote, or tag has, but it is in PR #{number}.', words)
        : t('{branch} has {count} commits that no other branch, remote, or tag has, but all of them are in PR #{number}.', words),
    );
  }
  if (lost !== 0) detail.push('', lostLine(branch, lost));
  if (ignored === null) {
    detail.push('', t('Could not check for gitignored files that are not in the primary or differ from it there. Removing the worktree may lose them.'));
  } else if (ignored.length) {
    detail.push(
      '',
      ignored.length === 1
        ? t('1 gitignored file is not in the primary or differs from it there. Removing the worktree loses it.')
        : t('{count} gitignored files are not in the primary or differ from it there. Removing the worktree loses them.', { count: ignored.length }),
      ...capped(ignored),
    );
  }
  if (open) detail.push('', t('Its tab closes before it is removed.'));
  const warn = lost !== 0 || ignored === null || ignored.length > 0;
  return {
    type: warn ? 'warning' : 'question',
    buttons: [t('Remove'), t('Cancel')],
    defaultId: warn ? 1 : 0,
    cancelId: 1,
    message: t('Remove the worktree {name}?', { name: path.basename(folder) }),
    detail: detail.join('\n'),
    ...(branch ? { checkboxLabel: t('Also delete the branch {branch}', { branch }), checkboxChecked: lost === 0 && ignored !== null } : {}),
  };
}

// What a dialog resolves to when it is not answered with a button: its cancel button.
function canceled(dialog) {
  return { response: dialog.cancelId, checkboxChecked: dialog.checkboxChecked };
}

// Dialogs one at a time, in the order they were asked for: one that comes up while another is
// open waits for it. `show(dialog)` puts a dialog (with an id) in front, `hide()` is called once
// none is left.
class DialogQueue {
  constructor({ show, hide }) {
    this.show = show;
    this.hide = hide;
    this.front = null;
    this.waiting = [];
    this.lastId = 0;
  }

  // The dialog in front, or null.
  get current() {
    return this.front ? this.front.dialog : null;
  }

  // `dialog`: a finished one, not the options of showMessageBox (dialogOptions makes one of them).
  // Resolves { response, checkboxChecked } as dialog.showMessageBox does.
  open(dialog) {
    return new Promise((resolve) => {
      this.lastId += 1;
      this.waiting.push({ dialog: { id: this.lastId, ...dialog }, resolve });
      if (!this.front) this.next();
    });
  }

  // Whether a dialog in front or waiting is one for which `test` holds.
  has(test) {
    return [this.front, ...this.waiting].some((entry) => entry && test(entry.dialog));
  }

  // Answers the dialog in front with the button `response` and brings up the next one. An answer
  // for another dialog (one already canceled) is dropped; a response that is not a button
  // cancels. Returns whether it answered.
  answer(id, response, checkboxChecked) {
    if (!this.front || this.front.dialog.id !== id) return false;
    const { dialog, resolve } = this.front;
    const valid = Number.isInteger(response) && response >= 0 && response < dialog.buttons.length;
    resolve({
      response: valid ? response : dialog.cancelId,
      checkboxChecked: dialog.checkboxLabel ? Boolean(checkboxChecked) : false,
    });
    this.next();
    return true;
  }

  // Cancels the dialog in front and the ones waiting.
  cancelAll() {
    const entries = [this.front, ...this.waiting].filter(Boolean);
    if (!entries.length) return;
    this.front = null;
    this.waiting = [];
    for (const { dialog, resolve } of entries) resolve(canceled(dialog));
    this.hide();
  }

  next() {
    this.front = this.waiting.shift() || null;
    if (this.front) this.show(this.front.dialog);
    else this.hide();
  }
}

module.exports = { DialogQueue, canceled, capped, cloneRootDialog, cloneUrlDialog, dialogOptions, removalDialog, settingsDialog, worktreeDialog };
