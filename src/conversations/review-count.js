// The number on Review in the header: the changed files of a tab the person has not reviewed yet.
// Not saved: a restart starts without numbers. Reading the changes and the tabs are injected.

// Whether `changes` hold something that `seen` did not: a file edited since, one that was not
// changed, or not deleted, then, or other content staged apart from the file.
function hasNew(changes, seen) {
  const beyond = (kind) => {
    const known = new Set(seen[kind]);
    return changes[kind].some((file) => !known.has(file));
  };
  return changes.changeAt > seen.changeAt || beyond('files') || beyond('deleted') || beyond('staged');
}

// `read(tab)`: the changes of its worktree (readChanges in repos/stalled.js).
// `watching(tab)`: resolves whether the person has all its changes in view (immersive-chat.js).
// `changed` publishes.
function createReviewCount({ tabs, read, watching, changed }) {
  const states = new WeakMap();
  const stateOf = (tab) => {
    if (!states.has(tab)) states.set(tab, { asked: 0, applied: 0, reviewed: null, unreviewed: 0 });
    return states.get(tab);
  };
  const unreviewed = (tab) => states.get(tab)?.unreviewed ?? 0;

  // Starts reading, and returns what takes the result: `reviewed()` says, once it is there,
  // whether the person has seen these changes.
  function start(tab) {
    const state = stateOf(tab);
    const asked = ++state.asked;
    const reading = Promise.resolve().then(() => read(tab)).catch(() => null);
    return async (reviewed = () => false) => {
      const changes = await reading;
      const seenNow = Boolean(changes) && await reviewed();
      if (!changes || asked < state.applied || tabs.get(tab.id) !== tab) return;
      state.applied = asked;
      // Once the worktree is clean, the next change is new whatever was reviewed before.
      if (seenNow || !changes.count) state.reviewed = changes.count ? changes : null;
      const next = changes.count && (!state.reviewed || hasNew(changes, state.reviewed)) ? changes.count : 0;
      if (next === state.unreviewed) return;
      state.unreviewed = next;
      changed();
    };
  }

  // A tab that cannot tell shows the number rather than hide a change.
  const finished = (tab) => start(tab)(() => watching(tab).catch(() => false));
  // A commit made since the number showed clears it.
  const refresh = (tab) => (unreviewed(tab) ? start(tab)() : Promise.resolve());

  return { read: start, finished, refresh, unreviewed };
}

module.exports = { createReviewCount };
