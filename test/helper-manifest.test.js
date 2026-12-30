const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const dir = path.join(__dirname, '..', 'helper-extension');
const manifest = require('../helper-extension/package.json');

test('every string the manifest names is there in English and Japanese', () => {
  const keys = [...JSON.stringify(manifest).matchAll(/"%([^%"]+)%"/g)].map((match) => match[1]);
  for (const file of ['package.nls.json', 'package.nls.ja.json']) {
    const strings = require(path.join(dir, file));
    for (const key of keys) assert.ok(strings[key], `${file}: ${key}`);
  }
});

test('the file manager item is named for the OS of the window', () => {
  const items = manifest.contributes.menus['explorer/context'];
  const when = (command) => items.find((item) => item.command === command)?.when;
  assert.equal(when('worktabs.revealInExplorer'), 'isWorkspaceTrusted && !isMac && !isLinux');
  assert.equal(when('worktabs.revealInFinder'), 'isWorkspaceTrusted && isMac');
  assert.equal(when('worktabs.revealInFileManager'), 'isWorkspaceTrusted && isLinux');
});

test('the Worktabs group lists reveal first and the local default app for trusted files second', () => {
  const items = manifest.contributes.menus['explorer/context'];
  const item = name => items.find(entry => entry.command === 'worktabs.' + name);
  for (const [platform, reveal, open] of [
    ['isWindows', 'revealInExplorer', 'openWithDefaultApp'],
    ['isMac', 'revealInFinder', 'openWithMacDefaultApp'],
    ['isLinux', 'revealInFileManager', 'openWithLinuxDefaultApp'],
  ]) {
    assert.equal(item(reveal).group, '0_worktabs@1');
    assert.equal(item(open).group, '0_worktabs@2');
    assert.equal(item(open).when, `isWorkspaceTrusted && ${platform} && worktabs.canOpenWithDefaultApp && !explorerResourceIsFolder`);
    for (const file of ['package.nls.json', 'package.nls.ja.json']) {
      const strings = require(path.join(dir, file));
      assert.match(strings[reveal], /^Worktabs: /);
      assert.match(strings[open], /^Worktabs: /);
    }
  }
});

test('every command the manifest adds is registered and kept out of the command palette', () => {
  const source = fs.readFileSync(path.join(dir, 'extension.js'), 'utf8');
  const palette = manifest.contributes.menus.commandPalette;
  for (const { command } of manifest.contributes.commands) {
    assert.ok(source.includes(`registerCommand('${command}'`), command);
    assert.equal(palette.find((item) => item.command === command)?.when, 'false', command);
  }
});

