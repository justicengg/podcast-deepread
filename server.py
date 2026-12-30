#!/usr/bin/env python3
"""Local-first server for Podcast DeepRead (V3.1).

Features:
- Serves static reader files (index.html, app.js, style.css, etc.)
- SQLite (WAL mode) Schema v3 with automatic v1/v2 -> v3 online migration
- Database generation tracking (db_generation) to block stale-cache / stale-outbox replays after Replace restore
- Persistent operation idempotency log (processed_ops) with payload hash conflict detection
- Soft-delete tombstones & versioned conflict resolution (prevents deleted item resurrection)
- Atomic /api/sync Outbox batch transaction endpoint (including atomic draft -> note promotion)
- Full Backup v3 (notes, collections, drafts, progress, tombstones, dbGeneration) with SHA-256 checksum & v1/v2 compatibility
- Rolling automatic JSON backups with visible status & failure reporting
- RFC 7233 HTTP Range streaming for local podcast audio files (/api/audio?id=...)

Zero external dependencies — Python 3.10+ standard library only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import re
import sqlite3
import threading
import urllib.parse
import webbrowser
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
SCHEMA_VERSION = 3
BACKUP_INTERVAL_SECONDS = 600
MAX_BACKUPS = 20
MAX_PROCESSED_OPS = 5000


class SyncConflictError(Exception):
    """Raised when a sync or migration request violates idempotency or generation rules."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _normalize_for_canonical(obj: Any) -> Any:
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, float) and obj.is_integer():
        return int(obj)
    if isinstance(obj, dict):
        return {k: _normalize_for_canonical(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_normalize_for_canonical(v) for v in obj]
    return obj


def canonical_json(obj: Any) -> str:
    return json.dumps(_normalize_for_canonical(obj), ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def compute_checksum(data_obj: Any) -> str:
    digest = hashlib.sha256(canonical_json(data_obj).encode("utf-8")).hexdigest()
    return f"sha256:{digest}"


def compute_op_hash(op: dict[str, Any]) -> str:
    """Deterministic SHA-256 hash of an operation's semantic content for idempotency conflict detection."""
    semantic = {
        "entity": str(op.get("entity", "")),
        "action": str(op.get("action", "")),
        "id": str(op.get("id", "")),
        "payload": op.get("payload") if op.get("payload") is not None else {},
    }
    return compute_checksum(semantic)


def is_newer_version(
    inc_updated: str,
    inc_version: int,
    cur_updated: str,
    cur_version: int,
) -> bool:
    if inc_updated > cur_updated:
        return True
    if inc_updated < cur_updated:
        return False
    return inc_version > cur_version


def parse_data_js_episodes() -> list[dict[str, Any]]:
    """Read local data.js (or fallback demo-data.js) to resolve authorized audio paths."""
    for filename in ("data.js", "demo-data.js"):
        path = ROOT / filename
        if not path.is_file():
            continue
        raw = path.read_text(encoding="utf-8").strip()
        match = re.search(r"window\.EPISODES\s*=\s*(\[.*\])\s*;?\s*$", raw, flags=re.S)
        if not match:
            continue
        try:
            data = json.loads(match.group(1))
            if isinstance(data, list):
                return data
        except json.JSONDecodeError:
            continue
    return []


def resolve_audio_path(episode_id: str) -> Path | None:
    """Resolve an episode's local audio file path strictly from data.js."""
    if not episode_id:
        return None
    for ep in parse_data_js_episodes():
        if str(ep.get("id", "")) != episode_id:
            continue
        audio_ref = str(ep.get("audio", "")).strip()
        if not audio_ref:
            return None
        if audio_ref.startswith("file://"):
            parsed = urllib.parse.urlparse(audio_ref)
            file_path = Path(urllib.parse.unquote(parsed.path))
        else:
            p = Path(audio_ref)
            file_path = p if p.is_absolute() else (ROOT / p)
        if file_path.is_file():
            return file_path.resolve()
    return None


class DeepReadDB:
    """Thread-safe SQLite v2 store with WAL durability, tombstones, and verified backups."""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir.resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir = self.data_dir / "backups"
        self.backups_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "deepread.db"
        self._lock = threading.RLock()
        self._last_backup_ts = 0.0
        self._last_backup_at = ""
        self._last_backup_error = ""
        self._init_and_migrate_db()
        self._load_last_backup_info()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    def _table_columns(self, conn: sqlite3.Connection, table: str) -> set[str]:
        return {r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}

    def _init_and_migrate_db(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS meta (
                        key TEXT PRIMARY KEY,
                        value TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS collections (
                        id TEXT PRIMARY KEY,
                        name TEXT NOT NULL,
                        description TEXT NOT NULL DEFAULT '',
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        version INTEGER NOT NULL DEFAULT 1,
                        deleted_at TEXT
                    );
                    CREATE TABLE IF NOT EXISTS notes (
                        id TEXT PRIMARY KEY,
                        type TEXT NOT NULL DEFAULT 'note',
                        episode_id TEXT NOT NULL,
                        episode_name TEXT NOT NULL DEFAULT '',
                        episode_title TEXT NOT NULL DEFAULT '',
                        episode_channel TEXT NOT NULL DEFAULT '',
                        source_url TEXT NOT NULL DEFAULT '',
                        paragraph_id TEXT NOT NULL DEFAULT '',
                        start_sec REAL NOT NULL DEFAULT 0,
                        end_sec REAL NOT NULL DEFAULT 0,
                        speaker TEXT NOT NULL DEFAULT '',
                        selected_text TEXT NOT NULL DEFAULT '',
                        selected_lang TEXT NOT NULL DEFAULT '',
                        en_paragraph TEXT NOT NULL DEFAULT '',
                        zh_paragraph TEXT NOT NULL DEFAULT '',
                        content TEXT NOT NULL DEFAULT '',
                        tags_json TEXT NOT NULL DEFAULT '[]',
                        collection_ids_json TEXT NOT NULL DEFAULT '[]',
                        is_starred INTEGER NOT NULL DEFAULT 0,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        version INTEGER NOT NULL DEFAULT 1,
                        deleted_at TEXT
                    );
                    CREATE INDEX IF NOT EXISTS idx_notes_episode ON notes(episode_id);
                    CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);
                    CREATE TABLE IF NOT EXISTS drafts (
                        draft_key TEXT PRIMARY KEY,
                        payload_json TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        version INTEGER NOT NULL DEFAULT 1,
                        deleted_at TEXT
                    );
                    CREATE TABLE IF NOT EXISTS progress (
                        episode_id TEXT PRIMARY KEY,
                        scroll_y REAL NOT NULL DEFAULT 0,
                        percent REAL NOT NULL DEFAULT 0,
                        updated_at TEXT NOT NULL,
                        version INTEGER NOT NULL DEFAULT 1
                    );
                    CREATE TABLE IF NOT EXISTS processed_ops (
                        op_id TEXT PRIMARY KEY,
                        db_generation INTEGER NOT NULL,
                        entity TEXT NOT NULL,
                        action TEXT NOT NULL,
                        target_id TEXT NOT NULL DEFAULT '',
                        payload_hash TEXT NOT NULL,
                        status TEXT NOT NULL DEFAULT 'applied',
                        processed_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_processed_ops_time ON processed_ops(processed_at DESC);
                    """
                )

                conn.execute("BEGIN IMMEDIATE")
                # Online Schema v1/v2 -> v3 migration for existing databases
                for table in ("notes", "collections", "drafts"):
                    cols = self._table_columns(conn, table)
                    if "version" not in cols:
                        conn.execute(f"ALTER TABLE {table} ADD COLUMN version INTEGER NOT NULL DEFAULT 1")
                    if "deleted_at" not in cols:
                        conn.execute(f"ALTER TABLE {table} ADD COLUMN deleted_at TEXT")
                prog_cols = self._table_columns(conn, "progress")
                if "version" not in prog_cols:
                    conn.execute("ALTER TABLE progress ADD COLUMN version INTEGER NOT NULL DEFAULT 1")

                conn.execute(
                    "INSERT INTO meta(key, value) VALUES('schema_version', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (str(SCHEMA_VERSION),),
                )
                conn.execute(
                    "INSERT OR IGNORE INTO meta(key, value) VALUES('db_generation', '1')"
                )
                conn.execute(
                    "INSERT OR IGNORE INTO meta(key, value) VALUES('updated_at', ?)",
                    (now_iso(),),
                )
                conn.execute("COMMIT")
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def _get_generation_conn(self, conn: sqlite3.Connection) -> int:
        row = conn.execute("SELECT value FROM meta WHERE key='db_generation'").fetchone()
        try:
            return max(1, int(row["value"])) if row else 1
        except (TypeError, ValueError):
            return 1

    def _bump_generation_conn(self, conn: sqlite3.Connection) -> int:
        next_gen = self._get_generation_conn(conn) + 1
        conn.execute(
            "INSERT INTO meta(key, value) VALUES('db_generation', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (str(next_gen),),
        )
        return next_gen

    def _prune_processed_ops_conn(self, conn: sqlite3.Connection) -> None:
        count = conn.execute("SELECT COUNT(*) FROM processed_ops").fetchone()[0]
        if count > MAX_PROCESSED_OPS:
            excess = count - MAX_PROCESSED_OPS
            conn.execute(
                """
                DELETE FROM processed_ops
                WHERE op_id IN (
                    SELECT op_id FROM processed_ops
                    ORDER BY processed_at ASC
                    LIMIT ?
                )
                """,
                (excess,),
            )

    def _load_last_backup_info(self) -> None:
        backups = sorted(self.backups_dir.glob("deepread-backup-*.json"))
        if backups:
            latest = backups[-1]
            self._last_backup_ts = latest.stat().st_mtime
            self._last_backup_at = (
                datetime.fromtimestamp(self._last_backup_ts, tz=timezone.utc)
                .isoformat()
                .replace("+00:00", "Z")
            )

    def _touch(self, conn: sqlite3.Connection) -> str:
        ts = now_iso()
        conn.execute(
            "INSERT INTO meta(key, value) VALUES('updated_at', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (ts,),
        )
        return ts

    def _row_to_note(self, row: sqlite3.Row) -> dict[str, Any]:
        obj = {
            "id": row["id"],
            "type": row["type"],
            "episodeId": row["episode_id"],
            "episodeName": row["episode_name"],
            "episodeTitle": row["episode_title"],
            "episodeChannel": row["episode_channel"],
            "sourceUrl": row["source_url"],
            "paragraphId": row["paragraph_id"],
            "start": row["start_sec"],
            "end": row["end_sec"],
            "speaker": row["speaker"],
            "selectedText": row["selected_text"],
            "selectedLang": row["selected_lang"],
            "enParagraph": row["en_paragraph"],
            "zhParagraph": row["zh_paragraph"],
            "content": row["content"],
            "tags": json.loads(row["tags_json"] or "[]"),
            "collectionIds": json.loads(row["collection_ids_json"] or "[]"),
            "isStarred": bool(row["is_starred"]),
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "version": int(row["version"] or 1),
        }
        if row["deleted_at"]:
            obj["deletedAt"] = row["deleted_at"]
        return obj

    def _row_to_collection(self, row: sqlite3.Row) -> dict[str, Any]:
        obj = {
            "id": row["id"],
            "name": row["name"],
            "description": row["description"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "version": int(row["version"] or 1),
        }
        if row["deleted_at"]:
            obj["deletedAt"] = row["deleted_at"]
        return obj

    def _get_state_conn(self, conn: sqlite3.Connection, include_tombstones: bool = True) -> dict[str, Any]:
        active_notes = []
        note_tombstones = []
        for r in conn.execute("SELECT * FROM notes ORDER BY created_at DESC").fetchall():
            if r["deleted_at"]:
                note_tombstones.append(
                    {"id": r["id"], "deletedAt": r["deleted_at"], "updatedAt": r["updated_at"], "version": int(r["version"] or 1)}
                )
            else:
                active_notes.append(self._row_to_note(r))

        active_cols = []
        col_tombstones = []
        for r in conn.execute("SELECT * FROM collections ORDER BY created_at ASC").fetchall():
            if r["deleted_at"]:
                col_tombstones.append(
                    {"id": r["id"], "deletedAt": r["deleted_at"], "updatedAt": r["updated_at"], "version": int(r["version"] or 1)}
                )
            else:
                active_cols.append(self._row_to_collection(r))

        active_drafts: dict[str, Any] = {}
        draft_tombstones = []
        for r in conn.execute("SELECT draft_key, payload_json, updated_at, version, deleted_at FROM drafts").fetchall():
            if r["deleted_at"]:
                draft_tombstones.append(
                    {"key": r["draft_key"], "deletedAt": r["deleted_at"], "updatedAt": r["updated_at"], "version": int(r["version"] or 1)}
                )
            else:
                try:
                    payload = json.loads(r["payload_json"] or "{}")
                    payload["updatedAt"] = r["updated_at"]
                    payload["version"] = int(r["version"] or 1)
                    active_drafts[r["draft_key"]] = payload
                except json.JSONDecodeError:
                    pass

        progress: dict[str, Any] = {}
        for r in conn.execute("SELECT episode_id, scroll_y, percent, updated_at, version FROM progress").fetchall():
            progress[r["episode_id"]] = {
                "scrollY": r["scroll_y"],
                "percent": r["percent"],
                "updatedAt": r["updated_at"],
                "version": int(r["version"] or 1),
            }

        meta_row = conn.execute("SELECT value FROM meta WHERE key='updated_at'").fetchone()
        updated_at = meta_row["value"] if meta_row else now_iso()
        db_gen = self._get_generation_conn(conn)

        result: dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "dbGeneration": db_gen,
            "updatedAt": updated_at,
            "notes": active_notes,
            "collections": active_cols,
            "drafts": active_drafts,
            "progress": progress,
        }
        if include_tombstones:
            result["tombstones"] = {
                "notes": note_tombstones,
                "collections": col_tombstones,
                "drafts": draft_tombstones,
            }
        return result

    def get_state(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                return self._get_state_conn(conn, include_tombstones=True)
            finally:
                conn.close()

    def health(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                notes_count = conn.execute("SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL").fetchone()[0]
                cols_count = conn.execute("SELECT COUNT(*) FROM collections WHERE deleted_at IS NULL").fetchone()[0]
                drafts_count = conn.execute("SELECT COUNT(*) FROM drafts WHERE deleted_at IS NULL").fetchone()[0]
                ops_count = conn.execute("SELECT COUNT(*) FROM processed_ops").fetchone()[0]
                schema_row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
                return {
                    "ok": True,
                    "storage": "sqlite",
                    "schemaVersion": int(schema_row["value"]) if schema_row else SCHEMA_VERSION,
                    "dbGeneration": self._get_generation_conn(conn),
                    "processedOpsCount": ops_count,
                    "dbPath": str(self.db_path),
                    "backupsDir": str(self.backups_dir),
                    "notesCount": notes_count,
                    "collectionsCount": cols_count,
                    "draftsCount": drafts_count,
                    "lastBackupAt": self._last_backup_at,
                    "lastBackupError": self._last_backup_error,
                }
            finally:
                conn.close()

    # ---------------- Versioned Upsert & Tombstone Primitives ----------------
    def _upsert_note_conn(
        self,
        conn: sqlite3.Connection,
        n: dict[str, Any],
        *,
        allow_resurrect: bool = False,
        force: bool = False,
    ) -> str:
        """Returns 'added', 'updated', 'skipped', 'skipped_deleted', or 'conflict_stale'."""
        nid = str(n.get("id", "")).strip()
        if not nid:
            return "skipped"
        now = now_iso()
        inc_updated = str(n.get("updatedAt") or now)
        inc_version = int(n.get("version") or 1)
        inc_deleted = n.get("deletedAt") or None
        tags = n.get("tags") if isinstance(n.get("tags"), list) else []
        col_ids = n.get("collectionIds") if isinstance(n.get("collectionIds"), list) else []
        inc_content = str(n.get("content", ""))
        inc_tags_json = json.dumps(tags, ensure_ascii=False)
        inc_cols_json = json.dumps(col_ids, ensure_ascii=False)

        existing = conn.execute(
            "SELECT updated_at, version, deleted_at, content, tags_json, collection_ids_json FROM notes WHERE id = ?",
            (nid,),
        ).fetchone()

        if existing and not force:
            cur_updated = existing["updated_at"]
            cur_version = int(existing["version"] or 1)
            cur_deleted = existing["deleted_at"]

            # Never resurrect a tombstoned note during normal sync/migration
            if cur_deleted and not inc_deleted and not allow_resurrect:
                return "skipped_deleted"
            if not cur_deleted and inc_deleted:
                if inc_updated < cur_updated and inc_version <= cur_version:
                    return "skipped"
            elif cur_deleted and inc_deleted:
                if not is_newer_version(inc_updated, inc_version, cur_updated, cur_version):
                    return "skipped"
            elif not cur_deleted and not inc_deleted:
                if not is_newer_version(inc_updated, inc_version, cur_updated, cur_version):
                    if (
                        existing["content"] != inc_content
                        or existing["tags_json"] != inc_tags_json
                        or existing["collection_ids_json"] != inc_cols_json
                    ):
                        return "conflict_stale"
                    return "skipped"

        next_version = max(inc_version, (int(existing["version"] or 1) if existing else 0))
        if existing and not force and next_version <= int(existing["version"] or 1):
            next_version = int(existing["version"] or 1) + 1

        conn.execute(
            """
            INSERT INTO notes (
                id, type, episode_id, episode_name, episode_title, episode_channel,
                source_url, paragraph_id, start_sec, end_sec, speaker, selected_text,
                selected_lang, en_paragraph, zh_paragraph, content, tags_json,
                collection_ids_json, is_starred, created_at, updated_at, version, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                type=excluded.type,
                episode_id=excluded.episode_id,
                episode_name=excluded.episode_name,
                episode_title=excluded.episode_title,
                episode_channel=excluded.episode_channel,
                source_url=excluded.source_url,
                paragraph_id=excluded.paragraph_id,
                start_sec=excluded.start_sec,
                end_sec=excluded.end_sec,
                speaker=excluded.speaker,
                selected_text=excluded.selected_text,
                selected_lang=excluded.selected_lang,
                en_paragraph=excluded.en_paragraph,
                zh_paragraph=excluded.zh_paragraph,
                content=excluded.content,
                tags_json=excluded.tags_json,
                collection_ids_json=excluded.collection_ids_json,
                is_starred=excluded.is_starred,
                updated_at=excluded.updated_at,
                version=excluded.version,
                deleted_at=excluded.deleted_at
            """,
            (
                nid,
                str(n.get("type", "note")),
                str(n.get("episodeId", "")),
                str(n.get("episodeName", "")),
                str(n.get("episodeTitle", "")),
                str(n.get("episodeChannel", "")),
                str(n.get("sourceUrl", "")),
                str(n.get("paragraphId", "")),
                float(n.get("start", 0) or 0),
                float(n.get("end", 0) or 0),
                str(n.get("speaker", "")),
                str(n.get("selectedText", "")),
                str(n.get("selectedLang", "")),
                str(n.get("enParagraph", "")),
                str(n.get("zhParagraph", "")),
                str(n.get("content", "")),
                json.dumps(tags, ensure_ascii=False),
                json.dumps(col_ids, ensure_ascii=False),
                1 if n.get("isStarred") else 0,
                str(n.get("createdAt") or now),
                inc_updated,
                next_version,
                inc_deleted,
            ),
        )
        return "updated" if existing else "added"

    def _tombstone_note_conn(self, conn: sqlite3.Connection, note_id: str, deleted_at: str | None = None) -> bool:
        ts = deleted_at or now_iso()
        existing = conn.execute(
            "SELECT updated_at, version, deleted_at FROM notes WHERE id = ?", (note_id,)
        ).fetchone()
        if existing:
            if existing["deleted_at"] and existing["deleted_at"] >= ts:
                return False
            next_v = int(existing["version"] or 1) + 1
            next_u = max(existing["updated_at"], ts)
            conn.execute(
                "UPDATE notes SET deleted_at = ?, updated_at = ?, version = ? WHERE id = ?",
                (ts, next_u, next_v, note_id),
            )
            return True
        # Insert tombstone stub so stale caches cannot resurrect an ID deleted before sync
        conn.execute(
            """
            INSERT INTO notes (id, type, episode_id, created_at, updated_at, version, deleted_at)
            VALUES (?, 'note', '', ?, ?, 1, ?)
            """,
            (note_id, ts, ts, ts),
        )
        return True

    def _upsert_collection_conn(
        self,
        conn: sqlite3.Connection,
        c: dict[str, Any],
        *,
        allow_resurrect: bool = False,
        force: bool = False,
    ) -> str:
        cid = str(c.get("id", "")).strip()
        name = str(c.get("name", "")).strip()
        if not cid or not name:
            return "skipped"
        now = now_iso()
        inc_updated = str(c.get("updatedAt") or now)
        inc_version = int(c.get("version") or 1)
        inc_deleted = c.get("deletedAt") or None

        existing = conn.execute(
            "SELECT updated_at, version, deleted_at FROM collections WHERE id = ?", (cid,)
        ).fetchone()
        if existing and not force:
            if existing["deleted_at"] and not inc_deleted and not allow_resurrect:
                return "skipped"
            if not is_newer_version(inc_updated, inc_version, existing["updated_at"], int(existing["version"] or 1)):
                return "skipped"

        next_version = max(inc_version, (int(existing["version"] or 1) if existing else 0))
        if existing and not force and next_version <= int(existing["version"] or 1):
            next_version = int(existing["version"] or 1) + 1

        conn.execute(
            """
            INSERT INTO collections (id, name, description, created_at, updated_at, version, deleted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                description=excluded.description,
                updated_at=excluded.updated_at,
                version=excluded.version,
                deleted_at=excluded.deleted_at
            """,
            (
                cid,
                name,
                str(c.get("description", "")).strip(),
                str(c.get("createdAt") or now),
                inc_updated,
                next_version,
                inc_deleted,
            ),
        )
        return "updated" if existing else "added"

    def _tombstone_collection_conn(
        self, conn: sqlite3.Connection, col_id: str, deleted_at: str | None = None
    ) -> bool:
        ts = deleted_at or now_iso()
        existing = conn.execute(
            "SELECT updated_at, version, deleted_at FROM collections WHERE id = ?", (col_id,)
        ).fetchone()
        if existing:
            if existing["deleted_at"] and existing["deleted_at"] >= ts:
                return False
            next_v = int(existing["version"] or 1) + 1
            next_u = max(existing["updated_at"], ts)
            conn.execute(
                "UPDATE collections SET deleted_at = ?, updated_at = ?, version = ? WHERE id = ?",
                (ts, next_u, next_v, col_id),
            )
        else:
            conn.execute(
                """
                INSERT INTO collections (id, name, description, created_at, updated_at, version, deleted_at)
                VALUES (?, '', '', ?, ?, 1, ?)
                """,
                (col_id, ts, ts, ts),
            )
        # Strip deleted collection from active notes cleanly
        rows = conn.execute(
            "SELECT id, collection_ids_json, version FROM notes WHERE deleted_at IS NULL"
        ).fetchall()
        for row in rows:
            cids = json.loads(row["collection_ids_json"] or "[]")
            if col_id in cids:
                updated = [x for x in cids if x != col_id]
                conn.execute(
                    "UPDATE notes SET collection_ids_json = ?, updated_at = ?, version = ? WHERE id = ?",
                    (json.dumps(updated, ensure_ascii=False), ts, int(row["version"] or 1) + 1, row["id"]),
                )
        return True

    def _upsert_draft_conn(
        self,
        conn: sqlite3.Connection,
        draft_key: str,
        payload: dict[str, Any],
        *,
        allow_resurrect: bool = False,
        force: bool = False,
    ) -> str:
        if not draft_key:
            return "skipped"
        now = now_iso()
        inc_updated = str(payload.get("updatedAt") or now)
        inc_version = int(payload.get("version") or 1)

        existing = conn.execute(
            "SELECT updated_at, version, deleted_at FROM drafts WHERE draft_key = ?", (draft_key,)
        ).fetchone()
        if existing and not force:
            cur_updated = existing["updated_at"]
            cur_version = int(existing["version"] or 1)
            cur_deleted = existing["deleted_at"]
            if cur_deleted and not allow_resurrect:
                # Only allow a genuinely newer draft (user started typing a brand-new draft AFTER the old one was cleared/promoted)
                if inc_updated <= cur_deleted:
                    return "skipped"
            elif not cur_deleted:
                if not is_newer_version(inc_updated, inc_version, cur_updated, cur_version):
                    return "skipped"

        next_version = max(inc_version, (int(existing["version"] or 1) if existing else 0))
        if existing and not force and next_version <= int(existing["version"] or 1):
            next_version = int(existing["version"] or 1) + 1

        clean_payload = {
            "selectedText": str(payload.get("selectedText", "")),
            "selectedLang": str(payload.get("selectedLang", "")),
            "content": str(payload.get("content", "")),
            "tagsText": str(payload.get("tagsText", "")),
            "collectionIds": payload.get("collectionIds") if isinstance(payload.get("collectionIds"), list) else [],
            "updatedAt": inc_updated,
            "version": next_version,
        }
        conn.execute(
            """
            INSERT INTO drafts (draft_key, payload_json, updated_at, version, deleted_at)
            VALUES (?, ?, ?, ?, NULL)
            ON CONFLICT(draft_key) DO UPDATE SET
                payload_json=excluded.payload_json,
                updated_at=excluded.updated_at,
                version=excluded.version,
                deleted_at=NULL
            """,
            (draft_key, json.dumps(clean_payload, ensure_ascii=False), inc_updated, next_version),
        )
        return "updated" if existing else "added"

    def _tombstone_draft_conn(
        self, conn: sqlite3.Connection, draft_key: str, deleted_at: str | None = None
    ) -> bool:
        if not draft_key:
            return False
        ts = deleted_at or now_iso()
        existing = conn.execute(
            "SELECT updated_at, version, deleted_at FROM drafts WHERE draft_key = ?", (draft_key,)
        ).fetchone()
        if existing:
            if existing["deleted_at"] and existing["deleted_at"] >= ts:
                return False
            next_v = int(existing["version"] or 1) + 1
            next_u = max(existing["updated_at"], ts)
            conn.execute(
                "UPDATE drafts SET payload_json = '{}', deleted_at = ?, updated_at = ?, version = ? WHERE draft_key = ?",
                (ts, next_u, next_v, draft_key),
            )
            return True
        conn.execute(
            "INSERT INTO drafts (draft_key, payload_json, updated_at, version, deleted_at) VALUES (?, '{}', ?, 1, ?)",
            (draft_key, ts, ts),
        )
        return True

    def _upsert_progress_conn(
        self,
        conn: sqlite3.Connection,
        episode_id: str,
        scroll_y: float,
        percent: float,
        updated_at: str | None = None,
        version: int = 1,
        force: bool = False,
    ) -> str:
        if not episode_id:
            return "skipped"
        inc_updated = updated_at or now_iso()
        existing = conn.execute(
            "SELECT updated_at, version FROM progress WHERE episode_id = ?", (episode_id,)
        ).fetchone()
        if existing and not force:
            if not is_newer_version(inc_updated, version, existing["updated_at"], int(existing["version"] or 1)):
                return "skipped"
        next_v = max(version, (int(existing["version"] or 1) + 1 if existing else 1))
        conn.execute(
            """
            INSERT INTO progress (episode_id, scroll_y, percent, updated_at, version)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(episode_id) DO UPDATE SET
                scroll_y=excluded.scroll_y,
                percent=excluded.percent,
                updated_at=excluded.updated_at,
                version=excluded.version
            """,
            (episode_id, float(scroll_y or 0), float(percent or 0), inc_updated, next_v),
        )
        return "updated" if existing else "added"

    # ---------------- Public Transactional Operations ----------------
    def apply_sync_ops(
        self, ops: list[dict[str, Any]], client_generation: int | None = None
    ) -> dict[str, Any]:
        """Apply an ordered Outbox batch inside a single atomic SQLite transaction
        with persistent opId idempotency, payload-hash conflict detection, and db_generation guards.
        """
        applied_ids: list[str] = []
        duplicate_ids: list[str] = []
        rejected: list[dict[str, Any]] = []
        conflicts: list[dict[str, Any]] = []
        mutated_primary = False

        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                current_gen = self._get_generation_conn(conn)

                for op in ops:
                    if not isinstance(op, dict):
                        continue
                    op_id = str(op.get("opId", "")).strip()
                    entity = str(op.get("entity", "")).strip()
                    action = str(op.get("action", "")).strip()
                    target_id = str(op.get("id", "")).strip()
                    payload = op.get("payload") if isinstance(op.get("payload"), dict) else {}
                    ts = str(op.get("timestamp") or now_iso())
                    op_hash = compute_op_hash(op)

                    # 1. Persistent idempotency check (must run BEFORE generation check so replayed
                    #    already-processed ops are always recognized as idempotent duplicates or opId conflicts)
                    if op_id:
                        prev = conn.execute(
                            "SELECT payload_hash, db_generation, status FROM processed_ops WHERE op_id = ?",
                            (op_id,),
                        ).fetchone()
                        if prev:
                            if prev["payload_hash"] != op_hash:
                                raise SyncConflictError(
                                    "op_id_conflict",
                                    f"Operation ID '{op_id}' was already processed with different content",
                                    {
                                        "opId": op_id,
                                        "dbGeneration": current_gen,
                                        "expectedHash": prev["payload_hash"],
                                        "receivedHash": op_hash,
                                    },
                                )
                            applied_ids.append(op_id)
                            duplicate_ids.append(op_id)
                            continue

                    # 2. Database generation check (reject stale-generation ops after Replace restore)
                    raw_gen = op.get("dbGeneration") if op.get("dbGeneration") is not None else client_generation
                    op_gen: int | None = None
                    if raw_gen is not None:
                        try:
                            op_gen = int(raw_gen)
                        except (TypeError, ValueError):
                            op_gen = -1

                    if (op_gen is not None and op_gen != current_gen) or (op_gen is None and current_gen > 1):
                        rejected.append(
                            {
                                "opId": op_id,
                                "code": "stale_generation",
                                "expectedGeneration": current_gen,
                                "receivedGeneration": op_gen,
                                "entity": entity,
                                "action": action,
                                "id": target_id,
                                "op": op,
                            }
                        )
                        continue

                    # 3. Execute mutation inside the same transaction
                    op_status = "applied"
                    if entity == "note" and action == "upsert":
                        res = self._upsert_note_conn(conn, payload)
                        if res == "conflict_stale":
                            op_status = "conflict_stale"
                            conflicts.append(
                                {
                                    "opId": op_id,
                                    "code": "version_conflict",
                                    "entity": "note",
                                    "id": str(payload.get("id") or target_id),
                                    "message": "Concurrent edit conflict: server holds a newer version of this note.",
                                    "op": op,
                                }
                            )
                        elif res in ("added", "updated"):
                            mutated_primary = True
                    elif entity == "note" and action == "createFromDraft":
                        note_payload = payload.get("note") or {}
                        draft_key = str(payload.get("draftKey") or "")
                        res = self._upsert_note_conn(conn, note_payload)
                        if draft_key:
                            self._tombstone_draft_conn(conn, draft_key, deleted_at=ts)
                        if res in ("added", "updated"):
                            mutated_primary = True
                    elif entity == "note" and action == "delete":
                        nid = str(target_id or payload.get("id") or "")
                        if self._tombstone_note_conn(conn, nid, deleted_at=ts):
                            mutated_primary = True
                    elif entity == "collection" and action == "upsert":
                        res = self._upsert_collection_conn(conn, payload)
                        if res in ("added", "updated"):
                            mutated_primary = True
                    elif entity == "collection" and action == "delete":
                        cid = str(target_id or payload.get("id") or "")
                        if self._tombstone_collection_conn(conn, cid, deleted_at=ts):
                            mutated_primary = True
                    elif entity == "draft" and action == "upsert":
                        dkey = str(target_id or payload.get("key") or "")
                        self._upsert_draft_conn(conn, dkey, payload.get("draft") or payload)
                    elif entity == "draft" and action == "delete":
                        dkey = str(target_id or payload.get("key") or "")
                        self._tombstone_draft_conn(conn, dkey, deleted_at=ts)
                    elif entity == "progress" and action == "upsert":
                        ep_id = str(target_id or payload.get("episodeId") or "")
                        self._upsert_progress_conn(
                            conn,
                            ep_id,
                            float(payload.get("scrollY", 0) or 0),
                            float(payload.get("percent", 0) or 0),
                            updated_at=str(payload.get("updatedAt") or ts),
                            version=int(payload.get("version") or 1),
                        )

                    # 4. Persist processed_ops record in the SAME transaction
                    if op_id:
                        conn.execute(
                            """
                            INSERT INTO processed_ops (
                                op_id, db_generation, entity, action, target_id,
                                payload_hash, status, processed_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (op_id, current_gen, entity, action, target_id, op_hash, op_status, now_iso()),
                        )
                        applied_ids.append(op_id)

                if applied_ids:
                    self._touch(conn)
                    self._prune_processed_ops_conn(conn)
                conn.execute("COMMIT")
                state = self._get_state_conn(conn, include_tombstones=True)
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

        if mutated_primary:
            self.maybe_auto_backup()
        return {
            "applied": applied_ids,
            "duplicates": duplicate_ids,
            "rejected": rejected,
            "conflicts": conflicts,
            "dbGeneration": state["dbGeneration"],
            "state": state,
        }

    def upsert_note(self, note: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                self._upsert_note_conn(conn, note)
                self._touch(conn)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()
        self.maybe_auto_backup()
        return note

    def delete_note(self, note_id: str) -> bool:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                deleted = self._tombstone_note_conn(conn, note_id)
                self._touch(conn)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()
        if deleted:
            self.maybe_auto_backup()
        return deleted

    def upsert_collection(self, col: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                self._upsert_collection_conn(conn, col)
                self._touch(conn)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()
        self.maybe_auto_backup()
        return col

    def delete_collection(self, col_id: str) -> bool:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                deleted = self._tombstone_collection_conn(conn, col_id)
                self._touch(conn)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()
        if deleted:
            self.maybe_auto_backup()
        return deleted

    def set_draft(self, draft_key: str, payload: dict[str, Any] | None) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                if payload is None:
                    self._tombstone_draft_conn(conn, draft_key)
                else:
                    self._upsert_draft_conn(conn, draft_key, payload)
                self._touch(conn)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    def set_progress(self, episode_id: str, scroll_y: float, percent: float) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                self._upsert_progress_conn(conn, episode_id, scroll_y, percent)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    # ---------------- Full Backup v2, Validation & Transactional Restore ----------------
    def validate_and_unpack_backup(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Accept both v2 ({data, checksum}) and v1 ({notes, collections, ...}) payloads."""
        if not isinstance(payload, dict):
            raise ValueError("Backup payload must be a JSON object")

        if "data" in payload and isinstance(payload["data"], dict):
            data = payload["data"]
            expected_checksum = payload.get("checksum")
            if expected_checksum:
                actual = compute_checksum(data)
                if actual != expected_checksum:
                    raise ValueError("Backup integrity check failed (checksum mismatch)")
        else:
            if not isinstance(payload.get("notes"), list) and not isinstance(payload.get("collections"), list):
                raise ValueError("Invalid backup: missing notes or collections")
            data = payload

        notes = data.get("notes") if isinstance(data.get("notes"), list) else []
        collections = data.get("collections") if isinstance(data.get("collections"), list) else []
        drafts = data.get("drafts") if isinstance(data.get("drafts"), dict) else {}
        progress = data.get("progress") if isinstance(data.get("progress"), dict) else {}
        tombstones = data.get("tombstones") if isinstance(data.get("tombstones"), dict) else {}

        return {
            "notes": notes,
            "collections": collections,
            "drafts": drafts,
            "progress": progress,
            "tombstones": {
                "notes": tombstones.get("notes") if isinstance(tombstones.get("notes"), list) else [],
                "collections": tombstones.get("collections") if isinstance(tombstones.get("collections"), list) else [],
                "drafts": tombstones.get("drafts") if isinstance(tombstones.get("drafts"), list) else [],
            },
        }

    def merge_or_replace(
        self,
        payload: dict[str, Any],
        mode: str = "merge",
        *,
        restore_deleted: bool = False,
        create_safety_snapshot: bool = True,
        enforce_generation: bool = False,
        client_generation: int | None = None,
    ) -> dict[str, Any]:
        unpacked = self.validate_and_unpack_backup(payload)
        incoming_notes = unpacked["notes"]
        incoming_cols = unpacked["collections"]
        incoming_drafts = unpacked["drafts"]
        incoming_progress = unpacked["progress"]
        incoming_tombstones = unpacked["tombstones"]

        if create_safety_snapshot and mode == "replace":
            self.write_backup(prefix="pre-replace")

        counts: dict[str, Any] = {
            "mode": mode,
            "notesAdded": 0,
            "notesUpdated": 0,
            "collectionsAdded": 0,
            "collectionsUpdated": 0,
            "draftsAdded": 0,
            "draftsUpdated": 0,
            "progressUpdated": 0,
            "dbGeneration": 1,
        }

        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                current_gen = self._get_generation_conn(conn)

                if enforce_generation:
                    parsed_gen: int | None = None
                    if client_generation is not None:
                        try:
                            parsed_gen = int(client_generation)
                        except (TypeError, ValueError):
                            parsed_gen = -1
                    if current_gen > 1 and (parsed_gen is None or parsed_gen < current_gen):
                        raise SyncConflictError(
                            "stale_generation",
                            "Automatic migration rejected: browser cache belongs to an older database generation after a full Replace restore.",
                            {
                                "expectedGeneration": current_gen,
                                "receivedGeneration": parsed_gen,
                                "dbGeneration": current_gen,
                            },
                        )

                if mode == "replace":
                    conn.execute("DELETE FROM notes")
                    conn.execute("DELETE FROM collections")
                    conn.execute("DELETE FROM drafts")
                    conn.execute("DELETE FROM progress")
                    # Intentionally keep processed_ops intact so historical opId replays remain idempotent

                    for col in incoming_cols:
                        res = self._upsert_collection_conn(conn, col, allow_resurrect=True, force=True)
                        if res == "added":
                            counts["collectionsAdded"] += 1
                    for note in incoming_notes:
                        res = self._upsert_note_conn(conn, note, allow_resurrect=True, force=True)
                        if res == "added":
                            counts["notesAdded"] += 1
                    for dkey, dval in incoming_drafts.items():
                        if isinstance(dval, dict):
                            res = self._upsert_draft_conn(conn, dkey, dval, allow_resurrect=True, force=True)
                            if res == "added":
                                counts["draftsAdded"] += 1
                    for ep_id, pval in incoming_progress.items():
                        if isinstance(pval, dict):
                            self._upsert_progress_conn(
                                conn,
                                ep_id,
                                float(pval.get("scrollY", 0) or 0),
                                float(pval.get("percent", 0) or 0),
                                updated_at=pval.get("updatedAt"),
                                version=int(pval.get("version") or 1),
                                force=True,
                            )
                            counts["progressUpdated"] += 1
                    # Preserve tombstones from backup as well
                    for t in incoming_tombstones["collections"]:
                        if t.get("id"):
                            self._tombstone_collection_conn(conn, str(t["id"]), deleted_at=t.get("deletedAt"))
                    for t in incoming_tombstones["notes"]:
                        if t.get("id"):
                            self._tombstone_note_conn(conn, str(t["id"]), deleted_at=t.get("deletedAt"))
                    for t in incoming_tombstones["drafts"]:
                        if t.get("key"):
                            self._tombstone_draft_conn(conn, str(t["key"]), deleted_at=t.get("deletedAt"))

                    counts["dbGeneration"] = self._bump_generation_conn(conn)
                else:
                    # Apply incoming tombstones first (unless user explicitly requested restoring deleted items)
                    if not restore_deleted:
                        for t in incoming_tombstones["collections"]:
                            if t.get("id"):
                                self._tombstone_collection_conn(conn, str(t["id"]), deleted_at=t.get("deletedAt"))
                        for t in incoming_tombstones["notes"]:
                            if t.get("id"):
                                self._tombstone_note_conn(conn, str(t["id"]), deleted_at=t.get("deletedAt"))
                        for t in incoming_tombstones["drafts"]:
                            if t.get("key"):
                                self._tombstone_draft_conn(conn, str(t["key"]), deleted_at=t.get("deletedAt"))

                    for col in incoming_cols:
                        res = self._upsert_collection_conn(conn, col, allow_resurrect=restore_deleted)
                        if res == "added":
                            counts["collectionsAdded"] += 1
                        elif res == "updated":
                            counts["collectionsUpdated"] += 1

                    for note in incoming_notes:
                        res = self._upsert_note_conn(conn, note, allow_resurrect=restore_deleted)
                        if res == "added":
                            counts["notesAdded"] += 1
                        elif res == "updated":
                            counts["notesUpdated"] += 1

                    for dkey, dval in incoming_drafts.items():
                        if isinstance(dval, dict):
                            res = self._upsert_draft_conn(conn, dkey, dval, allow_resurrect=restore_deleted)
                            if res == "added":
                                counts["draftsAdded"] += 1
                            elif res == "updated":
                                counts["draftsUpdated"] += 1

                    for ep_id, pval in incoming_progress.items():
                        if isinstance(pval, dict):
                            res = self._upsert_progress_conn(
                                conn,
                                ep_id,
                                float(pval.get("scrollY", 0) or 0),
                                float(pval.get("percent", 0) or 0),
                                updated_at=pval.get("updatedAt"),
                                version=int(pval.get("version") or 1),
                            )
                            if res in ("added", "updated"):
                                counts["progressUpdated"] += 1
                    counts["dbGeneration"] = current_gen

                self._touch(conn)
                conn.execute("COMMIT")
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

        self.write_backup()
        return counts

    def export_backup_json(self) -> str:
        state = self.get_state()
        data_obj = {
            "notes": state["notes"],
            "collections": state["collections"],
            "drafts": state["drafts"],
            "progress": state["progress"],
            "tombstones": state.get("tombstones", {"notes": [], "collections": [], "drafts": []}),
        }
        tomb_count = (
            len(data_obj["tombstones"]["notes"])
            + len(data_obj["tombstones"]["collections"])
            + len(data_obj["tombstones"]["drafts"])
        )
        return json.dumps(
            {
                "app": "Podcast DeepRead",
                "schemaVersion": SCHEMA_VERSION,
                "dbGeneration": state["dbGeneration"],
                "exportedAt": now_iso(),
                "stats": {
                    "notes": len(data_obj["notes"]),
                    "collections": len(data_obj["collections"]),
                    "drafts": len(data_obj["drafts"]),
                    "progress": len(data_obj["progress"]),
                    "tombstones": tomb_count,
                },
                "checksum": compute_checksum(data_obj),
                "data": data_obj,
            },
            ensure_ascii=False,
            indent=2,
        )

    def write_backup(self, prefix: str = "deepread-backup") -> Path:
        with self._lock:
            try:
                stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
                target = self.backups_dir / f"{prefix}-{stamp}.json"
                tmp = target.with_suffix(".json.tmp")
                tmp.write_text(self.export_backup_json(), encoding="utf-8")
                tmp.replace(target)
                self._last_backup_ts = target.stat().st_mtime
                self._last_backup_at = now_iso()
                self._last_backup_error = ""
                regular = sorted(self.backups_dir.glob("deepread-backup-*.json"))
                for old in regular[:-MAX_BACKUPS]:
                    try:
                        old.unlink()
                    except OSError:
                        pass
                return target
            except OSError as exc:
                self._last_backup_error = str(exc)
                raise

    def maybe_auto_backup(self) -> None:
        now_ts = datetime.now().timestamp()
        if now_ts - self._last_backup_ts >= BACKUP_INTERVAL_SECONDS:
            try:
                self.write_backup()
            except OSError:
                pass


def make_handler(db: DeepReadDB):
    class DeepReadHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT), **kwargs)

        def log_message(self, format: str, *args) -> None:
            return

        def _send_json(self, data: Any, status: int = 200) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def _serve_audio_range(self, episode_id: str) -> None:
            audio_path = resolve_audio_path(episode_id)
            if not audio_path:
                self.send_error(HTTPStatus.NOT_FOUND, "Audio file not found")
                return
            file_size = audio_path.stat().st_size
            ctype, _ = mimetypes.guess_type(str(audio_path))
            if audio_path.suffix.lower() == ".m4a":
                ctype = "audio/mp4"
            ctype = ctype or "application/octet-stream"

            range_header = self.headers.get("Range")
            start = 0
            end = file_size - 1
            status = HTTPStatus.OK

            if range_header and range_header.startswith("bytes="):
                spec = range_header[6:].split(",")[0].strip()
                m = re.match(r"^(\d*)-(\d*)$", spec)
                if not m:
                    self.send_error(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    return
                r_start, r_end = m.group(1), m.group(2)
                if r_start == "" and r_end == "":
                    self.send_error(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    return
                if r_start == "":
                    suffix = int(r_end)
                    start = max(0, file_size - suffix)
                    end = file_size - 1
                else:
                    start = int(r_start)
                    end = int(r_end) if r_end else file_size - 1
                if start >= file_size or end < start:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.end_headers()
                    return
                end = min(end, file_size - 1)
                status = HTTPStatus.PARTIAL_CONTENT

            chunk_len = end - start + 1
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(chunk_len))
            if status == HTTPStatus.PARTIAL_CONTENT:
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            if self.command == "HEAD":
                return

            with audio_path.open("rb") as fh:
                fh.seek(start)
                remaining = chunk_len
                while remaining > 0:
                    buf = fh.read(min(65536, remaining))
                    if not buf:
                        break
                    try:
                        self.wfile.write(buf)
                    except (BrokenPipeError, ConnectionResetError):
                        break
                    remaining -= len(buf)

        def do_HEAD(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/audio":
                qs = urllib.parse.parse_qs(parsed.query)
                self._serve_audio_range((qs.get("id") or [""])[0])
                return
            super().do_HEAD()

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path == "/api/health":
                self._send_json(db.health())
                return
            if path == "/api/state":
                self._send_json(db.get_state())
                return
            if path == "/api/backup":
                try:
                    db.write_backup()
                except OSError as exc:
                    self._send_json({"ok": False, "error": f"Backup write failed: {exc}"}, 500)
                    return
                body = db.export_backup_json().encode("utf-8")
                filename = f"podcast-deepread-backup-{datetime.now().strftime('%Y-%m-%d')}.json"
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if path == "/api/audio":
                qs = urllib.parse.parse_qs(parsed.query)
                self._serve_audio_range((qs.get("id") or [""])[0])
                return

            clean = path.lstrip("/")
            if clean.startswith("user_data") or clean.startswith("."):
                self.send_error(HTTPStatus.FORBIDDEN)
                return
            super().do_GET()

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            try:
                body = self._read_json()
                if path == "/api/sync":
                    ops = body.get("ops")
                    if not isinstance(ops, list):
                        raise ValueError("Missing ops array")
                    client_gen = body.get("clientGeneration")
                    res = db.apply_sync_ops(ops, client_generation=client_gen)
                    status = 409 if res["rejected"] else 200
                    self._send_json(
                        {
                            "ok": not bool(res["rejected"]),
                            "code": "stale_generation" if res["rejected"] else "ok",
                            "applied": res["applied"],
                            "duplicates": res["duplicates"],
                            "rejected": res["rejected"],
                            "conflicts": res["conflicts"],
                            "dbGeneration": res["dbGeneration"],
                            "state": res["state"],
                            "health": db.health(),
                        },
                        status,
                    )
                    return
                if path == "/api/notes":
                    self._send_json({"ok": True, "note": db.upsert_note(body), "health": db.health()}, 201)
                    return
                if path == "/api/collections":
                    self._send_json({"ok": True, "collection": db.upsert_collection(body), "health": db.health()}, 201)
                    return
                if path == "/api/migrate":
                    # Normal migration strictly respects tombstones AND database generation
                    client_gen = body.get("clientGeneration")
                    res = db.merge_or_replace(
                        body,
                        mode="merge",
                        restore_deleted=False,
                        create_safety_snapshot=False,
                        enforce_generation=True,
                        client_generation=client_gen,
                    )
                    self._send_json({"ok": True, "result": res, "state": db.get_state(), "health": db.health()})
                    return
                if path == "/api/import":
                    mode = "replace" if body.get("mode") == "replace" else "merge"
                    restore_deleted = bool(body.get("restoreDeleted"))
                    backup_payload = body.get("backup") if isinstance(body.get("backup"), dict) else body
                    res = db.merge_or_replace(backup_payload, mode=mode, restore_deleted=restore_deleted)
                    self._send_json({"ok": True, "result": res, "state": db.get_state(), "health": db.health()})
                    return
                if path == "/api/backup":
                    backup_path = db.write_backup()
                    self._send_json({"ok": True, "backupFile": backup_path.name, "health": db.health()})
                    return
                self.send_error(HTTPStatus.NOT_FOUND)
            except SyncConflictError as exc:
                self._send_json(
                    {
                        "ok": False,
                        "code": exc.code,
                        "error": str(exc),
                        **exc.details,
                        "state": db.get_state(),
                        "health": db.health(),
                    },
                    409,
                )
            except (ValueError, json.JSONDecodeError) as exc:
                self._send_json({"ok": False, "error": str(exc)}, 400)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)

        def do_PUT(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            try:
                body = self._read_json()
                if path.startswith("/api/notes/"):
                    note_id = urllib.parse.unquote(path[len("/api/notes/"):])
                    body["id"] = note_id
                    self._send_json({"ok": True, "note": db.upsert_note(body), "health": db.health()})
                    return
                if path.startswith("/api/collections/"):
                    col_id = urllib.parse.unquote(path[len("/api/collections/"):])
                    body["id"] = col_id
                    self._send_json({"ok": True, "collection": db.upsert_collection(body), "health": db.health()})
                    return
                if path == "/api/drafts":
                    key = str(body.get("key", ""))
                    if not key:
                        raise ValueError("Missing draft key")
                    db.set_draft(key, body.get("draft"))
                    self._send_json({"ok": True})
                    return
                if path == "/api/progress":
                    ep_id = str(body.get("episodeId", ""))
                    if not ep_id:
                        raise ValueError("Missing episodeId")
                    db.set_progress(ep_id, body.get("scrollY", 0), body.get("percent", 0))
                    self._send_json({"ok": True})
                    return
                self.send_error(HTTPStatus.NOT_FOUND)
            except (ValueError, json.JSONDecodeError) as exc:
                self._send_json({"ok": False, "error": str(exc)}, 400)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)

        def do_DELETE(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            try:
                if path.startswith("/api/notes/"):
                    note_id = urllib.parse.unquote(path[len("/api/notes/"):])
                    self._send_json({"ok": True, "deleted": db.delete_note(note_id), "health": db.health()})
                    return
                if path.startswith("/api/collections/"):
                    col_id = urllib.parse.unquote(path[len("/api/collections/"):])
                    self._send_json({"ok": True, "deleted": db.delete_collection(col_id), "health": db.health()})
                    return
                if path == "/api/drafts":
                    qs = urllib.parse.parse_qs(parsed.query)
                    key = (qs.get("key") or [""])[0]
                    if key:
                        db.set_draft(key, None)
                    self._send_json({"ok": True})
                    return
                self.send_error(HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 500)

    return DeepReadHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Start Podcast DeepRead local server (V3)")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=ROOT / "user_data",
        help="Directory for SQLite database and automatic JSON backups (default: ./user_data)",
    )
    parser.add_argument("--no-open", action="store_true", help="Do not auto-open browser")
    args = parser.parse_args()

    db = DeepReadDB(args.data_dir)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(db))
    url = f"http://{args.host}:{args.port}/"
    print(f"Podcast DeepRead V3 running at {url}")
    print(f"Local SQLite database (v{SCHEMA_VERSION}): {db.db_path}")
    print(f"Automatic JSON backups: {db.backups_dir}")
    print("Press Ctrl+C to stop.")

    if not args.no_open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Podcast DeepRead...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
