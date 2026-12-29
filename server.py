#!/usr/bin/env python3
"""Local-first server for Podcast DeepRead.

Features:
- Serves static reader files (index.html, app.js, style.css, etc.)
- Persists notes, highlights, bookmarks, collections, drafts, and reading progress in SQLite (WAL mode)
- Automatic rolling JSON backups in user_data/backups/
- Lossless migration endpoint from browser localStorage
- RFC 7233 HTTP Range streaming for local podcast audio files (/api/audio?id=...)

Zero external dependencies — Python 3.10+ standard library only.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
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
SCHEMA_VERSION = 1
BACKUP_INTERVAL_SECONDS = 600  # auto-backup at most once every 10 minutes on writes
MAX_BACKUPS = 20


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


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
    """Thread-safe SQLite store with WAL durability and rolling JSON backups."""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir.resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir = self.data_dir / "backups"
        self.backups_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "deepread.db"
        self._lock = threading.RLock()
        self._last_backup_ts = 0.0
        self._last_backup_at = ""
        self._init_db()
        self._load_last_backup_info()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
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
                    updated_at TEXT NOT NULL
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
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_notes_episode ON notes(episode_id);
                CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);
                CREATE TABLE IF NOT EXISTS drafts (
                    draft_key TEXT PRIMARY KEY,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS progress (
                    episode_id TEXT PRIMARY KEY,
                    scroll_y REAL NOT NULL DEFAULT 0,
                    percent REAL NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL
                );
                """
            )
            conn.execute(
                "INSERT OR IGNORE INTO meta(key, value) VALUES('schema_version', ?)",
                (str(SCHEMA_VERSION),),
            )
            conn.execute(
                "INSERT OR IGNORE INTO meta(key, value) VALUES('updated_at', ?)",
                (now_iso(),),
            )

    def _load_last_backup_info(self) -> None:
        backups = sorted(self.backups_dir.glob("deepread-backup-*.json"))
        if backups:
            latest = backups[-1]
            self._last_backup_ts = latest.stat().st_mtime
            self._last_backup_at = datetime.fromtimestamp(
                self._last_backup_ts, tz=timezone.utc
            ).isoformat().replace("+00:00", "Z")

    def _touch(self, conn: sqlite3.Connection) -> str:
        ts = now_iso()
        conn.execute(
            "INSERT INTO meta(key, value) VALUES('updated_at', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (ts,),
        )
        return ts

    def _row_to_note(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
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
        }

    def _row_to_collection(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "name": row["name"],
            "description": row["description"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def get_state(self) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            notes = [
                self._row_to_note(r)
                for r in conn.execute("SELECT * FROM notes ORDER BY created_at DESC").fetchall()
            ]
            collections = [
                self._row_to_collection(r)
                for r in conn.execute("SELECT * FROM collections ORDER BY created_at ASC").fetchall()
            ]
            drafts: dict[str, Any] = {}
            for r in conn.execute("SELECT draft_key, payload_json FROM drafts").fetchall():
                try:
                    drafts[r["draft_key"]] = json.loads(r["payload_json"])
                except json.JSONDecodeError:
                    pass
            progress: dict[str, Any] = {}
            for r in conn.execute("SELECT episode_id, scroll_y, percent, updated_at FROM progress").fetchall():
                progress[r["episode_id"]] = {
                    "scrollY": r["scroll_y"],
                    "percent": r["percent"],
                    "updatedAt": r["updated_at"],
                }
            meta_row = conn.execute("SELECT value FROM meta WHERE key='updated_at'").fetchone()
            updated_at = meta_row["value"] if meta_row else now_iso()
            return {
                "schemaVersion": SCHEMA_VERSION,
                "updatedAt": updated_at,
                "notes": notes,
                "collections": collections,
                "drafts": drafts,
                "progress": progress,
            }

    def health(self) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            notes_count = conn.execute("SELECT COUNT(*) FROM notes").fetchone()[0]
            cols_count = conn.execute("SELECT COUNT(*) FROM collections").fetchone()[0]
            return {
                "ok": True,
                "storage": "sqlite",
                "dbPath": str(self.db_path),
                "backupsDir": str(self.backups_dir),
                "notesCount": notes_count,
                "collectionsCount": cols_count,
                "lastBackupAt": self._last_backup_at,
            }

    def _upsert_note_conn(self, conn: sqlite3.Connection, n: dict[str, Any]) -> None:
        now = now_iso()
        tags = n.get("tags") if isinstance(n.get("tags"), list) else []
        col_ids = n.get("collectionIds") if isinstance(n.get("collectionIds"), list) else []
        conn.execute(
            """
            INSERT INTO notes (
                id, type, episode_id, episode_name, episode_title, episode_channel,
                source_url, paragraph_id, start_sec, end_sec, speaker, selected_text,
                selected_lang, en_paragraph, zh_paragraph, content, tags_json,
                collection_ids_json, is_starred, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                updated_at=excluded.updated_at
            """,
            (
                str(n["id"]),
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
                str(n.get("updatedAt") or now),
            ),
        )

    def _upsert_collection_conn(self, conn: sqlite3.Connection, c: dict[str, Any]) -> None:
        now = now_iso()
        conn.execute(
            """
            INSERT INTO collections (id, name, description, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                description=excluded.description,
                updated_at=excluded.updated_at
            """,
            (
                str(c["id"]),
                str(c.get("name", "")).strip(),
                str(c.get("description", "")).strip(),
                str(c.get("createdAt") or now),
                str(c.get("updatedAt") or now),
            ),
        )

    def upsert_note(self, note: dict[str, Any]) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            self._upsert_note_conn(conn, note)
            self._touch(conn)
        self.maybe_auto_backup()
        return note

    def delete_note(self, note_id: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM notes WHERE id = ?", (note_id,))
            self._touch(conn)
            deleted = cur.rowcount > 0
        if deleted:
            self.maybe_auto_backup()
        return deleted

    def upsert_collection(self, col: dict[str, Any]) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            self._upsert_collection_conn(conn, col)
            self._touch(conn)
        self.maybe_auto_backup()
        return col

    def delete_collection(self, col_id: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM collections WHERE id = ?", (col_id,))
            if cur.rowcount > 0:
                rows = conn.execute("SELECT id, collection_ids_json FROM notes").fetchall()
                for row in rows:
                    cids = json.loads(row["collection_ids_json"] or "[]")
                    if col_id in cids:
                        updated = [x for x in cids if x != col_id]
                        conn.execute(
                            "UPDATE notes SET collection_ids_json = ? WHERE id = ?",
                            (json.dumps(updated, ensure_ascii=False), row["id"]),
                        )
                self._touch(conn)
                deleted = True
            else:
                deleted = False
        if deleted:
            self.maybe_auto_backup()
        return deleted

    def set_draft(self, draft_key: str, payload: dict[str, Any] | None) -> None:
        with self._lock, self._connect() as conn:
            if payload is None:
                conn.execute("DELETE FROM drafts WHERE draft_key = ?", (draft_key,))
            else:
                conn.execute(
                    """
                    INSERT INTO drafts (draft_key, payload_json, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(draft_key) DO UPDATE SET
                        payload_json=excluded.payload_json,
                        updated_at=excluded.updated_at
                    """,
                    (draft_key, json.dumps(payload, ensure_ascii=False), now_iso()),
                )

    def set_progress(self, episode_id: str, scroll_y: float, percent: float) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO progress (episode_id, scroll_y, percent, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(episode_id) DO UPDATE SET
                    scroll_y=excluded.scroll_y,
                    percent=excluded.percent,
                    updated_at=excluded.updated_at
                """,
                (episode_id, float(scroll_y), float(percent), now_iso()),
            )

    def merge_or_replace(self, payload: dict[str, Any], mode: str = "merge") -> dict[str, Any]:
        incoming_notes = payload.get("notes") if isinstance(payload.get("notes"), list) else []
        incoming_cols = payload.get("collections") if isinstance(payload.get("collections"), list) else []
        incoming_drafts = payload.get("drafts") if isinstance(payload.get("drafts"), dict) else {}

        if mode == "replace":
            # Safety snapshot before destructive replace
            self.write_backup(prefix="pre-replace")

        notes_added = 0
        notes_updated = 0
        cols_added = 0
        drafts_added = 0

        with self._lock, self._connect() as conn:
            if mode == "replace":
                conn.execute("DELETE FROM notes")
                conn.execute("DELETE FROM collections")
                for col in incoming_cols:
                    if col.get("id") and col.get("name"):
                        self._upsert_collection_conn(conn, col)
                        cols_added += 1
                for note in incoming_notes:
                    if note.get("id"):
                        self._upsert_note_conn(conn, note)
                        notes_added += 1
            else:
                existing_cols = {
                    r["id"]: r["updated_at"]
                    for r in conn.execute("SELECT id, updated_at FROM collections").fetchall()
                }
                for col in incoming_cols:
                    cid = str(col.get("id", ""))
                    if not cid or not str(col.get("name", "")).strip():
                        continue
                    if cid not in existing_cols:
                        self._upsert_collection_conn(conn, col)
                        existing_cols[cid] = str(col.get("updatedAt") or now_iso())
                        cols_added += 1

                existing_notes = {
                    r["id"]: r["updated_at"]
                    for r in conn.execute("SELECT id, updated_at FROM notes").fetchall()
                }
                for note in incoming_notes:
                    nid = str(note.get("id", ""))
                    if not nid:
                        continue
                    if nid not in existing_notes:
                        self._upsert_note_conn(conn, note)
                        existing_notes[nid] = str(note.get("updatedAt") or now_iso())
                        notes_added += 1
                    else:
                        inc_upd = str(note.get("updatedAt") or "")
                        if inc_upd > existing_notes[nid]:
                            self._upsert_note_conn(conn, note)
                            existing_notes[nid] = inc_upd
                            notes_updated += 1

                existing_drafts = {
                    r["draft_key"]: r["updated_at"]
                    for r in conn.execute("SELECT draft_key, updated_at FROM drafts").fetchall()
                }
                for dkey, dval in incoming_drafts.items():
                    if not isinstance(dval, dict):
                        continue
                    if dkey not in existing_drafts:
                        conn.execute(
                            "INSERT OR REPLACE INTO drafts(draft_key, payload_json, updated_at) VALUES(?, ?, ?)",
                            (dkey, json.dumps(dval, ensure_ascii=False), str(dval.get("updatedAt") or now_iso())),
                        )
                        drafts_added += 1

            self._touch(conn)

        self.write_backup()
        return {
            "mode": mode,
            "notesAdded": notes_added,
            "notesUpdated": notes_updated,
            "collectionsAdded": cols_added,
            "draftsAdded": drafts_added,
        }

    def export_backup_json(self) -> str:
        state = self.get_state()
        return json.dumps(
            {
                "app": "Podcast DeepRead",
                "schemaVersion": SCHEMA_VERSION,
                "exportedAt": now_iso(),
                "notes": state["notes"],
                "collections": state["collections"],
            },
            ensure_ascii=False,
            indent=2,
        )

    def write_backup(self, prefix: str = "deepread-backup") -> Path:
        with self._lock:
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            target = self.backups_dir / f"{prefix}-{stamp}.json"
            tmp = target.with_suffix(".json.tmp")
            tmp.write_text(self.export_backup_json(), encoding="utf-8")
            tmp.replace(target)
            self._last_backup_ts = target.stat().st_mtime
            self._last_backup_at = now_iso()
            # Keep only the latest MAX_BACKUPS regular snapshots
            regular = sorted(self.backups_dir.glob("deepread-backup-*.json"))
            for old in regular[:-MAX_BACKUPS]:
                try:
                    old.unlink()
                except OSError:
                    pass
            return target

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
            # Keep server stdout concise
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
                db.write_backup()
                body = db.export_backup_json().encode("utf-8")
                filename = f"podcast-deepread-notes-{datetime.now().strftime('%Y-%m-%d')}.json"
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

            # Block direct web access to user_data/ or private files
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
                if path == "/api/notes":
                    self._send_json({"ok": True, "note": db.upsert_note(body)}, 201)
                    return
                if path == "/api/collections":
                    self._send_json({"ok": True, "collection": db.upsert_collection(body)}, 201)
                    return
                if path == "/api/migrate":
                    res = db.merge_or_replace(body, mode="merge")
                    self._send_json({"ok": True, "result": res, "state": db.get_state()})
                    return
                if path == "/api/import":
                    mode = "replace" if body.get("mode") == "replace" else "merge"
                    res = db.merge_or_replace(body, mode=mode)
                    self._send_json({"ok": True, "result": res, "state": db.get_state()})
                    return
                if path == "/api/backup":
                    backup_path = db.write_backup()
                    self._send_json({"ok": True, "backupFile": backup_path.name, "health": db.health()})
                    return
                self.send_error(HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 400)

        def do_PUT(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            try:
                body = self._read_json()
                if path.startswith("/api/notes/"):
                    note_id = urllib.parse.unquote(path[len("/api/notes/"):])
                    body["id"] = note_id
                    self._send_json({"ok": True, "note": db.upsert_note(body)})
                    return
                if path.startswith("/api/collections/"):
                    col_id = urllib.parse.unquote(path[len("/api/collections/"):])
                    body["id"] = col_id
                    self._send_json({"ok": True, "collection": db.upsert_collection(body)})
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
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, 400)

        def do_DELETE(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            try:
                if path.startswith("/api/notes/"):
                    note_id = urllib.parse.unquote(path[len("/api/notes/"):])
                    self._send_json({"ok": True, "deleted": db.delete_note(note_id)})
                    return
                if path.startswith("/api/collections/"):
                    col_id = urllib.parse.unquote(path[len("/api/collections/"):])
                    self._send_json({"ok": True, "deleted": db.delete_collection(col_id)})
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
                self._send_json({"ok": False, "error": str(exc)}, 400)

    return DeepReadHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Start Podcast DeepRead local server")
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
    print(f"Podcast DeepRead running at {url}")
    print(f"Local SQLite database: {db.db_path}")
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
