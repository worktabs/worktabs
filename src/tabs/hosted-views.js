const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { t } = require('../i18n');

const VIEWER = pathToFileURL(path.join(__dirname, 'hosted.html')).href;

// Only a document in the current launch can see that editor. In particular,
// a late event from the same tab before a profile switch must not be forwarded.
function hostedViews({ tabFor, current, managerFor }) {
  const pages = new WeakMap();
  let sequence = 0;
  function page(tab) {
    const url = VIEWER + '?view=' + ++sequence;
    pages.set(tab, { url, instance: managerFor(tab).instances.get(tab.id) });
    return url;
  }

  async function request({ sender, senderFrame }, message) {
    const tab = tabFor(sender.id);
    const view = pages.get(tab);
    if (!view || !senderFrame || senderFrame !== sender.mainFrame || senderFrame.url !== view.url ||
        sender !== tab.view.webContents || !current(tab) || tab.server !== 'running') {
      throw new Error(t('Hosted editor unavailable'));
    }
    const manager = managerFor(tab);
    if (!manager?.hosted || !view.instance || manager.instances.get(tab.id) !== view.instance) {
      throw new Error(t('Hosted editor unavailable'));
    }
    // Electron disables background throttling here. Skip new frame requests for hidden tabs.
    if (message?.type === 'frame' && !tab.view.getVisible()) return null;
    return manager.hostedRequest(tab.id, message);
  }

  return { page, request, uses: tab => !!managerFor(tab)?.hosted };
}

module.exports = { hostedViews };
