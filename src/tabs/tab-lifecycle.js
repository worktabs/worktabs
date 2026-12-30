// Tab identity and server ownership live here, apart from Electron. A folder can be reopened
// while its previous start is still waiting on git, installation, or the cookie store.
const { nextActive, openAmong } = require('./tab-close');
const { t } = require('../i18n');
const { TabPorts, accountScope } = require('./tab-ports');
const { standardAccounts } = require('../agents/providers');
const { startupSnapshot } = require('../window/placeholder');
const { oneLine } = require('../util');
const { parseWslPath } = require('../wsl/wsl');

class TabLifecycle {
  constructor(deps) {
    this.deps = deps;
    this.tabs = new Map();
    this.order = [];
    this.activeId = null;
    this.ports = new TabPorts({ idOf: deps.idOf, isOpen: (id) => this.tabs.has(id), accountsOf: id => this.tabs.get(id)?.accountIds });
    this.runs = new Map();
    this.starts = new Map();
    this.restoreIncomplete = false;
    this.quitting = false;
    // The group close in progress: its tabs, and every tab started since it began.
    /** @type {{ tabs: any[], started: Set<any> } | null} */
    this.closingTogether = null;
  }

  current(tab) {
    return Boolean(tab && this.tabs.get(tab.id) === tab);
  }

  currentRun(run) {
    return this.sameRun(run.tab, run);
  }

  // Whether `tab` is as it was with `run` (undefined for none): not closed or reopened under the
  // same ID, and its run not started, ended or replaced since.
  sameRun(tab, run) {
    return this.current(tab) && this.runs.get(tab.id) === run;
  }

  // For work that waits: remembers the run `tab` has now. Call the result after each wait to see
  // whether sameRun still holds.
  /** @param {any} tab @returns {() => boolean} */
  runCheck(tab) {
    const run = this.runs.get(tab.id);
    return () => this.sameRun(tab, run);
  }

  // A persistent stop also takes a run that ended: its start can fail first, or its exit can arrive
  // before the stop is acknowledged.
  sameOrEndedRun(tab, run) {
    return this.sameRun(tab, run) || this.sameRun(tab, undefined);
  }

  notify(save = false) {
    if (save && !this.restoreIncomplete) this.deps.save();
    this.deps.changed();
  }

  lookupRepo(tab) {
    tab.repoLookup = Promise.resolve().then(() => this.deps.lookupRepo(tab)).then((info) => {
      if (this.current(tab)) {
        Object.assign(tab, info);
        // A failed Git command also returns null. Keep the previous group for display
        // without treating it as a verified repository for this session.
        if (info.repo && parseWslPath(tab.folder) && tab.sidebarRepo !== info.repo) {
          tab.sidebarRepo = info.repo;
          this.deps.scheduleSave?.();
        }
        this.deps.used(tab);
        this.notify();
      }
      return info.repo;
    });
    // A suspended tab may never start, but a failed lookup still belongs to its next start.
    tab.repoLookup.catch(() => {});
    return tab.repoLookup;
  }

  // Retry unresolved WSL tabs on an explicit refresh, once the distribution may be ready.
  async refreshWslRepos() {
    await Promise.all([...this.tabs.values()].map(async (tab) => {
      if (tab.repo || !parseWslPath(tab.folder)) return;
      const pending = tab.repoLookup;
      await pending.catch(() => {});
      if (this.current(tab) && !tab.repo && tab.repoLookup === pending) await this.lookupRepo(tab);
    }));
  }

  /**
   * @param {string} folder
   * @param {{ activate?: boolean, start?: boolean, provider?: string }} [options]
   */
  open(folder, { activate = true, start = true, provider } = {}) {
    const resolved = this.deps.resolveFolder(folder);
    const id = this.deps.idOf(resolved);
    if (!this.tabs.has(id)) {
      const tab = { ...this.deps.describe(resolved, provider), id, folder: resolved, server: 'sleeping' };
      this.tabs.set(id, tab);
      this.order.push(id);
      this.deps.mount(tab);
      this.deps.placeholder(tab, 'initial');
      this.lookupRepo(tab);
      Promise.resolve().then(() => this.deps.lookupBranch(tab)).then((branch) => {
        if (!this.current(tab)) return;
        tab.branch = branch;
        this.notify();
      }).catch(() => {});
      if (start) this.start(tab);
    }
    if (activate) this.activate(id);
    else {
      // Only a restore opens without starting; the user did not use that tab.
      if (start) this.use(this.tabs.get(id));
      this.notify(true);
    }
    return id;
  }

