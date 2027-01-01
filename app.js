/* Podcast DeepRead V2 — Bilingual Reader, Local SQLite Notes & In-Place Audio Controller */
(function () {
  const $ = (id) => document.getElementById(id);
  const audio = $('audio');
  const StoreAPI = window.DeepReadStore;
  const Icons = window.Icons;
  const fmt = StoreAPI.formatTimestamp;
  const episodes = StoreAPI.ensureEpisodeIds(window.EPISODES || []);
  const store = StoreAPI.createStore(episodes);

  function hydrateIcons(root) {
    (root || document).querySelectorAll('[data-icon]').forEach((holder) => {
      const name = holder.getAttribute('data-icon');
      const size = Number(holder.getAttribute('data-size')) || 16;
      if (Icons && Icons.has(name)) {
        holder.innerHTML = Icons.svg(name, size);
      }
    });
  }
  hydrateIcons();

  const totalDuration = episodes.reduce((sum, ep) => sum + (Number(ep.duration) || 0), 0);
  if ($('collectionSummary')) $('collectionSummary').textContent = String(episodes.length);
  $('collectionStats').textContent =
    episodes.length +
    (episodes.length === 1 ? ' episode · ' : ' episodes · ') +
    Math.max(1, Math.round(totalDuration / 60)) +
    ' min';

  // ---------------- App State ----------------
  let workspace = 'library'; // 'library' | 'notes'
  let currentEpisodeIdx = 0; // Episode currently open in Library view
  let playingEpisodeIdx = -1; // Episode currently loaded in <audio> player (decoupled!)
  let playingNoteId = ''; // Note being auditioned in-place in Notes view
  let activeSegIdx = -1;
  let mode = localStorage.getItem('karp-mode') || 'both';
  let bilingualLayout = localStorage.getItem('deepread-bilingual-layout') || 'auto'; // 'auto' | 'split' | 'stacked'
  let fontSize = Number(localStorage.getItem('karp-size')) || 18;
  let notesDensity = localStorage.getItem('deepread-notes-density') || 'cozy'; // 'cozy' | 'compact'
  let searchMatches = [];
  let searchMatchIndex = 0;

  // Persisted open sidebar groups
  function loadOpenGroups() {
    try {
      const raw = localStorage.getItem('deepread-open-groups');
      if (!raw) return null;
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? new Set(arr.map(String)) : null;
    } catch {
      return null;
    }
  }
  function saveOpenGroups(set) {
    try {
      localStorage.setItem('deepread-open-groups', JSON.stringify(Array.from(set)));
    } catch {}
  }
  let openGroups = loadOpenGroups();

  // Reading inline state
  let activeComposer = null;
  let openDrawerSegIds = new Set();
  let pendingSelection = null;

  // Notes workspace state
  let notesFilter = {
    view: 'all', // 'all' | 'highlights' | 'collection'
    collectionId: '',
    tag: '',
    episodeId: '',
    query: '',
    sort: 'updatedAt-desc'
  };
  let expandedNoteIds = new Set();
  let editingNoteInListId = null;
  let openMoreMenuNoteId = null;
  let selectMode = false;
  let selectedNoteIds = new Set();
  let notesReturnSnapshot = null;

  // Modal state
  let editingCollectionId = null;
  let exportTargetNotes = [];
  let exportMeta = { title: 'Podcast DeepRead Notes', description: '', filename: 'deepread-notes.md' };

  // Toast helper
  let toastTimer = null;
  function showToast(message) {
    const node = $('toast');
    node.textContent = message;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      node.hidden = true;
    }, 2600);
  }

  function el(tag, cls, txt) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (txt !== undefined) node.textContent = txt;
    return node;
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return (
      d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
      ', ' +
      d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
    );
  }

  function formatShortDuration(sec) {
    const m = Math.max(1, Math.round((Number(sec) || 0) / 60));
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem ? h + 'h ' + rem + 'm' : h + 'h';
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function closeMobileNav() {
    document.body.classList.remove('nav-open');
  }

  // ---------------- Resizable Sidebar ----------------
  function applySidebarWidth(px) {
    const clamped = Math.min(420, Math.max(210, Math.round(px)));
    document.documentElement.style.setProperty('--sidebar', clamped + 'px');
    localStorage.setItem('deepread-sidebar-w', String(clamped));
  }

  const savedSidebarW = Number(localStorage.getItem('deepread-sidebar-w'));
  if (savedSidebarW >= 210 && savedSidebarW <= 420) {
    document.documentElement.style.setProperty('--sidebar', savedSidebarW + 'px');
  }

  const resizer = $('sidebarResizer');
  if (resizer) {
    resizer.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      document.body.classList.add('resizing-sidebar');
      const onMove = (moveEv) => applySidebarWidth(moveEv.clientX);
      const onUp = () => {
        document.body.classList.remove('resizing-sidebar');
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // ---------------- Storage Status & Sync UI (V3 4-State Outbox) ----------------
  let lastAnnouncedError = '';
  function renderStorageStatus(info) {
    const btn = $('storageStatusBtn');
    const txt = $('storageStatusText');
    if (!btn || !txt) return;
    btn.classList.remove('is-sqlite', 'is-saving', 'is-queued', 'is-error');
    const pending = Number(info.pendingCount) || 0;

    if (info.syncStatus === 'error') {
      btn.classList.add('is-error');
      txt.textContent = pending > 0 ? 'Sync failed (' + pending + ') · Retry' : 'Sync failed · Retry';
      btn.title =
        'Local database sync failed: ' +
        (info.syncError || 'Server unreachable') +
        (pending > 0 ? ' (' + pending + ' queued in browser).' : '.') +
        ' Click to retry.';
    } else if (info.syncStatus === 'saving') {
      btn.classList.add('is-saving');
      txt.textContent = pending > 1 ? 'Saving (' + pending + ')…' : 'Saving…';
      btn.title = 'Committing ' + Math.max(1, pending) + ' pending change(s) to local SQLite…';
    } else if (info.syncStatus === 'queued' || pending > 0) {
      btn.classList.add('is-queued');
      txt.textContent = 'Pending sync (' + pending + ')';
      btn.title =
        pending +
        ' change(s) staged locally and waiting for SQLite confirmation. Click to sync now.';
    } else if (info.backendMode === 'sqlite') {
      btn.classList.add('is-sqlite');
      txt.textContent = info.lastBackupError ? 'Local SQLite · Backup err' : 'Local SQLite · Saved';
      btn.title =
        'Committed to ' +
        (info.dbPath || 'local SQLite database') +
        (info.lastBackupAt ? ' · Last backup: ' + new Date(info.lastBackupAt).toLocaleString() : '') +
        (info.lastBackupError ? ' · Backup error: ' + info.lastBackupError : '');
    } else {
      txt.textContent = 'Browser storage';
      btn.title =
        'Running without server.py — notes saved in browser localStorage. Run python3 server.py for local SQLite storage.';
    }
    const cCount = Number(info.conflictCount) || 0;
    const isAbnormal =
      info.syncStatus === 'error' ||
      info.syncStatus === 'queued' ||
      pending > 0 ||
      Boolean(info.lastBackupError);

    const alertBar = $('syncAlertBar');
    const alertBtn = $('syncAlertBtn');
    const alertText = $('syncAlertText');
    if (alertBar && alertBtn && alertText) {
      alertBar.hidden = !isAbnormal;
      if (isAbnormal) {
        alertBtn.classList.remove('is-sqlite', 'is-saving', 'is-queued', 'is-error');
        alertBtn.classList.add(info.syncStatus === 'queued' ? 'is-queued' : 'is-error');
        alertText.textContent = txt.textContent;
        alertBtn.title = btn.title;
      }
    }

    const alertDot = $('settingsAlertDot');
    if (alertDot) {
      alertDot.hidden = !(isAbnormal || cCount > 0);
    }

    const banner = $('conflictBanner');
    const bannerText = $('conflictBannerText');
    if (banner && bannerText) {
      banner.hidden = cCount === 0;
      if (cCount > 0) {
        bannerText.textContent =
          cCount +
          (cCount === 1
            ? ' preserved edit needs review after a restore or concurrent sync conflict.'
            : ' preserved edits need review after a restore or concurrent sync conflict.');
      }
    }
  }

  function closeSettingsPopover() {
    const pop = $('settingsPopover');
    const btn = $('settingsBtn');
    if (pop && !pop.hidden) {
      pop.hidden = true;
      if (btn) btn.setAttribute('aria-expanded', 'false');
    }
  }

  if ($('settingsBtn') && $('settingsPopover')) {
    $('settingsBtn').onclick = (ev) => {
      ev.stopPropagation();
      const pop = $('settingsPopover');
      const willOpen = pop.hidden;
      pop.hidden = !willOpen;
      $('settingsBtn').setAttribute('aria-expanded', String(willOpen));
    };
    $('settingsPopover').addEventListener('click', (ev) => ev.stopPropagation());
    document.addEventListener('click', closeSettingsPopover);
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closeSettingsPopover();
    });
  }

  if ($('reviewConflictsBtn')) {
    $('reviewConflictsBtn').onclick = () => {
      closeSettingsPopover();
      $('openBackupBtn').click();
    };
  }

  store.subscribeStatus((info) => {
    renderStorageStatus(info);
    if (info.syncStatus === 'error') {
      const errKey = info.syncError + '|' + info.pendingCount;
      if (errKey !== lastAnnouncedError) {
        lastAnnouncedError = errKey;
        showToast('Sync failed — ' + (info.pendingCount || 1) + ' change(s) staged locally. Click Retry to sync.');
      }
    } else {
      lastAnnouncedError = '';
    }
  });

  async function handleStorageStatusClick() {
    const info = store.getStorageInfo();
    if (info.syncStatus === 'error' || info.syncStatus === 'queued' || (info.pendingCount || 0) > 0) {
      const ok = await store.retrySync();
      showToast(ok ? 'Synced to local SQLite database' : 'Still unable to reach local server');
    } else {
      closeSettingsPopover();
      $('openBackupBtn').click();
    }
  }

  $('storageStatusBtn').onclick = handleStorageStatusClick;
  if ($('syncAlertBtn')) {
    $('syncAlertBtn').onclick = handleStorageStatusClick;
  }

  // ---------------- Theme, Font & Focus ----------------
  function applyFont(n) {
    fontSize = Math.min(26, Math.max(15, n));
    document.documentElement.style.setProperty('--font', fontSize + 'px');
    localStorage.setItem('karp-size', fontSize);
    if ($('fontSizeVal')) $('fontSizeVal').textContent = String(fontSize);
  }

  function applyTheme(t) {
    const valid = t === 'white' || t === 'dark' ? t : 'paper';
    document.documentElement.className = valid === 'paper' ? '' : valid;
    document.querySelectorAll('[data-theme-opt]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.themeOpt === valid);
    });
    localStorage.setItem('karp-theme', valid);
  }

  $('small').onclick = () => applyFont(fontSize - 1);
  $('large').onclick = () => applyFont(fontSize + 1);
  document.querySelectorAll('[data-theme-opt]').forEach((b) => {
    b.onclick = () => applyTheme(b.dataset.themeOpt);
  });
  $('focus').onclick = () => document.body.classList.toggle('focus');
  $('expandSidebarBtn').onclick = () => document.body.classList.remove('focus');
  $('menu').onclick = () => document.body.classList.toggle('nav-open');
  $('sidebarBackdrop').onclick = closeMobileNav;

  applyFont(fontSize);
  applyTheme(localStorage.getItem('karp-theme') || 'paper');

  // ---------------- Quick Search (Sidebar & ⌘K) ----------------
  function triggerQuickSearch() {
    closeMobileNav();
    if (workspace === 'notes') {
      $('notesSearch').focus();
      $('notesSearch').select();
    } else {
      $('searchBox').hidden = false;
      $('query').focus();
      $('query').select();
    }
  }

  $('sidebarSearchBtn').onclick = triggerQuickSearch;
  $('searchBtn').onclick = triggerQuickSearch;

  // ---------------- Grouping & Breadcrumbs ----------------
  function hasEpisodeGroups() {
    return episodes.some((ep) => Boolean(ep.group && String(ep.group).trim()));
  }

  function getEpisodeGroup(ep) {
    return (ep && ep.group && String(ep.group).trim()) || 'General';
  }

  function updateLibraryBreadcrumb(ep) {
    $('crumbRoot').textContent = 'Library';
    const groupName = ep && ep.group ? String(ep.group).trim() : '';
    if (groupName) {
      $('crumbGroup').textContent = groupName;
      $('crumbGroup').hidden = false;
      $('crumbGroupSep').hidden = false;
    } else {
      $('crumbGroup').hidden = true;
      $('crumbGroupSep').hidden = true;
    }
    $('crumb').textContent = ep ? ep.name || ep.title : '';
  }

  function updateReturnBar() {
    const bar = $('returnToNotesBar');
    if (workspace === 'library' && notesReturnSnapshot) {
      $('returnToNotesLabel').textContent = notesReturnSnapshot.label || 'Back to Notes';
      bar.hidden = false;
    } else {
      bar.hidden = true;
    }
  }

  function restoreNotesFromSnapshot() {
    if (!notesReturnSnapshot) return;
    const snap = notesReturnSnapshot;
    notesReturnSnapshot = null;
    notesFilter = Object.assign({}, snap.filter);
    expandedNoteIds = new Set(snap.expandedNoteIds || []);
    $('notesSearch').value = notesFilter.query || '';
    if ($('notesSearchClear')) $('notesSearchClear').hidden = !notesFilter.query;
    if (typeof renderSortDropdown === 'function') renderSortDropdown();
    setWorkspace('notes', true);
    requestAnimationFrame(() => {
      window.scrollTo(0, snap.scrollY || 0);
      if (snap.noteId) {
        const card = $('notesList').querySelector('[data-note-id="' + snap.noteId + '"]');
        if (card) {
          card.classList.add('jump-flash');
          setTimeout(() => card.classList.remove('jump-flash'), 1600);
        }
      }
    });
  }

  $('returnToNotesBtn').onclick = restoreNotesFromSnapshot;
  $('dismissReturnBtn').onclick = () => {
    notesReturnSnapshot = null;
    updateReturnBar();
  };

  // ---------------- Workspace Switching ----------------
  function setWorkspace(next, preserveScroll) {
    workspace = next;
    const isLib = next === 'library';
    $('navLibrary').classList.toggle('active', isLib);
    $('navLibrary').setAttribute('aria-selected', String(isLib));
    // Single-focus sidebar: in Notes, the active sub-view (All notes / Highlights / Collection) owns the highlight
    $('navNotes').classList.toggle('active', false);
    $('navNotes').setAttribute('aria-selected', String(!isLib));
    if ($('notesCountBadge')) $('notesCountBadge').hidden = !isLib;

    $('sidebarLibraryPane').hidden = !isLib;
    $('sidebarNotesPane').hidden = isLib;
    $('libraryView').hidden = !isLib;
    $('notesView').hidden = isLib;

    $('searchBtn').hidden = !isLib;
    if ($('topModeSwitch')) $('topModeSwitch').hidden = !isLib;
    if ($('progressText')) $('progressText').hidden = !isLib;
    updateReturnBar();

    if (!isLib) {
      $('searchBox').hidden = true;
      hideSelectionPopover();
      $('crumbRoot').textContent = 'Notes';
      $('crumbGroup').hidden = true;
      $('crumbGroupSep').hidden = true;
      renderNotesSidebar();
      renderNotesView();
      if (!preserveScroll) window.scrollTo(0, 0);
    } else {
      updateLibraryBreadcrumb(episodes[currentEpisodeIdx]);
    }
    closeMobileNav();
  }

  $('navLibrary').onclick = () => setWorkspace('library');
  $('navNotes').onclick = () => {
    notesReturnSnapshot = null;
    setWorkspace('notes');
  };

  // ---------------- Library Episode Tree (2-level Group -> Episodes) ----------------
  function buildEpisodeMetaText(ep) {
    const parts = [];
    if (ep.date) parts.push(ep.date);
    parts.push(formatShortDuration(ep.duration));
    return parts.join(' · ');
  }

  function renderEpisodesNav() {
    const nav = $('episodes');
    nav.replaceChildren();
    const notesByEp = new Map();
    store.getNotes().forEach((n) => {
      notesByEp.set(n.episodeId, (notesByEp.get(n.episodeId) || 0) + 1);
    });

    if (!hasEpisodeGroups()) {
      episodes.forEach((ep, i) => {
        const btn = el('button');
        if (i === currentEpisodeIdx) btn.classList.add('active');
        const shortName = ep.name || ep.title;
        const fullTooltip =
          (ep.title && ep.title !== shortName ? shortName + '\n' + ep.title : shortName) +
          ' · ' +
          fmt(ep.duration);
        btn.title = fullTooltip;

        const ico = el('span', 'nav-ico');
        ico.append(Icons.el('headphones', 15));
        btn.append(ico, el('span', 'ep-title', shortName));

        const count = notesByEp.get(ep.id) || 0;
        if (count > 0) {
          const badge = el('span', 'quiet-count', String(count));
          badge.title = count + (count === 1 ? ' note' : ' notes');
          btn.append(badge);
        }

        btn.addEventListener('click', () => {
          notesReturnSnapshot = null;
          setWorkspace('library');
          selectEpisode(i, true);
        });
        nav.append(btn);
      });
      return;
    }

    const groups = [];
    const groupMap = new Map();
    episodes.forEach((ep, idx) => {
      const gName = getEpisodeGroup(ep);
      if (!groupMap.has(gName)) {
        const entry = { name: gName, items: [] };
        groupMap.set(gName, entry);
        groups.push(entry);
      }
      groupMap.get(gName).items.push({ ep, idx });
    });

    if (openGroups === null) {
      openGroups = new Set();
      if (episodes[currentEpisodeIdx]) {
        openGroups.add(getEpisodeGroup(episodes[currentEpisodeIdx]));
      }
      saveOpenGroups(openGroups);
    }

    groups.forEach((group) => {
      const isOpen = openGroups.has(group.name);
      const wrap = el('div', 'tree-group' + (isOpen ? ' is-open' : ''));

      const parentBtn = el('button', 'tree-parent');
      parentBtn.type = 'button';
      parentBtn.setAttribute('aria-expanded', String(isOpen));
      parentBtn.title = group.name + ' (' + group.items.length + ')';

      const ico = el('span', 'nav-ico');
      ico.append(Icons.el('collection', 15));
      parentBtn.append(ico, el('span', 'ep-title', group.name));
      // Show folder item count only when collapsed; expanded list speaks for itself
      if (!isOpen) {
        parentBtn.append(el('span', 'quiet-count', String(group.items.length)));
      }

      parentBtn.addEventListener('click', () => {
        if (openGroups.has(group.name)) openGroups.delete(group.name);
        else openGroups.add(group.name);
        saveOpenGroups(openGroups);
        renderEpisodesNav();
      });

      wrap.append(parentBtn);

      if (isOpen) {
        const children = el('div', 'tree-children');
        group.items.forEach(({ ep, idx }) => {
          const childBtn = el('button', 'tree-child');
          if (idx === currentEpisodeIdx) childBtn.classList.add('active');
          // Prefer concise theme name (ep.name), keep full English title in tooltip
          const shortName = ep.name || ep.title;
          const fullTooltip =
            (ep.title && ep.title !== shortName ? shortName + '\n' + ep.title : shortName) +
            '\n' +
            fmt(ep.duration);
          childBtn.type = 'button';
          childBtn.title = fullTooltip;

          const mainCol = el('div', 'tree-child-main');
          mainCol.append(
            el('span', 'ep-title', shortName),
            el('span', 'tree-child-meta', buildEpisodeMetaText(ep))
          );
          childBtn.append(mainCol);

          const count = notesByEp.get(ep.id) || 0;
          if (count > 0) {
            const badge = el('span', 'quiet-count', String(count));
            badge.title = count + (count === 1 ? ' note' : ' notes');
            childBtn.append(badge);
          }

          childBtn.addEventListener('click', () => {
            notesReturnSnapshot = null;
            setWorkspace('library');
            selectEpisode(idx, true);
          });
          children.append(childBtn);
        });
        wrap.append(children);
      }

      nav.append(wrap);
    });
  }

  // ---------------- Safe Inline Highlight Renderer ----------------
  function renderTextWithHighlights(container, fullText, notesForSeg, lang) {
    const relevant = notesForSeg
      .filter((n) => n.selectedText && (!n.selectedLang || n.selectedLang === lang))
      .map((n) => ({
        text: n.selectedText,
        starred: n.isStarred,
        hasContent: Boolean(n.content)
      }))
      .sort((a, b) => b.text.length - a.text.length);

    if (!relevant.length) {
      container.textContent = fullText;
      return;
    }

    const ranges = [];
    const occupied = [];
    relevant.forEach((item) => {
      const idx = fullText.indexOf(item.text);
      if (idx === -1) return;
      const end = idx + item.text.length;
      const overlaps = occupied.some(([s, e]) => idx < e && end > s);
      if (overlaps) return;
      occupied.push([idx, end]);
      ranges.push({ start: idx, end, starred: item.starred, hasContent: item.hasContent });
    });

    if (!ranges.length) {
      container.textContent = fullText;
      return;
    }

    ranges.sort((a, b) => a.start - b.start);
    const frag = document.createDocumentFragment();
    let cursor = 0;
    ranges.forEach((r) => {
      if (r.start > cursor) {
        frag.append(document.createTextNode(fullText.slice(cursor, r.start)));
      }
      const mark = document.createElement('mark');
      mark.className = 'dr-hl' + (r.starred ? ' is-starred' : '');
      mark.textContent = fullText.slice(r.start, r.end);
      mark.title = r.hasContent ? 'View linked note' : 'View highlight or add a thought';
      mark.addEventListener('click', (ev) => {
        const sel = window.getSelection();
        if (sel && sel.toString().trim().length > 0) return;
        ev.stopPropagation();
        const segEl = container.closest('.segment');
        if (!segEl) return;
        const pid = segEl.dataset.paragraphId;
        openDrawerSegIds.add(pid);
        refreshSegmentMetaAndExtras(segEl, Number(segEl.dataset.segIdx));
      });
      frag.append(mark);
      cursor = r.end;
    });
    if (cursor < fullText.length) {
      frag.append(document.createTextNode(fullText.slice(cursor)));
    }
    container.replaceChildren(frag);
  }

  // ---------------- Inline Composer Builder ----------------
  function buildComposerElement(config) {
    const {
      paragraphId,
      initialContent,
      initialTagsText,
      initialCollectionIds,
      quoteText,
      onSave,
      onCancel,
      onDraftChange,
      placeholder
    } = config;

    const wrap = el('div', 'inline-composer');
    wrap.dataset.paragraphId = paragraphId || '';

    if (quoteText) {
      wrap.append(el('div', 'composer-quote', quoteText));
    }

    const textarea = document.createElement('textarea');
    textarea.className = 'composer-textarea';
    textarea.placeholder =
      placeholder || 'Capture your thought, question, or critique… (⌘/Ctrl + Enter to save)';
    textarea.value = initialContent || '';
    wrap.append(textarea);

    const metaRow = el('div', 'composer-meta-row');
    const tagsInput = document.createElement('input');
    tagsInput.type = 'text';
    tagsInput.className = 'composer-tags-input';
    tagsInput.placeholder = 'Optional tags, separated by space or comma';
    tagsInput.value = initialTagsText || '';
    metaRow.append(tagsInput);
    wrap.append(metaRow);

    const pickedCollections = new Set(initialCollectionIds || []);
    const collections = store.getCollections();
    if (collections.length) {
      const colRow = el('div', 'composer-collections');
      collections.forEach((col) => {
        const chip = el('button', 'col-pick-chip', col.name);
        chip.type = 'button';
        if (pickedCollections.has(col.id)) chip.classList.add('selected');
        chip.addEventListener('click', () => {
          if (pickedCollections.has(col.id)) {
            pickedCollections.delete(col.id);
            chip.classList.remove('selected');
          } else {
            pickedCollections.add(col.id);
            chip.classList.add('selected');
          }
          triggerDraft();
        });
        colRow.append(chip);
      });
      wrap.append(colRow);
    }

    const foot = el('div', 'composer-foot');
    const status = el(
      'span',
      'composer-status',
      !onDraftChange ? 'Editing note' : initialContent ? 'Draft restored' : 'Auto-saves draft'
    );
    const btns = el('div', 'composer-btns');
    const cancelBtn = el('button', 'quiet-btn', 'Cancel');
    cancelBtn.type = 'button';
    const saveBtn = el('button', 'primary-btn', 'Save');
    saveBtn.type = 'button';
    btns.append(cancelBtn, saveBtn);
    foot.append(status, btns);
    wrap.append(foot);

    let draftTimer = null;
    function triggerDraft() {
      if (!onDraftChange) return;
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => {
        onDraftChange({
          content: textarea.value,
          tagsText: tagsInput.value,
          collectionIds: Array.from(pickedCollections)
        });
        status.textContent = textarea.value.trim() ? 'Draft saved' : 'Auto-saves draft';
      }, 220);
    }

    textarea.addEventListener('input', triggerDraft);
    tagsInput.addEventListener('input', triggerDraft);

    function handleSave() {
      clearTimeout(draftTimer);
      const ok = onSave({
        content: textarea.value.trim(),
        tags: StoreAPI.parseTags(tagsInput.value),
        collectionIds: Array.from(pickedCollections)
      });
      if (ok === false) {
        status.textContent = 'Write a note or select a passage first';
        textarea.focus();
      }
    }

    saveBtn.addEventListener('click', handleSave);
    cancelBtn.addEventListener('click', () => {
      clearTimeout(draftTimer);
      onCancel();
    });

    wrap.addEventListener('keydown', (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault();
        handleSave();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        clearTimeout(draftTimer);
        onCancel();
      }
    });

    setTimeout(() => {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }, 0);

    return wrap;
  }

  // ---------------- Refresh Segment Highlights, Meta & Drawer ----------------
  function refreshSegmentMetaAndExtras(segEl, segIdx) {
    const ep = episodes[currentEpisodeIdx];
    const row = ep.rows[segIdx];
    const segNotes = store.getNotesForParagraph(ep.id, row.id);
    const hasNotes = segNotes.length > 0;
    const hasDraft = Boolean(store.getDraft(ep.id, row.id));
    segEl.classList.toggle('has-notes', hasNotes);

    const enP = segEl.querySelector('p.en');
    const zhP = segEl.querySelector('p.zh');
    if (enP) renderTextWithHighlights(enP, row.en, segNotes, 'en');
    if (zhP) renderTextWithHighlights(zhP, row.zh, segNotes, 'zh');

    const actions = segEl.querySelector('.seg-actions');
    if (actions) {
      actions.replaceChildren();
      const addBtn = el('button', 'seg-add-note', hasDraft ? 'Draft' : '+ Note');
      addBtn.type = 'button';
      addBtn.title = hasDraft ? 'Resume saved draft (N)' : 'Add a note below this paragraph (N)';
      if (hasDraft) addBtn.style.opacity = '1';
      addBtn.addEventListener('click', () => {
        openComposerForSegment(segIdx, '', '', null);
      });
      actions.append(addBtn);

      if (hasNotes) {
        const total = segNotes.length;
        const anchor = el('button', 'seg-note-count');
        anchor.type = 'button';
        anchor.append(Icons.el('notes', 12), el('span', '', String(total)));
        anchor.title =
          (openDrawerSegIds.has(row.id) ? 'Hide ' : 'View ') +
          total +
          (total === 1 ? ' note on this paragraph' : ' notes on this paragraph');
        anchor.addEventListener('click', () => {
          if (openDrawerSegIds.has(row.id)) openDrawerSegIds.delete(row.id);
          else openDrawerSegIds.add(row.id);
          refreshSegmentMetaAndExtras(segEl, segIdx);
        });
        actions.append(anchor);
      }
    }

    segEl.querySelectorAll('.inline-composer, .inline-notes-drawer').forEach((n) => n.remove());

    if (hasNotes && openDrawerSegIds.has(row.id)) {
      const drawer = el('div', 'inline-notes-drawer');
      segNotes.forEach((note) => {
        if (activeComposer && activeComposer.editingNoteId === note.id) return;
        const item = el('div', 'inline-note-item');
        if (note.content) {
          item.append(el('p', 'inline-note-text', note.content));
        }
        if (note.selectedText) {
          item.append(el('div', 'inline-note-quote', note.selectedText));
        }
        const foot = el('div', 'inline-note-foot');
        const info = el(
          'span',
          '',
          (note.isStarred ? 'Saved · ' : '') + formatDateTime(note.updatedAt)
        );
        const acts = el('div', 'inline-note-actions');
        const editBtn = el('button', '', note.content ? 'Edit' : 'Add note');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => {
          openComposerForSegment(segIdx, note.selectedText, note.selectedLang, note);
        });
        const delBtn = el('button', '', 'Delete');
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          const ok = await openConfirmDialog({
            title: 'Delete this note?',
            message: 'This note will be removed from your local SQLite archive. Your original transcript passage stays untouched.',
            confirmLabel: 'Delete',
            danger: true
          });
          if (ok) {
            store.deleteNote(note.id);
            showToast('Deleted');
          }
        });
        acts.append(editBtn, delBtn);
        foot.append(info, acts);
        item.append(foot);
        drawer.append(item);
      });
      if (drawer.children.length) segEl.append(drawer);
    }

    if (activeComposer && activeComposer.epIdx === currentEpisodeIdx && activeComposer.paragraphId === row.id) {
      const isEditing = Boolean(activeComposer.editingNoteId);
      const existingNote = isEditing ? store.getNote(activeComposer.editingNoteId) : null;
      const draft = !isEditing ? store.getDraft(ep.id, row.id) : null;
      const savedScrollY = window.scrollY;

      const composerEl = buildComposerElement({
        paragraphId: row.id,
        quoteText:
          activeComposer.selectedText ||
          (existingNote ? existingNote.selectedText : draft ? draft.selectedText : ''),
        initialContent: existingNote ? existingNote.content : draft ? draft.content : '',
        initialTagsText: existingNote
          ? existingNote.tags.join(' ')
          : draft
          ? draft.tagsText
          : '',
        initialCollectionIds: existingNote
          ? existingNote.collectionIds
          : draft
          ? draft.collectionIds
          : [],
        onDraftChange: isEditing
          ? null
          : (d) => {
              store.setDraft(ep.id, row.id, {
                selectedText: activeComposer.selectedText || (draft ? draft.selectedText : ''),
                selectedLang: activeComposer.selectedLang || (draft ? draft.selectedLang : ''),
                content: d.content,
                tagsText: d.tagsText,
                collectionIds: d.collectionIds
              });
            },
        onSave: ({ content, tags, collectionIds }) => {
          const quote =
            activeComposer.selectedText ||
            (existingNote ? existingNote.selectedText : draft ? draft.selectedText : '');
          if (!content && !quote) return false;

          if (isEditing && existingNote) {
            store.updateNote(existingNote.id, {
              content,
              tags,
              collectionIds
            });
            showToast('Note updated');
          } else {
            store.createNote(
              {
                type: content ? 'note' : activeComposer.isStarred ? 'bookmark' : 'highlight',
                episodeId: ep.id,
                episodeName: ep.name,
                episodeTitle: ep.title,
                episodeChannel: ep.channel,
                sourceUrl: ep.url,
                paragraphId: row.id,
                start: row.start,
                end: row.end,
                speaker: row.speaker,
                selectedText: quote,
                selectedLang: activeComposer.selectedLang || (draft ? draft.selectedLang : ''),
                enParagraph: row.en,
                zhParagraph: row.zh,
                content,
                tags,
                collectionIds,
                isStarred: Boolean(activeComposer.isStarred)
              },
              { clearDraftKey: store.draftKey(ep.id, row.id) }
            );
            showToast('Saved to Notes');
          }

          activeComposer = null;
          refreshSegmentMetaAndExtras(segEl, segIdx);
          requestAnimationFrame(() => window.scrollTo(0, savedScrollY));
          return true;
        },
        onCancel: () => {
          activeComposer = null;
          refreshSegmentMetaAndExtras(segEl, segIdx);
          requestAnimationFrame(() => window.scrollTo(0, savedScrollY));
        }
      });

      segEl.append(composerEl);
    }
  }

  function openComposerForSegment(segIdx, selectedText, selectedLang, editingNote) {
    const ep = episodes[currentEpisodeIdx];
    const row = ep.rows[segIdx];
    if (!row) return;
    hideSelectionPopover();

    const prevParagraphId = activeComposer ? activeComposer.paragraphId : null;
    activeComposer = {
      epIdx: currentEpisodeIdx,
      segIdx,
      paragraphId: row.id,
      selectedText: selectedText || '',
      selectedLang: selectedLang || '',
      editingNoteId: editingNote ? editingNote.id : null,
      isStarred: editingNote ? editingNote.isStarred : false
    };

    if (prevParagraphId && prevParagraphId !== row.id) {
      const prevEl = $('reading').querySelector('[data-paragraph-id="' + prevParagraphId + '"]');
      if (prevEl) refreshSegmentMetaAndExtras(prevEl, Number(prevEl.dataset.segIdx));
    }
    const segEl = $('reading').querySelector('[data-paragraph-id="' + row.id + '"]');
    if (segEl) {
      refreshSegmentMetaAndExtras(segEl, segIdx);
      const comp = segEl.querySelector('.inline-composer');
      if (comp) {
        const rect = comp.getBoundingClientRect();
        if (rect.bottom > window.innerHeight - 86) {
          window.scrollBy({ top: rect.bottom - (window.innerHeight - 96), behavior: 'smooth' });
        }
      }
    }
  }

  function findCenterVisibleSegmentIdx() {
    const segs = Array.from(document.querySelectorAll('#reading .segment'));
    if (!segs.length) return 0;
    const targetY = window.innerHeight * 0.38;
    let bestIdx = 0;
    let bestDist = Infinity;
    segs.forEach((s) => {
      const r = s.getBoundingClientRect();
      const mid = (r.top + r.bottom) / 2;
      const dist = Math.abs(mid - targetY);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = Number(s.dataset.segIdx);
      }
    });
    return bestIdx;
  }

  // ---------------- Audio Source Resolution & Decoupled Playback ----------------
  function resolveAudioUrl(ep) {
    if (!ep || !ep.audio) return '';
    const isHttp = location.protocol === 'http:' || location.protocol === 'https:';
    if (isHttp && ep.audio.startsWith('file://')) {
      return '/api/audio?id=' + encodeURIComponent(ep.id);
    }
    return ep.audio;
  }

  function loadAudioForEpisode(epIdx, labelSuffix) {
    const ep = episodes[epIdx];
    if (!ep) return false;
    const src = resolveAudioUrl(ep);
    const hasAudio = Boolean(src);
    playingEpisodeIdx = epIdx;

    $('play').disabled = !hasAudio;
    $('back').disabled = !hasAudio;
    $('forward').disabled = !hasAudio;
    $('seek').disabled = !hasAudio;

    const title = ep.name || ep.title;
    $('playing').textContent = title + (labelSuffix ? ' · ' + labelSuffix : '');
    document.body.classList.toggle('no-audio-bar', !hasAudio);

    if (!hasAudio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      $('seek').max = ep.duration || 0;
      $('duration').textContent = fmt(ep.duration);
      $('elapsed').textContent = '00:00';
      $('seek').value = 0;
      updateSeekProgress();
      return false;
    }

    const currentSrcAttr = audio.getAttribute('data-ep-id') || '';
    if (currentSrcAttr !== ep.id) {
      audio.setAttribute('data-ep-id', ep.id);
      audio.src = src;
      $('seek').max = ep.duration || 0;
      $('duration').textContent = fmt(ep.duration);
      $('elapsed').textContent = '00:00';
      $('seek').value = 0;
      updateSeekProgress();
    }
    return true;
  }

  function playEpisodeAt(epIdx, startSec, opts) {
    const ep = episodes[epIdx];
    if (!ep) return;
    const keepView = Boolean(opts && opts.keepView);
    const noteId = opts && opts.noteId ? opts.noteId : '';
    playingNoteId = keepView ? noteId : '';

    const hasAudio = loadAudioForEpisode(epIdx, fmt(startSec));
    if (!hasAudio) {
      $('elapsed').textContent = fmt(startSec);
      $('seek').value = Math.min(Number(startSec) || 0, Number(ep.duration) || 0);
      showToast('No local audio attached (' + (ep.name || ep.title) + ' · ' + fmt(startSec) + ')');
      if (keepView && workspace === 'notes') renderNotesView();
      return;
    }

    const seekAndPlay = () => {
      audio.currentTime = Math.max(0, Number(startSec) || 0);
      audio.play().catch((err) => {
        console.error(err);
        showToast('Audio playback failed — please click Play to retry');
      });
      updateActiveSegment();
    };

    if (audio.readyState >= 1) {
      seekAndPlay();
    } else {
      audio.addEventListener('loadedmetadata', seekAndPlay, { once: true });
      audio.load();
    }

    if (keepView && workspace === 'notes') {
      renderNotesView();
    }
  }

  // ---------------- Select & Render Episode (Library View) ----------------
  function selectEpisode(i, restore) {
    if (!episodes.length) return;
    currentEpisodeIdx = Math.max(0, Math.min(episodes.length - 1, i));
    activeSegIdx = -1;
    activeComposer = null;
    hideSelectionPopover();

    const ep = episodes[currentEpisodeIdx];
    localStorage.setItem('karp-episode', currentEpisodeIdx);

    if (hasEpisodeGroups()) {
      if (!openGroups) openGroups = new Set();
      openGroups.add(getEpisodeGroup(ep));
      saveOpenGroups(openGroups);
    }
    renderEpisodesNav();

    if (workspace === 'library') {
      updateLibraryBreadcrumb(ep);
    }
    $('title').textContent = ep.title || ep.name;
    $('englishTitle').textContent = ep.name && ep.name !== ep.title ? ep.name : '';

    const sourceLink = $('source');
    const sourceLabel = $('sourceLabel');
    const sourceSep = $('sourceSep');
    const metaParts = [];
    if (ep.url) {
      sourceLink.href = ep.url;
      sourceLink.hidden = false;
      if (sourceLabel) sourceLabel.textContent = ep.channel || 'Source';
    } else {
      sourceLink.hidden = true;
      if (ep.channel) metaParts.push(ep.channel);
    }
    if (ep.date) metaParts.push(ep.date);
    metaParts.push(fmt(ep.duration));
    $('meta').textContent = metaParts.join(' · ');
    if (sourceSep) sourceSep.hidden = !(ep.url && metaParts.length > 0);

    // Only replace audio player if nothing is currently playing
    if (playingEpisodeIdx === -1 || audio.paused) {
      loadAudioForEpisode(currentEpisodeIdx, '');
    }

    const hasAudio = Boolean(resolveAudioUrl(ep));
    const frag = document.createDocumentFragment();
    let prevSpeaker = '';
    ep.rows.forEach((r, j) => {
      const sec = el('section', 'segment');
      sec.id = 'segment-' + j;
      sec.dataset.segIdx = String(j);
      sec.dataset.paragraphId = r.id;

      const meta = el('div', 'segment-meta');
      const time = el('button', 'timestamp');
      time.append(Icons.el('play', 9), document.createTextNode(fmt(r.start)));
      time.type = 'button';
      time.title = hasAudio ? 'Play from ' + fmt(r.start) : 'No local audio attached';
      time.addEventListener('click', () => playEpisodeAt(currentEpisodeIdx, r.start));

      // Omit repeated speaker label on consecutive paragraphs by the same speaker for book-like continuity
      const curSpeaker = (r.speaker || '').trim();
      const showSpeaker = curSpeaker && curSpeaker !== prevSpeaker;
      prevSpeaker = curSpeaker;

      const actions = el('div', 'seg-actions');
      meta.append(time);
      if (showSpeaker) meta.append(el('span', 'seg-speaker', curSpeaker));
      meta.append(actions);

      const pair = el('div', 'parallel');
      const enP = el('p', 'en');
      const zhP = el('p', 'zh');
      pair.append(enP, zhP);

      sec.append(meta, pair);
      refreshSegmentMetaAndExtras(sec, j);
      frag.append(sec);
    });

    $('reading').replaceChildren(frag);
    setMode(mode);
    closeMobileNav();

    if (restore) {
      const prog = store.getProgress(ep.id);
      const saved = prog && prog.scrollY ? prog.scrollY : Number(localStorage.getItem('karp-scroll-' + currentEpisodeIdx) || 0);
      window.scrollTo(0, saved);
    } else {
      window.scrollTo(0, 0);
    }

    updateActiveSegment();
    if (!$('searchBox').hidden) runEpisodeSearch();
  }

  function setMode(m) {
    mode = m;
    const layoutCls =
      bilingualLayout === 'split' || bilingualLayout === 'stacked' ? bilingualLayout : 'auto';
    $('reading').className = 'mode-' + m + ' layout-' + layoutCls;
    document.querySelectorAll('[data-layout-opt]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.layoutOpt === layoutCls);
    });
    if ($('bilingualLayoutRow')) {
      $('bilingualLayoutRow').hidden = m !== 'both';
    }
    document
      .querySelectorAll('[data-mode]')
      .forEach((b) => b.classList.toggle('selected', b.dataset.mode === m));
    localStorage.setItem('karp-mode', m);
  }

  document.querySelectorAll('[data-mode]').forEach((b) => {
    b.onclick = () => setMode(b.dataset.mode);
  });

  document.querySelectorAll('[data-layout-opt]').forEach((b) => {
    b.onclick = () => {
      bilingualLayout = b.dataset.layoutOpt || 'auto';
      localStorage.setItem('deepread-bilingual-layout', bilingualLayout);
      setMode(mode);
    };
  });

  // ---------------- Audio Player Events ----------------
  let followAudio = false;

  function updateActiveSegment() {
    if (playingEpisodeIdx !== currentEpisodeIdx) {
      if (activeSegIdx >= 0) {
        $('segment-' + activeSegIdx)?.classList.remove('active');
        activeSegIdx = -1;
      }
      return;
    }
    const ep = episodes[currentEpisodeIdx];
    if (!ep) return;
    const rows = ep.rows;
    const t = audio.currentTime;
    let idx = -1;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].start <= t) idx = i;
      else break;
    }
    if (idx === activeSegIdx) return;
    if (activeSegIdx >= 0) $('segment-' + activeSegIdx)?.classList.remove('active');
    activeSegIdx = idx;
    if (idx >= 0) {
      const target = $('segment-' + idx);
      target?.classList.add('active');
      if (followAudio && !audio.paused && workspace === 'library') {
        target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  function updateSeekProgress() {
    const seek = $('seek');
    const percent = Number(seek.max) > 0 ? Number(seek.value) / Number(seek.max) * 100 : 0;
    seek.style.setProperty('--played', Math.max(0, Math.min(100, percent)) + '%');
  }

  audio.addEventListener('timeupdate', () => {
    $('seek').value = audio.currentTime;
    updateSeekProgress();
    $('elapsed').textContent = fmt(audio.currentTime);
    updateActiveSegment();
  });
  audio.addEventListener('loadedmetadata', () => {
    $('seek').max = audio.duration;
    updateSeekProgress();
    $('duration').textContent = fmt(audio.duration);
  });
  audio.addEventListener('play', () => {
    $('play').innerHTML = Icons.svg('pause', 16);
    $('play').setAttribute('aria-label', 'Pause');
  });
  audio.addEventListener('pause', () => {
    $('play').innerHTML = Icons.svg('play', 16);
    $('play').setAttribute('aria-label', 'Play');
  });
  $('play').onclick = () => (audio.paused ? audio.play().catch(console.error) : audio.pause());
  $('back').onclick = () => (audio.currentTime = Math.max(0, audio.currentTime - 15));
  $('forward').onclick = () => {
    const ep = episodes[playingEpisodeIdx >= 0 ? playingEpisodeIdx : currentEpisodeIdx];
    audio.currentTime = Math.min(audio.duration || (ep ? ep.duration : 0), audio.currentTime + 15);
  };
  $('seek').oninput = () => {
    updateSeekProgress();
    audio.currentTime = Number($('seek').value);
  };
  if ($('followBtn')) {
    $('followBtn').onclick = () => {
      followAudio = !followAudio;
      $('followBtn').classList.toggle('is-active', followAudio);
      $('followBtn').setAttribute('aria-pressed', String(followAudio));
    };
  }

  // ---------------- In-episode Search ----------------
  function runEpisodeSearch() {
    const q = $('query').value.trim().toLowerCase();
    $('episodeSearchClear').hidden = !$('query').value;
    searchMatches = [];
    document.querySelectorAll('#reading .segment').forEach((s) => {
      const found = q && s.textContent.toLowerCase().includes(q);
      s.classList.toggle('match', Boolean(found));
      if (found) searchMatches.push(s);
    });
    searchMatchIndex = 0;
    $('matches').textContent = searchMatches.length + (searchMatches.length === 1 ? ' match' : ' matches');
    if (searchMatches.length) searchMatches[0].scrollIntoView({ block: 'center' });
  }

  function jumpSearchMatch(delta) {
    if (!searchMatches.length) return;
    searchMatchIndex = (searchMatchIndex + delta + searchMatches.length) % searchMatches.length;
    searchMatches[searchMatchIndex].scrollIntoView({ block: 'center' });
    $('matches').textContent = searchMatchIndex + 1 + ' / ' + searchMatches.length;
  }

  $('closeSearch').onclick = () => {
    $('searchBox').hidden = true;
    $('query').value = '';
    runEpisodeSearch();
  };
  $('query').oninput = runEpisodeSearch;
  $('episodeSearchClear').onclick = () => {
    $('query').value = '';
    runEpisodeSearch();
    $('query').focus();
  };
  $('prevMatch').onclick = () => jumpSearchMatch(-1);
  $('nextMatch').onclick = () => jumpSearchMatch(1);

  // ---------------- Reading Scroll Progress & Scroll-Edge Topbar ----------------
  let scrollTimer = null;
  window.addEventListener(
    'scroll',
    () => {
      const topbar = $('topbar');
      if (topbar) topbar.classList.toggle('is-scrolled', window.scrollY > 6);
      if (workspace !== 'library') return;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const pct = Math.round(Math.max(0, Math.min(1, window.scrollY / Math.max(max, 1))) * 100);
      $('progressText').textContent = pct + '%';
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const ep = episodes[currentEpisodeIdx];
        if (!ep) return;
        localStorage.setItem('karp-scroll-' + currentEpisodeIdx, window.scrollY);
        store.setProgress(ep.id, window.scrollY, pct);
      }, 350);
    },
    { passive: true }
  );

  // ---------------- Text Selection Floating Popover ----------------
  const popover = $('selectionPopover');

  function hideSelectionPopover() {
    popover.hidden = true;
    pendingSelection = null;
  }

  function handleSelectionChange() {
    if (workspace !== 'library') {
      hideSelectionPopover();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      hideSelectionPopover();
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      hideSelectionPopover();
      return;
    }

    const range = sel.getRangeAt(0);
    const startNode =
      range.startContainer.nodeType === 1
        ? range.startContainer
        : range.startContainer.parentElement;
    const endNode =
      range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement;
    const startP = startNode && startNode.closest ? startNode.closest('#reading .parallel p') : null;
    const endP = endNode && endNode.closest ? endNode.closest('#reading .parallel p') : null;

    if (!startP || startP !== endP) {
      hideSelectionPopover();
      return;
    }

    const segEl = startP.closest('.segment');
    if (!segEl) {
      hideSelectionPopover();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) {
      hideSelectionPopover();
      return;
    }

    pendingSelection = {
      epIdx: currentEpisodeIdx,
      segIdx: Number(segEl.dataset.segIdx),
      paragraphId: segEl.dataset.paragraphId,
      selectedText: text,
      selectedLang: startP.classList.contains('en') ? 'en' : 'zh'
    };

    const centerX = Math.max(100, Math.min(window.innerWidth - 100, rect.left + rect.width / 2));
    const placeBelow = rect.top < 110;
    popover.classList.toggle('below', placeBelow);
    popover.style.left = centerX + 'px';
    popover.style.top = (placeBelow ? rect.bottom + 8 : rect.top - 8) + 'px';
    popover.hidden = false;
  }

  document.addEventListener('mouseup', () => setTimeout(handleSelectionChange, 10));
  document.addEventListener('keyup', () => setTimeout(handleSelectionChange, 10));
  document.addEventListener('mousedown', (ev) => {
    if (!popover.hidden && !popover.contains(ev.target)) {
      hideSelectionPopover();
    }
    if (openMoreMenuNoteId && !ev.target.closest('.note-more-wrap')) {
      openMoreMenuNoteId = null;
      document.querySelectorAll('.note-more-menu').forEach((m) => (m.hidden = true));
    }
  });
  window.addEventListener(
    'scroll',
    () => {
      if (!popover.hidden) hideSelectionPopover();
    },
    { passive: true }
  );

  function saveSelectionQuick(kind) {
    if (!pendingSelection) return;
    const { epIdx, segIdx, selectedText, selectedLang } = pendingSelection;
    const ep = episodes[epIdx];
    const row = ep.rows[segIdx];
    if (!row) return;

    store.createNote({
      type: kind === 'bookmark' ? 'bookmark' : 'highlight',
      episodeId: ep.id,
      episodeName: ep.name,
      episodeTitle: ep.title,
      episodeChannel: ep.channel,
      sourceUrl: ep.url,
      paragraphId: row.id,
      start: row.start,
      end: row.end,
      speaker: row.speaker,
      selectedText,
      selectedLang,
      enParagraph: row.en,
      zhParagraph: row.zh,
      content: '',
      tags: [],
      collectionIds: [],
      isStarred: kind === 'bookmark'
    });

    window.getSelection()?.removeAllRanges();
    hideSelectionPopover();
    showToast(kind === 'bookmark' ? 'Saved passage to Notes' : 'Highlighted passage');
  }

  $('selHighlightBtn').addEventListener('mousedown', (e) => e.preventDefault());
  $('selNoteBtn').addEventListener('mousedown', (e) => e.preventDefault());
  $('selBookmarkBtn').addEventListener('mousedown', (e) => e.preventDefault());

  $('selHighlightBtn').onclick = () => saveSelectionQuick('highlight');
  $('selBookmarkBtn').onclick = () => saveSelectionQuick('bookmark');
  $('selNoteBtn').onclick = () => {
    if (!pendingSelection) return;
    const { segIdx, selectedText, selectedLang } = pendingSelection;
    window.getSelection()?.removeAllRanges();
    openComposerForSegment(segIdx, selectedText, selectedLang, null);
  };

  // ---------------- Notes Workspace ----------------
  function applyNotesDensity(density) {
    notesDensity = density === 'compact' ? 'compact' : 'cozy';
    localStorage.setItem('deepread-notes-density', notesDensity);
    $('densityCozyBtn').classList.toggle('active', notesDensity === 'cozy');
    $('densityCompactBtn').classList.toggle('active', notesDensity === 'compact');
    $('notesList').classList.toggle('is-compact', notesDensity === 'compact');
  }
  $('densityCozyBtn').onclick = () => applyNotesDensity('cozy');
  $('densityCompactBtn').onclick = () => applyNotesDensity('compact');
  applyNotesDensity(notesDensity);

  function getFilteredNotes() {
    const all = store.getNotes();
    const q = notesFilter.query.trim().toLowerCase();

    const filtered = all.filter((n) => {
      if (notesFilter.view === 'highlights') {
        if (n.type !== 'highlight' && n.type !== 'bookmark' && !n.isStarred) return false;
      } else if (notesFilter.view === 'collection' && notesFilter.collectionId) {
        if (!n.collectionIds.includes(notesFilter.collectionId)) return false;
      }
      if (notesFilter.episodeId) {
        if (notesFilter.episodeId.startsWith('group:')) {
          const targetGroup = notesFilter.episodeId.slice(6);
          const ep = episodes.find((e) => e.id === n.episodeId);
          if (!ep || getEpisodeGroup(ep) !== targetGroup) return false;
        } else if (n.episodeId !== notesFilter.episodeId) {
          return false;
        }
      }
      if (notesFilter.tag && !n.tags.includes(notesFilter.tag)) return false;
      if (q) {
        const hay = [
          n.content,
          n.selectedText,
          n.enParagraph,
          n.zhParagraph,
          n.episodeName,
          n.episodeTitle,
          n.speaker,
          n.tags.join(' ')
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (notesFilter.sort === 'createdAt-desc') return b.createdAt.localeCompare(a.createdAt);
      if (notesFilter.sort === 'createdAt-asc') return a.createdAt.localeCompare(b.createdAt);
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    return filtered;
  }

  function renderNotesSidebar() {
    const all = store.getNotes();
    const highlightsCount = all.filter(
      (n) => n.type === 'highlight' || n.type === 'bookmark' || n.isStarred
    ).length;

    $('notesCountBadge').textContent = String(all.length);
    $('countAllNotes').textContent = String(all.length);
    $('countHighlights').textContent = String(highlightsCount);

    document.querySelectorAll('[data-notes-view]').forEach((btn) => {
      btn.classList.toggle('active', notesFilter.view === btn.dataset.notesView && !notesFilter.collectionId);
    });

    const colList = $('collectionsList');
    colList.replaceChildren();
    const cols = store.getCollections();
    cols.forEach((col) => {
      const count = all.filter((n) => n.collectionIds.includes(col.id)).length;
      const btn = el('button', 'side-link');
      if (notesFilter.view === 'collection' && notesFilter.collectionId === col.id) {
        btn.classList.add('active');
      }
      const left = el('span', 'side-link-left');
      const icoWrap = el('span', 'nav-ico');
      icoWrap.append(Icons.el('collection', 16));
      left.append(icoWrap, el('span', 'side-link-name', col.name));
      btn.append(left, el('span', 'quiet-count', String(count)));
      btn.onclick = () => {
        notesFilter.view = 'collection';
        notesFilter.collectionId = col.id;
        renderNotesSidebar();
        renderNotesView();
        closeMobileNav();
      };
      colList.append(btn);
    });

    const tags = store.getAllTags();
    $('tagsSection').hidden = tags.length === 0;
    const tagBox = $('sidebarTags');
    tagBox.replaceChildren();
    tags.forEach(({ name, count }) => {
      const chip = el('button', 'tag-chip', name);
      chip.type = 'button';
      chip.title = count + (count === 1 ? ' note' : ' notes');
      if (notesFilter.tag === name) chip.classList.add('active');
      chip.onclick = () => {
        notesFilter.tag = notesFilter.tag === name ? '' : name;
        renderNotesSidebar();
        renderNotesView();
        closeMobileNav();
      };
      tagBox.append(chip);
    });
  }

  const SORT_OPTIONS = [
    { value: 'updatedAt-desc', label: 'Recently edited' },
    { value: 'createdAt-desc', label: 'Newest first' },
    { value: 'createdAt-asc', label: 'Oldest first' }
  ];

  function closeAllDropdowns() {
    ['epFilterMenu', 'sortMenu', 'speedMenu'].forEach((id) => {
      const m = $(id);
      if (m) m.hidden = true;
    });
    ['epFilterTrigger', 'sortTrigger', 'speedBtn'].forEach((id) => {
      const t = $(id);
      if (t) t.setAttribute('aria-expanded', 'false');
    });
  }

  function makeDropdownItem(label, value, isSelected, onPick) {
    const btn = el('button', 'pop-item' + (isSelected ? ' is-selected' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(isSelected));
    btn.title = label;
    const txt = el('span', 'label-txt', label);
    const check = el('span', 'check-slot');
    if (isSelected) check.append(Icons.el('check', 14));
    btn.append(txt, check);
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const trigger = btn.closest('.dd-wrap')?.querySelector('.dd-trigger');
      closeAllDropdowns();
      onPick(value);
      trigger?.focus();
    };
    return btn;
  }

  function renderSortDropdown() {
    const menu = $('sortMenu');
    const labelEl = $('sortLabel');
    if (!menu || !labelEl) return;
    menu.replaceChildren();
    const cur = notesFilter.sort || 'updatedAt-desc';
    const activeOpt = SORT_OPTIONS.find((o) => o.value === cur) || SORT_OPTIONS[0];
    labelEl.textContent = activeOpt.label;
    SORT_OPTIONS.forEach((opt) => {
      menu.append(
        makeDropdownItem(opt.label, opt.value, opt.value === cur, (val) => {
          notesFilter.sort = val;
          renderSortDropdown();
          renderNotesView();
        })
      );
    });
  }

  function populateEpisodeFilterDropdown() {
    const menu = $('epFilterMenu');
    const labelEl = $('epFilterLabel');
    if (!menu || !labelEl) return;
    const currentVal = notesFilter.episodeId || '';
    const validLabels = new Map([['', 'All episodes']]);
    const pickEpisode = (val) => {
      notesFilter.episodeId = val;
      renderNotesView();
    };

    menu.replaceChildren();
    menu.append(makeDropdownItem('All episodes', '', currentVal === '', pickEpisode));

    if (hasEpisodeGroups()) {
      const grouped = new Map();
      episodes.forEach((e) => {
        const g = getEpisodeGroup(e);
        if (!grouped.has(g)) grouped.set(g, []);
        grouped.get(g).push(e);
      });
      grouped.forEach((eps, groupName) => {
        menu.append(el('div', 'pop-group-label', groupName));
        if (eps.length > 1) {
          const gVal = 'group:' + groupName;
          const gLabel = 'All in ' + groupName;
          validLabels.set(gVal, gLabel);
          menu.append(makeDropdownItem(gLabel, gVal, currentVal === gVal, pickEpisode));
        }
        eps.forEach((e) => {
          const title = e.name || e.title;
          validLabels.set(e.id, title);
          menu.append(makeDropdownItem(title, e.id, currentVal === e.id, pickEpisode));
        });
      });
    } else {
      episodes.forEach((e) => {
        const title = e.name || e.title;
        validLabels.set(e.id, title);
        menu.append(makeDropdownItem(title, e.id, currentVal === e.id, pickEpisode));
      });
    }

    store.getNotes().forEach((n) => {
      if (n.episodeId && !validLabels.has(n.episodeId)) {
        const title = n.episodeName || n.episodeTitle || n.episodeId;
        validLabels.set(n.episodeId, title);
        menu.append(makeDropdownItem(title, n.episodeId, currentVal === n.episodeId, pickEpisode));
      }
    });

    if (!validLabels.has(currentVal)) {
      notesFilter.episodeId = '';
    }
    labelEl.textContent = validLabels.get(notesFilter.episodeId) || 'All episodes';
    renderSortDropdown();
  }

  function renderActiveFilterChips() {
    const box = $('activeFilterChips');
    box.replaceChildren();
    const chips = [];
    if (notesFilter.tag) {
      chips.push({
        label: notesFilter.tag,
        clear: () => {
          notesFilter.tag = '';
        }
      });
    }
    box.hidden = chips.length === 0;
    chips.forEach((c) => {
      const chip = el('span', 'filter-chip', c.label);
      const x = el('button');
      x.type = 'button';
      x.append(Icons.el('close', 11));
      x.setAttribute('aria-label', 'Remove filter');
      x.onclick = () => {
        c.clear();
        renderNotesSidebar();
        renderNotesView();
      };
      chip.append(x);
      box.append(chip);
    });
  }

  // P0: Direct in-place audio playback inside Notes workspace (never leaves Notes!)
  function playNoteAudioInPlace(note) {
    const epIdx = episodes.findIndex((e) => e.id === note.episodeId);
    if (epIdx === -1) {
      showToast('Original episode not found in current library');
      return;
    }
    playEpisodeAt(epIdx, note.start, { keepView: true, noteId: note.id });
  }

  // P1: Jump to source paragraph & capture full return snapshot for bidirectional navigation
  function jumpToNoteSource(note) {
    const epIdx = episodes.findIndex((e) => e.id === note.episodeId);
    if (epIdx === -1) {
      showToast('Original episode not found in current library');
      return;
    }

    let returnLabel = 'Back to Notes';
    if (notesFilter.query.trim()) {
      returnLabel = 'Back to “' + notesFilter.query.trim() + '” results';
    } else if (notesFilter.view === 'collection' && notesFilter.collectionId) {
      const col = store.getCollection(notesFilter.collectionId);
      if (col) returnLabel = 'Back to ' + col.name;
    } else if (notesFilter.tag) {
      returnLabel = 'Back to #' + notesFilter.tag;
    } else if (notesFilter.view === 'highlights') {
      returnLabel = 'Back to Highlights';
    }

    notesReturnSnapshot = {
      filter: Object.assign({}, notesFilter),
      scrollY: window.scrollY,
      expandedNoteIds: Array.from(expandedNoteIds),
      noteId: note.id,
      label: returnLabel
    };

    setWorkspace('library');
    selectEpisode(epIdx, false);
    const segIdx = store.findParagraphIndex(episodes[epIdx], note);
    if (segIdx >= 0) {
      const segEl = $('segment-' + segIdx);
      if (segEl) {
        segEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        segEl.classList.remove('jump-flash');
        void segEl.offsetWidth;
        segEl.classList.add('jump-flash');
      }
    } else {
      showToast('Opened episode (exact paragraph not matched)');
    }
  }

  function renderNotesView() {
    populateEpisodeFilterDropdown();
    const list = getFilteredNotes();
    const cols = store.getCollections();
    const colMap = new Map(cols.map((c) => [c.id, c]));

    if (notesFilter.view === 'collection' && notesFilter.collectionId) {
      const col = colMap.get(notesFilter.collectionId);
      if (col) {
        $('notesHeading').textContent = col.name;
        $('notesSubheading').textContent =
          col.description || list.length + (list.length === 1 ? ' linked note' : ' linked notes');
        $('crumb').textContent = col.name;
        $('collectionActions').hidden = false;
      } else {
        notesFilter.view = 'all';
        notesFilter.collectionId = '';
        renderNotesSidebar();
        renderNotesView();
        return;
      }
    } else if (notesFilter.view === 'highlights') {
      $('notesHeading').textContent = 'Highlights & saved';
      $('notesSubheading').textContent =
        list.length + (list.length === 1 ? ' saved passage' : ' saved passages');
      $('crumb').textContent = 'Highlights';
      $('collectionActions').hidden = true;
    } else {
      $('notesHeading').textContent = 'All notes';
      $('notesSubheading').textContent =
        list.length + (list.length === 1 ? ' item' : ' items');
      $('crumb').textContent = 'All notes';
      $('collectionActions').hidden = true;
    }

    renderActiveFilterChips();

    if ($('bulkSelectAllBtn')) $('bulkSelectAllBtn').hidden = !selectMode;
    $('toggleSelectModeBtn').textContent = selectMode ? 'Done' : 'Select';
    $('toggleSelectModeBtn').classList.toggle('is-active', selectMode);
    const exportBtn = $('exportMarkdownBtn');
    if (exportBtn) {
      const hasSel = selectMode && selectedNoteIds.size > 0;
      exportBtn.classList.toggle('is-emphasized', hasSel);
      exportBtn.textContent = hasSel ? 'Export (' + selectedNoteIds.size + ')' : 'Export';
    }

    const container = $('notesList');
    container.replaceChildren();
    container.classList.toggle('is-compact', notesDensity === 'compact');

    if (!list.length) {
      const empty = el('div', 'empty-state');
      const hasFilter = Boolean(notesFilter.query || notesFilter.tag || notesFilter.episodeId);
      empty.append(
        el('h3', '', hasFilter ? 'No matching notes' : 'Quiet so far'),
        el(
          'p',
          '',
          hasFilter
            ? 'Try broadening your search or clearing active filters.'
            : 'Select any passage in Library to highlight, save, or write a note.'
        )
      );
      if (!hasFilter) {
        const goBtn = el('button', 'primary-btn', 'Return to Library');
        goBtn.onclick = () => setWorkspace('library');
        empty.append(goBtn);
      }
      container.append(empty);
      return;
    }

    const formatShortDate = (iso) => {
      try {
        return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      } catch {
        return '';
      }
    };

    list.forEach((note) => {
      const isExpanded = expandedNoteIds.has(note.id);
      const item = el(
        'article',
        'note-item' +
          (playingNoteId === note.id ? ' is-playing' : '') +
          (isExpanded ? ' has-open-context' : '') +
          (openMoreMenuNoteId === note.id ? ' has-open-menu' : '')
      );
      item.dataset.noteId = note.id;

      const top = el('div', 'note-item-top');
      if (selectMode) {
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.className = 'note-select-check';
        check.checked = selectedNoteIds.has(note.id);
        check.onchange = () => {
          if (check.checked) selectedNoteIds.add(note.id);
          else selectedNoteIds.delete(note.id);
          const eb = $('exportMarkdownBtn');
          if (eb) {
            const hasSel = selectMode && selectedNoteIds.size > 0;
            eb.classList.toggle('is-emphasized', hasSel);
            eb.textContent = hasSel ? 'Export (' + selectedNoteIds.size + ')' : 'Export';
          }
        };
        top.append(check);
      }

      const main = el('div', 'note-item-main');

      if (editingNoteInListId === note.id) {
        const composer = buildComposerElement({
          paragraphId: note.paragraphId,
          quoteText: note.selectedText,
          initialContent: note.content,
          initialTagsText: note.tags.join(' '),
          initialCollectionIds: note.collectionIds,
          onSave: ({ content, tags, collectionIds }) => {
            if (!content && !note.selectedText) return false;
            store.updateNote(note.id, { content, tags, collectionIds });
            editingNoteInListId = null;
            showToast('Changes saved');
            renderNotesView();
            return true;
          },
          onCancel: () => {
            editingNoteInListId = null;
            renderNotesView();
          }
        });
        main.append(composer);
      } else {
        // Layer 1: Personal thought (primary visual focus)
        if (note.content) {
          main.append(el('p', 'note-body', note.content));
          // Layer 2: Stripeless editorial quote excerpt
          if (note.selectedText) {
            const isZh = /[\u4e00-\u9fff]/.test(note.selectedText);
            main.append(el('p', 'note-quote-inline' + (isZh ? ' is-zh' : ''), note.selectedText));
          }
        } else {
          const txt = note.selectedText || '(Empty excerpt)';
          const isZh = /[\u4e00-\u9fff]/.test(txt);
          main.append(el('p', 'note-body-empty note-quote-inline' + (isZh ? ' is-zh' : ''), txt));
        }

        // Expandable full bilingual context (borderless soft surface, zero all-caps eyebrows)
        if (isExpanded && (note.enParagraph || note.zhParagraph)) {
          const ctx = el('div', 'note-context-expand');
          if (note.enParagraph) ctx.append(el('p', 'en', note.enParagraph));
          if (note.zhParagraph) ctx.append(el('p', 'zh', note.zhParagraph));
          main.append(ctx);
        }

        // Layer 3: Unified meta left + flush-right date & hover-revealed actions
        const foot = el('div', 'note-foot');
        const metaLeft = el('div', 'note-meta-left');

        const epTitle = note.episodeName || note.episodeTitle || note.episodeId;
        metaLeft.append(el('span', 'note-ep-label', epTitle));

        const timeBtn = el('button', 'timestamp' + (playingNoteId === note.id ? ' is-playing' : ''));
        timeBtn.append(Icons.el('play', 11), document.createTextNode(fmt(note.start)));
        timeBtn.type = 'button';
        timeBtn.title = 'Play audio in Notes at ' + fmt(note.start);
        timeBtn.onclick = () => playNoteAudioInPlace(note);
        metaLeft.append(el('span', 'note-meta-dot', '·'), timeBtn);

        const jumpBtn = el('button', 'note-jump-btn');
        jumpBtn.append(document.createTextNode('Source'), Icons.el('arrowUpRight', 12));
        jumpBtn.type = 'button';
        jumpBtn.title = 'Jump to paragraph in Library';
        jumpBtn.onclick = () => jumpToNoteSource(note);
        metaLeft.append(el('span', 'note-meta-dot', '·'), jumpBtn);

        note.collectionIds.forEach((cid) => {
          const c = colMap.get(cid);
          if (!c) return;
          const b = el('button', 'note-col-badge');
          b.append(Icons.el('collection', 11), document.createTextNode(c.name));
          b.type = 'button';
          b.onclick = () => {
            notesFilter.view = 'collection';
            notesFilter.collectionId = c.id;
            renderNotesSidebar();
            renderNotesView();
          };
          metaLeft.append(b);
        });

        note.tags.forEach((t) => {
          const tb = el('button', 'note-tag-badge', t);
          tb.type = 'button';
          tb.onclick = () => {
            notesFilter.tag = notesFilter.tag === t ? '' : t;
            renderNotesSidebar();
            renderNotesView();
          };
          metaLeft.append(tb);
        });

        const metaRight = el('div', 'note-meta-right');
        const hoverActs = el('div', 'note-hover-actions');

        if (note.enParagraph || note.zhParagraph) {
          const expBtn = el('button', 'note-action-link', isExpanded ? 'Hide context' : 'Context');
          expBtn.type = 'button';
          expBtn.onclick = () => {
            if (expandedNoteIds.has(note.id)) expandedNoteIds.delete(note.id);
            else expandedNoteIds.add(note.id);
            renderNotesView();
          };
          hoverActs.append(expBtn);
        }

        const starBtn = el('button', 'note-action-link' + (note.isStarred ? ' starred' : ''), note.isStarred ? 'Saved' : 'Save');
        starBtn.type = 'button';
        starBtn.onclick = () => {
          store.toggleNoteStar(note.id);
        };
        hoverActs.append(starBtn);

        const moreWrap = el('div', 'note-more-wrap');
        const moreBtn = el('button', 'note-action-link note-more-trigger');
        moreBtn.type = 'button';
        moreBtn.setAttribute('aria-label', 'More actions');
        moreBtn.title = 'More actions';
        moreBtn.append(Icons.el('more', 15));

        const menu = el('div', 'note-more-menu');
        menu.hidden = openMoreMenuNoteId !== note.id;

        const editItem = el('button', 'note-more-item');
        editItem.type = 'button';
        editItem.append(
          Icons.el('edit', 13),
          document.createTextNode(note.content ? 'Edit note' : 'Add thought')
        );
        editItem.onclick = () => {
          openMoreMenuNoteId = null;
          editingNoteInListId = note.id;
          renderNotesView();
        };

        const delItem = el('button', 'note-more-item danger');
        delItem.type = 'button';
        delItem.append(Icons.el('trash', 13), document.createTextNode('Delete'));
        delItem.onclick = async () => {
          openMoreMenuNoteId = null;
          const ok = await openConfirmDialog({
            title: 'Delete this note?',
            message: 'This note will be removed from your local SQLite archive. Your original transcript passage stays untouched.',
            confirmLabel: 'Delete',
            danger: true
          });
          if (ok) {
            store.deleteNote(note.id);
            selectedNoteIds.delete(note.id);
            showToast('Deleted');
          }
        };

        menu.append(editItem, delItem);
        moreBtn.onclick = (ev) => {
          ev.stopPropagation();
          const willOpen = openMoreMenuNoteId !== note.id;
          openMoreMenuNoteId = willOpen ? note.id : null;
          document.querySelectorAll('.note-more-menu').forEach((m) => (m.hidden = true));
          document.querySelectorAll('.note-item.has-open-menu').forEach((elItem) => elItem.classList.remove('has-open-menu'));
          menu.hidden = !willOpen;
          item.classList.toggle('has-open-menu', willOpen);
        };
        moreWrap.append(moreBtn, menu);
        hoverActs.append(moreWrap);
        metaRight.append(hoverActs);

        if (note.isStarred) {
          const savedMark = el('span', 'note-saved-indicator');
          savedMark.title = 'Saved';
          savedMark.append(Icons.el('bookmarkFilled', 12));
          metaRight.append(savedMark);
        }

        const dateEl = el('span', 'note-time-stamp', formatShortDate(note.updatedAt));
        dateEl.title = formatDateTime(note.updatedAt);
        metaRight.append(dateEl);

        foot.append(metaLeft, metaRight);
        main.append(foot);
      }

      top.append(main);
      item.append(top);
      container.append(item);
    });
  }

  document.querySelectorAll('[data-notes-view]').forEach((btn) => {
    btn.onclick = () => {
      notesFilter.view = btn.dataset.notesView;
      notesFilter.collectionId = '';
      renderNotesSidebar();
      renderNotesView();
      closeMobileNav();
    };
  });

  $('notesSearch').oninput = () => {
    notesFilter.query = $('notesSearch').value;
    if ($('notesSearchClear')) $('notesSearchClear').hidden = !notesFilter.query;
    renderNotesView();
  };
  if ($('notesSearchClear')) {
    $('notesSearchClear').onclick = () => {
      $('notesSearch').value = '';
      notesFilter.query = '';
      $('notesSearchClear').hidden = true;
      renderNotesView();
      $('notesSearch').focus();
    };
  }

  function bindPopoverDropdown(triggerId, menuId) {
    const trigger = $(triggerId);
    const menu = $(menuId);
    if (!trigger || !menu) return;
    trigger.onclick = (ev) => {
      ev.stopPropagation();
      const willOpen = menu.hidden;
      closeAllDropdowns();
      document.querySelectorAll('.note-more-menu').forEach((m) => (m.hidden = true));
      menu.hidden = !willOpen;
      trigger.setAttribute('aria-expanded', String(willOpen));
      if (willOpen && ev.detail === 0) {
        (menu.querySelector('[aria-selected="true"]') || menu.querySelector('.pop-item'))?.focus();
      }
    };
    trigger.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
      ev.preventDefault();
      if (menu.hidden) trigger.click();
      (menu.querySelector('[aria-selected="true"]') || menu.querySelector('.pop-item'))?.focus();
    });
    menu.addEventListener('keydown', (ev) => {
      const items = Array.from(menu.querySelectorAll('.pop-item'));
      const index = items.indexOf(document.activeElement);
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeAllDropdowns();
        trigger.focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) return;
      ev.preventDefault();
      const next = ev.key === 'Home' ? 0 : ev.key === 'End' ? items.length - 1 :
        (index + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    });
  }
  function renderSpeedDropdown() {
    const speeds = [0.75, 1, 1.25, 1.5, 2];
    const formatRate = (rate) => (Number.isInteger(rate) ? rate.toFixed(1) : String(rate)) + '×';
    $('speedLabel').textContent = formatRate(audio.playbackRate);
    $('speedMenu').replaceChildren(...speeds.map((rate) =>
      makeDropdownItem(formatRate(rate), rate, rate === audio.playbackRate, (value) => {
        audio.playbackRate = value;
        renderSpeedDropdown();
      })
    ));
  }

  renderSpeedDropdown();
  audio.addEventListener('ratechange', renderSpeedDropdown);
  bindPopoverDropdown('speedBtn', 'speedMenu');
  bindPopoverDropdown('epFilterTrigger', 'epFilterMenu');
  bindPopoverDropdown('sortTrigger', 'sortMenu');
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('.dd-wrap')) closeAllDropdowns();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeAllDropdowns();
  });

  $('toggleSelectModeBtn').onclick = () => {
    selectMode = !selectMode;
    if (!selectMode) selectedNoteIds.clear();
    renderNotesView();
  };
  $('bulkSelectAllBtn').onclick = () => {
    const filtered = getFilteredNotes();
    const allSelected = filtered.length > 0 && filtered.every((n) => selectedNoteIds.has(n.id));
    if (allSelected) selectedNoteIds.clear();
    else filtered.forEach((n) => selectedNoteIds.add(n.id));
    renderNotesView();
  };

  // ---------------- Modals & Custom Confirm Dialog ----------------
  function openModal(id) {
    $(id).hidden = false;
  }
  function closeModal(id) {
    $(id).hidden = true;
  }
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.onclick = () => closeModal(btn.dataset.closeModal);
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) {
        if (backdrop.id === 'confirmModal' && confirmResolver) {
          resolveConfirm(false);
        } else {
          backdrop.hidden = true;
        }
      }
    });
  });

  let confirmResolver = null;
  function resolveConfirm(result) {
    const fn = confirmResolver;
    confirmResolver = null;
    closeModal('confirmModal');
    if (fn) fn(result);
  }
  function openConfirmDialog({ title, message, confirmLabel = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
      confirmResolver = resolve;
      $('confirmModalTitle').textContent = title || 'Confirm';
      $('confirmModalDesc').textContent = message || '';
      const okBtn = $('confirmOkBtn');
      okBtn.textContent = confirmLabel;
      okBtn.className = danger ? 'danger-btn' : 'primary-btn';
      openModal('confirmModal');
      setTimeout(() => okBtn.focus(), 0);
    });
  }
  if ($('confirmCancelBtn')) $('confirmCancelBtn').onclick = () => resolveConfirm(false);
  if ($('confirmOkBtn')) $('confirmOkBtn').onclick = () => resolveConfirm(true);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && confirmResolver) {
      ev.preventDefault();
      resolveConfirm(false);
    }
  });

  // ---------------- Collections CRUD ----------------
  function openCollectionModal(col) {
    editingCollectionId = col ? col.id : null;
    $('collectionModalTitle').textContent = col ? 'Edit collection' : 'New collection';
    $('collectionNameInput').value = col ? col.name : '';
    $('collectionDescInput').value = col ? col.description : '';
    openModal('collectionModal');
    setTimeout(() => $('collectionNameInput').focus(), 0);
  }

  $('newCollectionBtn').onclick = () => openCollectionModal(null);
  $('editCollectionBtn').onclick = () => {
    const col = store.getCollection(notesFilter.collectionId);
    if (col) openCollectionModal(col);
  };
  $('deleteCollectionBtn').onclick = async () => {
    const col = store.getCollection(notesFilter.collectionId);
    if (!col) return;
    const ok = await openConfirmDialog({
      title: 'Delete collection “' + col.name + '”?',
      message: 'All notes inside this collection will be kept safely in your archive.',
      confirmLabel: 'Delete',
      danger: true
    });
    if (ok) {
      store.deleteCollection(col.id);
      notesFilter.view = 'all';
      notesFilter.collectionId = '';
      renderNotesSidebar();
      renderNotesView();
      showToast('Collection deleted');
    }
  };
  $('collectionForm').onsubmit = (ev) => {
    ev.preventDefault();
    const name = $('collectionNameInput').value.trim();
    const desc = $('collectionDescInput').value.trim();
    if (!name) return;
    if (editingCollectionId) {
      store.updateCollection(editingCollectionId, name, desc);
      showToast('Collection updated');
    } else {
      const created = store.createCollection(name, desc);
      if (created) {
        notesFilter.view = 'collection';
        notesFilter.collectionId = created.id;
        showToast('Created "' + created.name + '"');
      }
    }
    closeModal('collectionModal');
    if (workspace === 'notes') {
      renderNotesSidebar();
      renderNotesView();
    }
  };

  // ---------------- Markdown Export Modal ----------------
  function refreshExportPreview() {
    const md = store.buildMarkdown(exportTargetNotes, {
      title: exportMeta.title,
      description: exportMeta.description,
      includeContext: $('exportIncludeContext').checked,
      includeMetadata: $('exportIncludeMeta').checked
    });
    $('exportPreview').value = md;
    $('exportStats').textContent =
      exportTargetNotes.length +
      (exportTargetNotes.length === 1 ? ' item · ' : ' items · ') +
      md.length +
      ' chars';
  }

  function openExportModal(notesList, title, description, filename) {
    if (!notesList.length) {
      showToast('No notes to export');
      return;
    }
    exportTargetNotes = notesList;
    exportMeta = {
      title: title || 'Podcast DeepRead Notes',
      description: description || '',
      filename: filename || 'deepread-notes.md'
    };
    $('exportModalTitle').textContent = 'Export Markdown · ' + exportMeta.title;
    refreshExportPreview();
    openModal('exportModal');
  }

  $('exportMarkdownBtn').onclick = () => {
    if (selectMode && selectedNoteIds.size > 0) {
      const selected = store.getNotes().filter((n) => selectedNoteIds.has(n.id));
      openExportModal(
        selected,
        'Selected Notes (' + selected.length + ')',
        '',
        'deepread-selected-' + new Date().toISOString().slice(0, 10) + '.md'
      );
      return;
    }
    const list = getFilteredNotes();
    if (notesFilter.view === 'collection' && notesFilter.collectionId) {
      const col = store.getCollection(notesFilter.collectionId);
      const safeName = (col ? col.name : 'collection').replace(/[\\/:*?"<>|]/g, '-');
      openExportModal(
        list,
        col ? col.name : 'Collection',
        col ? col.description : '',
        'deepread-' + safeName + '.md'
      );
    } else {
      openExportModal(
        list,
        notesFilter.view === 'highlights' ? 'Highlights & Saved' : 'Podcast DeepRead Notes',
        '',
        'deepread-notes-' + new Date().toISOString().slice(0, 10) + '.md'
      );
    }
  };

  $('exportIncludeContext').onchange = refreshExportPreview;
  $('exportIncludeMeta').onchange = refreshExportPreview;
  $('copyMarkdownBtn').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('exportPreview').value);
      showToast('Copied to clipboard');
    } catch {
      $('exportPreview').select();
      document.execCommand('copy');
      showToast('Copied to clipboard');
    }
  };
  $('downloadMarkdownBtn').onclick = () => {
    downloadFile(exportMeta.filename, $('exportPreview').value, 'text/markdown;charset=utf-8');
    showToast('Downloaded ' + exportMeta.filename);
  };

  // ---------------- Backup & Restore Modal (V3 Full Backup v2) ----------------
  function refreshBackupSummary() {
    const state = store.getState();
    const info = store.getStorageInfo();
    const draftCount = Object.keys(state.drafts || {}).length;
    const progressCount = Object.keys(state.progress || {}).length;
    $('backupSummary').textContent =
      (info.backendMode === 'sqlite' ? 'Local SQLite: ' : 'Browser cache: ') +
      state.notes.length +
      (state.notes.length === 1 ? ' note · ' : ' notes · ') +
      state.collections.length +
      (state.collections.length === 1 ? ' collection · ' : ' collections · ') +
      draftCount +
      (draftCount === 1 ? ' draft · ' : ' drafts · ') +
      progressCount +
      ' progress';

    if (info.backendMode === 'sqlite') {
      $('backupStorageDesc').textContent =
        'Notes, collections, drafts, reading progress, and deletion tombstones are persisted in your local SQLite database (' +
        info.dbPath +
        ') with automatic rolling JSON snapshots in user_data/backups/.';
    } else {
      $('backupStorageDesc').textContent =
        'Currently running in browser-only mode (localStorage). Start the local server with `python3 server.py` for durable SQLite file persistence and automatic disk backups.';
    }

    const lastBackupEl = $('lastBackupInfo');
    if (lastBackupEl) {
      lastBackupEl.classList.remove('is-error');
      if (info.lastBackupError) {
        lastBackupEl.classList.add('is-error');
        lastBackupEl.textContent = 'Last automatic backup failed: ' + info.lastBackupError;
      } else if (info.lastBackupAt) {
        lastBackupEl.textContent =
          'Last successful backup: ' + new Date(info.lastBackupAt).toLocaleString();
      } else {
        lastBackupEl.textContent =
          info.backendMode === 'sqlite'
            ? 'No disk backup recorded yet — click Export JSON Backup to create one now.'
            : 'Export JSON backups manually to preserve notes across browsers.';
      }
    }

    const hasPending = info.syncStatus === 'error' || (info.pendingCount || 0) > 0;
    $('retrySyncBtn').hidden = !hasPending;
    if (hasPending) {
      $('retrySyncBtn').textContent =
        'Retry Sync' + (info.pendingCount ? ' (' + info.pendingCount + ')' : '');
    }

    const conflictsBlock = $('conflictsBlock');
    const conflictsList = $('conflictsList');
    if (conflictsBlock && conflictsList) {
      const items = store.getConflicts();
      conflictsBlock.hidden = items.length === 0;
      conflictsList.innerHTML = '';
      items.forEach((item) => {
        const row = el('div', 'conflict-item');
        const body = el('div', 'conflict-item-body');
        body.append(
          el('div', 'conflict-item-preview', item.preview || item.targetId || item.entity),
          el('div', 'conflict-item-meta', item.message || item.reason)
        );
        const actions = el('div', 'conflict-item-actions');
        const recoverBtn = el('button', 'primary-btn', 'Recover');
        recoverBtn.type = 'button';
        recoverBtn.onclick = () => {
          store.recoverConflict(item.id);
          refreshBackupSummary();
          showToast('Edit recovered into current generation');
        };
        const dismissBtn = el('button', 'quiet-btn', 'Dismiss');
        dismissBtn.type = 'button';
        dismissBtn.onclick = () => {
          store.dismissConflict(item.id);
          refreshBackupSummary();
        };
        actions.append(recoverBtn, dismissBtn);
        row.append(body, actions);
        conflictsList.append(row);
      });
    }
  }

  $('openBackupBtn').onclick = () => {
    closeSettingsPopover();
    refreshBackupSummary();
    $('restoreStatus').textContent = '';
    openModal('backupModal');
  };

  $('retrySyncBtn').onclick = async () => {
    const ok = await store.retrySync();
    refreshBackupSummary();
    showToast(ok ? 'Synced to local SQLite database' : 'Sync failed — check server.py');
  };

  $('downloadBackupBtn').onclick = async () => {
    const name = 'podcast-deepread-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    try {
      const jsonText = await store.fetchFullBackupJson();
      downloadFile(name, jsonText, 'application/json;charset=utf-8');
      refreshBackupSummary();
      showToast('Full backup exported (with SHA-256 checksum)');
    } catch (err) {
      refreshBackupSummary();
      showToast('Backup export failed: ' + (err.message || 'Unknown error'));
    }
  };

  $('chooseRestoreFileBtn').onclick = () => $('restoreFileInput').click();
  $('restoreFileInput').onchange = async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const modeInput = document.querySelector('input[name="restoreMode"]:checked');
      const restoreMode = modeInput ? modeInput.value : 'merge';
      const restoreDeleted = Boolean($('restoreDeletedCheck') && $('restoreDeletedCheck').checked);
      const parsed = store.parseBackup(text);
      const draftCount = Object.keys(parsed.drafts || {}).length;
      const progressCount = Object.keys(parsed.progress || {}).length;

      if (restoreMode === 'replace') {
        const ok = await openConfirmDialog({
          title: 'Replace all local data?',
          message:
            'This will overwrite your local archive with ' +
            parsed.notes.length +
            ' notes, ' +
            parsed.collections.length +
            ' collections, ' +
            draftCount +
            ' drafts, and ' +
            progressCount +
            ' progress records. A pre-replace safety snapshot will be saved automatically.',
          confirmLabel: 'Replace archive',
          danger: true
        });
        if (!ok) {
          ev.target.value = '';
          return;
        }
      }

      const res = await store.importBackup(text, restoreMode, { restoreDeleted });
      refreshBackupSummary();
      if (res.mode === 'replace') {
        $('restoreStatus').textContent =
          'Restored ' +
          res.notesAdded +
          ' notes, ' +
          res.collectionsAdded +
          ' collections, ' +
          (res.draftsUpdated || 0) +
          ' drafts, ' +
          (res.progressUpdated || 0) +
          ' progress records.';
      } else {
        $('restoreStatus').textContent =
          'Merged: +' +
          res.notesAdded +
          ' new, ' +
          res.notesUpdated +
          ' updated notes · +' +
          res.collectionsAdded +
          ' collections · ' +
          (res.draftsUpdated || 0) +
          ' drafts · ' +
          (res.progressUpdated || 0) +
          ' progress.';
      }
      showToast('Restore complete');
    } catch (err) {
      $('restoreStatus').textContent = 'Import failed: ' + (err.message || 'Invalid JSON file');
      showToast('Import failed: ' + (err.message || 'Invalid backup'));
    }
    ev.target.value = '';
  };

  // ---------------- Reactive Store Subscription ----------------
  store.subscribe(() => {
    $('notesCountBadge').textContent = String(store.getNotes().length);
    renderEpisodesNav();
    if (workspace === 'library') {
      document.querySelectorAll('#reading .segment').forEach((segEl) => {
        refreshSegmentMetaAndExtras(segEl, Number(segEl.dataset.segIdx));
      });
    } else {
      renderNotesSidebar();
      renderNotesView();
    }
  });

  // ---------------- Global Keyboard Shortcuts (⌘K, N, Esc) ----------------
  document.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      triggerQuickSearch();
      return;
    }

    const tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : '';
    const isTyping =
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      (ev.target && ev.target.isContentEditable);

    if (!isTyping && !ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === 'n') {
      if (workspace === 'library') {
        ev.preventDefault();
        const targetIdx = activeSegIdx >= 0 ? activeSegIdx : findCenterVisibleSegmentIdx();
        requestAnimationFrame(() => openComposerForSegment(targetIdx, '', '', null));
        return;
      }
    }

    if (ev.key === 'Escape') {
      if (openMoreMenuNoteId) {
        openMoreMenuNoteId = null;
        document.querySelectorAll('.note-more-menu').forEach((m) => (m.hidden = true));
      }
      ['backupModal', 'exportModal', 'collectionModal'].forEach((id) => {
        if (!$(id).hidden) closeModal(id);
      });
    }
  });

  // ---------------- Initial Boot & Async SQLite Hydration ----------------
  $('notesCountBadge').textContent = String(store.getNotes().length);
  renderStorageStatus(store.getStorageInfo());
  renderEpisodesNav();
  const savedEp = Math.max(
    0,
    Math.min(episodes.length - 1, Number(localStorage.getItem('karp-episode') || 0))
  );
  selectEpisode(savedEp, true);

  store.initRemote().then(({ backendMode, migrated }) => {
    if (backendMode === 'sqlite') {
      // Refresh audio URL to use /api/audio?id=... if needed
      if (playingEpisodeIdx >= 0 && audio.paused) {
        loadAudioForEpisode(playingEpisodeIdx, '');
      }
      if (migrated && (migrated.notesAdded > 0 || migrated.collectionsAdded > 0)) {
        showToast(
          'Migrated ' +
            migrated.notesAdded +
            ' notes to local SQLite database'
        );
      }
    }
  });
})();
