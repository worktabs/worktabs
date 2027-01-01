const fs = require('node:fs');
const path = require('node:path');
const { chatAgent } = require('./chat-frames');
const { isAntigravityHub } = require('../tabs/antigravity-hub');
const { localPath, withoutNewHost } = require('./hook-events');
const { firstAnswer } = require('./secondary-sidebar');

const LINK_AGE_MS = 3000;
// Claude Code's tool rows (Read, Edit, Write) link to "#!" and open the file by script, so the
// click only tells its name, after its parent folders when files of the row share it.
// The agents open every file in the editor. A plain click on a link to an HTML page goes to
// followPageLinks instead, unless the link names a line: then it is about the source.
const CHAT_FILE_LINKS = `(() => {
  if (window.worktabsTakeFileLink) return;
  // A reference is a path, where # may be part of a name. In an address, ? and # end the path.
  const PAGE = /\\.x?html?(?=$|#(?!L\\d)[^:\\\\/]*$)/i;
  const PAGE_ADDRESS = /^[^?#]*\\.x?html?(?=$|[?#](?!L\\d)[^:\\\\/]*$)/i;
  let pending;
  // The clicks kept for the app, which takes them one at a time: opening is the one it has.
  const kept = [];
  let following = false;
  let waiting;
  let opening;
  let taken;
  const linkOf = (event) => event.target.closest('a[href], [data-file-reference]');
  const keep = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const give = () => {
    if (!waiting || !kept.length) return;
    opening = kept.shift();
    waiting(opening.page);
    waiting = null;
  };
  window.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    pending = null;
    if (event.button !== 0 || !window.document.hasFocus()) return;
    const link = linkOf(event);
    if (!link) return;
    if (event.detail > 1 && link === taken) return keep(event);
    taken = null;
    const reference = link.hasAttribute('data-file-reference');
    const address = link.getAttribute(reference ? 'data-markdown-copy-text' : 'href');
    const named = !reference && address === '#!';
    const target = named ? link.textContent : address;
    if (target && !/^https?:/i.test(target) && !target.startsWith('//')) pending = { target, reference, named, at: Date.now() };
    const page = pending && !named && (reference ? PAGE : PAGE_ADDRESS).exec(target);
    if (!page || !following || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    // The end of a text selection, or a link the agent has turned off.
    if (window.getSelection()?.isCollapsed === false || link.getAttribute('aria-disabled') === 'true') return;
    keep(event);
    taken = link;
    kept.push({ link, file: pending, page: { target: target.slice(0, page.index + page[0].length), reference } });
    pending = null;
    give();
  }, true);
  // Codex opens the file on a double click too, after both clicks.
  window.addEventListener('dblclick', (event) => {
    if (event.isTrusted && taken && linkOf(event) === taken) keep(event);
  }, true);
  window.worktabsNextPageLink = () => new Promise((resolve) => {
    waiting?.(null);
    waiting = resolve;
    following = true;
    give();
  });
  // The click again, for the agent: made by script, so the listener above lets it through.
  window.worktabsOpenInEditor = () => {
    if (!opening) return;
    pending = { ...opening.file, at: Date.now() };
    opening.link.click();
  };
  window.worktabsTakeFileLink = () => {
    const link = pending;
    pending = null;
    return link;
  };
})()`;
const EDITOR_FILE_SCRIPT = `(() => {
  const editors = document.querySelectorAll('.monaco-workbench .part.editor:not([class*="modal-editor"]) .editor-group-container.active .monaco-editor[data-uri]');
  return [...editors].find((editor) => editor.checkVisibility())?.getAttribute('data-uri') || null;
})()`;