  // The user opened, activated or closed the tab.
  use(tab) {
    tab.usedAt = Date.now();
    this.deps.used(tab);
  }

  activate(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const previous = this.tabs.get(this.activeId);
    const now = Date.now();
    if (previous) {
      previous.lastUsed = now;
      if (previous !== tab) {
        this.cancelReveal(previous);
      }
    }
    tab.lastUsed = now;
    this.activeId = id;
    this.deps.activate(tab);
    this.use(tab);
    if (tab.server === 'sleeping' || tab.server === 'stopped') this.start(tab);
    this.notify(true);
  }

  // Keep the tabs for the next session, but release startup gates and ignore late results.
  shutdown() {
    this.quitting = true;
    for (const run of this.runs.values()) run.cancel();
    this.runs.clear();
  }

  start(tab) {
    if (this.quitting || !this.current(tab)) return Promise.resolve();
    if (tab.server === 'starting' || tab.server === 'running') return this.starts.get(tab.id) || Promise.resolve();
    if (!this.deps.canStart(tab)) return Promise.resolve();
    const run = { tab, launched: false };
    run.cancelled = new Promise((resolve) => { run.cancel = resolve; });
    this.runs.set(tab.id, run);
    this.closingTogether?.started.add(tab);
    tab.server = 'starting';
    tab.error = null;
    tab.codexObserved = false;
    tab.codexOff = false;
    delete tab.accountLabel;
    delete tab.claudeDir;
    delete tab.codexHome;
    tab.startup = startupSnapshot(null, { phase: 'starting' });
    this.deps.placeholder(tab, 'starting');
    this.notify();
    const previous = this.starts.get(tab.id) || Promise.resolve();
    const pending = this.startRun(run, previous);
    this.starts.set(tab.id, pending);
    pending.then(() => {
      if (this.starts.get(tab.id) === pending) this.starts.delete(tab.id);
    });
    return pending;
  }

