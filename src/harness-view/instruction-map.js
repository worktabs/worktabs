function createInstructionMap({ $, num, esc, chip, open }) {
  // The diagram and compact list use the same buttons and the same evidence.
  // Only the selected file's immediate neighbors need layout.
  function relationLabel(edge) {
    return [
      edge.imported && t('Declared import'),
      edge.linked && t('Markdown link'),
      edge.loads !== null && !edge.imported && t('No matching import in the current design'),
      edge.loads !== null ? t('Observed loads {count}', { count: num(edge.loads) }) : t('No recorded load on this path'),
    ].filter(Boolean).join(' · ');
  }

  function loadLabel(file) {
    return [
      t('Total loads {count}', { count: file.loaded === null ? '—' : num(file.loaded) }),
      file.unassigned > 0 && t('Without a known parent {count}', { count: num(file.unassigned) }),
      !file.current && t('Outside the current design'),
    ].filter(Boolean).join(' · ');
  }

  function relationshipText(file) {
    const list = (title, edges, key) => !edges.length ? '' : '<b>' + esc(title) + '</b><ul>'
      + edges.map((edge) => '<li>' + esc(edge[key].slice(4)) + ' · ' + esc(relationLabel(edge)) + '</li>').join('') + '</ul>';
    return '<div class="map-description">' + esc(loadLabel(file))
      + list(t('Sources'), file.parents, 'from') + list(t('Dependencies'), file.children, 'to')
      + (!file.parents.length && !file.children.length ? '<p>' + esc(t('No known relationships.')) + '</p>' : '') + '</div>';
  }

  function drawMap(files, id) {
    const root = $('instruction-map');
    root.hidden = !files?.size;
    if (root.hidden) {
      root.replaceChildren();
      return;
    }
    const file = files.get(id) || files.get('ctx:CLAUDE.md') || files.values().next().value;
    const count = file.parents.length + file.children.length;
    const graphical = typeof SVGPathElement !== 'undefined' && count > 0 && count <= 8;
    const group = (heading, edges, key) => '<section><h3>' + esc(heading) + '</h3>' + (edges.length ? edges.map((edge) => {
      const other = files.get(edge[key]);
      const weight = edge.loads ? Math.min(5, 1 + Math.log2(1 + edge.loads)) : 1;
      const line = graphical ? `<svg aria-hidden="true" width="1" height="1"><path stroke-width="${weight}"/></svg>` : '';
      return `<button type="button" data-file="${esc(other.id)}" class="neighbor${edge.imported ? ' declared' : ''}${edge.loads ? ' observed' : ''}">`
        + line + '<b class="mono">' + esc(other.key) + '</b><span>' + esc(relationLabel(edge)) + '</span></button>';
    }).join('') : '<span>' + esc(t('None')) + '</span>') + '</section>';
    root.innerHTML = '<h3>' + esc(t('Instruction map')) + '</h3><p>' + esc(t('Current imports and links are separate from Claude Code loads in this period. Links alone show no load.')) + '</p>'
      + '<div class="relations' + (graphical ? ' diagram' : '') + '">'
      + group(t('Sources'), file.parents, 'from')
      + `<button id="map-file" aria-current="true" type="button" data-file="${esc(file.id)}"><b class="mono">${esc(file.key)}</b>${chip(file.scope)}<span>${esc(loadLabel(file))}</span></button>`
      + group(t('Dependencies'), file.children, 'to') + '</div>'
      + (graphical ? '<p class="map-key">' + esc(t('Solid · import or observed load. Dashed · link only. Thicker paths show more observed loads.')) + '</p>' : '');
    for (const button of root.querySelectorAll('button')) {
      button.setAttribute('aria-controls', 'inspector');
      button.addEventListener('click', () => open(button.dataset.file));
    }
    positionPaths();
  }

  // The only work on resize is to connect the visible buttons. CSS switches
  // to the indented list without rebuilding nodes or reading the workspace.
  function positionPaths() {
    const center = $('map-file');
    if (!center) return;
    const box = center.getBoundingClientRect();
    for (const svg of $('instruction-map').querySelectorAll('svg')) {
      if (!svg.getClientRects().length) continue;
      const row = svg.parentElement.getBoundingClientRect();
      const left = row.left < box.left;
      const start = left ? row.width : 0;
      const end = (left ? box.left : box.right) - row.left;
      const mid = (start + end) / 2;
      const y = row.height / 2;
      const target = box.top + box.height / 2 - row.top;
      svg.querySelector('path').setAttribute('d', `M ${start} ${y} C ${mid} ${y} ${mid} ${target} ${end} ${target}`);
    }
  }

  new ResizeObserver(positionPaths).observe($('instruction-map'));
  return { drawMap, relationshipText };
}
