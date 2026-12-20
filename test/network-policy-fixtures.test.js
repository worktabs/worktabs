// The shared cases of the outbound rules (test/fixtures/outbound-policy.json). The Rust core runs
// the same file (native/core/tests/policy_fixtures.rs), so both evaluators give the same results
// while both exist (#466).
const assert = require('node:assert/strict');
const test = require('node:test');
const fixtures = require('./fixtures/outbound-policy.json');
const { addressClass, formatIp, parseIp } = require('../src/network/addresses');
const { normalizeHost } = require('../src/network/destinations');
const { Approvals, connectionsToClose, evaluate, evaluateHandoff, parsePolicy } = require('../src/network/policy');
const { coverageReport, launchCheck } = require('../src/network/coverage');

/** @param {object | null} document */
const policyOf = document => document === null ? null : parsePolicy(JSON.stringify(document)).policy;

test('addresses: spelling and class', () => {
  for (const { ip, hostAddresses = [], formatted, class: kind } of fixtures.addresses) {
    const parsed = parseIp(ip);
    assert.equal(parsed && formatIp(parsed), formatted, ip);
    assert.equal(parsed && addressClass(parsed, hostAddresses), kind, ip);
  }
});

test('hosts: one spelling', () => {
  for (const { host, normalized } of fixtures.hosts) assert.equal(normalizeHost(host), normalized, host);
});

test('rules files: the same problems', () => {
  for (const { name, text, errors } of fixtures.documents) assert.deepEqual(parsePolicy(text).errors, errors, name);
});

test('decisions', () => {
  for (const { name, policy, context = {}, grants = [], revoke, steps } of fixtures.decisions) {
    const p = policyOf(policy);
    assert.ok(policy === null || p, name);
    const approvals = new Approvals();
    for (const grant of grants) approvals.grant(grant);
    if (revoke) approvals.revokeLaunch(revoke);
    steps.forEach(({ request, expect }, i) => {
      const result = evaluate(p, request, { localServices: context.localServices, hostAddresses: context.hostAddresses, approvals, now: context.now ?? 0 });
      assert.deepEqual(result, expect, `${name} [${i}]`);
    });
  }
});

test('handoffs, coverage and connections to close', () => {
  for (const { name, policy, source, expect } of fixtures.handoffs) assert.deepEqual(evaluateHandoff(policyOf(policy), source), expect, name);
  for (const { name, mode, capabilities, expect } of fixtures.coverage) {
    const report = coverageReport(mode, capabilities);
    assert.deepEqual({ report, start: launchCheck(report).start }, expect, name);
  }
  for (const { name, policy, request, approved, close } of fixtures.close) {
    assert.equal(connectionsToClose(policyOf(policy), [{ id: 'c', request, approval: approved }]).length === 1, close, name);
  }
});
