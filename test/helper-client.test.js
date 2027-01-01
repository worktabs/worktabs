const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { createHelperClient, helperAgent } = require('../src/tabs/helper-client');

function client({ status = 200, answer = { ok: true }, fail = false } = {}) {
  const requests = [];
  const helpers = new Map([['t1', { port: 4000, token: 'secret' }]]);
  const request = async (url, options) => {
    requests.push({ url, ...options, body: JSON.parse(options.body) });
    if (fail) throw new Error('refused');
    return { ok: status === 200, json: async () => answer };
  };
  return { requests, helper: createHelperClient(helpers, { request }) };
}

test('a call goes to the port and with the token the tab registered', async () => {
  const { requests, helper } = client();
  assert.equal(await helper.callHelper('t1', '/show-chat', { agent: 'codex' }), true);
  assert.equal(requests[0].url, 'http://127.0.0.1:4000/show-chat');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].headers['X-Helper-Token'], 'secret');
  assert.deepEqual(requests[0].body, { agent: 'codex' });
  assert.deepEqual(await helper.callHelper('t1', '/codex-active', {}, { result: true }), { ok: true });
});

test('a tab without a helper, an error status, or no answer resolves false', async () => {
  const none = client();
  assert.equal(await none.helper.callHelper('t2', '/show-chat'), false);
  assert.equal(none.requests.length, 0);
  assert.equal(await client({ status: 404 }).helper.callHelper('t1', '/old-route'), false);
  assert.equal(await client({ fail: true }).helper.callHelper('t1', '/show-chat', {}, { result: true }), false);
});

test('settings to set and to remove are sent apart', async () => {
  const { requests, helper } = client();
  await helper.applySettings('t1', { 'editor.fontSize': 14, 'files.autoSave': undefined });
  assert.equal(requests[0].url, 'http://127.0.0.1:4000/settings');
  assert.deepEqual(requests[0].body, { set: { 'editor.fontSize': 14 }, remove: ['files.autoSave'] });
});

test('a helper in WSL or on an SSH host is called through its agent, not over localhost forwarding', async () => {
  const agent = { wsl: { name: 'agent' } };
  const forFolder = () => agent;
  assert.equal(helperAgent('\\\\wsl.localhost\\Ubuntu\\home\\me\\app', forFolder), agent.wsl);
  assert.equal(helperAgent('ssh://box/home/me/app', forFolder), agent.wsl);
  assert.equal(helperAgent(path.resolve('work', 'app'), forFolder), null);
  assert.equal(helperAgent(undefined, forFolder), null);

  const calls = [];
  const helpers = new Map([['w', { port: 4100, token: 'secret' }]]);
  const remote = { request: async (message, timeout) => {
    calls.push({ message, timeout });
    return { success: true, text: '{"active":true}' };
  } };
  const helper = createHelperClient(helpers, { request: async () => assert.fail('not over localhost'), timeout: 5000, remote: () => remote });
  assert.deepEqual(await helper.callHelper('w', '/codex-active', {}, { result: true }), { active: true });
  assert.deepEqual(calls, [{ message: { op: 'helper', port: 4100, token: 'secret', route: '/codex-active', body: {}, timeout: 5000 }, timeout: 6000 }]);
  await helper.callHelper('w', '/new-conversation', {}, { timeout: 60000 });
  assert.equal(calls.at(-1).message.timeout, 60000);
  assert.equal(calls.at(-1).timeout, 61000);
  // An agent that is gone, or a helper that refuses, resolves false as a failed call here does.
  remote.request = async () => { throw new Error('The WSL agent is not running'); };
  assert.equal(await helper.callHelper('w', '/show-chat'), false);
  remote.request = async () => ({ success: false, text: '' });
  assert.equal(await helper.callHelper('w', '/show-chat'), false);
});
