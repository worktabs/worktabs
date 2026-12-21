const fs = require('node:fs');
const { replaceFileSync } = require('../replace-file');
const { normalizeFolder } = require('../wsl/wsl');
const { reactAncestors, reactElementProps, webviewReactScript } = require('../conversations/webview-react');

// Whether the worktree root `root` is another worktree than the repository's main one `main`, so
// a linked one. Compare worktree roots, not the folder of a tab or the order tabs were opened in.
// (worktrees.js isLinkedWorktree instead looks at one folder's .git.)
function isOtherWorktree(root, main) {
  return !!root && !!main && normalizeFolder(root).toLowerCase() !== normalizeFolder(main).toLowerCase();
}

const ONBOARDING_SETTINGS = ['claudeCode.hideOnboarding'];

function onboardingSettings(linked) {
  return linked ? { 'claudeCode.hideOnboarding': true } : {};
}

// Only two independent, monotonic flags belong to the Worktabs profile.
// Loading once also keeps concurrent tabs from overwriting each other's flag.
/** @param {string} file */
function createCodexGuidance(file) {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* First run or unreadable. */ }
  const seen = { intro: saved?.intro === true, banner: saved?.banner === true };
  return {
    seen: (kind) => seen[kind] === true,
    remember(kind) {
      if (!Object.hasOwn(seen, kind) || seen[kind]) return;
      seen[kind] = true;
      try { replaceFileSync(file, JSON.stringify(seen) + '\n'); } catch { /* Keep the in-memory choice. */ }
    },
  };
}

// Inspect the assets in the actual frame, including remote and restored tabs.
// An installed extension index can describe a different build during an update.
// 26.1007.21434 and 26.1021.22027 are builds earlier Worktabs versions installed:
// drop them the next time this list is updated. See #485.
function guidanceVersion(document) {
  for (let i = 0; i < Math.min(document.scripts.length, 32); i++) {
    const script = document.scripts[i];
    const match = /\/openai\.chatgpt-(26\.1007\.21434|26\.1021\.22027|26\.1209\.41427)(?:-(?:win32|darwin|linux)-(?:x64|arm64))?\/webview\/assets\/[^/]+\.js(?:[?#]|$)/i.exec(script.src);
    if (match) return match[1];
  }
  return null;
}

// The heading may still be animating out when Next already belongs to the
// final notice. Match the current title, copy and control in ONE React render.
// Never call onAccept, handle a sign-in method or advance a consent screen.
function onboardingProbe(button, kind, version) {
  try {
    if (!version || button.disabled || button.getAttribute?.('aria-disabled') === 'true') return null;
    const mounted = reactAncestors(button);
    if (!mounted.available) return null;
    const props = mounted.props;
    if (kind === 'banner') {
      const banner = props.find((p) => p?.title?.props?.id === 'codex.appUpsellBanner.title'
        && p.primaryAction?.label?.props?.id === 'codex.appUpsellBanner.download');
      const dismiss = banner?.dismissAction;
      if (!dismiss?.ariaLabel || typeof dismiss.onClick !== 'function' ||
          !props.some((p) => typeof p?.setHasSeenAppUpsellBanner === 'function')) return null;
      if (button.getAttribute('aria-label') === dismiss.ariaLabel) return { step: 'dismiss', action: dismiss.onClick };
      // A user can also dismiss the banner by choosing Download. Never invoke it.
      if (props.some((p) => p?.children?.props?.id === 'codex.appUpsellBanner.download')) return { step: 'download', action: null };
      return null;
    }
    const modern = version === '26.1209.41427';
    const owner = props.findIndex((p) => p?.initialStep === 0 && typeof p.onAccept === 'function'
      && p.isUsingCopilotAuth === false && (modern ? p.isChatGptAuth : p.hasCloudAccess) === true);
    if (owner < 0) return null;
    for (const p of props.slice(0, owner)) {
      if (!Array.isArray(p?.children) || p.children.length !== 3) continue;
      const [heading, copy, controls] = p.children;
      const next = controls?.props?.children?.props?.children?.[1]?.props;
      if (next?.children?.props?.id !== 'codex.legal.continueButton' || typeof next.onClick !== 'function'
          || next.disabled || !props.includes(next)) continue;
      const message = (part) => reactElementProps(part, { maxDepth: 7, maxNodes: 24, includeSelected: false });
      const title = message(heading);
      const body = message(copy);
      if (!title.available || !body.available) return null;
      for (const step of modern ? ['intro', 'todo'] : ['intro', 'cloud', 'todo']) {
        if (title.props.some((node) => node.id === 'codex.legal.step.' + step + '.title')
            && body.props.some((node) => node.id === 'codex.legal.step.' + step + '.subtitle')) {
          return { step, action: next.onClick };
        }
      }
    }
  } catch { /* Unknown or unmounted component. */ }
  return null;
}

// A trusted click on the last informational slide or the banner is the only
// signal sent to Worktabs. No webview storage, text or account data leaves it.
function watchCodexOnboarding(environment, kind, seen) {
  const { document, MutationObserver, setTimeout, clearTimeout } = environment;
  const key = 'worktabsCodexGuidance_' + kind;
  environment[key]?.();
  return new Promise((resolve) => {
    let timer, observer, stopped = false, checks = 0;
    const attempted = new Set();
    function finish(remember = false) {
      if (stopped) return;
      stopped = true;
      observer?.disconnect();
      clearTimeout(timer);
      document.removeEventListener('click', clicked, true);
      delete environment[key];
      resolve(remember);
    }
    function clicked(event) {
      if (stopped || !event.isTrusted) return;
      const button = event.target?.closest?.('button');
      if (!button) return;
      const snapshot = onboardingProbe(button, kind, guidanceVersion(document));
      if (snapshot && (kind === 'banner' || snapshot.step === 'todo')) finish(true);
    }
    function schedule() {
      if (!stopped && timer == null) timer = setTimeout(check, 150);
    }
    function check() {
      timer = null;
      if (stopped) return;
      if (++checks > 120) return finish();
      const version = guidanceVersion(document);
      if (!version || (kind === 'intro' && !document.querySelector('h1'))) return;
      const buttons = document.querySelectorAll(kind === 'intro' ? 'button' : 'button[aria-label]');
      for (let i = 0; i < Math.min(64, buttons.length); i++) {
        const snapshot = onboardingProbe(buttons[i], kind, version);
        if (!snapshot?.action || attempted.has(snapshot.step)) continue;
        attempted.add(snapshot.step);
        try { Promise.resolve(snapshot.action()).catch(() => finish()); } catch { return finish(); }
        if (kind === 'banner' || snapshot.step === 'todo') return finish();
        schedule();
        return;
      }
    }
    environment[key] = () => finish();
    if (!seen) {
      document.addEventListener('click', clicked, true);
    } else {
      observer = new MutationObserver(schedule);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      schedule();
    }
  });
}

function codexOnboardingScript(kind, seen) {
  return webviewReactScript(`const guidanceVersion = ${guidanceVersion}; const onboardingProbe = ${onboardingProbe}; return (${watchCodexOnboarding})(window, ${JSON.stringify(kind)}, ${seen === true});`);
}

module.exports = { ONBOARDING_SETTINGS, isOtherWorktree, onboardingSettings, createCodexGuidance, onboardingProbe, codexOnboardingScript };
