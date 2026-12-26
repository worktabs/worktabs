const { posix } = require('node:path');
const { chatAgent } = require('./chat-frames');
const { firstAnswer } = require('./secondary-sidebar');

const LINK_AGE_MS = 3000;
// Claude Code's tool rows (Read, Edit, Write) link to "#!" and open the file by script, so the
// click only tells its name, after its parent folders when files of the row share it.
const CHAT_FILE_LINKS = `(() => {
  if (window.worktabsTakeFileLink) return;
  let pending;
  window.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    pending = null;
    if (event.button !== 0 || !window.document.hasFocus()) return;
    const link = event.target.closest('a[href], [data-file-reference]');
    if (!link) return;
    const reference = link.hasAttribute('data-file-reference');
    const address = link.getAttribute(reference ? 'data-markdown-copy-text' : 'href');
    const named = !reference && address === '#!';
    const target = named ? link.textContent : address;
    if (target && !/^https?:/i.test(target) && !target.startsWith('//')) pending = { target, reference, named, at: Date.now() };
  }, true);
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

function filePath(value, folder = '/', reference = false) {
  if (typeof value !== 'string' || !value) return null;
  let path = value.replaceAll('\\', '/');
  if (path.startsWith('//')) return null;
  if (/^(file|vscode-remote):\/\//i.test(path)) path = decodeURIComponent(new URL(path).pathname);
  else if (!reference) path = decodeURIComponent(path.split(/[?#]/)[0]);
  path = path.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, '');
  if (/^[a-z]:\//i.test(path)) path = '/' + path;
  if (!path || /^[a-z][\w+.-]*:/i.test(path)) return null;
  path = posix.resolve(folder, path);
  return /^\/[a-z]:\//i.test(path) ? path.toLowerCase() : path;
}

// The workbench can reveal the previous model while Monaco loads the linked file.
async function openedChatFile(contents, since, activeCustomEditor) {
  const frames = contents.mainFrame.framesInSubtree.filter(chatAgent);
  const links = await Promise.all(frames.map((frame) => frame.executeJavaScript('window.worktabsTakeFileLink?.()').catch(() => null)));
  const now = Date.now();
  const link = links.filter((entry) => entry?.at >= since && entry.at <= now && now - entry.at < LINK_AGE_MS)
    .sort((a, b) => b.at - a.at)[0];
  if (!link) return false;
  const folder = new URL(contents.getURL()).searchParams.get('folder');
  const target = link.named ? filePath(link.target, '/', true) : filePath(link.target, folder, link.reference);
  if (!target) return false;
  const isTarget = (path) => link.named ? Boolean(path?.toLowerCase().endsWith(target.toLowerCase())) : path === target;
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
  return Boolean(await firstAnswer(matches, (match) => match || !recent(), { attempts: 10, interval: 100 }));
}

module.exports = { CHAT_FILE_LINKS, EDITOR_FILE_SCRIPT, openedChatFile };
