// Google embeds its chat in a second iframe. Its frame-ancestors allows 127.0.0.1 and
// localhost, but not the hash.localhost sites of VS Code webviews. Keep Google's wrapper
// with the workbench and serve the chat itself from localhost, in a separate renderer.
const crypto = require('node:crypto');
const path = require('node:path');
const { connectHub } = require('./antigravity-remote');
const { PROVIDERS } = require('../agents/providers');
const { readExtensionIndex } = require('../code-server/extension-index');
const { localFiles, unproxiedUrl } = require('../code-server/code-server-launch');
const { replaceFile } = require('../replace-file');
const { WEBVIEW_PATH } = require('./tab-preload');

const { hubs } = require('./antigravity-hub');

const { chat } = PROVIDERS.antigravity;
const GOOGLE = chat.extensionId;
const CHAT = 'document.querySelector(".monaco-workbench.nomaineditorarea.nosidebar:not(.noauxiliarybar)")';
const SCRIPT = '/out/vs/code/browser/workbench/workbench.js';

// VS Code inserts new tabs by order, but reads existing tabs in their saved sequence.
function orderPinned(items, ranks) {
  const agents = items.filter(item => ranks.has(item.id));
  if (agents.every(item => item.order === ranks.get(item.id))) return items;
  for (const item of agents) item.order = ranks.get(item.id);
  agents.sort((a, b) => a.order - b.order);
  return items.map(item => ranks.has(item.id) ? agents.shift() : item);
}

