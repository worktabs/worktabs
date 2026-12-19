// The minimum release age setting and the rule that decides whether a release is old enough (#368).
const assert = require('node:assert/strict');
const test = require('node:test');
const { DAY, defaultReleaseAge, normalizeReleaseAge, oldEnough, releaseAgeDays } = require('../src/code-server/release-age');

test('the agents wait two days and everything else, code-server included, a week', () => {
  assert.deepEqual(defaultReleaseAge(), { default: 7, 'anthropic.claude-code': 2, 'openai.chatgpt': 2 });
  const config = { minimumReleaseAge: normalizeReleaseAge(undefined) };
  assert.equal(releaseAgeDays(config, 'Anthropic.claude-code'), 2);
  assert.equal(releaseAgeDays(config, 'OpenAI.chatgpt'), 2);
  assert.equal(releaseAgeDays(config, 'code-server'), 7);
  assert.equal(releaseAgeDays(config, 'ms-ceintl.vscode-language-pack-ja'), 7);
  // A config that was never loaded (as in other tests) takes the same defaults.
  assert.equal(releaseAgeDays({}, 'anthropic.claude-code'), 2);
  assert.equal(releaseAgeDays(null, 'code-server'), 7);
});

test('exceptions override the defaults one by one, and a number applies to everything', () => {
  const ages = normalizeReleaseAge({ default: 10, 'code-server': 3, 'OpenAI.chatgpt': 0, 'acme.tool': 1.5 });
  const config = { minimumReleaseAge: ages };
  assert.equal(releaseAgeDays(config, 'openai.chatgpt'), 0);
  assert.equal(releaseAgeDays(config, 'anthropic.claude-code'), 2);
  assert.equal(releaseAgeDays(config, 'code-server'), 3);
  assert.equal(releaseAgeDays(config, 'ACME.tool'), 1.5);
  assert.equal(releaseAgeDays(config, 'other.extension'), 10);
  const none = { minimumReleaseAge: normalizeReleaseAge(0) };
  for (const id of ['anthropic.claude-code', 'openai.chatgpt', 'code-server', 'acme.tool']) assert.equal(releaseAgeDays(none, id), 0);
});

test('a value that is not a number of days keeps the default instead of turning the delay off', () => {
  assert.deepEqual(normalizeReleaseAge({ default: -1, 'code-server': '0', 'anthropic.claude-code': null, 'openai.chatgpt': Infinity, constructor: 1 }),
    { ...defaultReleaseAge(), constructor: 1 });
  for (const value of ['3', -2, NaN, [], true]) assert.deepEqual(normalizeReleaseAge(value), defaultReleaseAge());
  // Keys that are not set fall through to the default, even ones an object inherits.
  assert.equal(releaseAgeDays({ minimumReleaseAge: { default: 4 } }, 'toString'), 4);
});

test('a release is old enough only with a readable time at least the minimum ago', () => {
  const now = Date.parse('2026-12-19T00:00:00Z');
  assert.equal(oldEnough('2026-12-17T00:00:00Z', 2, now), true);
  assert.equal(oldEnough('2026-12-17T00:00:01Z', 2, now), false);
  assert.equal(oldEnough(new Date(now - 7 * DAY).toISOString(), 7, now), true);
  // No time, or one that cannot be read, never passes a minimum.
  for (const published of [undefined, '', 'yesterday', 12345]) assert.equal(oldEnough(published, 1, now), false);
  // With no minimum, the time is not needed.
  assert.equal(oldEnough(undefined, 0, now), true);
  assert.equal(oldEnough('2026-12-19T00:00:00Z', 0, now), true);
});