// The path a link names, as VS Code writes it in a URI: "/C:/repo/page.html" on Windows.
function linkedPath(value, folder = '/', reference = false) {
  if (typeof value !== 'string' || !value) return null;
  let target = value.replaceAll('\\', '/');
  if (target.startsWith('//')) return null;
  if (/^(file|vscode-remote):\/\//i.test(target)) target = decodeURIComponent(new URL(target).pathname);
  else if (!reference) target = decodeURIComponent(target.split(/[?#]/)[0]);
  target = target.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, '');
  if (/^[a-z]:\//i.test(target)) target = '/' + target;
  if (!target || /^[a-z][\w+.-]*:/i.test(target)) return null;
  return path.posix.resolve(folder, target);
}

// The same, to compare: Windows paths differ in case.
function filePath(value, folder, reference) {
  const target = linkedPath(value, folder, reference);
  return target && /^\/[a-z]:\//i.test(target) ? target.toLowerCase() : target;
}

const folderOf = (contents) => new URL(contents.getURL()).searchParams.get('folder');

// Opens the page a chat link names with `openFile`, which resolves whether it did. False when the
// app cannot read the file, as in an SSH tab, the outbound rules deny it, or nothing opened it.
async function openPage(link, { folder, tabFolder, openFile, stat }) {
  try {
    const target = linkedPath(link.target, folder, link.reference);
    if (!target) return false;
    // Normalized first: a decoded link can hide a network path behind other separators.
    const file = path.normalize(localPath(tabFolder, target.replace(/^\/(?=[a-z]:\/)/i, '')));
    // Opening any other file could run it, and what was clicked comes from the chat's page.
    if (!/\.x?html?$/i.test(file)) return false;
    if (!path.isAbsolute(file) || !withoutNewHost(file, tabFolder) || !(await stat(file)).isFile()) return false;
    return await openFile(file);
  } catch {
    return false;
  }
}

// Opens the HTML pages clicked in a chat frame in the browser, one after another, until the frame
// goes away. The agent opens a page in the editor when the browser cannot.
async function followPageLinks(frame, { contents, tabFolder, openFile, stat = fs.promises.stat }) {
  for (;;) {
    const link = await frame.executeJavaScript('window.worktabsNextPageLink?.()');
    if (!link?.target) return;
    if (await openPage(link, { folder: folderOf(contents), tabFolder, openFile, stat })) continue;
    await frame.executeJavaScript('window.worktabsOpenInEditor?.()');
  }
}

// The clicked link whose file the workbench shows now, or null. `relative`: its path counts from the
// chat's folder. The workbench can reveal the previous model while Monaco loads the linked file.
async function openedChatFile(contents, since, activeCustomEditor) {
  const frames = contents.mainFrame.framesInSubtree.filter(frame => chatAgent(frame) || isAntigravityHub(frame));
  const links = await Promise.all(frames.map((frame) => frame.executeJavaScript('window.worktabsTakeFileLink?.()').catch(() => null)));
  const now = Date.now();
  const link = links.filter((entry) => entry?.at >= since && entry.at <= now && now - entry.at < LINK_AGE_MS)
    .sort((a, b) => b.at - a.at)[0];
  if (!link) return null;
  const folder = folderOf(contents);
  const target = link.named ? filePath(link.target, '/', true) : filePath(link.target, folder, link.reference);
  if (!target) return null;
  const isTarget = (file) => link.named ? Boolean(file?.toLowerCase().endsWith(target.toLowerCase())) : file === target;
  // Image previews have no Monaco model. Only the extension knows their full path.
  const recent = () => Date.now() - link.at < LINK_AGE_MS;
  let helperAvailable = true;
  const matches = async () => {
    let uri = await contents.executeJavaScript(EDITOR_FILE_SCRIPT);
    if (!uri && helperAvailable && recent()) {
      uri = await activeCustomEditor();
      helperAvailable = uri !== false;
    }
    return recent() && isTarget(filePath(uri));
  };
  if (!(await firstAnswer(matches, (match) => match || !recent(), { attempts: 10, interval: 100 }))) return null;
  return { relative: !link.named && target !== filePath(link.target, '/', link.reference) };
}

module.exports = { CHAT_FILE_LINKS, EDITOR_FILE_SCRIPT, followPageLinks, openedChatFile };