  async startRun(run, previous) {
    const { tab } = run;
    try {
      // Managers stop by tab ID. Do not let an old start's cleanup stop its replacement.
      await previous;
      if (!this.currentRun(run)) return;
      // A start at the gates uses no extensions yet. It can wait for its agent's
      // install here because the update does not wait for it (idleWaitReason).
      tab.preparing = true;
      run.gated = true;
      let account;
      try {
        await Promise.race([this.deps.prepare?.(tab), run.cancelled]);
        if (!this.currentRun(run)) return;
        await Promise.race([tab.repoLookup, run.cancelled]);
        if (!this.currentRun(run)) return;
        if (this.deps.accountOptions) account = await Promise.race([this.deps.accountOptions(tab), run.cancelled]);
      } finally {
        tab.preparing = false;
      }
      run.gated = false;
      if (!this.currentRun(run)) return;
      // A gate can open while an update switches the extensions; the update starts the tab again
      // once it is done (canStart remembers it). Stopped, so that start() takes it then, or when
      // the tab is selected.
      if (!this.deps.canStart(tab)) {
        this.runs.delete(tab.id);
        run.cancel();
        tab.startup = null;
        tab.server = 'stopped';
        this.cancelReveal(tab, 'deferred');
        this.notify();
        return;
      }
      if (!this.currentRun(run)) return;
      // A notification can request a saved conversation before Git resolves the
      // project. Do not start its editor with different client homes.
      if (tab.accountIds && accountScope(tab.accountIds) !== accountScope(account?.accountIds)) {
        throw new Error(t('This tab belongs to another sign-in. Close it and choose the original account in Projects before reopening it.'));
      }
      tab.accountIds = account?.accountIds || standardAccounts();
      tab.accountNames = account?.accountNames;
      tab.codexHome = account?.accountEnv?.CODEX_HOME;
      const manager = run.manager = this.deps.managerFor(tab);
      run.launched = true;
      const report = (stage) => {
        if (!this.currentRun(run) || tab.server !== 'starting') return;
        tab.startup = startupSnapshot(tab.startup, stage);
        this.deps.revealProgress?.(tab, stage.phase);
        if (this.activeId === tab.id) this.deps.startupChanged?.();
      };
      const result = await manager.start(tab.id, tab.folder, this.ports.port(tab.id), {
        ...this.deps.startOptions(tab),
        ...(account?.accountEnv !== undefined && { accountEnv: account.accountEnv }),
        avoid: this.ports.reserved(tab.id),
        owner: run,
        onStage: report,
        onProgress: (detail, progress, amount) => report({ phase: 'progress', detail, progress, amount }),
      });
      if (!this.currentRun(run)) return;
      run.ready = true;
      report({ phase: 'connecting' });
      if (run.exit) throw new Error(this.deps.exitError(run.exit.code));
      this.deps.clearStorage(this.ports.use(tab.id, tab.folder, result.port));
      await this.deps.connect(tab, result);
      if (!this.currentRun(run)) return;
      if (account?.accountLabel) tab.accountLabel = account.accountLabel;
      if (account?.accountEnv?.CLAUDE_CONFIG_DIR) tab.claudeDir = account.accountEnv.CLAUDE_CONFIG_DIR;
      tab.server = 'running';
      result.connected?.();
      this.deps.revealProgress?.(tab, 'running');
      this.deps.save();
      const navigation = this.deps.navigate(tab, manager.folderUrl(result.port, tab.folder));
      this.notify();
      // An aborted load (such as a reload) must also release the overlay.
      Promise.resolve(navigation).then(() => this.cover(run), () => {
        if (this.currentRun(run)) this.showStartup(tab, null);
      });
    } catch (error) {
      if (!this.currentRun(run)) return;
      this.runs.delete(tab.id);
      run.cancel();
      this.cleanup(tab, true, 'startup-failed');
      // A gate that may pass next time (`retryable`: an agent could not come from Open VSX) leaves the
      // tab stopped, which selecting it starts again; other failures are errors.
      tab.server = run.gated && error.retryable ? 'stopped' : 'error';
      tab.error = error.message;
      // The placeholder shows the reason only until the tab starts again or closes (#117).
      this.deps.log?.(`${tab.folder}: could not start: ${oneLine(error)}`);
      this.deps.placeholder(tab, 'error', error.message);
      this.notify();
    } finally {
      // A stop during preparation cannot kill a process that has not been spawned yet.
      if (!this.currentRun(run) && run.launched) run.manager.stop(tab.id);
    }
  }

  showStartup(tab, startup) {
    tab.startup = startup;
    if (this.activeId === tab.id) this.deps.startupChanged?.();
  }

  // The cover comes off a tab whose page has loaded, or stays a little longer over one that is to
  // show in Chat (immersive-chat.js).
  cover(run) {
    const { tab } = run;
    if (!this.currentRun(run)) return;
    const held = this.deps.holdCover?.(tab);
    if (!held) {
      if (tab.startup) this.showStartup(tab, null);
      return;
    }
    const startup = startupSnapshot(tab.startup, { phase: 'chat' });
    this.showStartup(tab, startup);
    // A page loaded again meanwhile has a cover of its own.
    const release = () => {
      if (this.currentRun(run) && tab.startup === startup) this.showStartup(tab, null);
    };
    held.then(release, release);
  }

  // A running tab's page was loaded again, by the app or by VS Code. The first load has its cover.
  reloaded(tab) {
    const run = this.runs.get(tab.id);
    if (!run || tab.server !== 'running' || (tab.startup && tab.startup.stage.phase !== 'chat')) return;
    tab.startup = null;
    this.cover(run);
  }

  exited(id, code, owner) {
    const run = this.runs.get(id);
    if (!run || owner !== run || !this.currentRun(run)) return;
    // Local managers also emit while starting. Let their start reject as a startup error;
    // remember the exit in case a health response arrives just after the process ended.
    if (!run.ready) { run.exit = { code }; return; }
    this.runs.delete(id);
    run.cancel();
    this.cleanup(run.tab, true, 'exited');
    run.tab.server = 'stopped';
    if (run.manager.persistent) {
      run.tab.error = t('SSH disconnected. Select the tab to reconnect. Jobs may still be running on the host.');
      this.deps.placeholder(run.tab, 'disconnected', run.tab.error);
    } else run.tab.error = this.deps.exitError(code);
    this.notify();
  }

