#!/usr/bin/env python3
"""Automated P0 data reliability regression test suite for Podcast DeepRead V3.

Uses isolated temporary SQLite databases and original fictional test fixtures.
Run with: python3 tests/test_reliability.py
"""
from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import server  # noqa: E402


def http_json(base: str, path: str, method: str = "GET", payload=None):
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{base}{path}", data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8")
        return err.code, json.loads(raw) if raw else {}


class TestDeepReadV3Reliability(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name) / "user_data"
        self.db = server.DeepReadDB(self.data_dir)
        self.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(self.db))
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmp.cleanup()

    def _make_note(self, nid: str, content: str, updated_at: str = "2026-12-30T10:00:00Z", version: int = 1):
        return {
            "id": nid,
            "type": "note",
            "episodeId": "demo-question-reading",
            "episodeName": "如何带着问题阅读",
            "episodeTitle": "Reading with a Question in Mind",
            "paragraphId": "seg-0-98dca229",
            "start": 0,
            "end": 34,
            "speaker": "Narrator",
            "selectedText": "Test quote",
            "selectedLang": "en",
            "enParagraph": "English paragraph.",
            "zhParagraph": "中文段落。",
            "content": content,
            "tags": ["test"],
            "collectionIds": [],
            "isStarred": False,
            "createdAt": "2026-12-30T09:00:00Z",
            "updatedAt": updated_at,
            "version": version,
        }

    def test_01_crud_and_direct_sqlite_verification(self):
        note = self._make_note("n1", "Initial thought")
        st, res = http_json(self.base, "/api/sync", "POST", {
            "ops": [{"opId": "op1", "entity": "note", "action": "upsert", "id": "n1", "payload": note}]
        })
        self.assertEqual(st, 200)
        self.assertEqual(res["applied"], ["op1"])

        # Edit
        note_v2 = self._make_note("n1", "Updated thought", updated_at="2026-12-30T10:05:00Z", version=2)
        st, _ = http_json(self.base, "/api/sync", "POST", {
            "ops": [{"opId": "op2", "entity": "note", "action": "upsert", "id": "n1", "payload": note_v2}]
        })
        self.assertEqual(st, 200)

        # Verify directly in SQLite
        with sqlite3.connect(self.db.db_path) as conn:
            row = conn.execute("SELECT content, version, deleted_at FROM notes WHERE id='n1'").fetchone()
            self.assertEqual(row[0], "Updated thought")
            self.assertGreaterEqual(row[1], 2)
            self.assertIsNone(row[2])

        # Delete (soft tombstone)
        st, _ = http_json(self.base, "/api/sync", "POST", {
            "ops": [{"opId": "op3", "entity": "note", "action": "delete", "id": "n1", "timestamp": "2026-12-30T10:10:00Z"}]
        })
        self.assertEqual(st, 200)
        with sqlite3.connect(self.db.db_path) as conn:
            row = conn.execute("SELECT deleted_at FROM notes WHERE id='n1'").fetchone()
            self.assertIsNotNone(row[0])
        _, state = http_json(self.base, "/api/state")
        self.assertEqual(len(state["notes"]), 0)
        self.assertEqual(len(state["tombstones"]["notes"]), 1)

    def test_02_server_restart_persistence(self):
        note = self._make_note("n_restart", "Survives restart")
        http_json(self.base, "/api/notes", "POST", note)
        self.httpd.shutdown()
        self.httpd.server_close()

        # Re-open fresh DB & server on same data_dir
        self.db = server.DeepReadDB(self.data_dir)
        self.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(self.db))
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

        st, state = http_json(self.base, "/api/state")
        self.assertEqual(st, 200)
        self.assertEqual([n["id"] for n in state["notes"]], ["n_restart"])

    def test_03_tombstone_prevents_deleted_resurrection_on_migrate(self):
        # Create & delete note, collection, and draft
        col = {"id": "c_del", "name": "To Delete", "description": "", "createdAt": "2026-12-30T09:00:00Z", "updatedAt": "2026-12-30T09:00:00Z", "version": 1}
        note = self._make_note("n_del", "Delete me")
        draft = {"content": "Old draft", "updatedAt": "2026-12-30T09:00:00Z", "version": 1}
        http_json(self.base, "/api/collections", "POST", col)
        http_json(self.base, "/api/notes", "POST", note)
        http_json(self.base, "/api/drafts", "PUT", {"key": "demo::seg-0", "draft": draft})

        http_json(self.base, "/api/notes/n_del", "DELETE")
        http_json(self.base, "/api/collections/c_del", "DELETE")
        http_json(self.base, "/api/drafts?key=demo::seg-0", "DELETE")

        # Stale browser cache attempts migration with those old records
        st, res = http_json(self.base, "/api/migrate", "POST", {
            "notes": [note],
            "collections": [col],
            "drafts": {"demo::seg-0": draft},
        })
        self.assertEqual(st, 200)
        self.assertEqual(len(res["state"]["notes"]), 0)
        self.assertEqual(len(res["state"]["collections"]), 0)
        self.assertEqual(len(res["state"]["drafts"]), 0)

    def test_04_newer_draft_overwrites_older_draft(self):
        old_draft = {"content": "Old draft v1", "updatedAt": "2026-12-30T09:00:00Z", "version": 1}
        new_draft = {"content": "Newer draft v2", "updatedAt": "2026-12-30T11:00:00Z", "version": 2}
        http_json(self.base, "/api/drafts", "PUT", {"key": "demo::seg-1", "draft": old_draft})

        st, res = http_json(self.base, "/api/migrate", "POST", {
            "notes": [],
            "collections": [],
            "drafts": {"demo::seg-1": new_draft},
        })
        self.assertEqual(st, 200)
        self.assertEqual(res["state"]["drafts"]["demo::seg-1"]["content"], "Newer draft v2")
        self.assertEqual(res["result"]["draftsUpdated"], 1)

        # Older draft must NOT overwrite newer draft
        st, res2 = http_json(self.base, "/api/migrate", "POST", {
            "notes": [],
            "collections": [],
            "drafts": {"demo::seg-1": old_draft},
        })
        self.assertEqual(st, 200)
        self.assertEqual(res2["state"]["drafts"]["demo::seg-1"]["content"], "Newer draft v2")

    def test_05_atomic_draft_to_note_promotion_prevents_draft_return(self):
        dkey = "demo-question-reading::seg-0-98dca229"
        old_draft = {"content": "Promoted draft text", "updatedAt": "2026-12-30T09:00:00Z", "version": 1}
        http_json(self.base, "/api/drafts", "PUT", {"key": dkey, "draft": old_draft})

        note = self._make_note("n_from_draft", "Promoted draft text", updated_at="2026-12-30T10:00:00Z")
        st, res = http_json(self.base, "/api/sync", "POST", {
            "ops": [{
                "opId": "op_promote",
                "entity": "note",
                "action": "createFromDraft",
                "id": "n_from_draft",
                "payload": {"note": note, "draftKey": dkey},
                "timestamp": "2026-12-30T10:00:00Z",
            }]
        })
        self.assertEqual(st, 200)
        self.assertEqual(len(res["state"]["notes"]), 1)
        self.assertNotIn(dkey, res["state"]["drafts"])

        # Stale cache tries to migrate old draft -> must NOT reappear
        st, res2 = http_json(self.base, "/api/migrate", "POST", {
            "notes": [],
            "collections": [],
            "drafts": {dkey: old_draft},
        })
        self.assertEqual(st, 200)
        self.assertNotIn(dkey, res2["state"]["drafts"])

    def test_06_full_backup_v2_checksum_and_restore_modes(self):
        col = {"id": "c1", "name": "Sovereignty", "description": "Desc", "createdAt": "2026-12-30T08:00:00Z", "updatedAt": "2026-12-30T08:00:00Z", "version": 1}
        note = self._make_note("n_full", "Full backup note")
        note["collectionIds"] = ["c1"]
        draft = {"content": "Pending draft", "updatedAt": "2026-12-30T09:30:00Z", "version": 1}
        http_json(self.base, "/api/collections", "POST", col)
        http_json(self.base, "/api/notes", "POST", note)
        http_json(self.base, "/api/drafts", "PUT", {"key": "ep1::seg-2", "draft": draft})
        http_json(self.base, "/api/progress", "PUT", {"episodeId": "ep1", "scrollY": 420, "percent": 68})

        # Export full backup v3
        req = urllib.request.Request(f"{self.base}/api/backup")
        with urllib.request.urlopen(req, timeout=5) as resp:
            backup_raw = resp.read().decode("utf-8")
        backup = json.loads(backup_raw)
        self.assertEqual(backup["schemaVersion"], 3)
        self.assertEqual(backup["dbGeneration"], 1)
        self.assertTrue(backup["checksum"].startswith("sha256:"))
        self.assertEqual(backup["stats"]["notes"], 1)
        self.assertEqual(backup["stats"]["collections"], 1)
        self.assertEqual(backup["stats"]["drafts"], 1)
        self.assertEqual(backup["stats"]["progress"], 1)

        # Tampered checksum must be rejected with 400
        tampered = json.loads(backup_raw)
        tampered["data"]["notes"][0]["content"] = "TAMPERED"
        st, err = http_json(self.base, "/api/import", "POST", {"mode": "replace", "backup": tampered})
        self.assertEqual(st, 400)
        self.assertIn("checksum", err["error"].lower())

        # Delete note, then merge WITHOUT restoreDeleted -> stays deleted
        http_json(self.base, "/api/notes/n_full", "DELETE")
        st, res = http_json(self.base, "/api/import", "POST", {"mode": "merge", "restoreDeleted": False, "backup": backup})
        self.assertEqual(st, 200)
        self.assertEqual(len(res["state"]["notes"]), 0)

        # Merge WITH restoreDeleted=True -> explicitly restores deleted note
        st, res2 = http_json(self.base, "/api/import", "POST", {"mode": "merge", "restoreDeleted": True, "backup": backup})
        self.assertEqual(st, 200)
        self.assertEqual(len(res2["state"]["notes"]), 1)

        # Replace restore creates pre-replace safety snapshot, bumps dbGeneration, and restores all 4 entity classes
        st, res3 = http_json(self.base, "/api/import", "POST", {"mode": "replace", "backup": backup})
        self.assertEqual(st, 200)
        self.assertEqual(res3["state"]["dbGeneration"], 2)
        self.assertEqual(res3["state"]["progress"]["ep1"]["percent"], 68)
        self.assertEqual(res3["state"]["drafts"]["ep1::seg-2"]["content"], "Pending draft")
        safety_files = list((self.data_dir / "backups").glob("pre-replace-*.json"))
        self.assertGreaterEqual(len(safety_files), 1)

    def test_07_legacy_v1_sqlite_upgrade_and_v1_backup_compat(self):
        # Create a v1 SQLite database manually without version/deleted_at/processed_ops
        v1_dir = Path(self.tmp.name) / "v1_data"
        v1_dir.mkdir()
        v1_db = v1_dir / "deepread.db"
        with sqlite3.connect(v1_db) as conn:
            conn.executescript(
                """
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO meta VALUES ('schema_version', '1');
                CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE notes (id TEXT PRIMARY KEY, type TEXT NOT NULL DEFAULT 'note', episode_id TEXT NOT NULL, episode_name TEXT NOT NULL DEFAULT '', episode_title TEXT NOT NULL DEFAULT '', episode_channel TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '', paragraph_id TEXT NOT NULL DEFAULT '', start_sec REAL NOT NULL DEFAULT 0, end_sec REAL NOT NULL DEFAULT 0, speaker TEXT NOT NULL DEFAULT '', selected_text TEXT NOT NULL DEFAULT '', selected_lang TEXT NOT NULL DEFAULT '', en_paragraph TEXT NOT NULL DEFAULT '', zh_paragraph TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]', collection_ids_json TEXT NOT NULL DEFAULT '[]', is_starred INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE drafts (draft_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE progress (episode_id TEXT PRIMARY KEY, scroll_y REAL NOT NULL DEFAULT 0, percent REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
                INSERT INTO notes (id, episode_id, content, created_at, updated_at) VALUES ('legacy_n1', 'ep1', 'Legacy V1 note', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                """
            )
        upgraded = server.DeepReadDB(v1_dir)
        health = upgraded.health()
        self.assertEqual(health["schemaVersion"], 3)
        self.assertEqual(health["dbGeneration"], 1)
        state = upgraded.get_state()
        self.assertEqual([n["id"] for n in state["notes"]], ["legacy_n1"])

        # Also verify v1 JSON backup (flat notes + collections, no checksum) imports cleanly
        v1_backup = {"schemaVersion": 1, "notes": [self._make_note("v1_json_n", "From v1 backup")], "collections": []}
        res = upgraded.merge_or_replace(v1_backup, mode="merge")
        self.assertEqual(res["notesAdded"], 1)

    def test_08_store_js_outbox_offline_retry_and_reopen(self):
        # Exercise real store.js in Node against our live server, simulating server drop, offline edits, retry & browser reopen!
        js_script = f"""
        const storage = new Map();
        global.localStorage = {{
          getItem: (k) => (storage.has(k) ? storage.get(k) : null),
          setItem: (k, v) => storage.set(k, String(v)),
          removeItem: (k) => storage.delete(k)
        }};
        global.location = {{ protocol: 'http:' }};
        global.window = {{ addEventListener: () => {{}} }};
        let failNetwork = false;
        const realFetch = global.fetch;
        global.fetch = (url, opts) => {{
          if (failNetwork) return Promise.reject(new Error('Connection refused'));
          return realFetch('{self.base}' + url, opts);
        }};
        require('./store.js');

        (async () => {{
          const store = window.DeepReadStore.createStore([]);
          await store.initRemote();
          if (store.getStorageInfo().syncStatus !== 'saved') throw new Error('Expected saved');

          // 1. Server goes offline -> create note + scroll progress -> must stay in error/queued, NOT saved!
          failNetwork = true;
          const n = store.createNote({{ id: 'n_offline_1', episodeId: 'ep1', content: 'Offline v1' }});
          await new Promise((r) => setTimeout(r, 40));
          store.updateNote('n_offline_1', {{ content: 'Offline v2 rapid edit' }});
          store.setProgress('ep1', 120, 30);
          await new Promise((r) => setTimeout(r, 60));
          const info1 = store.getStorageInfo();
          if (info1.syncStatus !== 'error' || info1.pendingCount < 2) {{
            throw new Error('Expected error with pending outbox, got ' + JSON.stringify(info1));
          }}

          // 2. Server comes back online -> retrySync() flushes Outbox to SQLite!
          failNetwork = false;
          const ok = await store.retrySync();
          if (!ok) throw new Error('retrySync failed');
          const info2 = store.getStorageInfo();
          if (info2.syncStatus !== 'saved' || info2.pendingCount !== 0) {{
            throw new Error('Expected saved & empty outbox, got ' + JSON.stringify(info2));
          }}

          // 3. Offline again -> create note -> "close & reopen browser" (fresh store instance) -> online -> initRemote flushes!
          failNetwork = true;
          store.createNote({{ id: 'n_reopen_1', episodeId: 'ep1', content: 'Created before closing tab' }});
          await new Promise((r) => setTimeout(r, 40));
          failNetwork = false;
          const store2 = window.DeepReadStore.createStore([]);
          await store2.initRemote();
          const ids = store2.getNotes().map((x) => x.id);
          if (!ids.includes('n_offline_1') || !ids.includes('n_reopen_1')) {{
            throw new Error('Missing notes after reopen: ' + JSON.stringify(ids));
          }}
          console.log('STORE_JS_OUTBOX_E2E_OK');
        }})().catch((e) => {{ console.error(e); process.exit(1); }});
        """
        out = subprocess.check_output(["node", "-e", js_script], cwd=str(ROOT), text=True)
        self.assertIn("STORE_JS_OUTBOX_E2E_OK", out)

        # Verify directly in SQLite that BOTH offline notes exist with the latest edit!
        with sqlite3.connect(self.db.db_path) as conn:
            rows = dict(conn.execute("SELECT id, content FROM notes WHERE deleted_at IS NULL").fetchall())
            self.assertEqual(rows.get("n_offline_1"), "Offline v2 rapid edit")
            self.assertEqual(rows.get("n_reopen_1"), "Created before closing tab")

    # ---------------- V3.1 Dedicated Data-Consistency Regression Tests ----------------

    def _assert_integrity_ok(self, db_path: Path | None = None):
        target = db_path or self.db.db_path
        with sqlite3.connect(target) as conn:
            res = conn.execute("PRAGMA integrity_check").fetchone()[0]
            self.assertEqual(res, "ok")

    def test_09_replace_restore_bumps_generation_and_blocks_stale_cache_migration(self):
        # Exact Codex Repro #1:
        # 1. Create Note A -> 2. Export backup -> 3. Create Note B -> 4. Replace restore
        note_a = self._make_note("n_A", "Note A kept in backup")
        note_b = self._make_note("n_B", "Note B created after backup")
        http_json(self.base, "/api/notes", "POST", note_a)

        with urllib.request.urlopen(f"{self.base}/api/backup", timeout=5) as resp:
            backup_a = json.loads(resp.read().decode("utf-8"))

        http_json(self.base, "/api/notes", "POST", note_b)

        st, rep = http_json(self.base, "/api/import", "POST", {"mode": "replace", "backup": backup_a})
        self.assertEqual(st, 200)
        self.assertEqual(rep["state"]["dbGeneration"], 2)

        # 5. Direct SQLite check: only Note A remains and db_generation == '2'
        with sqlite3.connect(self.db.db_path) as conn:
            ids = [r[0] for r in conn.execute("SELECT id FROM notes WHERE deleted_at IS NULL").fetchall()]
            gen = conn.execute("SELECT value FROM meta WHERE key='db_generation'").fetchone()[0]
            self.assertEqual(ids, ["n_A"])
            self.assertEqual(gen, "2")

        # 6a. Stale browser cache (gen=1 or legacy unversioned) tries /api/migrate with Note B -> MUST BE REJECTED (409)
        st_mig, mig_res = http_json(self.base, "/api/migrate", "POST", {
            "clientGeneration": 1,
            "notes": [note_a, note_b],
            "collections": [],
        })
        self.assertEqual(st_mig, 409)
        self.assertEqual(mig_res["code"], "stale_generation")

        st_mig_legacy, _ = http_json(self.base, "/api/migrate", "POST", {
            "notes": [note_a, note_b],
            "collections": [],
        })
        self.assertEqual(st_mig_legacy, 409)

        # 6b. Stale outbox op from gen=1 tries to re-upsert Note B -> MUST BE REJECTED (409)
        st_sync, sync_res = http_json(self.base, "/api/sync", "POST", {
            "clientGeneration": 1,
            "ops": [{"opId": "op_stale_b", "dbGeneration": 1, "entity": "note", "action": "upsert", "id": "n_B", "payload": note_b}],
        })
        self.assertEqual(st_sync, 409)
        self.assertEqual(sync_res["code"], "stale_generation")
        self.assertEqual(len(sync_res["rejected"]), 1)

        # 7. Direct SQLite check: Note B NEVER reappeared!
        with sqlite3.connect(self.db.db_path) as conn:
            ids = [r[0] for r in conn.execute("SELECT id FROM notes WHERE deleted_at IS NULL").fetchall()]
            self.assertEqual(ids, ["n_A"])
        self._assert_integrity_ok()

    def test_10_idempotent_op_replay_after_restore_and_restart(self):
        # Exact Codex Repro #2:
        # 1. Create Note A & export backup -> 2. Delete Note A via /api/sync (op_del_A)
        note_a = self._make_note("n_idem_A", "Important note A")
        http_json(self.base, "/api/notes", "POST", note_a)
        with urllib.request.urlopen(f"{self.base}/api/backup", timeout=5) as resp:
            backup_a = json.loads(resp.read().decode("utf-8"))

        del_op = {
            "opId": "op_del_A_fixed",
            "dbGeneration": 1,
            "entity": "note",
            "action": "delete",
            "id": "n_idem_A",
            "payload": {"id": "n_idem_A", "deletedAt": "2026-12-30T10:00:00Z"},
            "timestamp": "2026-12-30T10:00:00Z",
        }
        st, res = http_json(self.base, "/api/sync", "POST", {"ops": [del_op], "clientGeneration": 1})
        self.assertEqual(st, 200)
        self.assertEqual(res["applied"], ["op_del_A_fixed"])
        self.assertEqual(len(res["state"]["notes"]), 0)

        # 3. User explicitly restores Note A from backup (Merge with restoreDeleted=True, same generation!)
        st, res_restore = http_json(self.base, "/api/import", "POST", {
            "mode": "merge",
            "restoreDeleted": True,
            "backup": backup_a,
        })
        self.assertEqual(st, 200)
        self.assertEqual([n["id"] for n in res_restore["state"]["notes"]], ["n_idem_A"])

        # 4. Restart server completely to prove processed_ops persists across restarts
        self.httpd.shutdown()
        self.httpd.server_close()
        self.db = server.DeepReadDB(self.data_dir)
        self.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(self.db))
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

        # 5. Replay the EXACT same historical delete op -> MUST be treated as idempotent duplicate, NOT delete A!
        st_replay, replay_res = http_json(self.base, "/api/sync", "POST", {"ops": [del_op], "clientGeneration": 1})
        self.assertEqual(st_replay, 200)
        self.assertIn("op_del_A_fixed", replay_res["applied"])
        self.assertIn("op_del_A_fixed", replay_res["duplicates"])

        # 6. Direct SQLite verification: Note A is STILL alive and processed_ops has exactly 1 record for op_del_A_fixed
        with sqlite3.connect(self.db.db_path) as conn:
            row = conn.execute("SELECT id, content, deleted_at FROM notes WHERE id='n_idem_A'").fetchone()
            self.assertIsNotNone(row)
            self.assertIsNone(row[2])
            self.assertEqual(row[1], "Important note A")
            op_count = conn.execute("SELECT COUNT(*) FROM processed_ops WHERE op_id='op_del_A_fixed'").fetchone()[0]
            self.assertEqual(op_count, 1)
        self._assert_integrity_ok()

    def test_11_op_id_conflict_different_payload_rejected(self):
        note_1 = self._make_note("n_conf_1", "Original payload")
        op_orig = {"opId": "op_shared_id", "dbGeneration": 1, "entity": "note", "action": "upsert", "id": "n_conf_1", "payload": note_1}
        st1, _ = http_json(self.base, "/api/sync", "POST", {"ops": [op_orig], "clientGeneration": 1})
        self.assertEqual(st1, 200)

        # Submit SAME opId with DIFFERENT content -> MUST fail with HTTP 409 op_id_conflict and NOT overwrite DB
        note_tampered = self._make_note("n_conf_1", "Different content under same opId", updated_at="2026-12-30T11:00:00Z", version=2)
        op_diff = {"opId": "op_shared_id", "dbGeneration": 1, "entity": "note", "action": "upsert", "id": "n_conf_1", "payload": note_tampered}
        st2, err = http_json(self.base, "/api/sync", "POST", {"ops": [op_diff], "clientGeneration": 1})
        self.assertEqual(st2, 409)
        self.assertEqual(err["code"], "op_id_conflict")

        with sqlite3.connect(self.db.db_path) as conn:
            content = conn.execute("SELECT content FROM notes WHERE id='n_conf_1'").fetchone()[0]
            self.assertEqual(content, "Original payload")
        self._assert_integrity_ok()

    def test_12_commit_succeeded_client_lost_response_retry_safe(self):
        # Covers all entity types: note, collection, draft, progress
        ops = [
            {"opId": "op_all_col", "dbGeneration": 1, "entity": "collection", "action": "upsert", "id": "c_all", "payload": {"id": "c_all", "name": "Founders", "description": "", "createdAt": "2026-12-30T09:00:00Z", "updatedAt": "2026-12-30T09:00:00Z", "version": 1}},
            {"opId": "op_all_note", "dbGeneration": 1, "entity": "note", "action": "upsert", "id": "n_all", "payload": self._make_note("n_all", "Committed before drop")},
            {"opId": "op_all_draft", "dbGeneration": 1, "entity": "draft", "action": "upsert", "id": "ep1::seg-9", "payload": {"key": "ep1::seg-9", "draft": {"content": "Draft X", "updatedAt": "2026-12-30T09:00:00Z", "version": 1}}},
            {"opId": "op_all_prog", "dbGeneration": 1, "entity": "progress", "action": "upsert", "id": "ep1", "payload": {"episodeId": "ep1", "scrollY": 300, "percent": 45, "updatedAt": "2026-12-30T09:00:00Z", "version": 1}},
        ]
        st1, r1 = http_json(self.base, "/api/sync", "POST", {"ops": ops, "clientGeneration": 1})
        self.assertEqual(st1, 200)
        self.assertEqual(len(r1["duplicates"]), 0)

        # Client never received response and retries exact same batch
        st2, r2 = http_json(self.base, "/api/sync", "POST", {"ops": ops, "clientGeneration": 1})
        self.assertEqual(st2, 200)
        self.assertEqual(set(r2["duplicates"]), {"op_all_col", "op_all_note", "op_all_draft", "op_all_prog"})
        self.assertEqual(len(r2["state"]["notes"]), 1)
        self.assertEqual(r2["state"]["notes"][0]["version"], 1)
        self._assert_integrity_ok()

    def test_13_restore_failure_rollback_preserves_integrity(self):
        note_safe = self._make_note("n_safe", "Must survive failed restore")
        http_json(self.base, "/api/notes", "POST", note_safe)

        # Corrupt backup (bad checksum) -> rejected before any DB mutation
        bad = {"schemaVersion": 3, "checksum": "sha256:0000", "data": {"notes": [], "collections": []}}
        st, _ = http_json(self.base, "/api/import", "POST", {"mode": "replace", "backup": bad})
        self.assertEqual(st, 400)

        # Verify DB still has n_safe, generation == 1, integrity_check == ok
        with sqlite3.connect(self.db.db_path) as conn:
            ids = [r[0] for r in conn.execute("SELECT id FROM notes WHERE deleted_at IS NULL").fetchall()]
            gen = conn.execute("SELECT value FROM meta WHERE key='db_generation'").fetchone()[0]
            self.assertEqual(ids, ["n_safe"])
            self.assertEqual(gen, "1")
        self._assert_integrity_ok()

    def test_14_v2_database_online_upgrade_to_v3(self):
        v2_dir = Path(self.tmp.name) / "v2_data"
        v2_dir.mkdir()
        v2_db = v2_dir / "deepread.db"
        with sqlite3.connect(v2_db) as conn:
            conn.executescript(
                """
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO meta VALUES ('schema_version', '2');
                CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, deleted_at TEXT);
                CREATE TABLE notes (id TEXT PRIMARY KEY, type TEXT NOT NULL DEFAULT 'note', episode_id TEXT NOT NULL, episode_name TEXT NOT NULL DEFAULT '', episode_title TEXT NOT NULL DEFAULT '', episode_channel TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '', paragraph_id TEXT NOT NULL DEFAULT '', start_sec REAL NOT NULL DEFAULT 0, end_sec REAL NOT NULL DEFAULT 0, speaker TEXT NOT NULL DEFAULT '', selected_text TEXT NOT NULL DEFAULT '', selected_lang TEXT NOT NULL DEFAULT '', en_paragraph TEXT NOT NULL DEFAULT '', zh_paragraph TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]', collection_ids_json TEXT NOT NULL DEFAULT '[]', is_starred INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, deleted_at TEXT);
                CREATE TABLE drafts (draft_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, deleted_at TEXT);
                CREATE TABLE progress (episode_id TEXT PRIMARY KEY, scroll_y REAL NOT NULL DEFAULT 0, percent REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
                INSERT INTO notes (id, episode_id, content, created_at, updated_at, version) VALUES ('v2_n1', 'ep1', 'V2 note', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 3);
                INSERT INTO notes (id, episode_id, content, created_at, updated_at, version, deleted_at) VALUES ('v2_del', 'ep1', 'Deleted', '2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z', 2, '2026-06-02T00:00:00Z');
                """
            )
        upgraded = server.DeepReadDB(v2_dir)
        health = upgraded.health()
        self.assertEqual(health["schemaVersion"], 3)
        self.assertEqual(health["dbGeneration"], 1)
        state = upgraded.get_state()
        self.assertEqual([n["id"] for n in state["notes"]], ["v2_n1"])
        self.assertEqual([t["id"] for t in state["tombstones"]["notes"]], ["v2_del"])
        self._assert_integrity_ok(v2_db)

    def test_15_store_js_stale_generation_conflict_rescue_and_manual_recover(self):
        # Simulate Tab A doing Replace restore (gen 1 -> 2), while Tab B has a stale gen=1 offline edit
        js_script = f"""
        function makeMockEnv(sharedMap) {{
          return {{
            getItem: (k) => (sharedMap.has(k) ? sharedMap.get(k) : null),
            setItem: (k, v) => sharedMap.set(k, String(v)),
            removeItem: (k) => sharedMap.delete(k)
          }};
        }}
        const storageA = new Map();
        const storageB = new Map();
        let activeStorage = storageA;
        global.localStorage = {{
          getItem: (k) => activeStorage.get(k) ?? null,
          setItem: (k, v) => activeStorage.set(k, String(v)),
          removeItem: (k) => activeStorage.delete(k)
        }};
        global.location = {{ protocol: 'http:' }};
        global.window = {{ addEventListener: () => {{}} }};
        let failNetwork = false;
        const realFetch = global.fetch;
        global.fetch = (url, opts) => {{
          if (failNetwork) return Promise.reject(new Error('Offline'));
          return realFetch('{self.base}' + url, opts);
        }};
        require('./store.js');

        (async () => {{
          // Tab A creates Note A, exports backup, creates Note B
          const storeA = window.DeepReadStore.createStore([]);
          await storeA.initRemote();
          storeA.createNote({{ id: 'n_gen_A', episodeId: 'ep1', content: 'Note A' }});
          await new Promise((r) => setTimeout(r, 80));
          const backupText = await storeA.fetchFullBackupJson();
          storeA.createNote({{ id: 'n_gen_B', episodeId: 'ep1', content: 'Note B' }});
          await new Promise((r) => setTimeout(r, 80));

          // Tab B (separate stale browser profile on gen=1) goes offline and creates Note C
          activeStorage = storageB;
          const storeB = window.DeepReadStore.createStore([]);
          await storeB.initRemote();
          failNetwork = true;
          storeB.createNote({{ id: 'n_gen_C', episodeId: 'ep1', content: 'Unsynced Note C from old gen' }});
          await new Promise((r) => setTimeout(r, 60));

          // Tab A performs Replace restore back to backupText (only Note A; dbGeneration becomes 2)
          failNetwork = false;
          activeStorage = storageA;
          await storeA.importBackup(backupText, 'replace');
          if (storeA.getStorageInfo().dbGeneration !== 2) throw new Error('Expected gen=2 on Tab A');

          // Now Tab B reconnects and retries sync -> Note C must NOT auto-write to SQLite,
          // MUST be preserved in conflicts[], and Tab B must advance to gen=2!
          activeStorage = storageB;
          await storeB.retrySync();
          const infoB = storeB.getStorageInfo();
          if (infoB.dbGeneration !== 2) throw new Error('Expected Tab B to advance to gen=2, got ' + infoB.dbGeneration);
          if (infoB.conflictCount !== 1) throw new Error('Expected 1 preserved conflict, got ' + infoB.conflictCount);
          const idsBeforeRecover = storeB.getNotes().map((n) => n.id);
          if (idsBeforeRecover.includes('n_gen_C') || idsBeforeRecover.includes('n_gen_B')) {{
            throw new Error('Stale notes should not be active before manual recovery: ' + JSON.stringify(idsBeforeRecover));
          }}

          // User explicitly clicks Recover -> Note C is re-applied under gen=2 and synced to SQLite!
          const conf = storeB.getConflicts()[0];
          storeB.recoverConflict(conf.id);
          await new Promise((r) => setTimeout(r, 120));
          if (storeB.getConflicts().length !== 0) throw new Error('Conflict should clear after recovery');
          console.log('CONFLICT_RESCUE_OK');
        }})().catch((e) => {{ console.error(e); process.exit(1); }});
        """
        out = subprocess.check_output(["node", "-e", js_script], cwd=str(ROOT), text=True)
        self.assertIn("CONFLICT_RESCUE_OK", out)

        with sqlite3.connect(self.db.db_path) as conn:
            ids = sorted(r[0] for r in conn.execute("SELECT id FROM notes WHERE deleted_at IS NULL").fetchall())
            self.assertEqual(ids, ["n_gen_A", "n_gen_C"])
        self._assert_integrity_ok()

    def test_16_multi_tab_concurrent_outbox_sync_and_conflict_rules(self):
        # Two store.js instances sharing the same localStorage (simulating two tabs in one browser)
        js_script = f"""
        const shared = new Map();
        global.localStorage = {{
          getItem: (k) => (shared.has(k) ? shared.get(k) : null),
          setItem: (k, v) => shared.set(k, String(v)),
          removeItem: (k) => shared.delete(k)
        }};
        global.location = {{ protocol: 'http:' }};
        global.window = {{ addEventListener: () => {{}} }};
        let failNetwork = false;
        const realFetch = global.fetch;
        global.fetch = (url, opts) => {{
          if (failNetwork) return Promise.reject(new Error('Offline'));
          return realFetch('{self.base}' + url, opts);
        }};
        require('./store.js');

        (async () => {{
          const tabA = window.DeepReadStore.createStore([]);
          const tabB = window.DeepReadStore.createStore([]);
          await tabA.initRemote();
          await tabB.initRemote();

          // Scenario 1 & 7: Both tabs offline, create different notes simultaneously -> both must survive & sync
          failNetwork = true;
          tabA.createNote({{ id: 'n_tabA', episodeId: 'ep1', content: 'Created in Tab A' }});
          tabB.createNote({{ id: 'n_tabB', episodeId: 'ep1', content: 'Created in Tab B' }});
          await new Promise((r) => setTimeout(r, 60));

          // Reconnect & trigger concurrent retrySync from BOTH tabs at once
          failNetwork = false;
          await Promise.all([tabA.retrySync(), tabB.retrySync()]);
          await new Promise((r) => setTimeout(r, 80));

          // Scenario 3: Tab A deletes n_tabA, Tab B tries to submit stale update -> must NOT resurrect
          tabA.deleteNote('n_tabA');
          await new Promise((r) => setTimeout(r, 80));
          await fetch('/api/sync', {{
            method: 'POST',
            headers: {{ 'Content-Type': 'application/json' }},
            body: JSON.stringify({{
              clientGeneration: 1,
              ops: [{{ opId: 'op_stale_edit_after_del', dbGeneration: 1, entity: 'note', action: 'upsert', id: 'n_tabA', payload: {{ id: 'n_tabA', episodeId: 'ep1', content: 'Stale B edit', updatedAt: '2026-01-01T00:00:00Z', version: 1 }} }}]
            }})
          }});

          // Scenario 8: Draft promoted in Tab A while Tab B holds old draft -> draft stays tombstoned
          tabA.setDraft('ep1', 'seg-77', {{ content: 'Shared draft' }});
          await new Promise((r) => setTimeout(r, 60));
          tabA.createNote({{ id: 'n_from_draft', episodeId: 'ep1', paragraphId: 'seg-77', content: 'Promoted in A' }}, {{ clearDraftKey: 'ep1::seg-77' }});
          await new Promise((r) => setTimeout(r, 80));

          console.log('MULTI_TAB_UNIT_OK');
        }})().catch((e) => {{ console.error(e); process.exit(1); }});
        """
        out = subprocess.check_output(["node", "-e", js_script], cwd=str(ROOT), text=True)
        self.assertIn("MULTI_TAB_UNIT_OK", out)

        with sqlite3.connect(self.db.db_path) as conn:
            active_ids = sorted(r[0] for r in conn.execute("SELECT id FROM notes WHERE deleted_at IS NULL").fetchall())
            self.assertEqual(active_ids, ["n_from_draft", "n_tabB"])
            del_a = conn.execute("SELECT deleted_at FROM notes WHERE id='n_tabA'").fetchone()[0]
            self.assertIsNotNone(del_a)
            draft_del = conn.execute("SELECT deleted_at FROM drafts WHERE draft_key='ep1::seg-77'").fetchone()[0]
            self.assertIsNotNone(draft_del)
        self._assert_integrity_ok()


if __name__ == "__main__":
    unittest.main(verbosity=2)
