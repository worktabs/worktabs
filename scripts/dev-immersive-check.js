// Immersive chat check: opens a folder with both agents, types a draft in the Claude chat, and
// switches to the immersive chat (Chat in the header) and back (Code). Checks that the chat covers
// exactly the tab area, that what is around it is hidden and takes no focus, that switching agents
// there sends nothing, and that the way back keeps the widths, the chat's frame and the draft.
// Chat and Code are one choice for all tabs: checks that a second tab follows it, that opening a
// file brings back only that tab's workbench, and that a tab suspended in Chat starts in Chat,
// with its side bar as wide as before once Code is pressed. No prompt is sent.
//
// usage: node scripts/dev-immersive-check.js <trusted folder with a README.md> <another trusted folder> [<shot command>]
// <shot command>: run with a name to take a picture of the window (chat-claude, chat-codex, code).
const { execFileSync } = require('child_process');
const path = require('path');
const { PAGE_STATE_SCRIPT } = require('../src/conversations/immersive-chat');
const { CHAT_WIDTH_SCRIPT, SECONDARY_VIEW_SCRIPT, resizeScript } = require('../src/conversations/secondary-sidebar');
const { call, inSidebarChat, log, run, sleep, until } = require('./dev-lib');

const FOLDER = path.resolve(process.argv[2]);
const OTHER = path.resolve(process.argv[3]);
const SHOT = process.argv[4];
const CLAUDE = 'workbench.view.extension.claude-sidebar-secondary';
const CODEX = 'workbench.view.extension.codexSecondaryViewContainer';
const DRAFT = `immersive check draft ${Date.now()}, never sent`;

const tabFor = async (id) => (await call('state')).tabs.find((tab) => tab.id === id);
const main = (id, js) => call('eval', { id, js });
const shown = (id) => main(id, SECONDARY_VIEW_SCRIPT);

