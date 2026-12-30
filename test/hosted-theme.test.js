const assert = require('node:assert/strict');
const test = require('node:test');
const { hostedViews } = require('../src/tabs/hosted-views');
const { HostedEditor } = require('../src/wsl/ssh-hosted');

test('the viewer follows client appearance and negotiates enhanced input per instance', async () => {
  const sender = { id: 1, mainFrame: {} };
  const tab = { id: 'tab', view: { webContents: sender, getVisible: () => true }, server: 'running' };
  const manager = { hosted: true, instances: new Map([[tab.id, {}]]), hostedRequest: (_, message) => message };
  let dark = true;
  const hosted = hostedViews({
    tabFor: () => tab, current: () => true, managerFor: () => manager, systemDark: () => dark,
  });
  const event = { sender, senderFrame: sender.mainFrame };
  assert.equal(new URL(hosted.page(tab)).searchParams.has('enhanced'), false);
  manager.instances.set(tab.id, { hostedInteractions: true });
  sender.mainFrame.url = hosted.page(tab);
  assert.equal(new URL(sender.mainFrame.url).searchParams.has('enhanced'), true);
  assert.equal((await hosted.request(event, { type: 'frame', dark: false })).dark, true);
  dark = false;
  assert.equal((await hosted.request(event, { type: 'frame' })).dark, false);
  await assert.rejects(hosted.request(event, { type: 'chat' }));
  await assert.rejects(hosted.request(event, { type: 'chat', action: 'theme' }));
});

test('a hosted browser updates its color preference before capture only when needed', async () => {
  const browser = new HostedEditor({ bindPort: assert.fail, killTree: assert.fail });
  browser.sessionId = 'private';
  const calls = [];
  browser.call = async (method, params) => {
    if (method === 'Emulation.setEmulatedMedia') {
      assert.equal(params.features[0].name, 'prefers-color-scheme');
      calls.push(params.features[0].value);
    }
    if (method === 'Page.captureScreenshot') calls.push('frame');
    return { data: 'image' };
  };
  for (const dark of [true, true, false]) await browser.request({ type: 'frame', width: 800, height: 600, dark });
  assert.deepEqual(calls, ['dark', 'frame', 'frame', 'light', 'frame']);
});
