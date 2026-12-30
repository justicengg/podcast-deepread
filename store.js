/* Local-first V3 store: persistent Outbox sync queue, tombstones, versioned conflict resolution,
 * multi-tab sync, full Backup v2 (notes, collections, drafts, progress, tombstones), and SQLite sync. */
(function () {
  const STORAGE_KEY = 'deepread-notes-v1';
  const OUTBOX_KEY = 'deepread-outbox-v2';
  const SCHEMA_VERSION = 2;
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

  function emptyTombstones() {
    return { notes: [], collections: [], drafts: [] };
  }

  function emptyState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: nowIso(),
      notes: [],
      collections: [],
      drafts: {},
      progress: {},
      tombstones: emptyTombstones()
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
      updatedAt: raw.updatedAt || now,
      version: Math.max(1, Number(raw.version) || 1)
    };
  }

  function normalizeCollection(raw) {
    const now = nowIso();
    return {
      id: raw.id || uid('c'),
      name: String(raw.name || '').trim(),
      description: String(raw.description || '').trim(),
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || now,
      version: Math.max(1, Number(raw.version) || 1)
    };
  }

  function normalizeStateObject(parsed) {
    const tomb = parsed && parsed.tombstones && typeof parsed.tombstones === 'object'
      ? parsed.tombstones
      : {};
    return {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: (parsed && parsed.updatedAt) || nowIso(),
      notes: Array.isArray(parsed && parsed.notes) ? parsed.notes.map(normalizeNote) : [],
      collections: Array.isArray(parsed && parsed.collections)
        ? parsed.collections.map(normalizeCollection).filter((c) => c.name)
        : [],
      drafts: parsed && parsed.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {},
      progress: parsed && parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {},
      tombstones: {
        notes: Array.isArray(tomb.notes) ? tomb.notes : [],
        collections: Array.isArray(tomb.collections) ? tomb.collections : [],
        drafts: Array.isArray(tomb.drafts) ? tomb.drafts : []
      }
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
      updatedAt: ts(180),
      version: 1
    };
    const cOrg = {
      id: 'c_demo_ai_org',
      name: 'AI 与组织设计',
      description: '小团队、决策上下文以及执行力充裕后的稀缺战略能力。',
      createdAt: ts(150),
      updatedAt: ts(150),
      version: 1
    };
    const cFounder = {
      id: 'c_demo_founder',
      name: '创始人哲学',
      description: '关于反馈闭环、长期信念与判断力演化的笔记。',
      createdAt: ts(120),
      updatedAt: ts(120),
      version: 1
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
          updatedAt: ts(40),
          version: 1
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
          updatedAt: ts(25),
          version: 1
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
          updatedAt: ts(10),
          version: 1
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
          updatedAt: ts(50),
          version: 1
        })
      );
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: nowIso(),
      notes,
      collections: [cTech, cOrg, cFounder],
      drafts: {},
      progress: {},
      tombstones: emptyTombstones()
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

  function readOutbox() {
    try {
      const raw = localStorage.getItem(OUTBOX_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function writeOutbox(ops) {
    try {
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(ops));
    } catch (err) {
      console.error('Failed to persist outbox:', err);
    }
  }

  function createStore(episodes) {
    const existingLocal = readLocalRaw();
    const hadExistingLocal = Boolean(existingLocal);
    let state = existingLocal || seedForDemo(episodes || []);
    if (!existingLocal) {
      saveLocalMirror(state);
    }

    let outbox = readOutbox();
    let backendMode = 'localStorage'; // 'localStorage' | 'sqlite'
    let syncStatus = 'saved'; // 'saving' | 'saved' | 'queued' | 'error'
    let syncError = '';
    let dbInfo = null;
    let isFlushing = false;
    let flushScheduled = false;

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

    function deriveStatus() {
      if (backendMode !== 'sqlite') {
        return syncError ? 'error' : 'saved';
      }
      if (isFlushing) return 'saving';
      if (syncError) return 'error';
      if (outbox.length > 0) return 'queued';
      return 'saved';
    }

    function getStorageInfo() {
      return {
        backendMode,
        syncStatus: deriveStatus(),
        syncError,
        pendingCount: outbox.length,
        dbPath: dbInfo ? dbInfo.dbPath : '',
        backupsDir: dbInfo ? dbInfo.backupsDir : '',
        lastBackupAt: dbInfo ? dbInfo.lastBackupAt : '',
        lastBackupError: dbInfo ? dbInfo.lastBackupError : ''
      };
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

    // Coalesce repeated ops on the same (entity, id) so stale edits never overwrite newer ones
    function enqueueOp(entity, action, id, payload) {
      const op = {
        opId: uid('op'),
        entity,
        action,
        id: String(id || ''),
        payload,
        timestamp: nowIso()
      };

      // Deduplicate/coalesce against pending ops for the exact same entity+id
      if (op.id && action !== 'createFromDraft') {
        outbox = outbox.filter((existing) => {
          if (existing.entity !== entity || existing.id !== op.id) return true;
          // Don't drop a createFromDraft op if a later note update arrives; let createFromDraft run first
          if (existing.action === 'createFromDraft') return true;
          return false;
        });
      } else if (action === 'createFromDraft' && payload && payload.draftKey) {
        // Drop any pending draft upserts for the promoted draftKey so the old draft is never re-created
        outbox = outbox.filter(
          (existing) => !(existing.entity === 'draft' && existing.id === payload.draftKey)
        );
      }

      outbox.push(op);
      writeOutbox(outbox);
      syncError = '';
      notifyStatus();

      if (backendMode === 'sqlite') {
        scheduleFlush();
      }
    }

    function scheduleFlush() {
      if (isFlushing) {
        flushScheduled = true;
        return;
      }
      flushOutbox();
    }

    async function flushOutbox() {
      if (backendMode !== 'sqlite' || isFlushing || outbox.length === 0) {
        notifyStatus();
        return outbox.length === 0;
      }

      isFlushing = true;
      flushScheduled = false;
      syncError = '';
      notifyStatus();

      // Take an immutable snapshot of current pending ops
      const batch = outbox.slice();
      const batchIds = new Set(batch.map((o) => o.opId));

      try {
        const res = await apiRequest('/api/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ops: batch })
        });
        if (res.health) dbInfo = res.health;

        // Remove ONLY the ops confirmed committed by SQLite
        const appliedSet = new Set(Array.isArray(res.applied) ? res.applied : Array.from(batchIds));
        outbox = outbox.filter((o) => !appliedSet.has(o.opId));
        writeOutbox(outbox);

        // Only replace local state with authoritative server state if no new ops arrived mid-flight
        if (outbox.length === 0 && res.state) {
          state = normalizeStateObject(res.state);
          saveLocalMirror(state);
          notify();
        }
        syncError = '';
        isFlushing = false;
        notifyStatus();

        if (flushScheduled || outbox.length > 0) {
          flushScheduled = false;
          return flushOutbox();
        }
        return true;
      } catch (err) {
        isFlushing = false;
        syncError = err.message || 'Local server unreachable';
        console.error('Outbox sync failed:', err);
        notifyStatus();
        return false;
      }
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

        // 1. First flush any persisted unsynced Outbox operations from before reload/crash!
        if (outbox.length > 0) {
          await flushOutbox();
        }

        // 2. Fetch authoritative SQLite state
        const remote = normalizeStateObject(await apiRequest('/api/state', { method: 'GET' }));

        // 3. Lossless tombstone-respecting migration for pre-existing localStorage records
        const hasLocalData =
          state.notes.length > 0 ||
          state.collections.length > 0 ||
          Object.keys(state.drafts || {}).length > 0;
        const remoteEmpty =
          remote.notes.length === 0 &&
          remote.collections.length === 0 &&
          (remote.tombstones.notes.length === 0 && remote.tombstones.collections.length === 0);

        let migrated = null;
        if (hasLocalData && (hadExistingLocal || remoteEmpty)) {
          const res = await apiRequest('/api/migrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              notes: state.notes,
              collections: state.collections,
              drafts: state.drafts,
              progress: state.progress,
              tombstones: state.tombstones
            })
          });
          if (res.health) dbInfo = res.health;
          state = normalizeStateObject(res.state);
          const r = res.result || {};
          if (r.notesAdded || r.notesUpdated || r.collectionsAdded || r.draftsAdded || r.draftsUpdated) {
            migrated = r;
          }
        } else {
          state = remote;
        }

        saveLocalMirror(state);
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
        syncError = '';
        notifyStatus();
        const health = await apiRequest('/api/health', { method: 'GET' });
        if (!health || health.storage !== 'sqlite') {
          throw new Error('Local server not available');
        }
        backendMode = 'sqlite';
        dbInfo = health;

        // Flush Outbox first — guarantees every offline create/edit/delete is actually committed to SQLite!
        if (outbox.length > 0) {
          const flushed = await flushOutbox();
          if (!flushed) return false;
        } else {
          // Even if outbox was empty, run a clean state reconciliation
          const remote = normalizeStateObject(await apiRequest('/api/state', { method: 'GET' }));
          state = remote;
          saveLocalMirror(state);
          notify();
        }
        syncError = '';
        notifyStatus();
        return true;
      } catch (err) {
        syncError = err.message || 'Retry failed';
        notifyStatus();
        return false;
      }
    }

    // Multi-tab coherence: keep sibling tabs in sync via localStorage storage events
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('storage', (ev) => {
        if (ev.key === STORAGE_KEY && ev.newValue) {
          try {
            state = normalizeStateObject(JSON.parse(ev.newValue));
            notify();
          } catch {}
        } else if (ev.key === OUTBOX_KEY) {
          outbox = readOutbox();
          notifyStatus();
        }
      });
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

    function draftKey(episodeId, paragraphId) {
      return episodeId + '::' + paragraphId;
    }

    function createNote(payload, options) {
      const note = normalizeNote(payload);
      state.notes.unshift(note);
      const clearKey = options && options.clearDraftKey ? options.clearDraftKey : '';
      if (clearKey && state.drafts[clearKey]) {
        delete state.drafts[clearKey];
        state.tombstones.drafts.push({ key: clearKey, deletedAt: note.createdAt, version: 1 });
      }
      commitLocal();
      if (clearKey) {
        enqueueOp('note', 'createFromDraft', note.id, { note, draftKey: clearKey });
      } else {
        enqueueOp('note', 'upsert', note.id, note);
      }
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
          updatedAt: nowIso(),
          version: (Number(prev.version) || 1) + 1
        })
      );
      state.notes[idx] = merged;
      commitLocal();
      enqueueOp('note', 'upsert', merged.id, merged);
      return merged;
    }

    function deleteNote(id) {
      const existing = state.notes.find((n) => n.id === id);
      if (!existing) return false;
      const ts = nowIso();
      state.notes = state.notes.filter((n) => n.id !== id);
      state.tombstones.notes.push({
        id,
        deletedAt: ts,
        updatedAt: ts,
        version: (Number(existing.version) || 1) + 1
      });
      commitLocal();
      enqueueOp('note', 'delete', id, { id, deletedAt: ts });
      return true;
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
      const col = normalizeCollection({ name: trimmed, description: description || '', version: 1 });
      state.collections.push(col);
      commitLocal();
      enqueueOp('collection', 'upsert', col.id, col);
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
      col.version = (Number(col.version) || 1) + 1;
      commitLocal();
      enqueueOp('collection', 'upsert', col.id, Object.assign({}, col));
      return col;
    }

    function deleteCollection(id) {
      const existing = state.collections.find((c) => c.id === id);
      if (!existing) return false;
      const ts = nowIso();
      state.collections = state.collections.filter((c) => c.id !== id);
      state.notes.forEach((n) => {
        if (n.collectionIds.includes(id)) {
          n.collectionIds = n.collectionIds.filter((cid) => cid !== id);
          n.updatedAt = ts;
          n.version = (Number(n.version) || 1) + 1;
        }
      });
      state.tombstones.collections.push({
        id,
        deletedAt: ts,
        updatedAt: ts,
        version: (Number(existing.version) || 1) + 1
      });
      commitLocal();
      enqueueOp('collection', 'delete', id, { id, deletedAt: ts });
      return true;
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

    function getDraft(episodeId, paragraphId) {
      return state.drafts[draftKey(episodeId, paragraphId)] || null;
    }

    function setDraft(episodeId, paragraphId, draft) {
      const key = draftKey(episodeId, paragraphId);
      if (!draft || (!String(draft.content || '').trim() && !String(draft.tagsText || '').trim())) {
        clearDraft(episodeId, paragraphId);
        return;
      }
      const prev = state.drafts[key];
      const payload = {
        selectedText: String(draft.selectedText || ''),
        selectedLang: draft.selectedLang || '',
        content: String(draft.content || ''),
        tagsText: String(draft.tagsText || ''),
        collectionIds: Array.isArray(draft.collectionIds) ? draft.collectionIds.slice() : [],
        updatedAt: nowIso(),
        version: (prev && Number(prev.version) ? Number(prev.version) : 0) + 1
      };
      state.drafts[key] = payload;
      saveLocalMirror(state);
      enqueueOp('draft', 'upsert', key, { key, draft: payload });
    }

    function clearDraft(episodeId, paragraphId) {
      const key = draftKey(episodeId, paragraphId);
      const prev = state.drafts[key];
      if (!prev) return;
      const ts = nowIso();
      delete state.drafts[key];
      state.tombstones.drafts.push({
        key,
        deletedAt: ts,
        updatedAt: ts,
        version: (Number(prev.version) || 1) + 1
      });
      saveLocalMirror(state);
      enqueueOp('draft', 'delete', key, { key, deletedAt: ts });
    }

    function getProgress(episodeId) {
      return (state.progress && state.progress[episodeId]) || { scrollY: 0, percent: 0 };
    }

    function setProgress(episodeId, scrollY, percent) {
      if (!episodeId) return;
      if (!state.progress) state.progress = {};
      const prev = state.progress[episodeId];
      const next = {
        scrollY: Math.max(0, Number(scrollY) || 0),
        percent: Math.max(0, Math.min(100, Math.round(Number(percent) || 0))),
        updatedAt: nowIso(),
        version: (prev && Number(prev.version) ? Number(prev.version) : 0) + 1
      };
      state.progress[episodeId] = next;
      saveLocalMirror(state);
      enqueueOp('progress', 'upsert', episodeId, Object.assign({ episodeId }, next));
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
          if (note.enParagraph) lines.push(note.enParagraph, '');
          if (note.zhParagraph) lines.push(note.zhParagraph, '');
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
      const dataObj = {
        notes: state.notes,
        collections: state.collections,
        drafts: state.drafts || {},
        progress: state.progress || {},
        tombstones: state.tombstones || emptyTombstones()
      };
      return JSON.stringify(
        {
          app: 'Podcast DeepRead',
          schemaVersion: SCHEMA_VERSION,
          exportedAt: nowIso(),
          stats: {
            notes: dataObj.notes.length,
            collections: dataObj.collections.length,
            drafts: Object.keys(dataObj.drafts).length,
            progress: Object.keys(dataObj.progress).length
          },
          data: dataObj
        },
        null,
        2
      );
    }

    async function fetchFullBackupJson() {
      if (backendMode === 'sqlite') {
        // Ensure pending edits are flushed before exporting backup
        if (outbox.length > 0) {
          await flushOutbox();
        }
        const res = await fetch('/api/backup', { cache: 'no-store' });
        if (!res.ok) {
          throw new Error('Server backup failed (HTTP ' + res.status + ')');
        }
        const text = await res.text();
        try {
          const health = await apiRequest('/api/health', { method: 'GET' });
          dbInfo = health;
          notifyStatus();
        } catch {}
        return text;
      }
      return exportBackupJson();
    }

    function parseBackup(rawText) {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid backup format');
      }
      const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
      if (!Array.isArray(data.notes) && !Array.isArray(data.collections)) {
        throw new Error('Missing notes or collections field');
      }
      const tomb = data.tombstones && typeof data.tombstones === 'object' ? data.tombstones : {};
      return {
        raw: parsed,
        notes: Array.isArray(data.notes) ? data.notes.map(normalizeNote) : [],
        collections: Array.isArray(data.collections)
          ? data.collections.map(normalizeCollection).filter((c) => c.name)
          : [],
        drafts: data.drafts && typeof data.drafts === 'object' ? data.drafts : {},
        progress: data.progress && typeof data.progress === 'object' ? data.progress : {},
        tombstones: {
          notes: Array.isArray(tomb.notes) ? tomb.notes : [],
          collections: Array.isArray(tomb.collections) ? tomb.collections : [],
          drafts: Array.isArray(tomb.drafts) ? tomb.drafts : []
        }
      };
    }

    async function importBackup(rawText, mode, options) {
      const parsed = parseBackup(rawText);
      const restoreDeleted = Boolean(options && options.restoreDeleted);

      if (backendMode === 'sqlite') {
        const res = await apiRequest('/api/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: mode === 'replace' ? 'replace' : 'merge',
            restoreDeleted,
            backup: parsed.raw
          })
        });
        if (res.health) dbInfo = res.health;
        // Clear stale outbox on replace so old offline ops don't overwrite the restored snapshot
        if (mode === 'replace') {
          outbox = [];
          writeOutbox(outbox);
        }
        state = normalizeStateObject(res.state);
        saveLocalMirror(state);
        notify();
        notifyStatus();
        return res.result;
      }

      // Offline browser-only restore
      if (mode === 'replace') {
        state.notes = parsed.notes;
        state.collections = parsed.collections;
        state.drafts = parsed.drafts;
        state.progress = parsed.progress;
        state.tombstones = parsed.tombstones;
        commitLocal();
        return {
          mode: 'replace',
          notesAdded: parsed.notes.length,
          notesUpdated: 0,
          collectionsAdded: parsed.collections.length,
          draftsAdded: Object.keys(parsed.drafts).length,
          draftsUpdated: 0,
          progressUpdated: Object.keys(parsed.progress).length
        };
      }

      const deletedNoteIds = new Set((state.tombstones.notes || []).map((t) => t.id));
      const deletedColIds = new Set((state.tombstones.collections || []).map((t) => t.id));

      let collectionsAdded = 0;
      const colById = new Map(state.collections.map((c) => [c.id, c]));
      parsed.collections.forEach((col) => {
        if (!restoreDeleted && deletedColIds.has(col.id)) return;
        if (!colById.has(col.id)) {
          state.collections.push(col);
          colById.set(col.id, col);
          collectionsAdded++;
        }
      });

      let notesAdded = 0;
      let notesUpdated = 0;
      parsed.notes.forEach((note) => {
        if (!restoreDeleted && deletedNoteIds.has(note.id)) return;
        const idx = state.notes.findIndex((n) => n.id === note.id);
        if (idx === -1) {
          state.notes.unshift(note);
          notesAdded++;
        } else if (note.updatedAt > state.notes[idx].updatedAt) {
          state.notes[idx] = note;
          notesUpdated++;
        }
      });

      let draftsAdded = 0;
      let draftsUpdated = 0;
      Object.entries(parsed.drafts).forEach(([k, v]) => {
        if (!state.drafts[k]) {
          state.drafts[k] = v;
          draftsAdded++;
        } else if ((v.updatedAt || '') > (state.drafts[k].updatedAt || '')) {
          state.drafts[k] = v;
          draftsUpdated++;
        }
      });

      let progressUpdated = 0;
      Object.entries(parsed.progress).forEach(([k, v]) => {
        if (!state.progress[k] || (v.updatedAt || '') > (state.progress[k].updatedAt || '')) {
          state.progress[k] = v;
          progressUpdated++;
        }
      });

      commitLocal();
      return {
        mode: 'merge',
        notesAdded,
        notesUpdated,
        collectionsAdded,
        draftsAdded,
        draftsUpdated,
        progressUpdated
      };
    }

    return {
      initRemote,
      retrySync,
      flushOutbox,
      getStorageInfo,
      subscribeStatus,
      getState,
      subscribe,
      getNotes,
      getNote,
      getNotesForParagraph,
      draftKey,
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
      fetchFullBackupJson,
      parseBackup,
      importBackup
    };
  }

  window.DeepReadStore = {
    STORAGE_KEY,
    OUTBOX_KEY,
    createStore,
    ensureEpisodeIds,
    makeParagraphId,
    parseTags,
    formatTimestamp
  };
})();
