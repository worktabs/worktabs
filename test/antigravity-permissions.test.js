const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { createAntigravityPermissions } = require('../src/agents/antigravity/permissions');

function setup(t) {
  const home = tempDir(t);
  const dir = path.join(home, '.gemini', 'config');
  return { home, dir, file: path.join(dir, 'config.json'), permissions: createAntigravityPermissions(home) };
}

test('Antigravity keeps the global preset outside the Worktabs profile', t => {
  const { file, permissions } = setup(t);
  assert.equal(permissions.read(), '');
  assert.equal(fs.existsSync(file), false);
  assert.equal(permissions.save('auto', ''), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    userSettings: { permissionPreset: 'AGENT_PERMISSION_PRESET_AUTO' },
  });
  assert.equal(permissions.read(), 'auto');
  assert.equal(permissions.save('request-review', 'auto'), true);
  assert.equal(permissions.read(), 'request-review');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).userSettings.permissionPreset, 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW');
});

test('a custom Google profile leaves the default home alone', t => {
  const { home, file } = setup(t);
  assert.equal(createAntigravityPermissions(home, { GEMINI_HOME: path.join(home, '.gemini') }).read(), '');
  for (const env of [{ GEMINI_HOME: tempDir(t) }, { ANTIGRAVITY_CONFIG_REL_DIR: 'alternate' }]) {
    const custom = createAntigravityPermissions(home, env);
    assert.equal(custom.read(), null);
    assert.equal(custom.save('auto', ''), false);
  }
  assert.equal(fs.existsSync(file), false);
});

test('an external preset change wins over a stale dialog, but retrying the same save is safe', t => {
  const { dir, file, permissions } = setup(t);
  fs.mkdirSync(dir, { recursive: true });
  const raw = '{"userSettings":{"permissionPreset":3,"other":98765432109876543210},"projects":[{"permissionPreset":2}]}';
  fs.writeFileSync(file, raw);
  assert.equal(permissions.read(), 'turbo');
  assert.equal(permissions.save('auto', ''), false);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.equal(permissions.save('auto', 'turbo'), true);
  assert.equal(permissions.save('auto', 'turbo'), true);
  assert.equal(fs.readFileSync(file, 'utf8'), raw.replace(':3,', ':"AGENT_PERMISSION_PRESET_AUTO",'));
  for (const invalid of ['turbo', 3, '', null, 'unknown', 'constructor']) {
    assert.equal(permissions.save(invalid, 'auto'), false);
  }
  assert.equal(permissions.read(), 'auto');
});

test('the first Antigravity preset preserves existing project and user settings', t => {
  const { dir, file, permissions } = setup(t);
  fs.mkdirSync(dir, { recursive: true });
  for (const raw of ['{"projects":[]}', '{"userSettings":{"other":1},"projects":[]}']) {
    fs.writeFileSync(file, raw);
    assert.equal(permissions.read(), '');
    assert.equal(permissions.save('auto', ''), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      projects: [], userSettings: { ...JSON.parse(raw).userSettings, permissionPreset: 'AGENT_PERMISSION_PRESET_AUTO' },
    });
  }
});

test('an unreadable or unrecognized Antigravity configuration is left alone', t => {
  const { dir, file, permissions } = setup(t);
  fs.mkdirSync(dir, { recursive: true });
  for (const raw of ['', '{', '[]', 'null', '{"userSettings":null}', '{"userSettings":[]}', '{"user_settings":{}}',
    '{"userSettings":{"permission_preset":2}}', '{"userSettings":{"permissionPreset":"UNKNOWN"}}',
    '{"userSettings":{"permissionPreset":2,"permissionPreset":6}}', '{"userSettings":{},"userSettings":{}}']) {
    fs.writeFileSync(file, raw);
    assert.equal(permissions.read(), null);
    assert.equal(permissions.save('auto', null), false);
    assert.equal(permissions.save('auto', ''), false);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
  fs.writeFileSync(file, '{}');
  fs.chmodSync(file, 0o444);
  try { assert.equal(permissions.save('auto', ''), false); } finally { fs.chmodSync(file, 0o600); }
});

test('Antigravity settings cannot be redirected to a different folder by a link', t => {
  const { home, dir, file, permissions } = setup(t);
  fs.mkdirSync(path.join(home, '.gemini'));
  fs.symlinkSync(tempDir(t), dir, 'junction');
  assert.equal(permissions.read(), null);
  assert.equal(permissions.save('auto', ''), false);
  assert.equal(fs.existsSync(file), false);
});
