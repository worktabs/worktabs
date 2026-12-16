// Match a single render of the walkthrough. A heading from an exit animation
// can still exist in the DOM after the controls have changed.
const element = (props) => ({ props });

function slide(step, action, overrides = {}) {
  const next = { children: element({ id: 'codex.legal.continueButton' }), onClick: action };
  const heading = element({ children: element({ id: 'codex.legal.step.' + step + '.title' }) });
  const copy = element({ children: element({ id: 'codex.legal.step.' + step + '.subtitle' }) });
  const controls = element({ children: element({ children: [null, element(next)] }) });
  return [next, { children: [heading, copy, controls] },
    { initialStep: 0, isChatGptAuth: true, isUsingCopilotAuth: false, onAccept: () => { throw new Error('unexpected consent'); }, ...overrides }];
}

function banner(dismiss, download) {
  const label = element({ id: 'codex.appUpsellBanner.download' });
  return [
    download ? { children: label } : {},
    { title: element({ id: 'codex.appUpsellBanner.title' }), primaryAction: { label },
      dismissAction: { ariaLabel: '閉じる', onClick: dismiss } },
    { setHasSeenAppUpsellBanner: () => {} },
  ];
}

module.exports = { slide, banner };
