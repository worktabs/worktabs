const assert = require('node:assert/strict');
const test = require('node:test');
const { createReviewCount } = require('../src/conversations/review-count');

// Changes of `count` files, f1 and so on, the last ones `deleted`.
function changed(count, changeAt, deleted = 0) {
  const names = Array.from({ length: count }, (_, i) => `f${i + 1}`);
  return { count, changeAt, files: names.slice(0, count - deleted), deleted: names.slice(count - deleted), staged: [] };
}

function setup() {
  const tab = { id: 't1' };
  const tabs = new Map([['t1', tab]]);
  const reads = [];
  let watching = false;
  let published = 0;
  const count = createReviewCount({ tabs, changed: () => published++, watching: async () => watching,
    read: () => new Promise((resolve, reject) => reads.push({ resolve, reject })) });
  // One read, answered with `changes`.
  const answer = async (run, changes) => {
    const done = run(tab);
    await null;
    reads.shift().resolve(changes);
    await done;
    return count.unreviewed(tab);
  };
  const finished = (changes) => answer(count.finished, changes);
  const review = (changes) => answer((of) => count.read(of)(() => true), changes);
  return { count, tab, tabs, reads, answer, finished, review, watch: (on) => { watching = on; }, published: () => published };
}

test('the number is the changed files, once something is newer or more than what was reviewed', async () => {
  const { finished, review } = setup();
  assert.equal(await finished(changed(0, 0)), 0);
  assert.equal(await finished(changed(3, 10)), 3);
  assert.equal(await review(changed(3, 10)), 0);
  assert.equal(await finished(changed(3, 10)), 0);
  assert.equal(await finished(changed(2, 10)), 0, 'fewer files, none edited since');
  assert.equal(await finished(changed(3, 11)), 3);
  await review(changed(3, 11));
  assert.equal(await finished(changed(4, 0)), 4);
  assert.equal(await finished(changed(0, 0)), 0);
  assert.equal(await finished(changed(1, 5)), 1, 'new again after a commit');
});

test('a reviewed file that is deleted later, or another file in its place, is new', async () => {
  const { finished, review } = setup();
  await review(changed(1, 10));
  assert.equal(await finished(changed(1, 0, 1)), 1);
  await review(changed(1, 0, 1));
  assert.equal(await finished(changed(1, 0, 1)), 0);
  assert.equal(await finished({ count: 1, changeAt: 0, files: [], deleted: ['other'], staged: [] }), 1);
});

test('content staged apart from a reviewed file is new, but not staging the file itself', async () => {
  const { finished, review } = setup();
  const staged = (...blobs) => ({ ...changed(1, 10), staged: blobs.map((blob) => `${blob} f1`) });
  await review(staged());
  assert.equal(await finished(staged('one')), 1);
  await review(staged('one'));
  assert.equal(await finished(staged('one')), 0);
  assert.equal(await finished(staged('two')), 1);
  assert.equal(await finished(staged()), 0);
});

test('changes seen in view are recorded as reviewed', async () => {
  const { finished, watch } = setup();
  watch(true);
  assert.equal(await finished(changed(2, 10)), 0);
  watch(false);
  assert.equal(await finished(changed(2, 10)), 0);
});

test('a commit clears the number when its tab comes to the front', async () => {
  const { count, tab, reads, finished, answer } = setup();
  await count.refresh(tab);
  assert.equal(reads.length, 0, 'nothing to clear');
  await finished(changed(2, 10));
  assert.equal(await answer(count.refresh, changed(0, 0)), 0);
});

test('a slower older read does not overwrite a newer one, and a failed one changes nothing', async () => {
  const { count, tab, reads, published } = setup();
  const first = count.finished(tab);
  const second = count.finished(tab);
  await null;
  reads[1].resolve(changed(5, 2));
  await second;
  reads[0].resolve(changed(1, 1));
  await first;
  assert.equal(count.unreviewed(tab), 5);
  const failed = count.finished(tab);
  await null;
  reads[2].reject(new Error('git'));
  await failed;
  assert.equal(count.unreviewed(tab), 5);
  assert.equal(published(), 1);
});

test('a tab that has closed gets nothing', async () => {
  const { count, tab, tabs, reads } = setup();
  const done = count.finished(tab);
  await null;
  tabs.clear();
  reads[0].resolve(changed(2, 1));
  await done;
  assert.equal(count.unreviewed(tab), 0);
});
