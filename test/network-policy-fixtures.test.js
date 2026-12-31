// The shared cases of the outbound rules (test/fixtures/outbound-policy.json). The Rust core decides
// (native/core/tests/policy_fixtures.rs runs every case but coverage, which only the app works out);
// src/network reads the same rules files, so it must agree on addresses, hosts, problems and what
// Monitor records.
const assert = require('node:assert/strict');
const test = require('node:test');
const fixtures = require('./fixtures/outbound-policy.json');
const { addressClass, formatIp, parseIp } = require('../src/network/addresses');
const { normalizeHost } = require('../src/network/destinations');
const { monitorDecision, parsePolicy } = require('../src/network/policy');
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

test('Monitor records what the core would, for the destinations Electron can name', () => {
  let checked = 0;
  for (const { name, policy, context = {}, steps } of fixtures.decisions) {
    for (const { request, expect } of steps) {
      // Electron passes no resolved addresses, except when the destination is one.
      const addresses = request?.addresses || [];
      if (expect.reason !== 'monitor' || request.target || addresses.some(address => address !== request.destination.host)) continue;
      assert.deepEqual(monitorDecision(policyOf(policy), request.source, request.destination, context.hostAddresses), expect, name);
      checked++;
    }
  }
  assert.ok(checked >= 3, `${checked} cases`);
});

test('coverage', () => {
  for (const { name, mode, capabilities, expect } of fixtures.coverage) {
    const report = coverageReport(mode, capabilities);
    assert.deepEqual({ report, start: launchCheck(report).start }, expect, name);
  }
});