function expect(what, ok, detail = '') {
  log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail && ` (${detail})`}`);
  if (!ok) process.exitCode = 1;
}

async function shot(name) {
  if (!SHOT) return;
  await sleep(1500);
  execFileSync('bash', [SHOT, name], { stdio: 'inherit' });
}

// The sizes of the workbench's parts, and where the chat is in the page.
const rects = (id) => main(id, `(() => Object.fromEntries(['sidebar', 'editor', 'auxiliarybar'].map((name) => {
  const part = document.querySelector('.monaco-workbench .part.' + name);
  const box = part.getBoundingClientRect();
  return [name, part.checkVisibility() ? [box.x, box.y, box.width, box.height].map(Math.round).join(',') : 'hidden'];
})))()`);

const draft = (id) => inSidebarChat(id, `document.querySelector('[aria-label="Message input"]').innerText.trim()`);
const sameChat = async (id) => (await inSidebarChat(id, 'window.__immersiveCheck === true')) === true
  && main(id, `[...document.querySelectorAll('iframe')].some((frame) => frame.__immersiveCheck)`);

// Whether nothing of `selector` shows, and none of it can take the focus.
const hidden = (id, selector) => main(id, `(() => {
  const elements = [...document.querySelectorAll(${JSON.stringify(selector)})];
  const focusable = elements.flatMap((element) => [element, ...element.querySelectorAll('a, button, [tabindex]')]);
  const before = document.activeElement;
  const taken = focusable.some((element) => { element.focus(); return document.activeElement === element && element !== before; });
  return { found: elements.length, visible: elements.filter((element) => getComputedStyle(element).visibility !== 'hidden' && element.checkVisibility()).length, taken };
})()`);

// The window's tab area against what the chat's part covers, both in DIPs.
async function covers(id) {
  const layout = await call('layout');
  const view = layout.tabs[id];
  const page = await main(id, `(() => { const box = document.querySelector('.part.auxiliarybar').getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height, inner: innerWidth }; })()`);
  const zoom = view.width / page.inner;
  const chat = { x: view.x + page.x * zoom, y: view.y + page.y * zoom, width: page.width * zoom, height: page.height * zoom };
  const off = Math.max(...Object.keys(chat).map((key) => Math.abs(chat[key] - layout.empty[key])));
  return { ok: off <= 1.5, detail: `chat ${Object.values(chat).map(Math.round)} area ${Object.values(layout.empty)}` };
}

async function immersive(id) {
  const { tabs, empty } = await call('layout');
  return tabs[id].height > empty.height;
}

async function agent(id, name, view) {
  await main(id, `document.querySelector('.part.auxiliarybar .composite-bar .action-label[aria-label^="${name}"]').click()`);
  await until(`${name} in the side bar`, async () => (await shown(id)) === view, 30000, 300);
}

async function enter(id) {
  await call('chatView', {});
  await until('the immersive chat', () => immersive(id), 20000, 300);
  await sleep(1000);
}

async function ready(id) {
  await until('the tab to run', async () => (await tabFor(id)).server === 'running', 180000);
  // The side bar may show Codex, or be closed.
  await until('the helper', () => call('helper', { id, route: '/show-chat', body: { agent: 'claude' } }), 90000);
  await until('the Claude chat', () => inSidebarChat(id, 'true'), 90000);
}

const code = () => call('chatView', { shown: false });

run(async () => {
  await code();
  const other = await call('open', { folder: OTHER });
  await ready(other);
  const id = await call('open', { folder: FOLDER });
  await ready(id);
  await until('the draft', () => inSidebarChat(id, `(() => {
    const input = document.querySelector('[aria-label="Message input"]');
    window.__immersiveCheck = true;
    window.focus();
    input.focus();
    document.execCommand('selectAll');
    document.execCommand('insertText', false, ${JSON.stringify(DRAFT)});
    return input.innerText.includes(${JSON.stringify(DRAFT)});
  })()`), 60000);
  await sleep(3000);
  await main(id, `document.querySelectorAll('iframe').forEach((frame) => { if (frame.checkVisibility()) frame.__immersiveCheck = true; })`);
  const sessions = async () => (await call('state')).sessions;
  const before = { rects: await rects(id), width: await main(id, CHAT_WIDTH_SCRIPT), layout: await call('layout'), sessions: JSON.stringify(await sessions()) };
  log('full workbench:', JSON.stringify(before.rects));
  await shot('code');

  await enter(id);
  const cover = await covers(id);
  expect('the chat covers exactly the tab area', cover.ok, cover.detail);
  for (const selector of ['.part.titlebar', '.part.activitybar', '.part.statusbar', '.part.auxiliarybar > .title > .global-actions']) {
    const state = await hidden(id, selector);
    expect(`${selector} is invisible and not focusable`, state.found > 0 && !state.visible && !state.taken, JSON.stringify(state));
  }
  expect('the editor and primary side bar are hidden', (await main(id, PAGE_STATE_SCRIPT)).maximized);
  expect('the same chat frame and draft', (await sameChat(id)) && (await draft(id)) === DRAFT);
  await shot('chat-claude');

  await agent(id, 'Codex', CODEX);
  await sleep(8000);
  expect('still immersive with Codex', (await immersive(id)) && (await covers(id)).ok);
  await shot('chat-codex');
  await agent(id, 'Claude Code', CLAUDE);
  await sleep(1000);
  expect('still immersive with Claude Code, the draft unsent', (await immersive(id)) && (await draft(id)) === DRAFT);

  expect('the hidden tab follows the choice', await immersive(other));
  await code();
  await sleep(1500);
  expect('and follows it back', !(await immersive(other)));
  const after = { rects: await rects(id), width: await main(id, CHAT_WIDTH_SCRIPT), layout: await call('layout') };
  expect('the widths are back', JSON.stringify(after.rects) === JSON.stringify(before.rects), JSON.stringify(after.rects));
  expect('the view is back in its place', JSON.stringify(after.layout.tabs[id]) === JSON.stringify(before.layout.tabs[id]));
  expect('the title bar shows again', (await hidden(id, '.part.titlebar')).visible > 0);
  expect('the same chat frame and draft', (await sameChat(id)) && (await draft(id)) === DRAFT);
  expect('nothing was sent', JSON.stringify(await sessions()) === before.sessions);

  await enter(id);
  await call('helper', { id, route: '/harness-file', body: { root: FOLDER, file: 'README.md' } });
  await until('the workbench after opening a file', async () => !(await immersive(id)), 10000, 300).catch(() => {});
  expect('opening a file brings the workbench back', !(await immersive(id)) && (await rects(id)).editor !== 'hidden');
  expect('nothing stays hidden', (await hidden(id, '.part.titlebar')).visible > 0);
  expect('the other tab stays in Chat', await immersive(other));
  await inSidebarChat(id, `(() => { const input = document.querySelector('[aria-label="Message input"]'); input.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return true; })()`);

  // Wider than VS Code's minimum, which the side bar would come back at.
  await code();
  await sleep(1000);
  await main(id, resizeScript(280, 'sidebar'));
  await sleep(500);
  const kept = (await rects(id)).sidebar;
  expect('the side bar is wide before the suspend', kept.split(',')[2] === '280', kept);
  await enter(id);
  // VS Code saves its layout every 5 seconds.
  await sleep(6500);
  await call('suspend', { id });
  await call('activate', { id });
  await until('the resumed tab in Chat', async () => (await tabFor(id)).server === 'running' && immersive(id), 60000, 300).catch(() => {});
  await sleep(1000);
  expect('a tab suspended in Chat starts in Chat', (await immersive(id)) && (await main(id, PAGE_STATE_SCRIPT)).maximized);
  await code();
  await sleep(2000);
  const resumed = (await rects(id)).sidebar;
  expect('with its side bar as wide once Code is pressed', resumed === kept, `${resumed}, was ${kept}`);

  // VS Code still has the maximized layout saved when it stops right after Code is pressed.
  await call('chatView', { shown: true });
  await sleep(6500);
  await call('chatView', { shown: false });
  await sleep(500);
  await call('suspend', { id });
  await call('activate', { id });
  await ready(id);
  await sleep(3000);
  expect('a tab suspended right after Code starts in the workbench', (await rects(id)).editor !== 'hidden');
});
