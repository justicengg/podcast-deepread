/* Unified 24x24 stroke-rounded icon set (Hugeicons-inspired, 1.5px stroke, offline zero-dep). */
(function () {
  const ATTRS =
    'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

  const PATHS = {
    brand:
      '<path d="M5 19V5a2 2 0 0 1 2-2h5.5a5.5 5.5 0 0 1 0 11H5"/><path d="M5 14h6.5a4.5 4.5 0 0 1 0 9H7a2 2 0 0 1-2-2" opacity=".0"/><path d="M9 17.5h7"/>',
    library:
      '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5v-15Z"/><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5A2.5 2.5 0 0 1 4 20.5Z"/><path d="M8.5 7.5h6"/><path d="M8.5 11h4"/>',
    notes:
      '<path d="M14.5 3.5H7a2.5 2.5 0 0 0-2.5 2.5v12A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5V8.5l-5-5Z"/><path d="M14 3.5V9h5.5"/><path d="M8.5 13h7"/><path d="M8.5 16.5h4.5"/>',
    collection:
      '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-10Z"/>',
    bookmark:
      '<path d="M6.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v16.5l-5.5-3.5L6.5 21V4.5Z"/>',
    bookmarkFilled:
      '<path d="M6.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v16.5l-5.5-3.5L6.5 21V4.5Z" fill="currentColor"/>',
    highlight:
      '<path d="m14.5 4.5 5 5-9.5 9.5H5v-5l9.5-9.5Z"/><path d="m12.5 6.5 5 5"/><path d="M5 20.5h14"/>',
    search:
      '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>',
    plus:
      '<path d="M12 5v14"/><path d="M5 12h14"/>',
    menu:
      '<path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/>',
    close:
      '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>',
    focus:
      '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9 4.5v15"/>',
    chevronUp:
      '<path d="m6 14 6-6 6 6"/>',
    chevronDown:
      '<path d="m6 10 6 6 6-6"/>',
    arrowUpRight:
      '<path d="M7 17 17 7"/><path d="M9 7h8v8"/>',
    play:
      '<path d="M8 5.5v13l10.5-6.5L8 5.5Z" fill="currentColor" stroke="none"/>',
    pause:
      '<rect x="6.5" y="5" width="3.8" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.7" y="5" width="3.8" height="14" rx="1" fill="currentColor" stroke="none"/>',
    back15:
      '<path d="M12 5V2.5L8 6l4 3.5V7a5.5 5.5 0 1 1-5.2 7.3"/>',
    forward15:
      '<path d="M12 5V2.5L16 6l-4 3.5V7a5.5 5.5 0 1 0 5.2 7.3"/>',
    sun:
      '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/>',
    moon:
      '<path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10Z"/>',
    paper:
      '<path d="M6 3.5h9l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 20V5a1.5 1.5 0 0 1 1-1.5Z"/><path d="M8.5 10h7"/><path d="M8.5 14h7"/><path d="M8.5 18h4"/>',
    download:
      '<path d="M12 4v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4.5 19.5h15"/>',
    backup:
      '<path d="M4 12a8 8 0 1 1 2.3 5.7"/><path d="M4 17v-5h5"/><path d="M12 8v4l2.5 1.5"/>',
    edit:
      '<path d="m14.8 5.2 4 4L8.5 19.5H4.5v-4L14.8 5.2Z"/>',
    trash:
      '<path d="M4.5 7h15"/><path d="M9.5 4h5"/><path d="M6.5 7l1 13a1.5 1.5 0 0 0 1.5 1.4h6a1.5 1.5 0 0 0 1.5-1.4l1-13"/>',
    check:
      '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    headphones:
      '<path d="M4.5 14v-2a7.5 7.5 0 0 1 15 0v2"/><rect x="3.5" y="13.5" width="3.5" height="6" rx="1.5"/><rect x="17" y="13.5" width="3.5" height="6" rx="1.5"/>',
    copy:
      '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4.5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1"/>',
    sparkles:
      '<path d="M12 3.5l1.8 5.2L19 10.5l-5.2 1.8L12 17.5l-1.8-5.2L5 10.5l5.2-1.8L12 3.5Z"/>',
    noteAdd:
      '<path d="M14 4H6.5A2 2 0 0 0 4.5 6v12a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6.5"/><path d="M18 3.5v5"/><path d="M15.5 6h5"/><path d="M8.5 12h7"/><path d="M8.5 15.5h4"/>',
    tag:
      '<path d="M12.5 4H5a1 1 0 0 0-1 1v7.5l8.8 8.8a1.5 1.5 0 0 0 2.1 0l6.4-6.4a1.5 1.5 0 0 0 0-2.1L12.5 4Z"/><circle cx="8.5" cy="8.5" r="1" fill="currentColor" stroke="none"/>',
    expand:
      '<path d="m7 9 5 5 5-5"/>',
    collapse:
      '<path d="m7 15 5-5 5 5"/>',
    arrowLeft:
      '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
    more:
      '<circle cx="6" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
    database:
      '<ellipse cx="12" cy="6" rx="7" ry="2.8"/><path d="M5 6v12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V6"/><path d="M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8"/>',
    listCozy:
      '<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/>',
    listCompact:
      '<path d="M4 5.5h16"/><path d="M4 10h16"/><path d="M4 14.5h16"/><path d="M4 19h12"/>',
    sliders:
      '<path d="M4 7h10"/><path d="M18 7h2"/><circle cx="16" cy="7" r="2"/><path d="M4 17h4"/><path d="M12 17h8"/><circle cx="10" cy="17" r="2"/>'
  };

  function svg(name, size, extraClass) {
    const body = PATHS[name];
    if (!body) return '';
    const px = size || 16;
    const cls = 'icon' + (extraClass ? ' ' + extraClass : '');
    return '<svg class="' + cls + '" width="' + px + '" height="' + px + '" ' + ATTRS + '>' + body + '</svg>';
  }

  function el(name, size, extraClass) {
    const tpl = document.createElement('template');
    tpl.innerHTML = svg(name, size, extraClass);
    return tpl.content.firstElementChild;
  }

  window.Icons = { svg, el, has: (name) => Boolean(PATHS[name]) };
})();