function contrast(a, b) {
  function luminance(hex) {
    const [r, g, blue] = hex.slice(1).match(/../g).map(pair => {
      const c = parseInt(pair, 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
  }
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test('each bundled theme supplies workbench, syntax, terminal and Worktabs colors', () => {
  const { COLORS, sidebarTheme } = require('../src/window/theme');
  const { DARK_THEMES, LIGHT_THEMES } = require('../src/code-server/editor-defaults');
  const themes = manifest.contributes.themes;
  const swatches = new Map([...DARK_THEMES, ...LIGHT_THEMES].map(([name, swatch]) => ['Worktabs ' + name, swatch]));
  assert.deepEqual(themes.map(t => t.label).sort(), [...swatches.keys()].sort());
  assert.equal(new Set(themes.map(t => t.path)).size, 12);
  for (const { label, uiTheme, path: file } of themes) {
    const theme = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const dark = DARK_THEMES.some(([name]) => 'Worktabs ' + name === label);
    assert.equal(theme.name, label);
    assert.equal(theme.type, dark ? 'dark' : 'light');
    assert.equal(uiTheme, dark ? 'vs-dark' : 'vs');
    const { colors, tokenColors } = theme;
    // The cards in Settings show the theme's own colors.
    assert.deepEqual(swatches.get(label), ['activityBar.background', 'sideBar.background', 'editor.background', 'focusBorder', 'foreground']
      .map(key => colors[key]), label);
    assert.equal(colors['titleBar.activeBackground'], colors['activityBar.background'], label);
    // Standard themes leave high-contrast outlines to VS Code.
    for (const key of COLORS.filter(key => !key.startsWith('contrast') && key !== 'button.border')) {
      assert.ok(colors[key], label + ' ' + key);
    }
    for (const color of Object.values(colors)) assert.match(color, /^#[0-9A-F]{6}([0-9A-F]{2})?$/i);
    const { scheme, vars } = sidebarTheme({ kind: uiTheme, colors });
    assert.equal(scheme, theme.type);
    assert.equal(vars['--bg'], colors['sideBar.background']);
    assert.equal(vars['--row-active'], colors['list.inactiveSelectionBackground']);
    assert.equal(vars['--dialog-bg'], colors['editorWidget.background']);
    assert.equal(vars['--accent'], colors.focusBorder);
    for (const bg of ['--bg', '--row-active', '--row-hover', '--dialog-bg']) {
      for (const fg of ['--text', '--text-muted', '--accent']) {
        assert.ok(contrast(vars[fg], vars[bg]) >= 4.5, [label, fg, bg].join(' '));
      }
    }
    for (const [fg, bg] of [
      ['activityBar.foreground', 'activityBar.background'], ['activityBar.inactiveForeground', 'activityBar.background'],
      ['titleBar.activeForeground', 'titleBar.activeBackground'], ['button.foreground', 'button.background'],
      ['terminal.foreground', 'terminal.background'], ['tab.activeForeground', 'tab.activeBackground'],
      ['menu.selectionForeground', 'menu.selectionBackground'], ['editorWarning.foreground', 'editor.background'],
    ]) assert.ok(contrast(colors[fg], colors[bg]) >= 4.5, label + ' ' + fg);
    assert.ok(colors['diffEditor.removedTextBackground'] && colors['diffEditor.insertedTextBackground']);
    const scopes = tokenColors.flatMap(token => token.scope);
    for (const scope of ['comment', 'keyword', 'string', 'constant', 'entity.name.function']) assert.ok(scopes.includes(scope));
    for (const { settings } of tokenColors) {
      assert.ok(contrast(settings.foreground, colors['editor.background']) >= 4.5, label);
      assert.equal(settings.fontStyle, undefined);
    }
  }
});

test('Restricted Mode contributes themes but starts commands and the helper server only on trust', () => {
  const vm = require('node:vm');
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported, 'limited');
  // `listed`: whether VS Code lists Codex. In Restricted Mode it does only if the user's settings
  // let it run there.
  for (const { trusted, listed } of [{ trusted: true, listed: true }, { trusted: false, listed: false }, { trusted: false, listed: true }]) {
    const commands = [];
    const posts = [];
    let grant, servers = 0;
    const vscode = {
      extensions: { getExtension: id => (listed && id === 'openai.chatgpt' ? {} : undefined) },
      commands: { registerCommand: name => commands.push(name), executeCommand() {} },
      workspace: {
        getConfiguration: () => ({ inspect: () => undefined }),
        isTrusted: trusted,
        onDidGrantWorkspaceTrust(fn) {
          grant = fn;
          return { dispose() { grant = null; } };
        },
      },
      window: { onDidChangeActiveColorTheme() {}, tabGroups: { onDidChangeTabs() {} } },
    };
    const http = {
      createServer: () => ({ listen() { servers++; } }),
      request: (url) => ({ on() {}, end: body => posts.push([url.pathname, JSON.parse(body)]) }),
    };
    const context = {
      URL, module: {}, process: { env: { WORKTABS_HOOK_URL: 'http://127.0.0.1:1/hook', WORKTABS_HOOK_TOKEN: 'token', WORKTABS_TAB_ID: 'tab1' } },
      require: name => {
        if (name === './codex') return require('../helper-extension/codex');
        if (name === './default-app') return require('../helper-extension/default-app');
        if (name === './theme-settings') return require('../helper-extension/theme-settings');
        if (name === './chat-layout') return require('../helper-extension/chat-layout');
        if (name === './ssh-terminals') return require('../helper-extension/ssh-terminals');
        if (name === './linked-file') return require('../helper-extension/linked-file');
        return { vscode, http, crypto: require('node:crypto') }[name] || {};
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(dir, 'extension.js'), 'utf8'), context);
    context.module.exports.activate({ subscriptions: [] });
    // The app is told that Codex is off, and nothing else (#661).
    assert.deepEqual(posts, !trusted && !listed ? [['/helper', { codexOff: true }]] : []);
    if (!trusted) {
      assert.deepEqual(commands, []);
      assert.equal(servers, 0);
      vscode.workspace.isTrusted = true;
      grant();
    }
    assert.ok(!grant);
    assert.equal(servers, 1);
    // revealFileInOS is for other extensions, so no menu or palette lists it.
    assert.deepEqual(commands, [...manifest.contributes.commands.map(entry => entry.command), 'revealFileInOS']);
  }
});

test('the helper registers exactly the theme choices offered in Worktabs settings', () => {
  const { editorFields } = require('../src/code-server/editor-defaults');
  const { properties } = manifest.contributes.configuration;
  for (const { key, choices, initial } of editorFields().filter(field => field.key.startsWith('worktabs.'))) {
    assert.equal(properties[key].default, initial);
    assert.deepEqual(properties[key].enum, choices.map(([value]) => value));
    assert.ok(properties[key].ignoreSync);
  }
  assert.ok(properties['worktabs.themeBackup'].ignoreSync);
});
