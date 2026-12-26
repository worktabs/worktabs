const assert = require('node:assert/strict');
const test = require('node:test');
const { createReviewCount } = require('../src/conversations/review-count');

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
  assert.equal(await finished({ count: 0, changeAt: 0 }), 0);
  assert.equal(await finished({ count: 3, changeAt: 10 }), 3);
  assert.equal(await review({ count: 3, changeAt: 10 }), 0);
  assert.equal(await finished({ count: 3, changeAt: 10 }), 0);
  assert.equal(await finished({ count: 2, changeAt: 10 }), 0, 'fewer files, none edited since');
  assert.equal(await finished({ count: 3, changeAt: 11 }), 3);
  await review({ count: 3, changeAt: 11 });
  assert.equal(await finished({ count: 4, changeAt: 0 }), 4);
  assert.equal(await finished({ count: 0, changeAt: 0 }), 0);
  assert.equal(await finished({ count: 1, changeAt: 5 }), 1, 'new again after a commit');
});

test('changes seen in view are recorded as reviewed', async () => {
  const { finished, watch } = setup();
  watch(true);
  assert.equal(await finished({ count: 2, changeAt: 10 }), 0);
  watch(false);
  assert.equal(await finished({ count: 2, changeAt: 10 }), 0);
});

test('a commit clears the number when its tab comes to the front', async () => {
  const { count, tab, reads, finished, answer } = setup();
  await count.refresh(tab);
  assert.equal(reads.length, 0, 'nothing to clear');
  await finished({ count: 2, changeAt: 10 });
  assert.equal(await answer(count.refresh, { count: 0, changeAt: 0 }), 0);
});

test('a slower older read does not overwrite a newer one, and a failed one changes nothing', async () => {
  const { count, tab, reads, published } = setup();
  const first = count.finished(tab);
  const second = count.finished(tab);
  await null;
  reads[1].resolve({ count: 5, changeAt: 2 });
  await second;
  reads[0].resolve({ count: 1, changeAt: 1 });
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
  reads[0].resolve({ count: 2, changeAt: 1 });
  await done;
  assert.equal(count.unreviewed(tab), 0);
});
