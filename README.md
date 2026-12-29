# Podcast DeepRead

A local-first, bilingual podcast reader and deep-reading note system for sustained reading and listening. 面向深度阅读者的本地优先播客双语精读阅读器与笔记系统。

## Features

### Bilingual Reading & Audio
- Parallel English–Chinese paragraphs, with responsive layout and single-language modes.
- Timestamp-linked audio playback, speed controls, and optional follow-along scrolling.
- Warm paper, light (`white`), and dark themes, adjustable typography, and focus mode.
- In-episode search and saved reading position in the current browser.

### Deep-Reading Notes System
- **Reading-time interactions**: Select any English or Chinese text to highlight (`高亮`), create a note (`记笔记`), or save/bookmark (`收藏`). Or hover any paragraph and click `+ 记笔记`.
- **Non-intrusive inline composer**: Opens directly below the active paragraph so it never obscures the sentence you are reading. No title or category required. Drafts auto-save as you type (`Cmd/Ctrl + Enter` to save, `Esc` to close and keep draft).
- **Standalone Notes workspace**: Switch between **Library** and **Notes** in the sidebar to search across all episodes, sort by updated/created time, filter by episode/tag/type, edit inline, delete, expand full bilingual context, jump back to the exact paragraph, or click a timestamp to play the original audio.
- **Collections (主题集合)**: Organize notes across multiple custom themes (e.g., 技术主权, AI 与组织设计, 创始人哲学). A single note can belong to multiple collections.
- **Markdown export**: Export the current view, a single collection, or a multi-selected batch as clean Markdown containing personal thoughts, quoted text, optional collapsible bilingual context, episode title, speaker, source link, tags, and timestamp.
- **Backup & restore**: Export all local notes and collections as JSON, and restore later in either merge mode or replace mode.

## Quick start

Clone the repository and open `index.html` directly in a desktop browser (or serve it with a local static server). No backend, account, or build step is required.

The repository includes three original fictional demo episodes (`demo-data.js`) and starter sample notes/collections on first visit so you can explore the full Library → Note → Search → Collection → Export workflow immediately.

## Importing your own materials

Install Python 3.10 or newer and organize your local folder either flat (one subfolder per episode) or grouped into two levels by person/topic:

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
{"id":"episode-01","group":"Alex Karp","name":"我的访谈","title":"My Interview","channel":"My Podcast","duration":60,"audio_file":"original_audio.m4a"}
```

`id` is optional (defaults to the folder name) and keeps episode associations stable if you rename folders. `group` is optional and automatically inferred from the parent folder name when using a two-level library structure. Duration is in seconds. Each Markdown section contains a heading, English text, and Chinese translation separated by blank lines:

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

Open or refresh `index.html`. If your browser restricts local `file://` audio, use a Chromium-based desktop browser and open the HTML directly.

## Data storage & privacy

- Audio, transcripts, and imported `data.js` stay strictly on your machine and are ignored by git.
- Notes, highlights, bookmarks, collections, and unsaved drafts are stored locally in `localStorage` under `deepread-notes-v1`.
- Use **备份与恢复** in the bottom-left sidebar periodically to export a JSON backup.
- See [DESIGN.md](DESIGN.md) for the product interaction design, information architecture, and data schema.

## License

MIT.

## Podcast transcription skill

The [podcast-deep-reader skill](skills/podcast-deep-reader/SKILL.md) covers authorized audio acquisition, local Whisper transcription, timestamped exports, translation batches, and reader import. It can be copied into an agent's skill directory or used directly from this repository. Translation uses the agent or a configured translation model; the supplied CLI handles deterministic audio and document processing.
