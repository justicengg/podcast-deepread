# Podcast DeepRead

A local-first, bilingual podcast reader and deep-reading note system for sustained reading and listening. 面向深度阅读者的本地优先播客双语精读阅读器与笔记系统。

## Features

### Bilingual Reading & Audio
- Parallel English–Chinese paragraphs with optical size/gray balance, divider-free proximity rhythm, and single-language (`English` / `Chinese`) modes.
- Two-level **Person / Folder → Episodes** directory tree with rounded L-shaped branch connectors, publish date/duration/reading progress metadata, persisted folder states, and a drag-to-resize sidebar (`210px–420px`).
- Timestamp-linked audio playback with RFC 7233 HTTP `Range` seeking, playback speed controls, and optional follow-along scrolling.
- Warm Paper, Light, and Dark themes, adjustable typography, and focus mode.

### Deep-Reading Notes System (V2)
- **Durable local SQLite persistence**: Run `python3 server.py` (or `./start.sh`) to store all notes, highlights, bookmarks, collections, drafts, and reading progress in `user_data/deepread.db` (SQLite WAL mode) with automatic rolling JSON backups in `user_data/backups/`.
- **Lossless `localStorage` migration**: Existing browser `localStorage` (`deepread-notes-v1`) notes are automatically and idempotently merged into SQLite on first connection—no duplicates, no data loss. Also works standalone via `file://` with automatic browser fallback.
- **In-place audio playback inside Notes**: Click any timestamp in the Notes workspace to audition the original audio directly without leaving Notes—preserving search queries, filters, expanded context, and scroll position.
- **Bidirectional navigation**: Click `Source ↗` on a note to jump straight to the exact transcript paragraph, then click `← Back to …` in the top banner to restore your exact Notes search, filters, and scroll position.
- **Low-friction capture**: Select any English or Chinese passage for `Highlight` / `Note` / `Save`, or press `N` while reading to open the inline composer below the current paragraph. Drafts auto-save to SQLite and restore across reloads.
- **Collections, density & export**: Organize notes across multiple Collections, switch between Comfortable and Compact density, use `···` for Edit/Delete, export clean Markdown, and back up or restore JSON snapshots (merge or replace).

## Quick start (Recommended — Local SQLite & Range Audio)

Requires Python 3.10+ (standard library only, zero external packages):

```sh
python3 server.py
# Or: ./start.sh
```

This starts the local server at `http://127.0.0.1:8765/`, opens it in your browser, stores notes in `user_data/deepread.db`, writes rolling JSON backups to `user_data/backups/`, and streams local audio with full HTTP `Range` seeking.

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
- `date` (optional): publish date (`YYYY-MM` or `YYYY-MM-DD`, also reads `published_at` / `upload_date`).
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

## Data storage, migration & privacy

- Audio, transcripts, imported `data.js`, and `user_data/` (SQLite database and automatic JSON backups) stay strictly on your machine and are ignored by git.
- When switching from `file://` (`localStorage`) to `python3 server.py` (`http://127.0.0.1:8765`), any existing browser notes are merged idempotently via `POST /api/migrate`. To migrate notes from a different browser or origin, export a JSON backup from **Backup & restore** in the old browser and import it (Merge mode) in the new one.
- If a save to the local server fails (e.g. `server.py` was stopped), edits remain safe in the browser cache and the sidebar footer displays **Save failed · Retry** to re-sync once the server is back up.
- See [DESIGN.md](DESIGN.md) for architecture and schema details.

## License

MIT.

## Podcast transcription skill

The [podcast-deep-reader skill](skills/podcast-deep-reader/SKILL.md) covers authorized audio acquisition, local Whisper transcription, timestamped exports, translation batches, and reader import.
