# Podcast DeepRead

A local-first, bilingual podcast reader and deep-reading note system for sustained reading and listening. 面向深度阅读者的本地优先播客双语精读阅读器与笔记系统。

Read long-form interviews in parallel English and Chinese, listen at any timestamp, and collect your own ideas in a searchable, locally backed-up research notebook.

## Install in Codex Desktop

Install directly from this public GitHub marketplace with a single command (requires a recent Codex CLI):

```sh
codex plugin marketplace add justicengg/podcast-deepread && codex plugin add podcast-deepread@deepread
```

Open a new **local** Codex conversation. In the Plugins directory, select the **Podcast DeepRead** marketplace if needed, and mention the **Podcast DeepRead** plugin.

Example request:

> Use Podcast DeepRead to transcribe this authorized podcast link, translate the full transcript into Simplified Chinese, preserve timestamps, import it by speaker/topic, and open my local reader.

The plugin guides setup of Python 3.10+, FFmpeg, yt-dlp and a local Whisper environment (MLX on Apple Silicon, faster-whisper on other supported systems). The agent generates the bilingual translation. The first transcription may download model weights; subsequent runs can reuse a local model. The reader, library and SQLite data persist under your Documents folder by default. Existing installations can point the plugin to their original library, reader, database and port.

Verify installation or update when new releases are available:

```sh
codex plugin list --marketplace deepread
codex plugin marketplace upgrade deepread
codex plugin add podcast-deepread@deepread
```

This is a self-distributed GitHub marketplace for local Codex execution. See [plugin setup and release instructions](docs/plugin-release.md) for troubleshooting and packaging; the standalone reader instructions below remain available.

### 中文安装与使用

复制上面的一键安装命令，安装后开启一个新的本地 Codex 会话，选择 Podcast DeepRead 插件并发送有权处理的播客链接，例如：

> 使用 Podcast DeepRead 获取这期播客的音频，完整转录并翻译成中英文对照稿，保留时间戳，按人物分类导入阅读器并打开。

首次运行会按照现有环境配置本地转录工具。已有阅读库的用户可指定原来的目录及端口，避免创建重复库。音频、转录和笔记保存在本地。

## Product preview

### Bilingual reading

![Podcast DeepRead bilingual reading with a collapsible episode tree and highlighted passage](docs/screenshots/reading.jpg)

### Notes and collections

![Podcast DeepRead notes workspace with original quotes, collections, tags, and search](docs/screenshots/notes.jpg)

Both screenshots use the bundled fictional demo episodes and example notes. They contain no personal library data.

The current interface keeps the reading mode and progress in the top bar, groups typography, theme, layout, storage and backup options in Settings, and offers compact paragraph note controls and a streamlined audio player.


## Features

### Bilingual Reading & Audio
- Parallel English–Chinese paragraphs with optical size/gray balance, divider-free proximity rhythm, and single-language (`English` / `Chinese`) modes.
- **Container-Query adaptive bilingual layout (V3)**: Automatically switches from side-by-side columns to a comfortable stacked layout whenever `#libraryView`'s actual reading width is `<= 760px` (e.g. when widening the sidebar or on `976×768` viewports), plus a manual `Auto layout` / `Side-by-side` / `Stacked` selector.
- Two-level **Person / Folder → Episodes** directory tree with rounded L-shaped branch connectors, publish date/duration/reading progress metadata, independent scrolling with a restrained `6px` hover-reveal scrollbar, pinned storage footer, persisted folder states, and a drag-to-resize sidebar (`210px–420px`).
- Timestamp-linked audio playback with RFC 7233 HTTP `Range` seeking, playback speed controls, and optional follow-along scrolling.
- Warm Paper, Light, and Dark themes, adjustable typography, and focus mode.

