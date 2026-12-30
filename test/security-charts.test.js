'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Document } = require('./support/sidebar-dom');

const DAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

// The chart script and the models before it, without the page around it. `t` marks what it translates.
function setup() {
  const document = new Document();
  const context = vm.createContext({ document, Intl, t: (/** @type {string} */ text) => `«${text}»`, module: undefined });
  for (const file of ['../local-date.js', 'usage-model.js', 'security-model.js', 'security-charts.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view', file), 'utf8'), context, { filename: file });
  }
  const el = (/** @type {string} */ tag, /** @type {string | null} */ className, /** @type {unknown} */ text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const charts = context.createSecurityCharts({
    el, bytesNode: (/** @type {number} */ value) => el('span', null, `${value} B`),
    whole: new Intl.NumberFormat('en'), percent: new Intl.NumberFormat('en', { style: 'percent' }), weekday: (/** @type {number} */ index) => DAYS[index],
  });
  const target = (width = 0) => Object.assign(document.createElement('div'), { clientWidth: width });
  return { charts, target };
}

const texts = (/** @type {any[]} */ nodes) => nodes.map((node) => node.textContent);
const bucket = (/** @type {any} */ fields = {}) => ({ ok: 0, closed: 0, rejected: 0, error: 0, total: 0, ...fields });

test('bars fill the width of their card, are named by their counts, and label as many as fit', () => {
  const { charts, target } = setup();
  const items = Array.from({ length: 30 }, (_, i) => bucket({ ok: i, rejected: 1, total: i + 1, name: `d${i}` }));
  const labels = (/** @type {any} */ card) => texts(card.querySelectorAll('text')).filter((/** @type {string} */ text) => text.startsWith('d'));
  const narrow = target(300), wide = target(1600);
  for (const card of [narrow, wide]) charts.bars(card, items, (/** @type {any} */ item) => item.name, 'Per day', 190);
  assert.deepEqual([narrow, wide].map((card) => card.querySelector('svg').getAttribute('width')), ['300', '1600']);
  assert.equal(labels(wide).length, 30);
  assert.ok(labels(narrow).length < 10, String(labels(narrow).length));
  assert.equal(narrow.querySelector('svg').getAttribute('aria-label'), 'Per day');
  assert.equal(narrow.querySelectorAll('g')[2].getAttribute('aria-label'), 'd2: OK 2, CLOSED 0, REJECTED 1, ERROR 0');
  // Drawn again with other rows, the old chart leaves.
  charts.bars(narrow, [bucket()], () => 'none', 'Per day', 190);
  assert.equal(narrow.querySelectorAll('svg').length, 1);
  assert.equal(narrow.querySelectorAll('g').length, 1);
  assert.equal(narrow.querySelectorAll('rect').length, 0);
});

test('the heatmap names its days as it is told, and an empty one stays even', () => {
  const { charts, target } = setup();
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
  const card = target(400);
  charts.heatmap(card, { heat, heatMax: 0 });
  const opacity = () => new Set(card.querySelectorAll('rect').map((/** @type {any} */ rect) => rect.getAttribute('fill-opacity')));
  assert.deepEqual([...opacity()], ['0.07']);
  heat[1][5] = 4;
  charts.heatmap(card, { heat, heatMax: 4 });
  assert.equal(opacity().size, 2);
  assert.ok(texts(card.querySelectorAll('title')).includes('Di 5:00 · 4'));
  assert.equal(card.querySelector('svg').getAttribute('aria-label'), '«Connections by weekday and hour»');
});

test('the donut has an arc per outcome that happened, and shows no shares without any', () => {
  const { charts, target } = setup();
  const card = target();
  charts.donut(card, { final: 4, counts: { ok: 3, closed: 0, rejected: 1, error: 0, handoff: 2 } });
  assert.equal(card.querySelectorAll('.sec-arc').length, 2);
  assert.deepEqual(texts(card.querySelectorAll('li')), ['OK75%', 'CLOSED0%', 'REJECTED25%', 'ERROR0%', '«HANDOFF (apart)»2']);
  charts.donut(card, { final: 0, counts: { ok: 0, closed: 0, rejected: 0, error: 0, handoff: 0 } });
  assert.equal(card.querySelectorAll('.sec-arc').length, 0);
  assert.equal(card.querySelectorAll('li')[0].textContent, 'OK—');
});

test('the lists use the labels they are given, and say what they are told when empty', () => {
  const { charts, target } = setup();
  const card = target();
  charts.shares(card, [{ name: 'a', total: 4 }, { name: 'b', total: 1 }], (/** @type {string} */ name) => name.toUpperCase(), () => 'neutral', 'Nothing');
  assert.deepEqual(texts(card.querySelectorAll('li')), ['A4', 'B1']);
  assert.deepEqual(card.querySelectorAll('s').map((/** @type {any} */ fill) => fill.style.width), ['100%', '25%']);
  charts.shares(card, [], String, () => 'neutral', 'Nothing');
  assert.deepEqual(texts(card.querySelectorAll('li')), ['Nothing']);

  const item = { host: 'a.example', total: 3, ok: 2, closed: 0, rejected: 1, error: 0, handoff: 0, sources: ['app'], measured: 0, unmeasured: 3, up: 0, down: 0 };
  charts.destinations(card, [item], (/** @type {string} */ name) => `from ${name}`, 'Nothing');
  assert.deepEqual(texts(card.querySelectorAll('li')), ['a.examplefrom app3 · «Not measured»']);
  assert.equal(card.querySelector('.sec-stack').getAttribute('aria-label'), 'OK 2, REJECTED 1');
  charts.destinations(card, [], String, 'Nothing');
  assert.deepEqual(texts(card.querySelectorAll('li')), ['Nothing']);
});
