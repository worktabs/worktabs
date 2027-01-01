// The side bar's page as index.html loads it, over a fake DOM and a fake host.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeLocalStorage, pageDocument } = require('./sidebar-dom');

// `agentNames`: agents the page is to know besides those of agent-names.js.
async function loadSidebar({ localStorageValues = {}, host, frames = null, ResizeObserver, agentNames = {} }) {
  if (!('worktreeCounts' in host)) host.worktreeCounts = async () => null;
  const document = pageDocument('sidebar');
  const picker = document.getElementById('project-picker');
  picker.showModal = () => { picker.open = true; };
  picker.close = () => { picker.open = false; };
  const windowListeners = new Map();
  const window = {
    document,
    host,
    innerHeight: 800,
    addEventListener(type, fn) { windowListeners.set(type, [...(windowListeners.get(type) || []), fn]); },
    dispatchEvent(event) { for (const fn of windowListeners.get(event.type) || []) fn(event); },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  // Node timers accept a controller as their receiver, but browser timers reject it.
  const browserTimer = (timer) => function () {
    'use strict';
    if (this !== undefined && this !== window) throw new TypeError('Illegal invocation');
    return timer(...arguments);
  };
  const context = {
    console,
    document,
    window,
    localStorage: makeLocalStorage(localStorageValues),
    // A page that failed to draw leaves its timers, which must not keep the test from ending.
    setTimeout: browserTimer((...args) => setTimeout(...args).unref()),
    clearTimeout: browserTimer(clearTimeout),
    setInterval: browserTimer(() => 0),
    clearInterval: browserTimer(clearInterval),
    // At once, so a test reads what an update rendered; press.test.js covers the frames.
    // With `frames`, they wait there for the test to run them.
    requestAnimationFrame: (fn) => { if (frames) frames.push(fn); else fn(); return 0; },
    // Only when a test gives one, as the fake DOM lays nothing out.
    ...(ResizeObserver ? { ResizeObserver } : {}),
  };
  vm.createContext(context);
  const sidebarDir = path.join(__dirname, '..', '..', 'src', 'sidebar');
  const html = fs.readFileSync(path.join(sidebarDir, 'index.html'), 'utf8');
  // Load the page's scripts together, in its own order, rather than injecting required helpers.
  for (const [, file] of html.matchAll(/<script src="([^"]+)"[^>]*><\/script>/g)) {
    const filename = path.resolve(sidebarDir, file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  Object.assign(vm.runInContext('AGENT_NAMES', context), agentNames);
  await new Promise((resolve) => setImmediate(resolve));
  return { document, window, localStorage: context.localStorage };
}

module.exports = { loadSidebar };
