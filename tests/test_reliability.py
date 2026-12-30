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

        # Export full backup v2
        req = urllib.request.Request(f"{self.base}/api/backup")
        with urllib.request.urlopen(req, timeout=5) as resp:
            backup_raw = resp.read().decode("utf-8")
        backup = json.loads(backup_raw)
        self.assertEqual(backup["schemaVersion"], 2)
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

        # Replace restore creates pre-replace safety snapshot and restores all 4 entity classes
        st, res3 = http_json(self.base, "/api/import", "POST", {"mode": "replace", "backup": backup})
        self.assertEqual(st, 200)
        self.assertEqual(res3["state"]["progress"]["ep1"]["percent"], 68)
        self.assertEqual(res3["state"]["drafts"]["ep1::seg-2"]["content"], "Pending draft")
        safety_files = list((self.data_dir / "backups").glob("pre-replace-*.json"))
        self.assertGreaterEqual(len(safety_files), 1)

    def test_07_legacy_v1_sqlite_upgrade_and_v1_backup_compat(self):
        # Create a v1 SQLite database manually without version/deleted_at columns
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
        self.assertEqual(health["schemaVersion"], 2)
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