### Deep-Reading Notes System (V3.1)
- **Durable local SQLite v3 persistence & Outbox sync**: Run `python3 server.py` (or `./start.sh`) to store all notes, highlights, bookmarks, collections, drafts, reading progress, deletion tombstones, database generation (`db_generation`), and processed operation logs (`processed_ops`) in `user_data/deepread.db` (SQLite WAL mode) with automatic rolling JSON backups in `user_data/backups/`.
- **Strict 4-state sync, persistent idempotency & offline recovery**: All mutations flow through a persisted Outbox queue (`deepread-outbox-v2`) with atomic server transactions (`POST /api/sync`). Every committed `opId` + semantic payload SHA-256 hash is persisted in `processed_ops` inside the same transaction—replaying a historical delete after backup restore or server restart is safely confirmed as an idempotent duplicate, while reusing an `opId` with different content is rejected with HTTP `409`.
- **Database generation guards & conflict rescue**: Full **Replace** restore atomically bumps `db_generation`. Stale browser caches or older-generation outbox operations are rejected (`409 stale_generation`) instead of resurrecting removed notes, while unsynced edits and concurrent edit conflicts are preserved in a recoverable conflicts list (`Review & Recover`) so nothing is lost silently.
- **Multi-tab coordination**: Uses the **Web Locks API** (`navigator.locks`) to serialize outbox flushes across sibling tabs, re-reads fresh `localStorage` outbox state before writing, and broadcasts live state/generation updates via `BroadcastChannel` + `storage` events.
- **Full Backup v3 with integrity verification**: Exports notes, collections, drafts, reading progress, tombstones, and `dbGeneration` with a JS/Python-consistent `sha256` checksum. Supports Merge restore (with optional *"Also restore items previously deleted"*), Replace restore (with automatic `pre-replace` safety snapshots), and v1/v2 backup backward compatibility.
- **In-place audio playback & bidirectional navigation**: Audition timestamps directly inside Notes, or click `Source ↗` to jump to the exact transcript paragraph and return via `← Back to …` with search and scroll position intact.
- **Low-friction capture**: Select any English or Chinese passage for `Highlight` / `Note` / `Save`, or press `N` while reading to open the inline composer below the current paragraph. Drafts auto-save to SQLite and promote atomically (`createFromDraft`).

## Quick start (Recommended — Local SQLite & Range Audio)

Requires Python 3.10+ (standard library only, zero external packages):

```sh
python3 server.py
# Or: ./start.sh
```

This starts the local server at `http://127.0.0.1:8765/`, opens it in your browser, stores notes in `user_data/deepread.db`, writes rolling JSON backups to `user_data/backups/`, and streams local audio with full HTTP `Range` seeking. Existing V1/V2 SQLite databases are upgraded online to Schema v3 without losing any data.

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
- When switching from `file://` (`localStorage`) to `python3 server.py` (`http://127.0.0.1:8765`), any existing browser notes are merged idempotently via `POST /api/migrate` (respecting SQLite tombstones). To migrate notes from a different browser or origin, export a full JSON backup from **Settings → Backup & restore** in the old browser and import it (Merge or Replace mode) in the new one.
- Run the automated V3 data-reliability regression suite (isolated temporary SQLite DB, zero impact on `user_data/`):
  ```sh
  python3 tests/test_reliability.py -v
  ```
- See [DESIGN.md](DESIGN.md) for SQLite schema v3, outbox synchronization, database generations, conflict recovery, and layout design details.

## License

MIT.

## Podcast transcription skill

The [podcast-deep-reader skill](skills/podcast-deep-reader/SKILL.md) covers authorized audio acquisition, local Whisper transcription, timestamped exports, translation batches, person-based organization, and safe reader import.

**[Complete installation and podcast-to-reader workflow](skills/podcast-deep-reader/references/import-workflow.md)**

`Podcast URL or local audio → Whisper → timestamped English → bilingual translation → person/topic library → Podcast DeepRead`

The CLI handles acquisition, transcription, grouping and export. An AI agent or translation model supplies the complete Chinese translations. The reader imports the entire local library while preserving existing notes and reading progress in SQLite. No private media or transcripts are committed.
