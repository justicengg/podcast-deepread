/* Local-first notes, highlights, collections, drafts, progress, SQLite sync & backup store for Podcast DeepRead. */
(function () {
  const STORAGE_KEY = 'deepread-notes-v1';
  const SCHEMA_VERSION = 1;
  const textEncoder = new TextEncoder();

  function nowIso() {
    return new Date().toISOString();
  }

  function uid(prefix) {
    const rand = Math.random().toString(36).slice(2, 8);
    return prefix + '_' + Date.now().toString(36) + '_' + rand;
  }

  function normalizeText(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .slice(0, 80);
  }

  function fnv1a32Hex(text) {
    const bytes = textEncoder.encode(text);
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function makeParagraphId(start, english) {
    return 'seg-' + Math.round(Number(start) || 0) + '-' + fnv1a32Hex(normalizeText(english));
  }

  function ensureEpisodeIds(episodes) {
    if (!Array.isArray(episodes)) return [];
    return episodes.map((ep, epIndex) => {
      const episodeId = ep.id || 'episode-' + epIndex;
      const seen = Object.create(null);
      const rows = (ep.rows || []).map((row) => {
        if (row.id) return row;
        const baseId = makeParagraphId(row.start, row.en);
        const count = seen[baseId] || 0;
        seen[baseId] = count + 1;
        return Object.assign({}, row, {
          id: count === 0 ? baseId : baseId + '-' + (count + 1)
        });
      });
      return Object.assign({}, ep, { id: episodeId, rows });
    });
  }

  function emptyState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: nowIso(),
      notes: [],
      collections: [],
      drafts: {},
      progress: {}
    };
  }

  function parseTags(raw) {
    if (Array.isArray(raw)) {
      return Array.from(
        new Set(raw.map((t) => String(t || '').trim().replace(/^#/, '')).filter(Boolean))
      );
    }
    return Array.from(
      new Set(
        String(raw || '')
          .split(/[,，、\s]+/)
          .map((t) => t.trim().replace(/^#/, ''))
          .filter(Boolean)
      )
    );
  }

  function formatTimestamp(seconds) {
    const t = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function normalizeNote(raw) {
    const now = nowIso();
    const content = String(raw.content || '').trim();
    const isStarred = Boolean(raw.isStarred);
    let type = raw.type;
    if (content) {
      type = 'note';
    } else if (type !== 'bookmark' && type !== 'highlight') {
      type = isStarred ? 'bookmark' : 'highlight';
    }
    return {
      id: raw.id || uid('n'),
      type,
      episodeId: String(raw.episodeId || ''),
      episodeName: String(raw.episodeName || ''),
      episodeTitle: String(raw.episodeTitle || ''),
      episodeChannel: String(raw.episodeChannel || ''),
      sourceUrl: String(raw.sourceUrl || ''),
      paragraphId: String(raw.paragraphId || ''),
      start: Number(raw.start) || 0,
      end: Number(raw.end) || 0,
      speaker: String(raw.speaker || ''),
      selectedText: String(raw.selectedText || ''),
      selectedLang: raw.selectedLang === 'en' ? 'en' : raw.selectedLang === 'zh' ? 'zh' : '',
      enParagraph: String(raw.enParagraph || ''),
      zhParagraph: String(raw.zhParagraph || ''),
      content,
      tags: parseTags(raw.tags),
      collectionIds: Array.isArray(raw.collectionIds)
        ? Array.from(new Set(raw.collectionIds.map(String).filter(Boolean)))
        : [],
      isStarred,
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || now
    };
  }

  function normalizeCollection(raw) {
    const now = nowIso();
    return {
      id: raw.id || uid('c'),
      name: String(raw.name || '').trim(),
      description: String(raw.description || '').trim(),
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || now
    };
  }

  function seedForDemo(episodes) {
    const isDemo = episodes.length > 0 && episodes.every((ep) => String(ep.id).startsWith('demo-'));
    if (!isDemo) return emptyState();

    const now = Date.now();
    const ts = (minutesAgo) => new Date(now - minutesAgo * 60000).toISOString();

    const cTech = {
      id: 'c_demo_sovereignty',
      name: '技术主权',
      description: '关于本地优先、数据所有权与独立思考工具的摘录与判断。',
      createdAt: ts(180),
      updatedAt: ts(180)
    };
    const cOrg = {
      id: 'c_demo_ai_org',
      name: 'AI 与组织设计',
      description: '小团队、决策上下文以及执行力充裕后的稀缺战略能力。',
      createdAt: ts(150),
      updatedAt: ts(150)
    };
    const cFounder = {
      id: 'c_demo_founder',
      name: '创始人哲学',
      description: '关于反馈闭环、长期信念与判断力演化的笔记。',
      createdAt: ts(120),
      updatedAt: ts(120)
    };

    const notes = [];
    const ep1 = episodes.find((e) => e.id === 'demo-question-reading');
    const ep2 = episodes.find((e) => e.id === 'demo-ai-organizations');
    const ep3 = episodes.find((e) => e.id === 'demo-founder-tempo');

    if (ep1 && ep1.rows[2]) {
      const r = ep1.rows[2];
      notes.push(
        normalizeNote({
          id: 'n_demo_friction',
          type: 'note',
          episodeId: ep1.id,
          episodeName: ep1.name,
          episodeTitle: ep1.title,
          episodeChannel: ep1.channel,
          sourceUrl: ep1.url,
          paragraphId: r.id,
          start: r.start,
          end: r.end,
          speaker: r.speaker,
          selectedText: '最好的笔记很少是对作者观点的复述，而是眼前这段文字与你原本所持信念之间产生的摩擦。',
          selectedLang: 'zh',
          enParagraph: r.en,
          zhParagraph: r.zh,
          content:
            '写作时最容易陷入“资料搬运”的陷阱。真正值得进主题集合的，是那些能推翻或修正我旧假设的瞬间。',
          tags: ['阅读方法', '写作'],
          collectionIds: [cFounder.id],
          isStarred: true,
          createdAt: ts(95),
          updatedAt: ts(40)
        })
      );
    }

    if (ep1 && ep1.rows[3]) {
      const r = ep1.rows[3];
      notes.push(
        normalizeNote({
          id: 'n_demo_local',
          type: 'note',
          episodeId: ep1.id,
          episodeName: ep1.name,
          episodeTitle: ep1.title,
          episodeChannel: ep1.channel,
          sourceUrl: ep1.url,
          paragraphId: r.id,
          start: r.start,
          end: r.end,
          speaker: r.speaker,
          selectedText: 'Durable thinking tools return ownership of the archive to the reader.',
          selectedLang: 'en',
          enParagraph: r.en,
          zhParagraph: r.zh,
          content:
            '播客精读工具本身也该遵守这个原则：原文、时间戳和个人笔记都必须是可导出、可备份的开放格式。',
          tags: ['本地优先', '工具'],
          collectionIds: [cTech.id],
          isStarred: false,
          createdAt: ts(80),
          updatedAt: ts(25)
        })
      );
    }

    if (ep2 && ep2.rows[1]) {
      const r = ep2.rows[1];
      notes.push(
        normalizeNote({
          id: 'n_demo_translation',
          type: 'note',
          episodeId: ep2.id,
          episodeName: ep2.name,
          episodeTitle: ep2.title,
          episodeChannel: ep2.channel,
          sourceUrl: ep2.url,
          paragraphId: r.id,
          start: r.start,
          end: r.end,
          speaker: r.speaker,
          selectedText: 'ambiguity becomes more expensive than labor.',
          selectedLang: 'en',
          enParagraph: r.en,
          zhParagraph: r.zh,
          content:
            '这句话可以作为下一篇关于“AI 时代组织设计”文章的开篇论点：瓶颈从执行能力转移到了定义问题与保持上下文清晰。',
          tags: ['组织设计', 'AI'],
          collectionIds: [cOrg.id, cFounder.id],
          isStarred: true,
          createdAt: ts(65),
          updatedAt: ts(10)
        })
      );
    }

    if (ep3 && ep3.rows[1]) {
      const r = ep3.rows[1];
      notes.push(
        normalizeNote({
          id: 'n_demo_sovereignty',
          type: 'highlight',
          episodeId: ep3.id,
          episodeName: ep3.name,
          episodeTitle: ep3.title,
          episodeChannel: ep3.channel,
          sourceUrl: ep3.url,
          paragraphId: r.id,
          start: r.start,
          end: r.end,
          speaker: r.speaker,
          selectedText: '技术主权始于在关键路径上拒绝不必要的依赖。',
          selectedLang: 'zh',
          enParagraph: r.en,
          zhParagraph: r.zh,
          content: '',
          tags: ['技术主权'],
          collectionIds: [cTech.id],
          isStarred: false,
          createdAt: ts(50),
          updatedAt: ts(50)
        })
      );
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: nowIso(),
      notes,
      collections: [cTech, cOrg, cFounder],
      drafts: {},
      progress: {}
    };
  }

  function normalizeStateObject(parsed) {
    return {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: parsed.updatedAt || nowIso(),
      notes: Array.isArray(parsed.notes) ? parsed.notes.map(normalizeNote) : [],
      collections: Array.isArray(parsed.collections)
        ? parsed.collections.map(normalizeCollection).filter((c) => c.name)
        : [],
      drafts: parsed.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {},
      progress: parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {}
    };
  }

  function readLocalRaw() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      return normalizeStateObject(JSON.parse(raw));
    } catch (err) {
      console.error('Failed to read localStorage notes:', err);
      return null;
    }
  }

  function saveLocalMirror(state) {
    state.updatedAt = nowIso();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (err) {
      console.error('Failed to save localStorage mirror:', err);
      return false;
    }
  }

  function createStore(episodes) {
    const existingLocal = readLocalRaw();
    let hadExistingLocal = Boolean(existingLocal);
    let state = existingLocal || seedForDemo(episodes || []);
    if (!existingLocal) {
      saveLocalMirror(state);
    }

    let backendMode = 'localStorage'; // 'localStorage' | 'sqlite'
    let syncStatus = 'ok'; // 'ok' | 'saving' | 'error'
    let syncError = '';
    let dbInfo = null;
    let pendingRequests = 0;

    const listeners = new Set();
    const statusListeners = new Set();

    function notify() {
      listeners.forEach((fn) => {
        try {
          fn(state);
        } catch (err) {
          console.error(err);
        }
      });
    }

    function notifyStatus() {
      const info = getStorageInfo();
      statusListeners.forEach((fn) => {
        try {
          fn(info);
        } catch (err) {
          console.error(err);
        }
      });
    }

    function getStorageInfo() {
      return {
        backendMode,
        syncStatus,
        syncError,
        dbPath: dbInfo ? dbInfo.dbPath : '',
        backupsDir: dbInfo ? dbInfo.backupsDir : '',
        lastBackupAt: dbInfo ? dbInfo.lastBackupAt : ''
      };
    }

    function commitLocal() {
      saveLocalMirror(state);
      notify();
    }

    async function apiRequest(url, options) {
      const res = await fetch(url, Object.assign({ cache: 'no-store' }, options));
      const text = await res.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = {};
      }
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || 'HTTP ' + res.status);
      }
      return data;
    }

    function fireSync(url, method, body) {
      if (backendMode !== 'sqlite') return Promise.resolve(true);
      pendingRequests++;
      syncStatus = 'saving';
      syncError = '';
      notifyStatus();
      const opts = { method };
      if (body !== undefined) {
        opts.headers = { 'Content-Type': 'application/json' };
        opts.body = JSON.stringify(body);
      }
      return apiRequest(url, opts)
        .then(() => {
          pendingRequests = Math.max(0, pendingRequests - 1);
          if (pendingRequests === 0 && !syncError) {
            syncStatus = 'ok';
            notifyStatus();
          }
          return true;
        })
        .catch((err) => {
          pendingRequests = Math.max(0, pendingRequests - 1);
          syncStatus = 'error';
          syncError = err.message || 'Local server unreachable';
          console.error('SQLite sync failed:', err);
          notifyStatus();
          return false;
        });
    }

    async function initRemote() {
      if (location.protocol !== 'http:' && location.protocol !== 'https:') {
        notifyStatus();
        return { backendMode, migrated: null };
      }
      try {
        const health = await apiRequest('/api/health', { method: 'GET' });
        if (!health || health.storage !== 'sqlite') {
          notifyStatus();
          return { backendMode, migrated: null };
        }
        backendMode = 'sqlite';
        dbInfo = health;
        const remote = normalizeStateObject(await apiRequest('/api/state', { method: 'GET' }));

        // Determine whether localStorage contains data that should be losslessly migrated to SQLite
        const hasLocalData =
          state.notes.length > 0 ||
          state.collections.length > 0 ||
          Object.keys(state.drafts || {}).length > 0;
        const remoteEmpty = remote.notes.length === 0 && remote.collections.length === 0;

        let migrated = null;
        if (hasLocalData && (hadExistingLocal || remoteEmpty)) {
          const res = await apiRequest('/api/migrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              notes: state.notes,
              collections: state.collections,
              drafts: state.drafts
            })
          });
          state = normalizeStateObject(res.state);
          const r = res.result || {};
          if (r.notesAdded || r.notesUpdated || r.collectionsAdded) {
            migrated = r;
          }
        } else {
          state = remote;
        }

        saveLocalMirror(state);
        syncStatus = 'ok';
        syncError = '';
        notify();
        notifyStatus();
        return { backendMode, migrated };
      } catch {
        backendMode = 'localStorage';
        notifyStatus();
        return { backendMode, migrated: null };
      }
    }

    async function retrySync() {
      if (location.protocol !== 'http:' && location.protocol !== 'https:') {
        return false;
      }
      try {
        syncStatus = 'saving';
        syncError = '';
        notifyStatus();
        const health = await apiRequest('/api/health', { method: 'GET' });
        if (!health || health.storage !== 'sqlite') {
          throw new Error('Local server not available');
        }
        backendMode = 'sqlite';
        dbInfo = health;
        const res = await apiRequest('/api/migrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            notes: state.notes,
            collections: state.collections,
            drafts: state.drafts
          })
        });
        state = normalizeStateObject(res.state);
        saveLocalMirror(state);
        syncStatus = 'ok';
        syncError = '';
        notify();
        notifyStatus();
        return true;
      } catch (err) {
        syncStatus = 'error';
        syncError = err.message || 'Retry failed';
        notifyStatus();
        return false;
      }
    }

    function getState() {
      return state;
    }

    function subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }

    function subscribeStatus(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    }

    function getNotes() {
      return state.notes.slice();
    }

    function getNote(id) {
      return state.notes.find((n) => n.id === id) || null;
    }

    function getNotesForParagraph(episodeId, paragraphId) {
      return state.notes.filter(
        (n) => n.episodeId === episodeId && n.paragraphId === paragraphId
      );
    }

    function createNote(payload) {
      const note = normalizeNote(payload);
      state.notes.unshift(note);
      commitLocal();
      fireSync('/api/notes', 'POST', note);
      return note;
    }

    function updateNote(id, patch) {
      const idx = state.notes.findIndex((n) => n.id === id);
      if (idx === -1) return null;
      const prev = state.notes[idx];
      const merged = normalizeNote(
        Object.assign({}, prev, patch, {
          id: prev.id,
          createdAt: prev.createdAt,
          updatedAt: nowIso()
        })
      );
      state.notes[idx] = merged;
      commitLocal();
      fireSync('/api/notes/' + encodeURIComponent(merged.id), 'PUT', merged);
      return merged;
    }

    function deleteNote(id) {
      const before = state.notes.length;
      state.notes = state.notes.filter((n) => n.id !== id);
      if (state.notes.length !== before) {
        commitLocal();
        fireSync('/api/notes/' + encodeURIComponent(id), 'DELETE');
        return true;
      }
      return false;
    }

    function toggleNoteStar(id) {
      const note = getNote(id);
      if (!note) return null;
      return updateNote(id, { isStarred: !note.isStarred });
    }

    function toggleNoteCollection(noteId, collectionId) {
      const note = getNote(noteId);
      if (!note) return null;
      const has = note.collectionIds.includes(collectionId);
      const collectionIds = has
        ? note.collectionIds.filter((c) => c !== collectionId)
        : note.collectionIds.concat(collectionId);
      return updateNote(noteId, { collectionIds });
    }

    function getCollections() {
      return state.collections.slice();
    }

    function getCollection(id) {
      return state.collections.find((c) => c.id === id) || null;
    }

    function createCollection(name, description) {
      const trimmed = String(name || '').trim();
      if (!trimmed) return null;
      const col = normalizeCollection({ name: trimmed, description: description || '' });
      state.collections.push(col);
      commitLocal();
      fireSync('/api/collections', 'POST', col);
      return col;
    }

    function updateCollection(id, name, description) {
      const col = getCollection(id);
      if (!col) return null;
      const trimmed = String(name || '').trim();
      if (!trimmed) return null;
      col.name = trimmed;
      col.description = String(description || '').trim();
      col.updatedAt = nowIso();
      commitLocal();
      fireSync('/api/collections/' + encodeURIComponent(col.id), 'PUT', col);
      return col;
    }

    function deleteCollection(id) {
      const before = state.collections.length;
      state.collections = state.collections.filter((c) => c.id !== id);
      if (state.collections.length !== before) {
        state.notes.forEach((n) => {
          n.collectionIds = n.collectionIds.filter((cid) => cid !== id);
        });
        commitLocal();
        fireSync('/api/collections/' + encodeURIComponent(id), 'DELETE');
        return true;
      }
      return false;
    }

    function getAllTags() {
      const counts = new Map();
      state.notes.forEach((n) => {
        n.tags.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1));
      });
      return Array.from(counts.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'en'));
    }

    function draftKey(episodeId, paragraphId) {
      return episodeId + '::' + paragraphId;
    }

    function getDraft(episodeId, paragraphId) {
      return state.drafts[draftKey(episodeId, paragraphId)] || null;
    }

    function setDraft(episodeId, paragraphId, draft) {
      const key = draftKey(episodeId, paragraphId);
      if (!draft || (!String(draft.content || '').trim() && !String(draft.tagsText || '').trim())) {
        if (state.drafts[key]) {
          delete state.drafts[key];
          saveLocalMirror(state);
          fireSync('/api/drafts?key=' + encodeURIComponent(key), 'DELETE');
        }
        return;
      }
      const payload = {
        selectedText: String(draft.selectedText || ''),
        selectedLang: draft.selectedLang || '',
        content: String(draft.content || ''),
        tagsText: String(draft.tagsText || ''),
        collectionIds: Array.isArray(draft.collectionIds) ? draft.collectionIds.slice() : [],
        updatedAt: nowIso()
      };
      state.drafts[key] = payload;
      saveLocalMirror(state);
      fireSync('/api/drafts', 'PUT', { key, draft: payload });
    }

    function clearDraft(episodeId, paragraphId) {
      const key = draftKey(episodeId, paragraphId);
      if (state.drafts[key]) {
        delete state.drafts[key];
        saveLocalMirror(state);
        fireSync('/api/drafts?key=' + encodeURIComponent(key), 'DELETE');
      }
    }

    function getProgress(episodeId) {
      return (state.progress && state.progress[episodeId]) || { scrollY: 0, percent: 0 };
    }

    function setProgress(episodeId, scrollY, percent) {
      if (!episodeId) return;
      if (!state.progress) state.progress = {};
      state.progress[episodeId] = {
        scrollY: Math.max(0, Number(scrollY) || 0),
        percent: Math.max(0, Math.min(100, Math.round(Number(percent) || 0))),
        updatedAt: nowIso()
      };
      saveLocalMirror(state);
      fireSync('/api/progress', 'PUT', {
        episodeId,
        scrollY: state.progress[episodeId].scrollY,
        percent: state.progress[episodeId].percent
      });
    }

    function findParagraphIndex(episode, note) {
      if (!episode || !Array.isArray(episode.rows)) return -1;
      if (note.paragraphId) {
        const exact = episode.rows.findIndex((r) => r.id === note.paragraphId);
        if (exact >= 0) return exact;
      }
      let bestIdx = -1;
      let bestDiff = 2.5;
      episode.rows.forEach((r, idx) => {
        const diff = Math.abs((Number(r.start) || 0) - (Number(note.start) || 0));
        if (diff <= bestDiff) {
          bestDiff = diff;
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0) return bestIdx;
      if (note.selectedText) {
        const needle = note.selectedText.trim().slice(0, 40).toLowerCase();
        if (needle.length >= 6) {
          return episode.rows.findIndex(
            (r) =>
              (r.en || '').toLowerCase().includes(needle) ||
              (r.zh || '').toLowerCase().includes(needle)
          );
        }
      }
      return -1;
    }

    function buildMarkdown(notesList, options) {
      const opts = Object.assign(
        {
          title: 'Podcast DeepRead Notes',
          description: '',
          includeContext: true,
          includeMetadata: true
        },
        options || {}
      );
      const collectionMap = new Map(state.collections.map((c) => [c.id, c.name]));
      const lines = ['# ' + opts.title, ''];
      if (opts.description) {
        lines.push(opts.description, '');
      }
      lines.push(
        '> Exported ' +
          new Date().toLocaleString('en-US') +
          ' · ' +
          notesList.length +
          (notesList.length === 1 ? ' item' : ' items'),
        ''
      );

      notesList.forEach((note, idx) => {
        lines.push('---', '');
        const headingLabel =
          note.type === 'note'
            ? 'Note ' + (idx + 1)
            : note.isStarred
            ? 'Saved ' + (idx + 1)
            : 'Highlight ' + (idx + 1);
        lines.push('## ' + headingLabel, '');

        if (note.content) {
          lines.push(note.content, '');
        }

        if (note.selectedText) {
          lines.push(
            note.selectedText
              .split('\n')
              .map((l) => '> ' + l)
              .join('\n'),
            ''
          );
        }

        if (opts.includeContext && (note.enParagraph || note.zhParagraph)) {
          lines.push('<details>', '<summary>Full bilingual context</summary>', '');
          if (note.enParagraph) {
            lines.push(note.enParagraph, '');
          }
          if (note.zhParagraph) {
            lines.push(note.zhParagraph, '');
          }
          lines.push('</details>', '');
        }

        if (opts.includeMetadata) {
          const metaParts = [];
          const epTitle = note.episodeTitle || note.episodeName || note.episodeId;
          if (epTitle) metaParts.push('**Episode**: ' + epTitle);
          if (note.speaker) metaParts.push('**Speaker**: ' + note.speaker);
          metaParts.push('**Timestamp**: `' + formatTimestamp(note.start) + '`');
          if (note.sourceUrl) metaParts.push('[Source](' + note.sourceUrl + ')');
          lines.push('- ' + metaParts.join(' · '));

          const colNames = note.collectionIds
            .map((cid) => collectionMap.get(cid))
            .filter(Boolean);
          if (colNames.length) {
            lines.push('- **Collections**: ' + colNames.join(', '));
          }
          if (note.tags.length) {
            lines.push('- **Tags**: ' + note.tags.map((t) => '#' + t).join(' '));
          }
          lines.push(
            '- **Dates**: Created ' +
              new Date(note.createdAt).toLocaleString('en-US') +
              ' · Updated ' +
              new Date(note.updatedAt).toLocaleString('en-US'),
            ''
          );
        }
      });

      return lines.join('\n');
    }

    function exportBackupJson() {
      return JSON.stringify(
        {
          app: 'Podcast DeepRead',
          schemaVersion: SCHEMA_VERSION,
          exportedAt: nowIso(),
          notes: state.notes,
          collections: state.collections
        },
        null,
        2
      );
    }

    async function triggerServerBackup() {
      if (backendMode !== 'sqlite') return null;
      const res = await apiRequest('/api/backup', { method: 'POST' });
      if (res.health) dbInfo = res.health;
      notifyStatus();
      return res;
    }

    function parseBackup(rawText) {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid backup format');
      }
      if (!Array.isArray(parsed.notes) && !Array.isArray(parsed.collections)) {
        throw new Error('Missing notes or collections field');
      }
      return {
        notes: Array.isArray(parsed.notes) ? parsed.notes.map(normalizeNote) : [],
        collections: Array.isArray(parsed.collections)
          ? parsed.collections.map(normalizeCollection).filter((c) => c.name)
          : []
      };
    }

    async function importBackup(rawText, mode) {
      const incoming = parseBackup(rawText);
      if (backendMode === 'sqlite') {
        const res = await apiRequest('/api/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: mode === 'replace' ? 'replace' : 'merge',
            notes: incoming.notes,
            collections: incoming.collections
          })
        });
        state = normalizeStateObject(res.state);
        saveLocalMirror(state);
        notify();
        return res.result;
      }

      if (mode === 'replace') {
        state.notes = incoming.notes;
        state.collections = incoming.collections;
        commitLocal();
        return {
          mode: 'replace',
          notesAdded: incoming.notes.length,
          notesUpdated: 0,
          collectionsAdded: incoming.collections.length
        };
      }

      let collectionsAdded = 0;
      const colById = new Map(state.collections.map((c) => [c.id, c]));
      incoming.collections.forEach((col) => {
        if (!colById.has(col.id)) {
          state.collections.push(col);
          colById.set(col.id, col);
          collectionsAdded++;
        }
      });

      let notesAdded = 0;
      let notesUpdated = 0;
      const noteIdxById = new Map(state.notes.map((n, i) => [n.id, i]));
      incoming.notes.forEach((note) => {
        if (!noteIdxById.has(note.id)) {
          state.notes.unshift(note);
          noteIdxById.set(note.id, 0);
          notesAdded++;
        } else {
          const existingIdx = state.notes.findIndex((n) => n.id === note.id);
          if (existingIdx >= 0) {
            const existing = state.notes[existingIdx];
            if (new Date(note.updatedAt) > new Date(existing.updatedAt)) {
              state.notes[existingIdx] = note;
              notesUpdated++;
            }
          }
        }
      });

      commitLocal();
      return { mode: 'merge', notesAdded, notesUpdated, collectionsAdded };
    }

    return {
      initRemote,
      retrySync,
      getStorageInfo,
      subscribeStatus,
      getState,
      subscribe,
      getNotes,
      getNote,
      getNotesForParagraph,
      createNote,
      updateNote,
      deleteNote,
      toggleNoteStar,
      toggleNoteCollection,
      getCollections,
      getCollection,
      createCollection,
      updateCollection,
      deleteCollection,
      getAllTags,
      getDraft,
      setDraft,
      clearDraft,
      getProgress,
      setProgress,
      findParagraphIndex,
      buildMarkdown,
      exportBackupJson,
      triggerServerBackup,
      parseBackup,
      importBackup
    };
  }

  window.DeepReadStore = {
    STORAGE_KEY,
    createStore,
    ensureEpisodeIds,
    makeParagraphId,
    parseTags,
    formatTimestamp
  };
})();
