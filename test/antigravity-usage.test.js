const assert = require('node:assert/strict');
const test = require('node:test');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { readUsage } = require('../src/agents/usage-refresh');
const { usageTrackers, AccountUsage } = require('../src/agents/usage-accounts');
const { resolveAgentCli } = require('../src/agents/agent-cli');
const { providerOf } = require('../src/agents/providers');

const now = Date.parse('2027-01-01T00:00:00Z');
const weekly = { id: 'w', window: 'weekly', name: 'Weekly Limit Remaining', remaining_fraction: 0.928472, reset_time: '2027-01-04T12:00:00Z' };
function read(groups, status = 'SUCCESS') {
  return readUsage('antigravity', {
    resolve: async () => 'agy',
    launch(binary, args) {
      assert.equal(binary, 'agy');
      assert.deepEqual(args, ['usage', '--json']);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
      });
      child.stdin.on('data', () => assert.fail('No conversation or prompt'));
      process.nextTick(() => child.stdout.end(JSON.stringify({
        status, response: 'private', command: { name: 'usage', data: { groups } },
      }) + '\n'));
      return child;
    },
  });
}

test('Antigravity quota shows used, reset, pace and warnings for each model group', async () => {
  const trackers = usageTrackers();
  const tracker = trackers.antigravity;
  const snapshot = await read([
    { name: 'Gemini Models', buckets: [weekly] },
    { name: 'Other', buckets: [{ ...weekly, remaining_fraction: 0.13 }, { ...weekly, id: 'x', window: 'another', remaining_fraction: 0 }] },
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private/);
  tracker.readStarted(now)(snapshot, now);
  const { windows } = tracker.providerView(now);
  assert.deepEqual(windows.map(w => [w.bucket, w.percent, w.level]), [['Gemini Models', 7, 'ok'], ['Other', 87, 'warn'], ['Other', 100, 'over']]);
  assert.equal(windows[0].pace, 50);
  assert.ok(windows[0].resetTime);
  assert.equal(windows[2].pace, null);
  assert.equal(new Set(windows.map(w => w.key)).size, 3);
  assert.equal(new AccountUsage({ trackers }).view(null, ['antigravity']).usage[0].name, 'Antigravity');
  assert.equal(tracker.providerView(now + 16 * 60000).windows[0].percent, null);
  assert.deepEqual(tracker.providerView(now + 4 * 86400000).windows, []);
  tracker.readFailed(now);
  assert.deepEqual(tracker.providerView(now).windows, []);
});

test('missing, invalid and failed quota reads do not report zero usage', async () => {
  for (const groups of [null, [], [{ name: 'Model', buckets: [null, {}, { ...weekly, reset_time: 'invalid' },
    ...[null, '1', -1, 2].map(remaining_fraction => ({ ...weekly, remaining_fraction }))] }]]) {
    await assert.rejects(read(groups), { category: 'quota-read' });
  }
  await assert.rejects(read([{ name: 'Model', buckets: [weekly] }], 'ERROR'), { category: 'quota-read' });
});

test('the Google extension installs agy in the user home, and never looks for it on PATH', async () => {
  const files = { executable: async () => true, join: path.join, read: () => assert.fail('No bundled CLI') };
  for (const platform of ['win32', 'darwin']) {
    const binary = await resolveAgentCli('', 'antigravity', { files, platform });
    assert.equal(binary, path.join(os.homedir(), '.gemini', 'bin', platform === 'win32' ? 'agy.exe' : 'agy'));
  }
  await assert.rejects(resolveAgentCli('', 'antigravity', { files: { ...files, executable: async () => false } }), { code: 'AGENT_CLI_SETUP' });

  const { args, cwd } = providerOf('antigravity').cli.naming({ instruction: 'Name', prompt: 'Task' });
  assert.equal(cwd, os.tmpdir());
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { toolPermission: 'strict' });
  assert.ok(args.includes('--sandbox') && args.includes('--disable-slash-commands') && args.includes('--print'));
  assert.ok(args.includes('Name\n\nTask'));
});

test('branch suggestions use the remote agy installation and Linux temp directory', async () => {
  for (const folder of ['//wsl.localhost/Ubuntu/work', 'ssh://build/work']) {
    let executable = true;
    const distro = () => ({
      async exec(command, args) {
        if (command === 'sh') return '/home/Dev User\nx86_64\n';
        assert.equal(command, 'test');
        assert.equal(args[1], '/home/Dev User/.gemini/bin/agy');
        if (!executable && args[0] === '-x') throw Object.assign(new Error('missing'), { code: 1 });
      },
    });
    assert.equal(await resolveAgentCli(folder, 'antigravity', { distro }), '/home/Dev User/.gemini/bin/agy');
    assert.equal(providerOf('antigravity').cli.naming({ folder }).cwd, '/tmp');
    executable = false;
    await assert.rejects(resolveAgentCli(folder, 'antigravity', { distro }), { code: 'AGENT_CLI_SETUP' });
  }
});
