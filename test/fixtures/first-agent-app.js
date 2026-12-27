// Exercise the first dialog through the real window and preload, stopping before any downloads.
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const preparation = require('../../src/code-server/startup-preparation');
const dir = process.env.WORKTABS_DATA_DIR;
if (!dir || !process.env.WORKTABS_HIDDEN) throw new Error('Expected a hidden test profile');
app.on('web-contents-created', (_, contents) => {
  contents.on('did-finish-load', () => {
    if (!contents.getURL().endsWith('/dialog/index.html')) return;
    // A hidden window may not get the animation frame that follows a button click.
    void contents.executeJavaScript(`window.host.ready().then(({ dialog }) => {
      if (dialog.buttons[1] === 'Codex') window.host.answer(dialog.id, 1, false);
      if (dialog.buttons[0] === 'Ask for approval') window.host.answer(dialog.id, 0, false);
    })`);
  });
});
preparation.prepareCodeServer = async ({ config }) => {
  fs.writeFileSync(path.join(dir, 'prepared.json'), JSON.stringify(config.resolvedExtensions));
  app.quit();
  return new Promise(() => {});
};
require('../../src/main');