// VS Code builds the URL and checks the ready message against the same endpoint.
// Redirecting the webview itself would fail that check. Recognize both uses before
// changing the method in a companion module alongside the original (relative imports).
function antigravityWorkbench(source) {
  const endpoint = /webviewContentEndpoint\([\w$]+\)\{let ([\w$]+)=this\._environmentService\.webviewExternalEndpoint;(?=if\(!\1\)throw new Error\()/g;
  const matches = [...source.matchAll(endpoint)];
  if (matches.length !== 1 || !/this\.webviewContentEndpoint\([\w$]+\)\}\/index\.html\?/.test(source) ||
      !/_webviewContentOrigin\([\w$]+\)\{let [\w$]+=[\w$]+\.parse\(this\.webviewContentEndpoint\([\w$]+\)\)/.test(source)) return null;
  const [signature, variable] = matches[0];
  let moduleText = source.replace(signature, () => signature + `
    if (this.extension?.id?.value?.toLowerCase() === "${GOOGLE}" &&
        location.hostname === "127.0.0.1" &&
        ${variable}?.startsWith("http://{{uuid}}.localhost:" + location.port + "/")) {
      const pathname = new URL(${variable}).pathname.replace(/\\/$/, "");
      if (pathname.endsWith("${WEBVIEW_PATH}")) return location.origin + pathname;
    }
  `);
  // vscode.moveViews also opens and focuses the destination. Set the native container's
  // default at registration instead, leaving the selected agent alone.
  const register = /registerCustomViewContainer\(([\w$]+),[\w$]+,[\w$]+,([\w$]+),([\w$]+),([\w$]+)\)\{(?=let [\w$]+=this\.viewContainersRegistry\.get\(\1\);)/g;
  const containers = [...source.matchAll(register)];
  if (containers.length === 1) {
    const [method, id, order, extension, location] = containers[0];
    // Contributed secondary tabs start at 101. Fractions distinguish these defaults
    // from VS Code's integer orders on the first visit to an existing repository.
    const agents = Object.values(PROVIDERS).filter(agent => agent.chat.view);
    const ranks = agents.map(({ chat }, i) => [chat.view, 100 + (i + 1) / 10]);
    const defaults = agents.map(({ chat }, i) =>
      `if (${id} === "${chat.view}" && ${extension}?.value?.toLowerCase() === "${chat.extensionId}") ${order} = ${ranks[i][1]};`);
    moduleText = moduleText.replace(method, () => method + `
      if (${id} === "${chat.view}" && ${extension}?.value?.toLowerCase() === "${GOOGLE}" && ${location} === 0) ${location} = 2;
      if (${location} === 2) { ${defaults.join('\n')} }
    `);
    const pinned = 'getPinnedViewContainers(){return JSON.parse(this.pinnedViewContainersValue)}';
    if (source.indexOf(pinned) === source.lastIndexOf(pinned)) {
      moduleText = moduleText.replace(pinned, () => `getPinnedViewContainers(){
        const items = JSON.parse(this.pinnedViewContainersValue);
        return this.location === 2 ? (${orderPinned})(items, new Map(${JSON.stringify(ranks)})) : items;
      }`);
    }
  }
  // Google's vscode.openWith restores the whole workbench if it targets the main editor.
  // While Chat fills the window, ask VS Code for its modal editor group (-4) instead.
  const openWith = /(\.openEditor\(\{resource:[\w$]+\.from\(([\w$]+),!0\),options:\{pinned:!0,\.\.\.[\w$]+,override:([\w$]+)\}\},)([\w$]+\([\w$]+,[\w$]+,[\w$]+\))\)/g;
  const handlers = [...source.matchAll(openWith)];
  if (handlers.length === 1) {
    const [call, open, uri, editor, group] = handlers[0];
    moduleText = moduleText.replace(call, () => `${open}
      ${editor} === "jetski.settingsEditor" && ${uri}?.scheme === "jetski-settings" && ${uri}.authority === "global" &&
      ${CHAT} ? -4 : ${group})`);
  }
  return moduleText;
}

// Codex creates a settings panel and immediately reveals it. Both operations must
// choose the modal group or the second one restores the main editor over Chat.
function codexSettings(source) {
  const open = /openWebview\(([\w$]+),[\w$]+,[\w$]+,[\w$]+,([\w$]+)\)\{(?=let [\w$]+=this\._webviewService\.createWebviewOverlay\(\1\))/g;
  const reveal = /revealWebview\(([\w$]+),([\w$]+),[\w$]+\)\{(?=let [\w$]+=this\.findTopLevelEditorForWebview\(\1\))/g;
  const opens = [...source.matchAll(open)];
  const reveals = [...source.matchAll(reveal)];
  if (opens.length !== 1 || reveals.length !== 1) return source;
  const [create, panel, options] = opens[0];
  const [show, input, group] = reveals[0];
  const codex = PROVIDERS.codex.chat.extensionId;
  return source.replace(create, () => create + `
    if (${panel}.extension?.id?.value?.toLowerCase() === "${codex}" &&
        ${panel}.providedViewType === "chatgpt.panelView" && ${panel}.title === "Codex Settings" &&
        ${CHAT}) ${options} = { ...${options}, group: -4 };
  `).replace(show, () => show + `
    if (${input}.extension?.id?.value?.toLowerCase() === "${codex}" &&
        ${input}.providerId === "chatgpt.panelView" && ${input}.getName() === "Codex Settings" &&
        ${CHAT}) ${group} = -4;
  `);
}

async function companion(dir, google, files = localFiles) {
  const root = files.join(dir, 'lib/vscode', path.posix.dirname(SCRIPT));
  const source = await files.read(files.join(root, path.posix.basename(SCRIPT)));
  if (!source) return null;
  const workbench = google ? antigravityWorkbench(source) : source;
  if (!workbench) return null;
  const moduleText = codexSettings(workbench);
  if (moduleText === source) return null;
  const hash = crypto.createHash('sha256').update(moduleText).digest('hex');
  const name = `workbench.worktabs-${hash}.js`;
  const target = files.join(root, name);
  if (await files.read(target) !== moduleText) {
    if (files === localFiles) await replaceFile(target, moduleText);
    else await files.write(target, moduleText);
  }
  return target;
}

// Only the first navigation of the nested iframe under this extension's webview may
// go directly to the hub. Other links and other extensions keep code-server's proxy.
async function redirectHub(url, frame, main, page) {
  const content = frame?.parent;
  const host = content?.parent;
  if (!page || host?.parent !== main || (frame.url && frame.url !== 'about:blank')) return;
  const pre = page.base + WEBVIEW_PATH;
  const outer = new URL(host.url);
  if (host.url.split('?')[0] !== pre + '/index.html' || content.url.split('?')[0] !== pre + '/fake.html' ||
      outer.searchParams.get('extensionId')?.toLowerCase() !== GOOGLE) return;
  const [, port, settings] = /^\/proxy\/([1-9]\d{0,4})\/(?:(settings-standalone)|c\/[\w-]{1,200})?$/.exec(url.pathname) || [];
  if (!port || Number(port) > 65535 || port === url.port ||
      !url.searchParams.has('extensionView') || !url.searchParams.has('extensionVariant') || !url.searchParams.has('hostVersion')) return;
  const target = new URL(unproxiedUrl(url.href, main.url));
  if (page.remote) {
    const origin = await page.remote(content, port);
    if (!origin) return { cancel: true };
    target.port = new URL(origin).port;
  }
  if (!settings) hubs.set(content, target.origin);
  return { redirectURL: target.href };
}

/** @typedef {{ codeServerDir: string, extensionsDir: string, ports: () => number[],
 *   signal?: AbortSignal, files?: Pick<typeof localFiles, 'join' | 'read' | 'mtime' | 'write'> }} PanelServer */
/**
 * @param {ReturnType<typeof import('../network/request-hooks').requestHooks>} hooks
 * @param {(contents: Electron.WebContents, port: number) => PanelServer | null} serverFor
 * @param {(port: string) => string | undefined} cookieFor
 */
function attachAntigravity(hooks, serverFor, cookieFor) {
  // Remote installations can have identical paths on different hosts.
  const prepared = new WeakMap();
  async function moduleName(server, dir, google) {
    const owner = server.files || server;
    let current = prepared.get(owner);
    if (current?.dir !== dir || current.google !== google) {
      current = { dir, google, file: companion(dir, google, server.files) };
      prepared.set(owner, current);
    }
    try {
      const file = await current.file;
      if (file && await (server.files || localFiles).mtime(file) != null) return path.basename(file);
    } catch {
      // A failed read may succeed on the next start.
    }
    if (current === prepared.get(owner)) prepared.delete(owner);
    return null;
  }

  const pages = new WeakMap();
  hooks.add('beforeRequest', { urls: [`http://127.0.0.1/*/static${SCRIPT}`, 'http://127.0.0.1/proxy/*'] }, async details => {
    try {
      const { frame, webContents, resourceType } = details;
      const url = new URL(details.url);
      const cookie = cookieFor(url.port);
      if (!cookie || !webContents || url.username || url.password) return;
      const port = Number(url.port);
      const server = serverFor(webContents, port);
      if (!server?.ports().includes(port)) return;
      const main = webContents.mainFrame;
      const page = new URL(main.url);
      if (page.origin !== url.origin || page.username || page.password || page.pathname !== '/') return;
      if (resourceType === 'subFrame') return await redirectHub(url, frame, main, pages.get(main));
      if (resourceType !== 'script' || main !== frame || !url.pathname.endsWith(SCRIPT)) return;
      const prefix = url.pathname.slice(0, -SCRIPT.length);
      if (!/^\/stable-[\da-f]+\/static$/.test(prefix)) return;
      pages.delete(main);
      const { byId } = await readExtensionIndex(server.files || localFiles, server.extensionsDir);
      const google = Boolean(byId.get(GOOGLE)?.validLocation);
      if (!google && (server.files || !byId.get(PROVIDERS.codex.chat.extensionId)?.validLocation)) return;
      const dir = server.codeServerDir;
      const name = await moduleName(server, dir, google);
      const current = () => !webContents.isDestroyed?.() && main === webContents.mainFrame &&
        cookieFor(url.port) === cookie && !server.signal?.aborted && server.ports().includes(port);
      if (!name || !current() || server.codeServerDir !== dir) return;
      if (google) {
        const base = url.origin + prefix;
        const remote = server.files && connectHub({ hooks, contents: webContents, editorPort: port, cookie, current, signal: server.signal });
        pages.set(main, { base, remote });
      }
      return { redirectURL: new URL(name, url).href };
    } catch {
      // A partial extension index or a disappearing frame must let the regular workbench start.
    }
  });
}

module.exports = { attachAntigravity };
