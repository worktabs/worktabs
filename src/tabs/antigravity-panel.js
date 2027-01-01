// Google embeds its chat in a second iframe. Its frame-ancestors allows 127.0.0.1 and
// localhost, but not the hash.localhost sites of VS Code webviews. Keep Google's wrapper
// with the workbench and serve the chat itself from localhost, in a separate renderer.
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { chat } = require('../agents/antigravity/chat');
const { readExtensionIndex } = require('../code-server/extension-index');
const { localFiles, unproxiedUrl } = require('../code-server/code-server-launch');
const { replaceFile } = require('../replace-file');
const { WEBVIEW_PATH } = require('./tab-preload');

const { hubs } = require('./antigravity-hub');

const GOOGLE = chat.extensionId;
const SCRIPT = '/out/vs/code/browser/workbench/workbench.js';

// VS Code builds the URL and checks the ready message against the same endpoint.
// Redirecting the webview itself would fail that check. Recognize both uses before
// changing the method in a companion module alongside the original (relative imports).
async function companion(dir) {
  const file = path.join(dir, 'lib/vscode', SCRIPT);
  const source = await fs.promises.readFile(file, 'utf8');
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
  // default at registration instead, leaving the selected agent and saved layout alone.
  const register = /registerCustomViewContainer\(([\w$]+),[\w$]+,[\w$]+,[\w$]+,([\w$]+),([\w$]+)\)\{(?=let [\w$]+=this\.viewContainersRegistry\.get\(\1\);)/g;
  const containers = [...source.matchAll(register)];
  if (containers.length === 1) {
    const [method, id, extension, location] = containers[0];
    moduleText = moduleText.replace(method, () => method + `
      if (${id} === "${chat.view}" && ${extension}?.value?.toLowerCase() === "${GOOGLE}" && ${location} === 0) ${location} = 2;
    `);
  }
  const hash = crypto.createHash('sha256').update(moduleText).digest('hex');
  const name = `workbench.worktabs-${hash}.js`;
  const target = path.join(path.dirname(file), name);
  if (await localFiles.read(target) !== moduleText) await replaceFile(target, moduleText);
  return target;
}

// Only the first navigation of the nested iframe under this extension's webview may
// go directly to the hub. Other links and other extensions keep code-server's proxy.
function hubUrl(url, frame, main, base) {
  const content = frame?.parent;
  const host = content?.parent;
  if (!base || host?.parent !== main || (frame.url && frame.url !== 'about:blank')) return null;
  const pre = base + WEBVIEW_PATH;
  const outer = new URL(host.url);
  if (host.url.split('?')[0] !== pre + '/index.html' || content.url.split('?')[0] !== pre + '/fake.html' ||
      outer.searchParams.get('extensionId')?.toLowerCase() !== GOOGLE) return null;
  // Google opens the last conversation directly on startup, before the hub can send messages.
  const port = /^\/proxy\/([1-9]\d{0,4})\/(?:c\/[\w-]{1,200})?$/.exec(url.pathname)?.[1];
  if (!port || Number(port) > 65535 || port === url.port ||
      !url.searchParams.has('extensionView') || !url.searchParams.has('extensionVariant') || !url.searchParams.has('hostVersion')) return null;
  return unproxiedUrl(url.href, main.url);
}

/** @typedef {{ codeServerDir: string, extensionsDir: string, ports: () => number[] }} LocalServer */
/**
 * @param {ReturnType<typeof import('../network/request-hooks').requestHooks>} hooks
 * @param {() => LocalServer | null} local
 * @param {(port: string) => boolean} connected
 */
function attachAntigravity(hooks, local, connected) {
  // A code-server update switches directories. Tabs on the same release share the
  // preparation, including concurrent starts, but each checks the current extension list.
  /** @type {{ dir: string, file: Promise<string | null> } | undefined} */
  let prepared;
  async function moduleName(dir) {
    if (prepared?.dir !== dir) prepared = { dir, file: companion(dir) };
    const current = prepared;
    try {
      const file = await current.file;
      if (!file) return null;
      await fs.promises.access(file, fs.constants.R_OK);
      return path.basename(file);
    } catch {
      if (current === prepared) prepared = undefined;
      return null;
    }
  }

  const pages = new WeakMap();
  hooks.add('beforeRequest', { urls: [`http://127.0.0.1/*/static${SCRIPT}`, 'http://127.0.0.1/proxy/*'] }, async details => {
    try {
      const { frame, webContents, resourceType } = details;
      const server = local();
      const url = new URL(details.url);
      if (!server || !webContents || url.username || url.password || !connected(url.port) || !server.ports().includes(Number(url.port))) return;
      const main = webContents.mainFrame;
      const page = new URL(main.url);
      if (page.origin !== url.origin || page.username || page.password || page.pathname !== '/') return;
      if (resourceType === 'subFrame') {
        const redirectURL = hubUrl(url, frame, main, pages.get(main));
        if (redirectURL) {
          hubs.set(frame.parent, new URL(redirectURL).origin);
          return { redirectURL };
        }
        return;
      }
      if (resourceType !== 'script' || main !== frame || !url.pathname.endsWith(SCRIPT)) return;
      const prefix = url.pathname.slice(0, -SCRIPT.length);
      if (!/^\/stable-[\da-f]+\/static$/.test(prefix)) return;
      pages.delete(main);
      const { byId } = await readExtensionIndex(localFiles, server.extensionsDir);
      if (!byId.get(GOOGLE)?.validLocation) return;
      const dir = server.codeServerDir;
      const name = await moduleName(dir);
      if (!name || main !== webContents.mainFrame || server.codeServerDir !== dir || !server.ports().includes(Number(url.port))) return;
      pages.set(main, url.origin + prefix);
      return { redirectURL: new URL(name, url).href };
    } catch {
      // A partial extension index or a disappearing frame must let the regular workbench start.
    }
  });
}

module.exports = { attachAntigravity };
