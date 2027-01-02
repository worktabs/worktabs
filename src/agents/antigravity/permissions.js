const fs = require('node:fs');
const path = require('node:path');
const { topMembers, editJsonc } = require('../../code-server/jsonc');
const { replaceFileSync } = require('../../replace-file');

// Google's VS Code extension uses the app's global preset. CLI modes are separate.
// Read either representation of the protobuf enum and leave Turbo to Antigravity.
const presets = {
  auto: ['AGENT_PERMISSION_PRESET_AUTO', 6],
  'request-review': ['AGENT_PERMISSION_PRESET_REQUEST_REVIEW', 2],
  turbo: ['AGENT_PERMISSION_PRESET_TURBO', 3],
};

function createAntigravityPermissions(home, env = {}) {
  const root = path.join(home, '.gemini');
  // code-server inherits both overrides. A nonstandard profile may belong to a different user.
  const custom = env.ANTIGRAVITY_CONFIG_REL_DIR || (env.GEMINI_HOME && path.relative(root, env.GEMINI_HOME));
  const dir = path.join(root, 'config');
  const file = path.join(dir, 'config.json');
  const stat = target => fs.lstatSync(target, { throwIfNoEntry: false });

  // Keep everything outside this field byte-for-byte, including integers JS cannot represent.
  function snapshot() {
    try {
      if (custom || stat(root)?.isDirectory() === false || stat(dir)?.isDirectory() === false) return null;
      const target = stat(file);
      if (target && !target.isFile()) return null;
      const text = target ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file)) : '{}\n';
      const data = JSON.parse(text);
      const users = topMembers(text)?.members.filter(m => m.key === 'userSettings');
      if (!users || users.length > 1 || Object.hasOwn(data, 'user_settings')) return null;
      const field = users[0];
      const settings = field ? text.slice(field.valueStart, field.valueEnd) : '{}';
      const keys = topMembers(settings)?.members.filter(m => m.key === 'permissionPreset');
      if (!keys || keys.length > 1 || (field && Object.hasOwn(data.userSettings, 'permission_preset'))) return null;
      const preset = keys.length ? Object.keys(presets).find(key => presets[key].includes(data.userSettings.permissionPreset)) : '';
      return preset === undefined ? null : { preset, text, field, settings };
    } catch {
      return null;
    }
  }

  // A retry after a partial save can already have the requested value.
  function canSave(next, previous, current = snapshot()) {
    return Boolean(current && (next === 'auto' || next === 'request-review') &&
      (current.preset === previous || current.preset === next));
  }

  function save(next, previous) {
    const current = snapshot();
    if (!canSave(next, previous, current)) return false;
    const { preset, text, field, settings } = current;
    if (preset === next) return true;
    const change = { permissionPreset: presets[next][0] };
    const updated = field ? text.slice(0, field.valueStart) + editJsonc(settings, change) + text.slice(field.valueEnd)
      : editJsonc(text, { userSettings: change });
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (snapshot()?.text !== text) return false;
      replaceFileSync(file, updated);
      return true;
    } catch {
      return false;
    }
  }

  return { read: () => snapshot()?.preset ?? null, canSave, save };
}

module.exports = { createAntigravityPermissions };
