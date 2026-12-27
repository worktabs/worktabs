'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createConnections } = require('../src/network/connections');

const source = { kind: /** @type {const} */ ('workload'), worktree: 'C:/repo-a', repository: 'C:/repo', launch: 'a:1' };
const npm = { protocol: 'https', host: 'registry.npmjs.org', port: 443 };

test('a connection is listed once its destination is known, with its bytes and rates', () => {
  let time = 1000;
  const connections = createConnections({ now: () => time });
  let changes = 0;
  connections.subscribe(() => changes++);
  connections.opened(1, 7, source, false);
  // Before the core read its destination (it may never show its token), it is not shown.
  assert.deepEqual(connections.list(), []);
  connections.bytes(1, [{ conn: 7, up: 5, down: 5 }]);
  assert.equal(changes, 0);
  connections.destination(1, 7, npm, 'connect');
  time = 2000;
  connections.bytes(1, [{ conn: 7, up: 1005, down: 4005 }, { conn: 99, up: 1, down: 1 }, null]);
  assert.deepEqual(connections.list(), [{
    key: '1:7', since: 1000, source: { kind: 'workload', worktree: 'C:/repo-a', repository: 'C:/repo' },
    ...npm, path: 'core-local', kind: 'connect', upstream: false, up: 1005, down: 4005, upRate: 1000, downRate: 4000, pending: false,
  }]);
  time = 2500;
  connections.bytes(1, [{ conn: 7, up: 1505, down: 4005 }]);
  assert.deepEqual([connections.list()[0].upRate, connections.list()[0].downRate], [1000, 0]);
  connections.pending(1, 7, true);
  connections.pending(1, 7, true);
  assert.equal(connections.list()[0].pending, true);
  connections.ended(1, 7);
  connections.ended(1, 7);
  assert.deepEqual(connections.list(), []);
  assert.equal(changes, 5);
});

test('a restarted core numbers its connections again without merging with or keeping the old ones', () => {
  const connections = createConnections({ now: () => 0 });
  connections.opened(1, 1, source, false);
  connections.destination(1, 1, npm, 'connect');
  // The same connection told twice stays one.
  connections.opened(1, 1, source, false);
  connections.opened(1, 2, { kind: 'app' }, true);
  connections.destination(1, 2, { protocol: 'https', host: 'github.com', port: 443 }, 'connect');
  assert.equal(connections.list().length, 2);
  // The first core exits: its connections were reset with it.
  connections.endRun(1);
  assert.deepEqual(connections.list(), []);
  // The next run starts at 1 again; a late report of the old run changes nothing.
  connections.opened(2, 1, source, true);
  connections.destination(2, 1, npm, 'socks');
  connections.bytes(1, [{ conn: 1, up: 999, down: 999 }]);
  connections.ended(1, 1);
  assert.deepEqual(connections.list().map((item) => [item.key, item.up, item.kind, item.upstream]), [['2:1', 0, 'socks', true]]);
  // Numbers that are not connection numbers are ignored.
  connections.opened(2, 'x', source, false);
  connections.destination(2, 'x', npm, null);
  assert.equal(connections.list().length, 1);
});

test('a connection whose end was lost goes when the core\'s stats leave it out or stop', () => {
  let time = 0;
  /** @type {(() => void)[]} */
  const timers = [];
  const connections = createConnections({ now: () => time, schedule: (fn) => timers.push(fn) });
  const open = (/** @type {number} */ conn) => {
    connections.opened(1, conn, source, false);
    connections.destination(1, conn, npm, 'connect');
  };
  open(1);
  open(2);
  time = 1000;
  // Just opened, a connection may be missing from a list the core read a moment before.
  open(3);
  time = 2000;
  // The core lost the end of 2: its stats list only 1, and 3 is too new to judge.
  connections.bytes(1, [{ conn: 1, up: 1, down: 1 }]);
  assert.deepEqual(connections.list().map((item) => item.key), ['1:1', '1:3']);
  // Then every end is lost and the core, with nothing open, stops reporting.
  time = 4000;
  timers.shift()?.();
  assert.equal(connections.list().length, 2, 'reported 2 s ago');
  time = 5100;
  timers.shift()?.();
  assert.deepEqual(connections.list(), []);
  // The stats were only lost: when they list the connections again, they are back.
  time = 7000;
  connections.bytes(1, [{ conn: 1, up: 50, down: 70 }, { conn: 3, up: 1, down: 1 }]);
  assert.deepEqual(connections.list().map((item) => [item.key, item.up]), [['1:1', 50], ['1:3', 1]]);
  // A long silence forgets them; then there is nothing left to check.
  for (time = 10_000; time < 70_000 && timers.length; time += 3000) timers.shift()?.();
  assert.deepEqual(connections.list(), []);
  assert.equal(timers.length, 0, 'nothing kept, nothing to check');
});
