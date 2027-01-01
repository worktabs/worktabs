// The page's pictures as SVG elements: 16px line icons in the text color, and the logos of the
// git services and the agents. The page loads this as a plain script; the tests require it.

// The git services' logos: Simple Icons (CC0-1.0), simpleicons.org. Agent marks are
// used for product identification only (THIRD_PARTY_NOTICES.md).
// All paths use their original 24px view box.
const LOGOS = {
  claude:
    'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z',
  // Our own initial, so the label remains distinct even without a product logo.
  antigravity: 'M2 21 9.75 3h4.5L22 21h-4.5L16 17H8l-1.5 4zM9.4 13.5h5.2L12 7z',
  github:
    'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
  gitlab:
    'm23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z',
  bitbucket:
    'M.778 1.213a.768.768 0 00-.768.892l3.263 19.81c.084.5.515.868 1.022.873H19.95a.772.772 0 00.77-.646l3.27-20.03a.768.768 0 00-.768-.891zM14.52 15.53H9.522L8.17 8.466h7.561z',
  // For an agent without a mark of its own here: a speech balloon.
  agent: 'M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
};

// 16px line icons in the text color; parts with class "fill" are solid.
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  home: [['path', { d: 'M1.5 7 8 1.5 14.5 7M3 6v8h3V9.5h4V14h3V6' }]],
  add: [['path', { d: 'M8 3.5v9M3.5 8h9' }]],
  // A section's fold mark, as in index.html.
  chevron: [['path', { d: 'M4.5 6.25 8 9.75l3.5-3.5' }]],
  terminal: [['path', { d: 'M3 4.5 6.5 8 3 11.5M8.5 12h4.5' }]],
  refresh: [['path', { d: 'M12.7 9.7A5 5 0 1 1 12.35 5.5M12.6 2.6v3.1H9.5' }]],
  repo: [['path', { d: 'M3.5 12.5V3a1 1 0 0 1 1-1h8v9.5h-8a1 1 0 0 0 0 2h8' }]],
  folder: [['path', { d: 'M2 4a1 1 0 0 1 1-1h3.5L8 4.5h5a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z' }]],
  issues: [
    ['circle', { cx: 8, cy: 8, r: 5.5 }],
    ['circle', { cx: 8, cy: 8, r: 1.25, class: 'fill' }],
  ],
  pulls: [
    ['circle', { cx: 4.5, cy: 3.5, r: 1.5 }],
    ['circle', { cx: 4.5, cy: 12.5, r: 1.5 }],
    ['circle', { cx: 11.5, cy: 12.5, r: 1.5 }],
    ['path', { d: 'M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H7M8.5 3 7 4.5 8.5 6' }],
  ],
  actions: [
    ['circle', { cx: 8, cy: 8, r: 5.5 }],
    ['path', { d: 'M6.75 5.75v4.5L10.25 8z', class: 'fill' }],
  ],
  branch: [
    ['circle', { cx: 4.5, cy: 3.5, r: 1.5 }],
    ['circle', { cx: 4.5, cy: 12.5, r: 1.5 }],
    ['circle', { cx: 11.5, cy: 4.5, r: 1.5 }],
    ['path', { d: 'M4.5 5v6M11.5 6c0 3.5-7 2.5-7 5' }],
  ],
  pullDraft: [
    ['circle', { cx: 4.5, cy: 3.5, r: 1.5 }],
    ['circle', { cx: 4.5, cy: 12.5, r: 1.5 }],
    ['circle', { cx: 11.5, cy: 12.5, r: 1.5 }],
    ['path', { d: 'M4.5 5v6' }],
    ['circle', { cx: 11.5, cy: 4, r: 0.9, class: 'fill' }],
    ['circle', { cx: 11.5, cy: 7.75, r: 0.9, class: 'fill' }],
  ],
  pullMerged: [
    ['circle', { cx: 4.5, cy: 3.5, r: 1.5 }],
    ['circle', { cx: 4.5, cy: 12.5, r: 1.5 }],
    ['circle', { cx: 11.5, cy: 9.5, r: 1.5 }],
    ['path', { d: 'M4.5 5v6M4.5 5c0 2.5 2 4.5 5.5 4.5' }],
  ],
  pullClosed: [
    ['circle', { cx: 4.5, cy: 3.5, r: 1.5 }],
    ['circle', { cx: 4.5, cy: 12.5, r: 1.5 }],
    ['circle', { cx: 11.5, cy: 12.5, r: 1.5 }],
    ['path', { d: 'M4.5 5v6M11.5 8v3M9.75 2.75l3.5 3.5M13.25 2.75l-3.5 3.5' }],
  ],
  checkPassed: [['path', { d: 'M3.5 8.5l3 3 6-7' }]],
  checkFailed: [['path', { d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' }]],
  clear: [['path', { d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' }]],
  checkPending: [['circle', { cx: 8, cy: 8, r: 3.5, class: 'fill' }]],
  // Commits not pushed: up.
  unpushed: [['path', { d: 'M8 13V3.5M4 7.5l4-4 4 4' }]],
  archive: [['path', { d: 'M2.5 3.5h11V6h-11zM3.5 6v6.5h9V6M6.5 8.5h3' }]],
  trash: [['path', { d: 'M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.75 8.5h6.5L12 4.5M6.75 7v3.5M9.25 7v3.5' }]],
  // VS Code's "Close All" (the close-all codicon): a box with a cross, before another.
  closeAll: [
    ['rect', { x: 2.5, y: 5.5, width: 8, height: 8, rx: 1 }],
    ['path', { d: 'M5.5 5.5v-2a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2M4.75 7.75l3.5 3.5M8.25 7.75l-3.5 3.5' }],
  ],
  lock: [
    ['rect', { x: 3.5, y: 7, width: 9, height: 6.5, rx: 1 }],
    ['path', { d: 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' }],
  ],
  building: [['path', { d: 'M2 13.5h12M3.5 13.5v-11h6v11M9.5 6.5h3v7M5.5 5h2M5.5 7.5h2M5.5 10h2' }]],
  // Clone: down into a tray.
  clone: [['path', { d: 'M8 2.5v7M5 6.75 8 9.75l3-3M2.5 10v2.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V10' }]],
  // The owner of repositories not cloned: one's own account, or an organization.
  person: [
    ['circle', { cx: 8, cy: 5.25, r: 2.75 }],
    ['path', { d: 'M2.75 14c0-2.9 2.35-4.75 5.25-4.75s5.25 1.85 5.25 4.75' }],
  ],
  organization: [
    ['circle', { cx: 5.5, cy: 5.5, r: 2.25 }],
    ['circle', { cx: 11.25, cy: 6.25, r: 1.75 }],
    ['path', { d: 'M1.5 13.5c0-2.4 1.8-4 4-4s4 1.6 4 4M10.25 9.65c.33-.1.65-.15 1-.15 1.8 0 3.25 1.3 3.25 3.25' }],
  ],
};

function createIcons({ document }) {
  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attributes] of ICONS[name]) {
      const part = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attributes)) part.setAttribute(key, String(value));
      svg.append(part);
    }
    return svg;
  }

  // A service's logo (LOGOS), in the text color as the icons are.
  function logo(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (name === 'codex') {
      const image = document.createElementNS(SVG_NS, 'image');
      image.setAttribute('href', '../assets/codex.svg');
      image.setAttribute('width', '24');
      image.setAttribute('height', '24');
      svg.append(image);
      return svg;
    }
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', 'fill');
    path.setAttribute('d', Object.hasOwn(LOGOS, name) ? LOGOS[name] : LOGOS.agent);
    svg.append(path);
    return svg;
  }

  function agentIcon(agent) {
    const mark = logo(agent);
    mark.classList.add('agent-icon', agent);
    return mark;
  }

  return { icon, logo, agentIcon };
}

if (typeof module === 'object') module.exports = { createIcons, ICONS, LOGOS };
