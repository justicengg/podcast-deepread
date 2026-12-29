/* Podcast DeepRead — Bilingual Reader & Local-First Notes Controller */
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
  $('collectionSummary').textContent = String(episodes.length);
  $('collectionStats').textContent =
    episodes.length +
    (episodes.length === 1 ? ' episode · ' : ' episodes · ') +
    Math.max(1, Math.round(totalDuration / 60)) +
    ' min';

  // App state
  let workspace = 'library'; // 'library' | 'notes'
  let currentEpisodeIdx = 0;
  let activeSegIdx = -1;
  let mode = localStorage.getItem('karp-mode') || 'both';
  let fontSize = Number(localStorage.getItem('karp-size')) || 18;
  let searchMatches = [];
  let searchMatchIndex = 0;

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
  let selectMode = false;
  let selectedNoteIds = new Set();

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
    }, 2400);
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

  // ---------------- Theme, Font & Focus ----------------
  function applyFont(n) {
    fontSize = Math.min(26, Math.max(15, n));
    document.documentElement.style.setProperty('--font', fontSize + 'px');
    localStorage.setItem('karp-size', fontSize);
  }

  function applyTheme(t) {
    const valid = t === 'white' || t === 'dark' ? t : 'paper';
    document.documentElement.className = valid === 'paper' ? '' : valid;
    $('theme').value = valid;
    localStorage.setItem('karp-theme', valid);
  }

  $('small').onclick = () => applyFont(fontSize - 1);
  $('large').onclick = () => applyFont(fontSize + 1);
  $('theme').onchange = () => applyTheme($('theme').value);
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

  let openGroupName = null;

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
    $('crumb').textContent = ep ? ep.title || ep.name : '';
  }

  // ---------------- Workspace Switching ----------------
  function setWorkspace(next) {
    workspace = next;
    const isLib = next === 'library';
    $('navLibrary').classList.toggle('active', isLib);
    $('navLibrary').setAttribute('aria-selected', String(isLib));
    $('navNotes').classList.toggle('active', !isLib);
    $('navNotes').setAttribute('aria-selected', String(!isLib));

    $('sidebarLibraryPane').hidden = !isLib;
    $('sidebarNotesPane').hidden = isLib;
    $('libraryView').hidden = !isLib;
    $('notesView').hidden = isLib;

    $('searchBtn').hidden = !isLib;
    if (!isLib) {
      $('searchBox').hidden = true;
      hideSelectionPopover();
      $('crumbRoot').textContent = 'Notes';
      $('crumbGroup').hidden = true;
      $('crumbGroupSep').hidden = true;
      renderNotesSidebar();
      renderNotesView();
      window.scrollTo(0, 0);
    } else {
      updateLibraryBreadcrumb(episodes[currentEpisodeIdx]);
    }
    closeMobileNav();
  }

  $('navLibrary').onclick = () => setWorkspace('library');
  $('navNotes').onclick = () => setWorkspace('notes');

  // ---------------- Library Episode Tree (2-level Group -> Episodes) ----------------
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
        const displayName = ep.title || ep.name;
        btn.title = displayName + ' · ' + fmt(ep.duration);

        const ico = el('span', 'nav-ico');
        ico.append(Icons.el('headphones', 15));
        btn.append(ico, el('span', 'ep-title', displayName));

        const count = notesByEp.get(ep.id) || 0;
        if (count > 0) {
          const badge = el('span', 'quiet-count', String(count));
          badge.title = count + (count === 1 ? ' note' : ' notes');
          btn.append(badge);
        }

        btn.addEventListener('click', () => {
          setWorkspace('library');
          selectEpisode(i, false);
        });
        nav.append(btn);
      });
      return;
    }

    // Group episodes while preserving order of first appearance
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

    if (openGroupName === null && episodes[currentEpisodeIdx]) {
      openGroupName = getEpisodeGroup(episodes[currentEpisodeIdx]);
    }

    groups.forEach((group) => {
      const isOpen = openGroupName === group.name;
      const wrap = el('div', 'tree-group' + (isOpen ? ' is-open' : ''));

      const parentBtn = el('button', 'tree-parent');
      parentBtn.type = 'button';
      parentBtn.setAttribute('aria-expanded', String(isOpen));
      parentBtn.title = group.name + ' (' + group.items.length + ')';

      const ico = el('span', 'nav-ico');
      ico.append(Icons.el('collection', 15));
      parentBtn.append(
        ico,
        el('span', 'ep-title', group.name),
        el('span', 'quiet-count', String(group.items.length))
      );

      parentBtn.addEventListener('click', () => {
        openGroupName = isOpen ? '' : group.name;
        renderEpisodesNav();
      });

      wrap.append(parentBtn);

      if (isOpen) {
        const children = el('div', 'tree-children');
        group.items.forEach(({ ep, idx }) => {
          const childBtn = el('button', 'tree-child');
          if (idx === currentEpisodeIdx) childBtn.classList.add('active');
          const displayName = ep.title || ep.name;
          childBtn.type = 'button';
          childBtn.title = displayName + ' · ' + fmt(ep.duration);
          childBtn.append(el('span', 'ep-title', displayName));

          const count = notesByEp.get(ep.id) || 0;
          if (count > 0) {
            const badge = el('span', 'quiet-count', String(count));
            badge.title = count + (count === 1 ? ' note' : ' notes');
            childBtn.append(badge);
          }

          childBtn.addEventListener('click', () => {
            setWorkspace('library');
            selectEpisode(idx, false);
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
      initialContent ? 'Draft restored' : 'Auto-saves draft'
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
      textarea.focus();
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
    segEl.classList.toggle('has-notes', hasNotes);

    const enP = segEl.querySelector('p.en');
    const zhP = segEl.querySelector('p.zh');
    if (enP) renderTextWithHighlights(enP, row.en, segNotes, 'en');
    if (zhP) renderTextWithHighlights(zhP, row.zh, segNotes, 'zh');

    const actions = segEl.querySelector('.seg-actions');
    if (actions) {
      actions.replaceChildren();
      if (hasNotes) {
        const noteCount = segNotes.filter((n) => n.type === 'note').length;
        const label = noteCount
          ? noteCount + (noteCount === 1 ? ' note' : ' notes')
          : segNotes.length + (segNotes.length === 1 ? ' highlight' : ' highlights');
        const pill = el('button', 'seg-note-count', label);
        pill.type = 'button';
        pill.title = openDrawerSegIds.has(row.id) ? 'Hide notes' : 'Show notes';
        pill.addEventListener('click', () => {
          if (openDrawerSegIds.has(row.id)) openDrawerSegIds.delete(row.id);
          else openDrawerSegIds.add(row.id);
          refreshSegmentMetaAndExtras(segEl, segIdx);
        });
        actions.append(pill);
      }
      const addBtn = el('button', 'seg-add-note');
      addBtn.append(Icons.el('noteAdd', 13), document.createTextNode('Note'));
      addBtn.type = 'button';
      addBtn.title = 'Add a note below this paragraph';
      addBtn.addEventListener('click', () => {
        openComposerForSegment(segIdx, '', '', null);
      });
      actions.append(addBtn);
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
        delBtn.addEventListener('click', () => {
          if (confirm('Delete this item?')) {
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

      const composerEl = buildComposerElement({
        paragraphId: row.id,
        quoteText: activeComposer.selectedText || (existingNote ? existingNote.selectedText : ''),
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
                selectedText: activeComposer.selectedText,
                selectedLang: activeComposer.selectedLang,
                content: d.content,
                tagsText: d.tagsText,
                collectionIds: d.collectionIds
              });
            },
        onSave: ({ content, tags, collectionIds }) => {
          const quote = activeComposer.selectedText || (existingNote ? existingNote.selectedText : '');
          if (!content && !quote) return false;

          if (isEditing && existingNote) {
            store.updateNote(existingNote.id, {
              content,
              tags,
              collectionIds
            });
            showToast('Note updated');
          } else {
            store.createNote({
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
              selectedLang: activeComposer.selectedLang,
              enParagraph: row.en,
              zhParagraph: row.zh,
              content,
              tags,
              collectionIds,
              isStarred: Boolean(activeComposer.isStarred)
            });
            store.clearDraft(ep.id, row.id);
            showToast('Saved to Notes');
          }

          activeComposer = null;
          refreshSegmentMetaAndExtras(segEl, segIdx);
          return true;
        },
        onCancel: () => {
          activeComposer = null;
          refreshSegmentMetaAndExtras(segEl, segIdx);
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
        if (rect.bottom > window.innerHeight - 96) {
          comp.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    }
  }

  // ---------------- Select & Render Episode ----------------
  function selectEpisode(i, restore) {
    if (!episodes.length) return;
    currentEpisodeIdx = Math.max(0, Math.min(episodes.length - 1, i));
    activeSegIdx = -1;
    activeComposer = null;
    hideSelectionPopover();

    const ep = episodes[currentEpisodeIdx];
    const hasAudio = Boolean(ep.audio);
    $('play').disabled = !hasAudio;
    $('back').disabled = !hasAudio;
    $('forward').disabled = !hasAudio;
    $('seek').disabled = !hasAudio;
    localStorage.setItem('karp-episode', currentEpisodeIdx);

    if (hasEpisodeGroups()) {
      openGroupName = getEpisodeGroup(ep);
    }
    renderEpisodesNav();

    const epDisplayTitle = ep.title || ep.name;
    if (workspace === 'library') {
      updateLibraryBreadcrumb(ep);
    }
    $('title').textContent = ep.title || ep.name;
    $('englishTitle').textContent = ep.name && ep.name !== ep.title ? ep.name : '';
    $('meta').textContent =
      (ep.channel ? ep.channel + '  ·  ' : '') +
      fmt(ep.duration) +
      '  ·  ' +
      ep.rows.length +
      ' segments';

    const sourceLink = $('source');
    if (ep.url) {
      sourceLink.href = ep.url;
      sourceLink.hidden = false;
    } else {
      sourceLink.hidden = true;
    }

    $('playing').textContent = epDisplayTitle + (hasAudio ? '' : ' (No local audio attached)');
    audio.removeAttribute('src');
    if (hasAudio) audio.src = ep.audio;
    else audio.load();
    $('seek').max = ep.duration || 0;
    $('duration').textContent = fmt(ep.duration);
    $('elapsed').textContent = '00:00';
    $('seek').value = 0;

    const frag = document.createDocumentFragment();
    ep.rows.forEach((r, j) => {
      const sec = el('section', 'segment');
      sec.id = 'segment-' + j;
      sec.dataset.segIdx = String(j);
      sec.dataset.paragraphId = r.id;

      const meta = el('div', 'segment-meta');
      const time = el('button', 'timestamp');
      time.append(Icons.el('play', 11), document.createTextNode(fmt(r.start)));
      time.type = 'button';
      time.title = hasAudio ? 'Play from ' + fmt(r.start) : 'No local audio attached';
      time.addEventListener('click', () => playFromTimestamp(currentEpisodeIdx, r.start));

      const actions = el('div', 'seg-actions');
      meta.append(time, el('span', 'seg-speaker', r.speaker || ''), actions);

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
      const saved = Number(localStorage.getItem('karp-scroll-' + currentEpisodeIdx) || 0);
      window.scrollTo(0, saved);
    } else {
      window.scrollTo(0, 0);
    }

    if (!$('searchBox').hidden) runEpisodeSearch();
  }

  function playFromTimestamp(epIdx, startSec) {
    const ep = episodes[epIdx];
    if (!ep) return;
    if (epIdx !== currentEpisodeIdx) {
      selectEpisode(epIdx, false);
    }
    if (!ep.audio) {
      showToast('No local audio attached (jumped to ' + fmt(startSec) + ')');
      return;
    }
    const seekAndPlay = () => {
      audio.currentTime = Math.max(0, Number(startSec) || 0);
      audio.play().catch((err) => {
        console.error(err);
        showToast('Audio playback failed — please try again');
      });
      updateActiveSegment();
    };
    if (audio.readyState >= 1) {
      seekAndPlay();
    } else {
      audio.addEventListener('loadedmetadata', seekAndPlay, { once: true });
      audio.play().catch(() => {});
    }
  }

  function setMode(m) {
    mode = m;
    $('reading').className = 'mode-' + m;
    document
      .querySelectorAll('[data-mode]')
      .forEach((b) => b.classList.toggle('selected', b.dataset.mode === m));
    localStorage.setItem('karp-mode', m);
  }

  document.querySelectorAll('[data-mode]').forEach((b) => {
    b.onclick = () => setMode(b.dataset.mode);
  });

  // ---------------- Audio Player Events ----------------
  function updateActiveSegment() {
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
      if ($('follow').checked && !audio.paused && workspace === 'library') {
        target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  audio.addEventListener('timeupdate', () => {
    $('seek').value = audio.currentTime;
    $('elapsed').textContent = fmt(audio.currentTime);
    updateActiveSegment();
  });
  audio.addEventListener('loadedmetadata', () => {
    $('seek').max = audio.duration;
    $('duration').textContent = fmt(audio.duration);
  });
  audio.addEventListener('play', () => {
    $('play').innerHTML = Icons.svg('pause', 15);
    $('play').setAttribute('aria-label', 'Pause');
  });
  audio.addEventListener('pause', () => {
    $('play').innerHTML = Icons.svg('play', 15);
    $('play').setAttribute('aria-label', 'Play');
  });
  $('play').onclick = () => (audio.paused ? audio.play().catch(console.error) : audio.pause());
  $('back').onclick = () => (audio.currentTime = Math.max(0, audio.currentTime - 15));
  $('forward').onclick = () =>
    (audio.currentTime = Math.min(audio.duration || episodes[currentEpisodeIdx].duration, audio.currentTime + 15));
  $('seek').oninput = () => (audio.currentTime = Number($('seek').value));
  $('speed').onchange = () => (audio.playbackRate = parseFloat($('speed').value));

  // ---------------- In-episode Search ----------------
  function runEpisodeSearch() {
    const q = $('query').value.trim().toLowerCase();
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
  $('prevMatch').onclick = () => jumpSearchMatch(-1);
  $('nextMatch').onclick = () => jumpSearchMatch(1);

  // ---------------- Reading Scroll Progress ----------------
  let scrollTimer = null;
  window.addEventListener(
    'scroll',
    () => {
      if (workspace !== 'library') return;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      $('progressText').textContent =
        Math.round(Math.max(0, Math.min(1, window.scrollY / Math.max(max, 1))) * 100) + '% read';
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        localStorage.setItem('karp-scroll-' + currentEpisodeIdx, window.scrollY);
      }, 200);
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
    if (!cols.length) {
      colList.append(el('div', 'side-empty', 'No collections yet'));
    } else {
      cols.forEach((col) => {
        const count = all.filter((n) => n.collectionIds.includes(col.id)).length;
        const btn = el('button', 'side-link');
        if (notesFilter.view === 'collection' && notesFilter.collectionId === col.id) {
          btn.classList.add('active');
        }
        const left = el('span', 'side-link-left');
        const icoWrap = el('span', 'nav-ico');
        icoWrap.append(Icons.el('collection', 15));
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
    }

    const tags = store.getAllTags();
    $('tagsSection').hidden = tags.length === 0;
    const tagBox = $('sidebarTags');
    tagBox.replaceChildren();
    tags.forEach(({ name, count }) => {
      const chip = el('button', 'tag-chip', '#' + name + ' ' + count);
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

  function populateEpisodeFilterDropdown() {
    const sel = $('notesEpisodeFilter');
    const currentVal = notesFilter.episodeId;
    const validVals = new Set(['']);

    sel.replaceChildren();
    const optAll = el('option', '', 'All episodes');
    optAll.value = '';
    sel.append(optAll);

    if (hasEpisodeGroups()) {
      const grouped = new Map();
      episodes.forEach((e) => {
        const g = getEpisodeGroup(e);
        if (!grouped.has(g)) grouped.set(g, []);
        grouped.get(g).push(e);
      });
      grouped.forEach((eps, groupName) => {
        const og = document.createElement('optgroup');
        og.label = groupName;
        if (eps.length > 1) {
          const allInGroup = el('option', '', 'All in ' + groupName);
          allInGroup.value = 'group:' + groupName;
          validVals.add(allInGroup.value);
          og.append(allInGroup);
        }
        eps.forEach((e) => {
          const opt = el('option', '', e.title || e.name);
          opt.value = e.id;
          validVals.add(e.id);
          og.append(opt);
        });
        sel.append(og);
      });
    } else {
      episodes.forEach((e) => {
        const opt = el('option', '', e.title || e.name);
        opt.value = e.id;
        validVals.add(e.id);
        sel.append(opt);
      });
    }

    // Include orphaned episodes from imported/backed-up notes
    store.getNotes().forEach((n) => {
      if (n.episodeId && !validVals.has(n.episodeId)) {
        const opt = el('option', '', n.episodeTitle || n.episodeName || n.episodeId);
        opt.value = n.episodeId;
        validVals.add(n.episodeId);
        sel.append(opt);
      }
    });

    sel.value = validVals.has(currentVal) ? currentVal : '';
  }

  function renderActiveFilterChips() {
    const box = $('activeFilterChips');
    box.replaceChildren();
    const chips = [];
    if (notesFilter.tag) {
      chips.push({
        label: 'Tag: #' + notesFilter.tag,
        clear: () => {
          notesFilter.tag = '';
        }
      });
    }
    if (notesFilter.episodeId) {
      let label;
      if (notesFilter.episodeId.startsWith('group:')) {
        label = 'Folder: ' + notesFilter.episodeId.slice(6);
      } else {
        const ep = episodes.find((e) => e.id === notesFilter.episodeId);
        label = 'Episode: ' + (ep ? ep.title || ep.name : notesFilter.episodeId);
      }
      chips.push({
        label,
        clear: () => {
          notesFilter.episodeId = '';
          $('notesEpisodeFilter').value = '';
        }
      });
    }
    if (notesFilter.query.trim()) {
      chips.push({
        label: 'Search: “' + notesFilter.query.trim() + '”',
        clear: () => {
          notesFilter.query = '';
          $('notesSearch').value = '';
        }
      });
    }
    box.hidden = chips.length === 0;
    chips.forEach((c) => {
      const chip = el('span', 'filter-chip', c.label);
      const x = el('button');
      x.append(Icons.el('close', 12));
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

  function jumpToNoteSource(note, autoPlay) {
    const epIdx = episodes.findIndex((e) => e.id === note.episodeId);
    if (epIdx === -1) {
      showToast('Original episode not found in current library');
      return;
    }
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
      if (autoPlay) {
        playFromTimestamp(epIdx, episodes[epIdx].rows[segIdx].start);
      }
    } else {
      showToast('Opened episode (exact paragraph not matched)');
      if (autoPlay) playFromTimestamp(epIdx, note.start);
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
        $('notesEyebrow').textContent = 'COLLECTION';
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
      $('notesEyebrow').textContent = 'HIGHLIGHTS';
      $('notesHeading').textContent = 'Highlights & saved';
      $('notesSubheading').textContent =
        list.length + (list.length === 1 ? ' saved passage' : ' saved passages');
      $('crumb').textContent = 'Highlights';
      $('collectionActions').hidden = true;
    } else {
      $('notesEyebrow').textContent = 'NOTES';
      $('notesHeading').textContent = 'All notes';
      $('notesSubheading').textContent =
        'Thoughts, highlights, and writing material across episodes · ' +
        list.length +
        (list.length === 1 ? ' item' : ' items');
      $('crumb').textContent = 'All notes';
      $('collectionActions').hidden = true;
    }

    renderActiveFilterChips();

    $('bulkBar').hidden = !selectMode;
    $('toggleSelectModeBtn').textContent = selectMode ? 'Done' : 'Select';
    $('bulkCount').textContent = selectedNoteIds.size + ' selected';

    const container = $('notesList');
    container.replaceChildren();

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
        const goBtn = el('button', 'primary-btn', 'Back to Library');
        goBtn.onclick = () => setWorkspace('library');
        empty.append(goBtn);
      }
      container.append(empty);
      return;
    }

    list.forEach((note) => {
      const item = el('article', 'note-item');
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
          $('bulkCount').textContent = selectedNoteIds.size + ' selected';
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
        if (note.content) {
          main.append(el('p', 'note-body', note.content));
          if (note.selectedText) {
            main.append(el('blockquote', 'note-quote-inline', note.selectedText));
          }
        } else {
          main.append(el('blockquote', 'note-body-empty', note.selectedText || '(Empty excerpt)'));
        }

        const isExpanded = expandedNoteIds.has(note.id);
        if (isExpanded && (note.enParagraph || note.zhParagraph)) {
          const ctx = el('div', 'note-context-expand');
          if (note.enParagraph) {
            const enWrap = el('div');
            enWrap.append(el('div', 'note-context-label', 'ENGLISH'), el('p', 'en', note.enParagraph));
            ctx.append(enWrap);
          }
          if (note.zhParagraph) {
            const zhWrap = el('div');
            zhWrap.append(el('div', 'note-context-label', 'CHINESE'), el('p', 'zh', note.zhParagraph));
            ctx.append(zhWrap);
          }
          main.append(ctx);
        }

        const metaRow = el('div', 'note-meta-row');
        const epTitle = note.episodeTitle || note.episodeName || note.episodeId;
        metaRow.append(el('span', 'note-ep-label', epTitle));
        if (note.speaker) {
          metaRow.append(el('span', 'note-meta-dot', '·'), el('span', '', note.speaker));
        }

        const timeBtn = el('button', 'timestamp');
        timeBtn.append(Icons.el('play', 11), document.createTextNode(fmt(note.start)));
        timeBtn.type = 'button';
        timeBtn.title = 'Jump to timestamp and play audio';
        timeBtn.onclick = () => jumpToNoteSource(note, true);
        metaRow.append(timeBtn);

        const jumpBtn = el('button', 'note-jump-btn');
        jumpBtn.append(document.createTextNode('Source'), Icons.el('arrowUpRight', 13));
        jumpBtn.type = 'button';
        jumpBtn.onclick = () => jumpToNoteSource(note, false);
        metaRow.append(jumpBtn);
        main.append(metaRow);

        if (note.collectionIds.length || note.tags.length) {
          const badgeRow = el('div', 'note-badges-row');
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
            badgeRow.append(b);
          });
          note.tags.forEach((t) => {
            const tb = el('button', 'note-tag-badge', '#' + t);
            tb.type = 'button';
            tb.onclick = () => {
              notesFilter.tag = notesFilter.tag === t ? '' : t;
              renderNotesSidebar();
              renderNotesView();
            };
            badgeRow.append(tb);
          });
          main.append(badgeRow);
        }

        const actRow = el('div', 'note-actions-row');
        const leftActs = el('div', 'note-actions-left');

        if (note.enParagraph || note.zhParagraph) {
          const expBtn = el('button', 'note-action-link');
          expBtn.append(
            Icons.el(isExpanded ? 'collapse' : 'expand', 13),
            document.createTextNode(isExpanded ? 'Hide context' : 'Context')
          );
          expBtn.type = 'button';
          expBtn.onclick = () => {
            if (expandedNoteIds.has(note.id)) expandedNoteIds.delete(note.id);
            else expandedNoteIds.add(note.id);
            renderNotesView();
          };
          leftActs.append(expBtn);
        }

        const editBtn = el('button', 'note-action-link');
        editBtn.append(
          Icons.el('edit', 13),
          document.createTextNode(note.content ? 'Edit' : 'Add note')
        );
        editBtn.type = 'button';
        editBtn.onclick = () => {
          editingNoteInListId = note.id;
          renderNotesView();
        };
        leftActs.append(editBtn);

        const starBtn = el('button', 'note-action-link' + (note.isStarred ? ' starred' : ''));
        starBtn.append(
          Icons.el(note.isStarred ? 'bookmarkFilled' : 'bookmark', 13),
          document.createTextNode(note.isStarred ? 'Saved' : 'Save')
        );
        starBtn.type = 'button';
        starBtn.onclick = () => {
          store.toggleNoteStar(note.id);
        };
        leftActs.append(starBtn);

        const delBtn = el('button', 'note-action-link danger');
        delBtn.append(Icons.el('trash', 13), document.createTextNode('Delete'));
        delBtn.type = 'button';
        delBtn.onclick = () => {
          if (confirm('Delete this note?')) {
            store.deleteNote(note.id);
            selectedNoteIds.delete(note.id);
            showToast('Deleted');
          }
        };
        leftActs.append(delBtn);

        const rightActs = el('div', 'note-actions-right');
        rightActs.append(el('span', 'note-time-stamp', formatDateTime(note.updatedAt)));

        actRow.append(leftActs, rightActs);
        main.append(actRow);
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
    renderNotesView();
  };
  $('notesEpisodeFilter').onchange = () => {
    notesFilter.episodeId = $('notesEpisodeFilter').value;
    renderNotesView();
  };
  $('notesSort').onchange = () => {
    notesFilter.sort = $('notesSort').value;
    renderNotesView();
  };
  $('toggleSelectModeBtn').onclick = () => {
    selectMode = !selectMode;
    if (!selectMode) selectedNoteIds.clear();
    renderNotesView();
  };
  $('bulkSelectAllBtn').onclick = () => {
    getFilteredNotes().forEach((n) => selectedNoteIds.add(n.id));
    renderNotesView();
  };
  $('bulkCancelBtn').onclick = () => {
    selectMode = false;
    selectedNoteIds.clear();
    renderNotesView();
  };

  // ---------------- Modals Helpers ----------------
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
      if (ev.target === backdrop) backdrop.hidden = true;
    });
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
  $('deleteCollectionBtn').onclick = () => {
    const col = store.getCollection(notesFilter.collectionId);
    if (!col) return;
    if (confirm('Delete collection "' + col.name + '"? (Notes inside will be kept.)')) {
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

  $('bulkExportBtn').onclick = () => {
    const selected = store.getNotes().filter((n) => selectedNoteIds.has(n.id));
    openExportModal(
      selected,
      'Selected Notes (' + selected.length + ')',
      '',
      'deepread-selected-' + new Date().toISOString().slice(0, 10) + '.md'
    );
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

  // ---------------- Backup & Restore Modal ----------------
  function refreshBackupSummary() {
    const state = store.getState();
    $('backupSummary').textContent =
      'Local storage: ' +
      state.notes.length +
      (state.notes.length === 1 ? ' note · ' : ' notes · ') +
      state.collections.length +
      (state.collections.length === 1 ? ' collection' : ' collections');
  }

  $('openBackupBtn').onclick = () => {
    refreshBackupSummary();
    $('restoreStatus').textContent = '';
    openModal('backupModal');
  };

  $('downloadBackupBtn').onclick = () => {
    const name = 'podcast-deepread-notes-' + new Date().toISOString().slice(0, 10) + '.json';
    downloadFile(name, store.exportBackupJson(), 'application/json;charset=utf-8');
    showToast('Backup exported');
  };

  $('chooseRestoreFileBtn').onclick = () => $('restoreFileInput').click();
  $('restoreFileInput').onchange = async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const modeInput = document.querySelector('input[name="restoreMode"]:checked');
      const restoreMode = modeInput ? modeInput.value : 'merge';
      const parsed = store.parseBackup(text);

      if (restoreMode === 'replace') {
        const ok = confirm(
          'Replace all local notes with ' +
            parsed.notes.length +
            ' notes and ' +
            parsed.collections.length +
            ' collections from this backup?'
        );
        if (!ok) {
          ev.target.value = '';
          return;
        }
      }

      const res = store.importBackup(text, restoreMode);
      refreshBackupSummary();
      $('restoreStatus').textContent =
        res.mode === 'replace'
          ? 'Restored ' + res.notesAdded + ' notes and ' + res.collectionsAdded + ' collections.'
          : 'Merged: +' +
            res.notesAdded +
            ' new, ' +
            res.notesUpdated +
            ' updated, +' +
            res.collectionsAdded +
            ' collections.';
      showToast('Restore complete');
    } catch (err) {
      $('restoreStatus').textContent = 'Import failed: ' + (err.message || 'Invalid JSON file');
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

  // ---------------- Global Keyboard Shortcuts (⌘K & Esc) ----------------
  document.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      triggerQuickSearch();
      return;
    }
    if (ev.key !== 'Escape') return;
    ['backupModal', 'exportModal', 'collectionModal'].forEach((id) => {
      if (!$(id).hidden) closeModal(id);
    });
  });

  // ---------------- Initial Boot ----------------
  $('notesCountBadge').textContent = String(store.getNotes().length);
  renderEpisodesNav();
  const savedEp = Math.max(
    0,
    Math.min(episodes.length - 1, Number(localStorage.getItem('karp-episode') || 0))
  );
  selectEpisode(savedEp, true);
})();
