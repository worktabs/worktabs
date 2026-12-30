// The main process's IPC channels, as the table registerIpc takes (ipc-routes.js), and the guards
// several channels share. `app` holds the operations they call, from main.js, so tests can call
// the channels with fakes.
const { VIEWS } = require('../views');
const { t } = require('../i18n');
const { toolUrl } = require('../tool-credits');
const { checkedTask } = require('../repos/task');
const { stringList, stringOrNull, withEvent } = require('./ipc-routes');

/**
 * A part of a period the page asks the history for: its two times and the number of a record.
 * @param {unknown} range
 */
function timeRange(range) {
  const value = range && typeof range === 'object' ? /** @type {Record<string, unknown>} */ (range) : {};
  const time = (/** @type {unknown} */ n) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);
  return { since: time(value.since), until: time(value.until), before: time(value.before) };
}

function appIpcRoutes(app) {
  const worktreeReads = new Map();
  // The dialog that adds a worktree answers only for its repository while it is in front. Each
  // resolves { error } when it cannot be done.
  const notAdding = () => ({ error: t('The dialog that adds a worktree is closed') });
  // A dismissed page can still have requests in flight when a new dialog opens.
  const fromDialog = (handler) => withEvent((event, ...args) => {
    if (app.fromDialog(event.sender)) return handler(...args);
  });
  const whileAdding = (handler) => fromDialog((repo, ...args) => (app.addingTo(repo) ? handler(repo, ...args) : notAdding()));
  // The Extensions pane answers only from the Settings dialog while it is open; a failure
  // resolves { error }.
  const fromSettings = (handler) => withEvent(async (event, ...args) => {
    if (!app.fromSettingsDialog(event.sender)) return { error: t('Open Settings first.') };
    try { return await handler(...args); } catch (error) { return { error: error.message }; }
  });

  // The Security view's channels answer only the Harness view's own page (its main frame), never an
  // embedded viewer or another page. Each resolves `otherwise` when the sender may not ask.
  const fromSecurity = (handler, otherwise = null) => withEvent((event, ...args) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !app.isSecurityPage(event.sender)) return otherwise;
    return handler(...args);
  });

  // Reuse the sidebar operations through Settings-only channels. The
  // dialog retains its sender check and cannot choose arbitrary URLs.
  const updateActions = {
    'update:start': () => app.startUpdate(),
    'update:cancel': () => app.cancelUpdate(),
    'update:dismiss': () => app.dismissUpdate(),
    // Of Worktabs itself. The release notes are the release's own page, not one the page names.
    'app-update:start': (confirmedStable) => app.selfUpdate.start(confirmedStable),
    'app-update:restart': () => app.selfUpdate.restart(),
    'app-update:cancel': () => app.selfUpdate.cancel(),
    'app-update:skip': () => app.selfUpdate.skipVersion(),
    'app-update:dismiss': () => app.selfUpdate.dismiss(),
    'app-update:notes': () => {
      const url = app.selfUpdate.state.notesUrl;
      if (url) return app.openExternal(url);
    },
  };

  return {
    // The pages' UI language, asked for by their preloads before the pages' scripts run.
    sync: {
      'i18n:get': () => app.uiLanguage(),
    },
    on: {
      'sidebar:resize': (width) => app.resizeSidebar(width),
      'divider:resize': (width) => app.resizeSplit(width),
      'divider:end': (width) => app.endSplit(width),
      'github:command': withEvent((event, action) => {
        if (event.senderFrame && event.senderFrame === event.sender.mainFrame) return app.githubCommand(event.sender, action);
      }),
      'visualizer:command': withEvent((event, message) => {
        // Embedded tools must never be able to accept a download.
        if (event.senderFrame && event.senderFrame === event.sender.mainFrame) return app.graphCommand(event.sender, message);
      }),
    },
    handle: {
      // ---- Tabs and the side bar
      'hosted:request': withEvent((event, message) => app.hostedRequest(event, message)),
      'tabs:get': () => app.viewState(),
      'tabs:activate': (id) => app.activateTab(id),
      'tabs:close': (id) => app.closeTab(id),
      'tabs:open': (folder) => app.openTab(folder),
      'tabs:tab-menu': (id) => app.showTabMenu(id),
      // A row of the side bar names its open tabs (those it lists under it, collapsed or
      // filtered out too), and closing all of them closes those: the side bar decides which row a
      // tab is under. `repo` is null for the row of the folders outside git.
      'repos:menu': (repo, ids) => app.showRepoMenu(stringOrNull(repo), stringList(ids)),
      'tabs:close-together': (repo, ids) => app.closeTabsTogether(stringList(ids), app.groupName(stringOrNull(repo))),
      // The title bar and the Harness view's repository picker.
      'tools:open': withEvent(async (event, id, action) => {
        if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !app.canOpenToolLink(event.sender)) return;
        const url = toolUrl(id, action);
        if (url) await app.openExternal(url);
      }),
      'header:settings': () => app.openSettingsDialog(),
      'harness:current': () => app.openCurrentHarness(),
      'harness:open': (repo) => app.openHarness(stringOrNull(repo)),
      'harness:close': () => app.closeHarness(),
      'header:view': (view) => (VIEWS.includes(view) ? app.showView(view) : undefined),
      'harness:get': () => app.harnessData(),
      'harness:file': withEvent((event, revision, file) => app.openHarnessFile(event.sender, revision, stringOrNull(file))),
      // ---- The Security view (src/network/security-feed.js)
      'security:open': fromSecurity(() => app.openSecurity()),
      'security:get': fromSecurity(() => app.securitySnapshot()),
      // A part of the history of a period, for the Report tab: two times in milliseconds and the
      // record the part comes before, nothing else.
      'security:history': fromSecurity((range) => app.securityHistory(timeRange(range)), { records: [], before: null }),
      'security:clear-history': fromSecurity(() => app.clearSecurityHistory(), false),
      // Marks new destinations as checked (src/network/new-hosts.js): a host, or all up to a number.
      'security:check-hosts': fromSecurity((choice) => app.checkSecurityHosts(choice)),
      // Approvals and rules (src/network/security-actions.js): a card's id or a row's number, and
      // the choices of the rule dialog. The main process reads the destination itself.
      'security:answer': fromSecurity((id, answer) => app.securityAnswer(id, answer), { answered: 0 }),
      'security:rule-preview': fromSecurity((ref, choice) => app.securityRulePreview(ref, choice), { error: t('The Security view is closed.') }),
      'security:rule-save': fromSecurity((ref, choice, shown) => app.securityRuleSave(ref, choice, shown), { error: t('The Security view is closed.') }),
      'sidebar:add-menu': () => app.showAddMenu(),
      'sidebar:extensions': () => app.openSettingsDialog('extensions'),
      'sidebar:resize-start': () => app.startSidebarResize(),
      'sidebar:resize-end': (width) => app.endSidebarResize(width),
      'sidebar:reset-width': () => app.resetSidebarWidth(),
      'divider:start': () => app.startSplit(),
      'sessions:next': (state) => {
        if (state === 'waiting' || state === 'working') app.revealNext(state);
      },
      'sessions:new-chat': async (folder) => {
        const target = folder === null ? await app.chooseFolder() : folder;
        if (typeof target !== 'string' || !target.trim()) return false;
        return app.newChat(target);
      },
      'sessions:reveal': (tabId, sessionId) => app.revealSession(tabId, sessionId),
      'sessions:respond': (id, action) => app.respondToReveal(id, action),
      'sessions:review-message': (tabId, sessionId) => app.reviewMessage(tabId, sessionId),
      'sessions:archive': (tabId, sessionId) => app.archiveSession(tabId, sessionId),
      'sessions:open-pull': (tabId, sessionId, url) => app.openConversationPull(tabId, sessionId, url),
      'sessions:pulls-menu': (tabId, sessionId) => app.showPullsMenu(tabId, sessionId),
      'sessions:dismiss-children': (tabId, sessionId) => app.dismissQuietChildren(tabId, sessionId),

      // ---- Repositories and worktrees
      // With the worktrees of the last run, for the rows under the expanded repositories until
      // they are read again. The first start, without repos.json, waits for the list.
      'repos:get': async () => app.reposWithWorktrees(),
      'repos:refresh': () => app.refreshReposAgain(),
      // The card that asks about a WSL distribution found installed: scan it or not, or ask again
      // at the next start.
      'repos:answer-distro': (name, scan) => {
        if (typeof name === 'string' && typeof scan === 'boolean') return app.answerDistro(name, scan);
      },
      'repos:put-off-distros': () => app.putOffDistros(),
      // The card of the extensions that could not be installed: × hides it until the next failure.
      'extensions:dismiss-failures': () => app.dismissFailedInstalls(),
      // Resolves { error } with what git said: a rejection reaches the side bar as Electron's
      // "Error invoking remote method ..." with git's whole output. A list that could not be read
      // leaves the last one for the next start: WSL may only have been slow to start.
      'repos:worktrees': async (repo) => {
        // The sidebar can discard a superseded read before git replies. Do the same for the cache.
        const key = repo.toLowerCase();
        const read = app.listWorktrees(repo);
        worktreeReads.set(key, read);
        try {
          const items = await read;
          if (worktreeReads.get(key) === read) app.rememberWorktrees(repo, items);
          return items;
        } catch (error) {
          return { error: app.gitMessage(error) };
        } finally {
          if (worktreeReads.get(key) === read) worktreeReads.delete(key);
        }
      },
      'worktrees:counts': (folder) => typeof folder === 'string' ? app.worktreeCounts(folder).catch(() => null) : null,
      // A worktree row names its repository too: removableWorktree checks it against git's list.
      'worktrees:menu': (folder, repo) => app.showWorktreeMenu(folder, stringOrNull(repo)),
      // The trash button of a worktree row: the same as "Remove worktree…" in its menu.
      'worktrees:remove': (folder, repo) => {
        if (typeof folder === 'string') return app.confirmRemoveWorktree(folder, stringOrNull(repo));
      },
      'worktrees:add-dialog': (repo) => app.addWorktreeDialog(repo),

      // ---- The dialog that adds a worktree
      'worktree:task': whileAdding((repo, text) => app.describeTask(repo, text).catch((error) => ({ error: error.message }))),
      // With the task when it is a pull request: what the branch checks out.
      'worktree:plan': whileAdding((repo, name, task = null) => {
        const checked = checkedTask(task);
        const pull = checked && checked.kind === 'pull' ? checked : null;
        return app.planWorktree(repo, name, pull).catch((error) => ({ error: app.gitMessage(error) }));
      }),
      'worktree:suggest': whileAdding((repo, task) => {
        const checked = checkedTask(task);
        return checked ? app.suggestBranch(repo, checked) : { error: t('Enter an issue, a PR, or what to do') };
      }),
      'worktree:create': whileAdding((repo, name, task) => app.addWorktreeTab(repo, name, checkedTask(task))),

      // ---- The section of the repositories not cloned: each row is named by its address on
      // GitHub, and each owner's by host/owner
      'uncloned:clone': (url) => app.showCloneMenu(url),
      'uncloned:menu': (url) => app.showUnclonedMenu(url),
      'uncloned:owner-menu': (key) => {
        if (typeof key === 'string') app.showOwnerMenu(key);
      },
      // The clone dialog: the root dialog sends the root written, the URL dialog its form. Each
      // resolves { error } when it cannot be done.
      'clone:check': fromDialog((sent) => app.cloneRequests.check(sent)),
      'clone:browse': fromDialog((sent) => app.cloneRequests.browse(sent)),
      'clone:start': fromDialog((sent) => app.cloneRequests.start(sent)),

      // ---- Settings and extensions
      'settings:check-app': fromSettings(() => app.canCheckApp() ? app.selfUpdate.check({ manual: true }) : null),
      'settings:preview-releases': fromSettings((enabled) => {
        if (!app.canCheckApp() || typeof enabled !== 'boolean') return null;
        app.selfUpdate.setPreviewReleases(enabled);
        return { ok: true };
      }),
      'settings:return-to-stable': fromSettings(() => app.canCheckApp() ? app.selfUpdate.check({ manual: true, returnToStable: true }) : null),
      'settings:open-file': fromSettings(app.openConfigFile),
      'settings:save': fromSettings(app.saveSettings),
      'settings:set-multiple-accounts': fromSettings((enabled) => app.setMultipleAccounts(enabled)),
      'settings:edit-account': fromSettings((change) => app.editAccountProfile(change)),
      // "Check for updates at start" on the Extensions and updates page, saved at once.
      'settings:update-check': fromSettings((on) => app.setUpdateCheck(on)),
      // The Locations page. Its rows are saved with Save (settings:save); a root is added at
      // once, and only the folder picked with the picker.
      'sources:state': fromSettings(() => app.sources.state()),
      'sources:browse-root': fromSettings(() => app.sources.browseRoot()),
      // "Add…" under "Repositories added by hand": saved at once, as "Add repository…" is.
      'sources:add-repo': fromSettings(() => app.addRepositoryFromSettings()),
      'sources:add-root': fromSettings((root) => {
        if (typeof root !== 'string') throw new Error(t('Invalid folder.'));
        return app.sources.addRoot(root);
      }),
      // The Local MCP page. Changes are saved at once and resolve with the new state; a token
      // comes back only from the change that issued it.
      'mcp:state': fromSettings(() => app.localMcp.state()),
      'mcp:enable': fromSettings((on) => app.localMcp.enable(on === true)),
      'mcp:agent': fromSettings((agent, changes) => {
        if (typeof agent !== 'string' || !changes || typeof changes !== 'object') throw new Error(t('Invalid agent.'));
        const { enabled, preset, read, exclude } = changes;
        return app.localMcp.agent(agent, {
          ...(typeof enabled === 'boolean' ? { enabled } : {}),
          ...(typeof preset === 'string' ? { preset } : {}),
          ...(typeof read === 'string' ? { read } : {}),
          ...(Array.isArray(exclude) ? { exclude: stringList(exclude) } : {}),
        });
      }),
      'mcp:port': fromSettings((port) => app.localMcp.port(Number(port))),
      'mcp:add': fromSettings((name, preset, read) => app.localMcp.add(String(name), String(preset), String(read))),
      'mcp:update': fromSettings((id, changes) => {
        if (typeof id !== 'string' || !changes || typeof changes !== 'object') throw new Error(t('Invalid client.'));
        const { name, preset, read, exclude } = changes;
        return app.localMcp.update(id, {
          ...(typeof name === 'string' ? { name } : {}),
          ...(typeof preset === 'string' ? { preset } : {}),
          ...(typeof read === 'string' ? { read } : {}),
          ...(Array.isArray(exclude) ? { exclude: stringList(exclude) } : {}),
        });
      }),
      'mcp:rotate': fromSettings((id) => app.localMcp.rotate(String(id))),
      'mcp:remove': fromSettings((id) => app.localMcp.remove(String(id))),
      'mcp:test': fromSettings((id, token) => app.localMcp.test(String(id), typeof token === 'string' && token ? token : null)),
      'mcp:open-file': fromSettings(() => app.localMcp.openFile()),
      'mcp:copy': fromSettings((text) => {
        if (typeof text === 'string' && text.length <= 4096) app.localMcp.copy(text);
      }),
      'mcp:restart': fromSettings(() => app.localMcp.restart()),
      'extensions:list': fromSettings(app.extensionState),
      'extensions:browse': fromSettings(app.browseExtensionSource),
      'extensions:import': fromSettings((keys, target) => app.queueExtensionImports(keys, target)),
      // One extension, by ID; useOpenVsx checks the ID and the target.
      'extensions:open-vsx': fromSettings((id, target, version) => {
        if (typeof id !== 'string' || typeof target !== 'string' || typeof version !== 'string' || !version) throw new Error(t('Invalid extension selection.'));
        return app.useOpenVsx([id], target, [], version);
      }),
      // A configured extension the minimum release age holds back, this once; installHeldExtension
      // checks the ID, the target and that the version is still the newest.
      'extensions:install-held': fromSettings((id, target, version) => app.installHeldExtension(id, target, version)),
      // A newer release of an extension from Open VSX that the last check found waiting, this
      // once; installEarly checks the ID, the target and that the version is still the one shown.
      'extensions:install-early': fromSettings((id, target, version) => app.installEarly(id, target, version)),
      // One entry of minimumReleaseAge: days, or null for its default; saveReleaseAge checks both.
      'extensions:release-age': fromSettings((key, days) => app.setReleaseAge(key, days)),
      // A configured extension whose install failed; retryExtension checks the ID and the target.
      'extensions:retry': fromSettings((id, target) => app.retryExtension(id, target)),
      'extensions:repair': fromSettings(app.repairExtension),
      'extensions:rollback': fromSettings(app.rollbackExtension),
      'extensions:open-code': fromSettings(app.openDesktopCode),
      'extensions:page': fromSettings((id) => {
        if (!/^[a-z0-9-]+\.[a-z0-9-]+$/i.test(id)) throw new Error(t('Invalid extension ID.'));
        return app.openExternal(`https://marketplace.visualstudio.com/items?itemName=${encodeURIComponent(id)}`);
      }),
      'extensions:check': fromSettings(async (target, otherTarget) => {
        await app.checkForUpdates({ compareTargets: [target, otherTarget].filter(Boolean) });
        return app.extensionState(target);
      }),
      // The extra extensions (`extensions`), saved at once. Adding checks the ID and installs it;
      // removing takes an entry of the list out and uninstalls nothing.
      'extensions:add-extra': fromSettings((id) => app.addExtension(id)),
      'extensions:remove-extra': fromSettings((entry) => {
        if (typeof entry !== 'string') throw new Error(t('Invalid extension selection.'));
        return app.removeExtension(entry);
      }),
      'extensions:retry-update': fromSettings(() => app.retryUpdate()),
      'extensions:update': fromSettings(async () => {
        if (!app.updateAvailable()) throw new Error(t('No updates are available.'));
        app.queueUpdate();
        return { queued: true };
      }),

      // ---- GitHub
      'github:get': (folder) => app.repoInfo(folder),
      'github:open': (folder, page) => app.openGithub(folder, page),
      'github:issue': (folder, number) => app.openNumbered(folder, 'issues', number),
      'github:pull': (folder, number) => app.openNumbered(folder, 'pull', number),
      'github:checks': (folder, oid) => app.openChecks(folder, oid),
      // `numbers`: [branch, number] for each branch made from a pull request. `heads`: the
      // commits of the worktrees.
      'github:pulls': (folder, branches, numbers = [], heads = []) => {
        if (!Array.isArray(branches) || !branches.every((branch) => typeof branch === 'string') || !Array.isArray(numbers)) return null;
        if (!Array.isArray(heads) || !heads.every((oid) => typeof oid === 'string')) return null;
        const made = numbers.filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && Number.isInteger(entry[1]) && entry[1] > 0);
        return app.pullRequests(folder, branches, new Map(made), heads);
      },

      ...updateActions,
      'settings:updates': fromSettings(app.settingsUpdates),
      'settings:install-on-quit': fromSettings(() => app.selfUpdate.installOnQuit()),
      ...Object.fromEntries(Object.entries(updateActions).map(([name, action]) => [`settings:${name}`, fromSettings(action)])),

      // ---- The app's dialogs
      'dialog:ready': fromDialog(app.dialogReady),
      'dialog:answer': fromDialog(app.answerDialog),
      // Ctrl+C with nothing selected copies the whole dialog, as Windows' own dialogs do.
      'dialog:copy': fromDialog(app.copyDialog),
    },
  };
}

module.exports = { appIpcRoutes };