  stopRuntime(tab, keepRows) {
    const run = this.runs.get(tab.id);
    if (run?.tab === tab) {
      this.runs.delete(tab.id);
      run.cancel();
      if (run.launched) run.manager.stop(tab.id);
    }
    this.cleanup(tab, keepRows);
  }

  cancelReveal(tab, reason = 'cancelled') {
    if (this.deps.cancelReveal) return this.deps.cancelReveal(tab, reason);
    clearTimeout(tab.revealTimer);
    tab.pendingReveal = null;
  }

  cleanup(tab, keepRows, reason = 'cancelled') {
    delete tab.accountLabel;
    delete tab.claudeDir;
    delete tab.codexHome;
    tab.startup = null;
    this.cancelReveal(tab, reason);
    this.deps.cleanup(tab, { keepRows });
  }

  // Updates use the same stop and cleanup as a restart, without asking a second time.
  stop(tab) {
    if (!this.current(tab)) return;
    this.stopRuntime(tab, true);
    tab.server = 'stopped';
    this.notify();
  }

  async approved(tab, action, force) {
    if (!this.current(tab)) return false;
    const run = this.runs.get(tab.id);
    if (!force && !(await this.deps.confirm(tab, action))) return false;
    return this.sameRun(tab, run);
  }

  async close(id, { force = false } = {}) {
    const tab = this.tabs.get(id);
    // Worktree removal has already authorized a forced close, even if that tab restarted.
    if (!await this.approved(tab, 'close', force)) return;
    try {
      if (this.deps.managerFor(tab)?.persistent && !await this.stopPersistent(tab)) return;
    } catch (error) {
      if (force) throw error;
      this.deps.stopFailed(error);
      return;
    }
    this.closeNow([tab]);
  }

  // A disconnected tab can still own a live editor. Wait for any launch to
  // finish and require an acknowledgement before discarding its local state.
  async stopPersistent(tab) {
    const run = this.runs.get(tab.id);
    await this.starts.get(tab.id);
    if (!this.sameOrEndedRun(tab, run)) return false;
    await this.deps.managerFor(tab).stopPersistentTab(tab.id, tab.folder);
    return this.sameOrEndedRun(tab, run);
  }

  closeNow(tabList) {
    const closing = tabList.filter((tab) => this.current(tab));
    if (!closing.length) return;
    const ids = closing.map((tab) => tab.id);
    // Coming to the front would start an editor that a group close has stopped or is about to stop.
    const asleep = (this.closingTogether?.tabs || []).filter((tab) => tab.server === 'sleeping' || tab.server === 'stopped');
    const next = !ids.includes(this.activeId) ? this.activeId
      : nextActive(this.order, this.activeId, [...ids, ...asleep.map((tab) => tab.id)]);
    this.order = this.order.filter((id) => !ids.includes(id));
    for (const tab of closing) {
      this.tabs.delete(tab.id);
      this.stopRuntime(tab, false);
      this.deps.unmount(tab);
      this.use(tab);
      this.deps.clearStorage(this.ports.close(tab.id, tab.accountIds));
    }
    if (next !== this.activeId) {
      this.activeId = null;
      if (next) this.activate(next);
    }
    this.notify(true);
  }

  // A stop that fails or cannot be confirmed ends the group close. Then only the tabs whose editor
  // stopped close: a tab whose editor may still run must not be forgotten, and the others wait for a retry.
  async closeTogether(ids, name) {
    if (this.closingTogether) return false;
    const selected = openAmong(this.order, ids).map((id) => ({ tab: this.tabs.get(id), run: this.runs.get(id), stopped: false }));
    const tabs = selected.map(({ tab }) => tab);
    this.closingTogether = { tabs, started: new Set() };
    try {
      if (!(await this.deps.confirmTogether(tabs, name))) return false;
      if (!this.deps.canClose()) return false;
      const failure = await this.stopSelected(selected);
      const tabsOf = (which) => selected.filter(which).map(({ tab }) => tab);
      const closed = tabsOf(({ tab, run, stopped }) => this.notRestarted(tab) && (stopped || (!failure && this.sameRun(tab, run))));
      this.closeNow(closed);
      if (!failure) return true;
      const open = ({ tab }) => tab !== failure.failed && this.tabs.has(tab.id);
      this.deps.groupStopFailed({ ...failure, closed,
        restarted: tabsOf((item) => item.stopped && open(item)), untouched: tabsOf((item) => !item.stopped && open(item)) });
      return false;
    } finally {
      this.closingTogether = null;
    }
  }

