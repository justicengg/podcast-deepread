# Podcast DeepRead

A local-first, bilingual podcast reader and deep-reading note system for sustained reading and listening. 面向深度阅读者的本地优先播客双语精读阅读器与笔记系统。

## Features

### Bilingual Reading & Audio
- Parallel English–Chinese paragraphs with optical size/gray balance, divider-free proximity rhythm, and single-language (`English` / `Chinese`) modes.
- **Container-Query adaptive bilingual layout (V3)**: Automatically switches from side-by-side columns to a comfortable stacked layout whenever `#libraryView`'s actual reading width is `<= 760px` (e.g. when widening the sidebar or on `976×768` viewports), plus a manual `Auto layout` / `Side-by-side` / `Stacked` selector.
- Two-level **Person / Folder → Episodes** directory tree with rounded L-shaped branch connectors, publish date/duration/reading progress metadata, independent scrolling with a restrained `6px` hover-reveal scrollbar, pinned storage footer, persisted folder states, and a drag-to-resize sidebar (`210px–420px`).
- Timestamp-linked audio playback with RFC 7233 HTTP `Range` seeking, playback speed controls, and optional follow-along scrolling.
- Warm Paper, Light, and Dark themes, adjustable typography, and focus mode.

### Deep-Reading Notes System (V3)
- **Durable local SQLite v2 persistence & Outbox sync**: Run `python3 server.py` (or `./start.sh`) to store all notes, highlights, bookmarks, collections, drafts, reading progress, and deletion tombstones in `user_data/deepread.db` (SQLite WAL mode) with automatic rolling JSON backups in `user_data/backups/`.
- **Strict 4-state sync & offline recovery**: All mutations flow through a persisted local Outbox queue (`deepread-outbox-v2`) with per-entity coalescing and atomic server transactions (`POST /api/sync`). The sidebar footer clearly distinguishes `Saving…`, `Local SQLite · Saved`, `Pending sync (N)`, and `Sync failed (N) · Retry`—a write is only marked Saved after SQLite commits. Unsynced edits survive browser close/reload and recover automatically.
- **Deletion tombstones & conflict resolution**: Soft-delete tombstones (`deleted_at` + `version`) prevent deleted notes, highlights, collections, or drafts from reappearing during stale cache migrations or multi-tab sync. Promoting a draft to a formal note executes atomically (`createFromDraft`) so the old draft never returns.
- **Full Backup v2 with integrity verification**: Exports notes, collections, drafts, reading progress, and tombstones with a `sha256` checksum. Supports Merge restore (respecting tombstones by default, with an explicit *"Also restore items previously deleted"* option), Replace restore (with automatic `pre-replace` safety snapshots), v1 backup backward compatibility, and visible last-backup timestamps/error alerts.
- **In-place audio playback inside Notes**: Click any timestamp in the Notes workspace to audition the original audio directly without leaving Notes—preserving search queries, filters, expanded context, and scroll position.
- **Bidirectional navigation**: Click `Source ↗` on a note to jump straight to the exact transcript paragraph, then click `← Back to …` in the top banner to restore your exact Notes search, filters, and scroll position.
- **Low-friction capture**: Select any English or Chinese passage for `Highlight` / `Note` / `Save`, or press `N` while reading to open the inline composer below the current paragraph. Drafts auto-save to SQLite and restore across reloads.

## Quick start (Recommended — Local SQLite & Range Audio)

Requires Python 3.10+ (standard library only, zero external packages):

```sh
python3 server.py
# Or: ./start.sh
```

This starts the local server at `http://127.0.0.1:8765/`, opens it in your browser, stores notes in `user_data/deepread.db`, writes rolling JSON backups to `user_data/backups/`, and streams local audio with full HTTP `Range` seeking. Existing V2 SQLite databases (`schema_version = 1`) are upgraded online to Schema v2 without losing any data.

You can also open `index.html` directly via `file://` without starting the server (notes fall back to browser `localStorage`).

## Importing your own materials

Organize your local library either flat (one subfolder per episode) or grouped into two levels by person/topic:

```text
my-library/
  Alex Karp/
    episode-01/
      source.json
      transcript_bilingual.md
      original_audio.m4a
    episode-02/
      ...
  Jensen Huang/
    episode-01/
      ...
```

Example `source.json`:

```json
{"id":"episode-01","group":"Alex Karp","date":"2025-11-12","name":"访谈简短主题","title":"Full English Interview Title","channel":"My Podcast","duration":60,"audio_file":"original_audio.m4a"}
```

- `id` (optional): defaults to the folder name; keeps note links stable if you rename folders.
- `group` (optional): automatically inferred from the parent folder name in two-level libraries.
- `date` (optional): publish date (`YYYY-MM` or `YYYY-MM-DD`, also reads `published_at` / `upload_date`; omitted cleanly if missing—never fabricated).
- `name`: concise topic title displayed in the sidebar; `title` holds the full English title (shown in the reading header and sidebar tooltip).

Each Markdown section in `transcript_bilingual.md` contains a heading, English text, and Chinese translation separated by blank lines:

```markdown
### 00:00:00 – 00:00:30 · Speaker

An English paragraph.

一段中文译文。
```

Run:

```sh
python3 build.py /absolute/path/to/my-library
```

`build.py` writes gitignored `data.js` and assigns a deterministic **stable paragraph ID** (`seg-<rounded_start>-<fnv1a8>`) derived from the start timestamp and normalized English opening text. Re-importing revised translations preserves existing note links.

## Data storage, migration, testing & privacy

- Audio, transcripts, imported `data.js`, and `user_data/` (SQLite database and automatic JSON backups) stay strictly on your machine and are ignored by git.
- When switching from `file://` (`localStorage`) to `python3 server.py` (`http://127.0.0.1:8765`), any existing browser notes are merged idempotently via `POST /api/migrate` (respecting SQLite tombstones). To migrate notes from a different browser or origin, export a full JSON backup from **Backup & restore** in the old browser and import it (Merge or Replace mode) in the new one.
- Run the automated V3 data-reliability regression suite (isolated temporary SQLite DB, zero impact on `user_data/`):
  ```sh
  python3 tests/test_reliability.py -v
  ```
- See [DESIGN.md](DESIGN.md) for V3 Schema v2, Outbox sync, tombstone conflict resolution, and layout design details.

## License

MIT.

## Podcast transcription skill

The [podcast-deep-reader skill](skills/podcast-deep-reader/SKILL.md) covers authorized audio acquisition, local Whisper transcription, timestamped exports, translation batches, and reader import.
