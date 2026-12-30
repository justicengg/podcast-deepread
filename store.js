/* Local-first V3.1 store: persistent Outbox sync queue, db_generation tracking,
 * persistent opId idempotency, Web Locks + BroadcastChannel multi-tab coordination,
 * conflict rescue queue, tombstones, and full Backup v3. */
(function () {
  const STORAGE_KEY = 'deepread-notes-v1';
  const OUTBOX_KEY = 'deepread-outbox-v2';
  const CONFLICTS_KEY = 'deepread-conflicts-v1';
  const CHANNEL_NAME = 'deepread-sync-v3';
  const SCHEMA_VERSION = 3;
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
      dbGeneration: Math.max(1, Number(parsed && parsed.dbGeneration) || 1),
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

  function readConflicts() {
    try {
      const raw = localStorage.getItem(CONFLICTS_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function writeConflicts(list) {
    try {
      localStorage.setItem(CONFLICTS_KEY, JSON.stringify(list));
    } catch (err) {
      console.error('Failed to persist conflicts:', err);
    }
  }

  // Cross-tab lock using Web Locks API when available, with in-process Promise mutex fallback
  const localLockChains = Object.create(null);
  function withStorageLock(lockName, fn) {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
      return navigator.locks.request(lockName, { mode: 'exclusive' }, () => Promise.resolve().then(fn));
    }
    const prev = localLockChains[lockName] || Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    localLockChains[lockName] = next.then(() => {}, () => {});
    return next;
  }

  function createStore(episodes) {
    const tabId = uid('tab');
    const existingLocal = readLocalRaw();
    const hadExistingLocal = Boolean(existingLocal);
    let state = existingLocal || seedForDemo(episodes || []);
    if (!state.dbGeneration) state.dbGeneration = 1;
    if (!existingLocal) {
      saveLocalMirror(state);
    }

    let outbox = readOutbox();
    let conflicts = readConflicts();
    let backendMode = 'localStorage'; // 'localStorage' | 'sqlite'
    let syncError = '';
    let dbInfo = null;
    let isFlushing = false;
    let flushScheduled = false;

    const listeners = new Set();
    const statusListeners = new Set();

    let channel = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(CHANNEL_NAME);
        if (typeof channel.unref === 'function') channel.unref();
      } catch {
        channel = null;
      }
    }

    function broadcast(type, extra) {
      if (!channel) return;
      try {
        channel.postMessage(Object.assign({ type, tabId, dbGeneration: state.dbGeneration || 1 }, extra || {}));
      } catch {}
    }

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
        dbGeneration: state.dbGeneration || (dbInfo && dbInfo.dbGeneration) || 1,
        conflictCount: conflicts.length,
        conflicts: conflicts.slice(),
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
      broadcast('state-updated');
    }

    function addConflictRecord(entry) {
      conflicts = readConflicts();
      const dedupeKey = entry.opId || (entry.reason + ':' + entry.entity + ':' + entry.targetId);
      const exists = conflicts.some((c) => {
        const k = c.opId || (c.reason + ':' + c.entity + ':' + c.targetId);
        return k === dedupeKey;
      });
      if (!exists) {
        conflicts.unshift(
          Object.assign(
            {
              id: uid('conf'),
              createdAt: nowIso()
            },
            entry
          )
        );
        writeConflicts(conflicts);
        broadcast('conflicts-updated');
      }
    }

    function summarizeConflictOp(op, reason, message) {
      const payload = op.payload || {};
      let preview = '';
      if (op.entity === 'note') {
        const n = op.action === 'createFromDraft' ? payload.note || {} : payload;
        preview = n.content || n.selectedText || n.episodeName || op.id;
      } else if (op.entity === 'collection') {
        preview = payload.name || op.id;
      } else if (op.entity === 'draft') {
        const d = payload.draft || payload;
        preview = d.content || op.id;
      }
      return {
        opId: op.opId || '',
        reason,
        message: message || 'Unsynced edit from an older database generation was preserved for review.',
        entity: op.entity || 'note',
        action: op.action || 'upsert',
        targetId: op.id || '',
        preview: String(preview || '').slice(0, 140),
        op
      };
    }

    function getConflicts() {
      conflicts = readConflicts();
      return conflicts.slice();
    }

    function dismissConflict(conflictId) {
      conflicts = readConflicts().filter((c) => c.id !== conflictId);
      writeConflicts(conflicts);
      broadcast('conflicts-updated');
      notifyStatus();
      return true;
    }

    function recoverConflict(conflictId) {
      conflicts = readConflicts();
      const item = conflicts.find((c) => c.id === conflictId);
      if (!item) return false;
      const op = item.op || {};
      const payload = op.payload || {};

      if (item.entity === 'note') {
        const rawNote = op.action === 'createFromDraft' ? payload.note || {} : payload;
        const noteId = rawNote.id || item.targetId;
        const existing = state.notes.find((n) => n.id === noteId);
        if (existing) {
          existing.content = rawNote.content !== undefined ? rawNote.content : existing.content;
          if (Array.isArray(rawNote.tags)) existing.tags = parseTags(rawNote.tags);
          if (Array.isArray(rawNote.collectionIds)) existing.collectionIds = rawNote.collectionIds.slice();
          existing.updatedAt = nowIso();
          existing.version = (Number(existing.version) || 1) + 1;
          commitLocal();
          enqueueOp('note', 'upsert', existing.id, Object.assign({}, existing));
        } else {
          // Re-create under current generation with a fresh id if original id was tombstoned,
          // or same id if it doesn't collide with tombstones
          const isTombstoned = (state.tombstones.notes || []).some((t) => t.id === noteId);
          const restored = normalizeNote(
            Object.assign({}, rawNote, {
              id: isTombstoned ? uid('n') : noteId || uid('n'),
              updatedAt: nowIso(),
              version: (Number(rawNote.version) || 1) + 1
            })
          );
          state.notes.unshift(restored);
          commitLocal();
          enqueueOp('note', 'upsert', restored.id, Object.assign({}, restored));
        }
      } else if (item.entity === 'collection') {
        const existing = state.collections.find((c) => c.id === (payload.id || item.targetId));
        if (existing) {
          existing.name = payload.name || existing.name;
          existing.description = payload.description !== undefined ? payload.description : existing.description;
          existing.updatedAt = nowIso();
          existing.version = (Number(existing.version) || 1) + 1;
          commitLocal();
          enqueueOp('collection', 'upsert', existing.id, Object.assign({}, existing));
        } else if (payload.name) {
          const isTombstoned = (state.tombstones.collections || []).some((t) => t.id === payload.id);
          const restoredCol = normalizeCollection(
            Object.assign({}, payload, {
              id: isTombstoned ? uid('c') : payload.id || uid('c'),
              updatedAt: nowIso(),
              version: (Number(payload.version) || 1) + 1
            })
          );
          state.collections.push(restoredCol);
          commitLocal();
          enqueueOp('collection', 'upsert', restoredCol.id, Object.assign({}, restoredCol));
        }
      } else if (item.entity === 'draft') {
        const dkey = payload.key || item.targetId;
        const draftObj = payload.draft || payload;
        if (dkey && draftObj) {
          const nextDraft = Object.assign({}, draftObj, {
            updatedAt: nowIso(),
            version: (Number(draftObj.version) || 1) + 1
          });
          state.drafts[dkey] = nextDraft;
          commitLocal();
          enqueueOp('draft', 'upsert', dkey, { key: dkey, draft: nextDraft });
        }
      }

      conflicts = readConflicts().filter((c) => c.id !== conflictId);
      writeConflicts(conflicts);
      broadcast('conflicts-updated');
      notifyStatus();
      return true;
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
        const err = new Error(data.error || 'HTTP ' + res.status);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }

    // Coalesce repeated ops on the same (entity, id) while ALWAYS merging against fresh localStorage outbox
    function enqueueOp(entity, action, id, payload) {
      const op = {
        opId: uid('op'),
        dbGeneration: state.dbGeneration || 1,
        entity,
        action,
        id: String(id || ''),
        payload,
        timestamp: nowIso()
      };

      let fresh = readOutbox();
      if (op.id && action !== 'createFromDraft') {
        fresh = fresh.filter((existing) => {
          if (existing.entity !== entity || existing.id !== op.id) return true;
          if (existing.action === 'createFromDraft') return true;
          return false;
        });
      } else if (action === 'createFromDraft' && payload && payload.draftKey) {
        fresh = fresh.filter(
          (existing) => !(existing.entity === 'draft' && existing.id === payload.draftKey)
        );
      }

      fresh.push(op);
      outbox = fresh;
      writeOutbox(outbox);
      broadcast('outbox-updated');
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
      if (backendMode !== 'sqlite') {
        outbox = readOutbox();
        notifyStatus();
        return outbox.length === 0;
      }
      if (isFlushing) {
        flushScheduled = true;
        return false;
      }

      return withStorageLock('deepread-sync-flush', async () => {
        while (true) {
          outbox = readOutbox();
          if (outbox.length === 0) {
            isFlushing = false;
            flushScheduled = false;
            notifyStatus();
            return true;
          }

          isFlushing = true;
          flushScheduled = false;
          syncError = '';
          notifyStatus();

          const batch = outbox.slice();
          const batchIds = new Set(batch.map((o) => o.opId));

          try {
            const res = await apiRequest('/api/sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ops: batch,
                clientGeneration: state.dbGeneration || 1
              })
            });
            if (res.health) dbInfo = res.health;

            // Record any concurrent version conflicts without silently losing edits
            if (Array.isArray(res.conflicts) && res.conflicts.length > 0) {
              res.conflicts.forEach((c) => {
                if (c.op) {
                  addConflictRecord(summarizeConflictOp(c.op, c.code || 'version_conflict', c.message));
                }
              });
            }

            // Re-read fresh localStorage outbox so sibling-tab ops added mid-flight are NEVER lost!
            const appliedSet = new Set(Array.isArray(res.applied) ? res.applied : Array.from(batchIds));
            const latestOutbox = readOutbox();
            outbox = latestOutbox.filter((o) => !appliedSet.has(o.opId));
            writeOutbox(outbox);
            broadcast('outbox-updated');

            if (outbox.length === 0 && res.state) {
              state = normalizeStateObject(res.state);
              saveLocalMirror(state);
              notify();
              broadcast('state-updated');
            }
            syncError = '';
            isFlushing = false;
            notifyStatus();

            if (!flushScheduled && outbox.length === 0) {
              return true;
            }
            // Loop cleanly inside the same lock if new ops arrived mid-flight
            continue;
          } catch (err) {
            isFlushing = false;
            const errData = err && err.data ? err.data : null;

          // Handle 409 stale_generation: rescue user edits into conflicts[] & adopt authoritative new generation
          if (err && err.status === 409 && errData && errData.code === 'stale_generation') {
            if (errData.health) dbInfo = errData.health;
            const appliedSet = new Set(Array.isArray(errData.applied) ? errData.applied : []);
            const rejectedList = Array.isArray(errData.rejected) ? errData.rejected : [];
            const rejectedIds = new Set();

            rejectedList.forEach((rej) => {
              if (rej.opId) rejectedIds.add(rej.opId);
              const op = rej.op;
              if (op && op.entity !== 'progress' && op.action !== 'delete') {
                addConflictRecord(
                  summarizeConflictOp(
                    op,
                    'stale_generation',
                    'A full Replace restore occurred (generation ' +
                      errData.dbGeneration +
                      '). Your unsynced edit was preserved here so you can recover or dismiss it.'
                  )
                );
              }
            });

            const latestOutbox = readOutbox();
            outbox = latestOutbox.filter((o) => !appliedSet.has(o.opId) && !rejectedIds.has(o.opId));
            writeOutbox(outbox);
            broadcast('outbox-updated');

            if (errData.state) {
              state = normalizeStateObject(errData.state);
              saveLocalMirror(state);
              notify();
              broadcast('generation-changed');
            }
            syncError = '';
            notifyStatus();
            return true;
          }

          // Handle 409 op_id_conflict: quarantine conflicting op so outbox is not deadlocked
          if (err && err.status === 409 && errData && errData.code === 'op_id_conflict') {
            const badOpId = errData.opId;
            const latestOutbox = readOutbox();
            const badOp = latestOutbox.find((o) => o.opId === badOpId);
            if (badOp) {
              addConflictRecord(
                summarizeConflictOp(badOp, 'op_id_conflict', errData.error || 'Operation ID conflict')
              );
            }
            outbox = latestOutbox.filter((o) => o.opId !== badOpId);
            writeOutbox(outbox);
            broadcast('outbox-updated');
            syncError = errData.error || 'Operation ID conflict';
            notifyStatus();
            return false;
          }

          syncError = err.message || 'Local server unreachable';
          console.error('Outbox sync failed:', err);
          notifyStatus();
          return false;
          }
        }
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

        // 1. First flush any persisted unsynced Outbox operations from before reload/crash
        outbox = readOutbox();
        if (outbox.length > 0) {
          await flushOutbox();
        }

        // 2. Fetch authoritative SQLite state
        const remote = normalizeStateObject(await apiRequest('/api/state', { method: 'GET' }));
        const localGen = state.dbGeneration || 1;
        const remoteGen = remote.dbGeneration || 1;

        // 3. Generation-guarded migration for pre-existing localStorage records
        const hasLocalData =
          state.notes.length > 0 ||
          state.collections.length > 0 ||
          Object.keys(state.drafts || {}).length > 0;
        const remoteEmpty =
          remote.notes.length === 0 &&
          remote.collections.length === 0 &&
          remote.tombstones.notes.length === 0 &&
          remote.tombstones.collections.length === 0;

        let migrated = null;
        if (remoteGen > localGen) {
          // A Replace restore happened while this browser cache was on an older generation:
          // NEVER auto-migrate old notes back into SQLite; preserve any local-only notes as conflicts
          const remoteIds = new Set(remote.notes.map((n) => n.id));
          state.notes.forEach((n) => {
            if (!remoteIds.has(n.id)) {
              addConflictRecord({
                opId: 'stale_cache_' + n.id + '_g' + localGen,
                reason: 'stale_generation',
                message:
                  'Local cache was from generation ' +
                  localGen +
                  ' (server is now generation ' +
                  remoteGen +
                  ' after Replace restore). Preserved for manual recovery.',
                entity: 'note',
                action: 'upsert',
                targetId: n.id,
                preview: String(n.content || n.selectedText || n.episodeName || n.id).slice(0, 140),
                op: { entity: 'note', action: 'upsert', id: n.id, payload: n }
              });
            }
          });
          state = remote;
        } else if (hasLocalData && (hadExistingLocal || remoteEmpty)) {
          try {
            const res = await apiRequest('/api/migrate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                clientGeneration: localGen,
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
          } catch (migErr) {
            if (migErr && migErr.status === 409 && migErr.data && migErr.data.state) {
              state = normalizeStateObject(migErr.data.state);
            } else {
              throw migErr;
            }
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

        outbox = readOutbox();
        if (outbox.length > 0) {
          const flushed = await flushOutbox();
          if (!flushed) return false;
        } else {
          const remote = normalizeStateObject(await apiRequest('/api/state', { method: 'GET' }));
          state = remote;
          saveLocalMirror(state);
          notify();
          broadcast('state-updated');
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

    // Multi-tab coherence: BroadcastChannel (instant) + localStorage storage event (fallback)
    function syncFromSiblingTab() {
      const latest = readLocalRaw();
      if (latest) {
        state = latest;
        notify();
      }
      outbox = readOutbox();
      conflicts = readConflicts();
      notifyStatus();
    }

    if (channel) {
      channel.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.tabId === tabId) return;
        if (
          msg.type === 'state-updated' ||
          msg.type === 'generation-changed' ||
          msg.type === 'outbox-updated' ||
          msg.type === 'conflicts-updated'
        ) {
          syncFromSiblingTab();
        }
      };
    }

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
        } else if (ev.key === CONFLICTS_KEY) {
          conflicts = readConflicts();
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
        return withStorageLock('deepread-sync-flush', async () => {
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
          const nextState = normalizeStateObject(res.state);

          // On Replace restore, preserve any unsynced edits from the old generation in conflicts[]
          // instead of silently dropping them, and clear old-generation ops from outbox
          if (mode === 'replace') {
            const pending = readOutbox();
            pending.forEach((op) => {
              if (op.entity !== 'progress' && op.action !== 'delete') {
                addConflictRecord(
                  summarizeConflictOp(
                    op,
                    'stale_generation',
                    'Preserved unsynced edit from before Replace restore (generation ' +
                      nextState.dbGeneration +
                      ').'
                  )
                );
              }
            });
            outbox = [];
            writeOutbox(outbox);
            broadcast('outbox-updated');
          }

          state = nextState;
          saveLocalMirror(state);
          notify();
          notifyStatus();
          broadcast(mode === 'replace' ? 'generation-changed' : 'state-updated');
          return res.result;
        });
      }

      // Offline browser-only restore
      if (mode === 'replace') {
        state.notes = parsed.notes;
        state.collections = parsed.collections;
        state.drafts = parsed.drafts;
        state.progress = parsed.progress;
        state.tombstones = parsed.tombstones;
        state.dbGeneration = (state.dbGeneration || 1) + 1;
        commitLocal();
        broadcast('generation-changed');
        return {
          mode: 'replace',
          dbGeneration: state.dbGeneration,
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
      getConflicts,
      recoverConflict,
      dismissConflict,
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
    CONFLICTS_KEY,
    createStore,
    ensureEpisodeIds,
    makeParagraphId,
    parseTags,
    formatTimestamp
  };
})();