  // Whether the tab is still the one selected for the group close. Its exit, which can arrive at any
  // time around the stop, does not matter, but a new start does.
  notRestarted(tab) {
    return this.current(tab) && !this.closingTogether.started.has(tab);
  }

  async stopSelected(selected) {
    for (const item of selected) {
      const { tab } = item;
      if (!this.notRestarted(tab) || !this.deps.managerFor(tab)?.persistent) continue;
      try {
        item.stopped = await this.stopPersistent(tab) && this.notRestarted(tab);
      } catch (error) {
        return { failed: tab, error };
      }
      // A tab closed on its own during its stop needs nothing more.
      if (!item.stopped && this.tabs.has(tab.id)) return { failed: tab, error: null };
    }
    return null;
  }

  async suspend(tab, { force = false } = {}) {
    if (!tab || tab.server !== 'running') return;
    const run = this.runs.get(tab.id);
    if (!(await this.approved(tab, 'suspend', force))) return;
    if (!this.sameRun(tab, run) || tab.server !== 'running') return;
    this.stopRuntime(tab, true);
    tab.server = 'sleeping';
    this.deps.placeholder(tab, 'suspended');
    this.notify();
  }

  async restart(tab) {
    if (await this.approved(tab, 'restart', false)) return this.restartNow(tab);
  }

  restartNow(tab) {
    if (!this.current(tab)) return Promise.resolve();
    this.stop(tab);
    return this.start(tab);
  }

  async reload(tab, needed = () => true) {
    if (!(await this.approved(tab, 'reload', false)) || !needed()) return false;
    tab.error = null;
    this.deps.reload(tab);
    this.notify();
    return true;
  }

  snapshot() {
    const accountPorts = this.ports.closedAccounts();
    return {
      ...(accountPorts.length && { accountPorts }),
      tabs: this.order.map((id) => {
        const tab = this.tabs.get(id);
        return { folder: tab.folder, port: this.ports.port(id), sidebarRepo: tab.sidebarRepo,
          ...(accountScope(tab.accountIds) && { accountIds: tab.accountIds }), ...this.deps.metadata(tab) };
      }),
      active: this.tabs.get(this.activeId)?.folder || null,
      ports: this.ports.closed(),
    };
  }

  restore(saved, present) {
    // Leave saves disabled if any step throws. Cleanup can still close partially restored tabs.
    this.restoreIncomplete = true;
    // Share both hits and misses between port cleanup and tab creation.
    // Exact paths preserve case-sensitive lookups. The next restore checks again.
    const presence = new Map();
    const exists = (folder) => {
      if (!presence.has(folder)) presence.set(folder, present(folder));
      return presence.get(folder);
    };
    const gone = this.ports.load(saved, exists);
    for (const entry of saved.tabs || []) {
      const folder = typeof entry === 'string' ? entry : entry.folder;
      if (!exists(folder)) continue;
      const id = this.open(folder, { activate: false, start: false, provider: entry.provider });
      const tab = this.tabs.get(id);
      tab.sidebarRepo = this.deps.restoredWslRepo?.(tab.folder, entry.sidebarRepo);
      if (entry.accountIds || entry.conversations?.length) tab.accountIds = entry.accountIds || standardAccounts();
      this.deps.restoreMetadata(tab, entry);
    }
    const active = saved.active && this.tabs.get(this.deps.idOf(saved.active));
    const id = active?.id || this.order[0];
    if (id) this.activate(id);
    this.deps.clearStorage(gone);
    this.restoreIncomplete = false;
    // Publish once even if all saved folders disappeared.
    this.deps.save();
  }
}

module.exports = { TabLifecycle };
