# Podcast DeepRead

A local-first, bilingual podcast reader for sustained reading and listening. 播客双语精读与原声回听阅读器。

## Features

- Parallel English–Chinese paragraphs, with responsive layout and single-language modes.
- Timestamp-linked audio playback, speed controls, and optional follow-along scrolling.
- Warm paper, light, and dark themes, adjustable typography, and focus mode.
- Search and saved reading position in the current browser.

## Quick start

Clone the repository and open `index.html` directly in a desktop browser. No server, account, or dependencies are required. The included fictional sample demonstrates layout without audio.

To import your own materials, install Python 3.10 or newer and prepare a local folder with one subfolder per episode:

```text
my-library/
  episode-01/
    source.json
    transcript_bilingual.md
    original_audio.m4a
```

Example `source.json`:

```json
{"name":"我的访谈","title":"My Interview","channel":"My Podcast","duration":60,"audio_file":"original_audio.m4a"}
```

Duration is in seconds. Each Markdown section contains a heading, English text and Chinese translation separated by blank lines:

```markdown
### 00:00:00 – 00:00:30 · Speaker

An English paragraph.

一段中文译文。
```

Run:

```sh
python3 build.py /absolute/path/to/my-library
```

Open or refresh `index.html` using a local file URL. The script writes ignored `data.js` and references your local audio without copying it. Click a timestamp to listen. If your browser restricts local file audio, use a Chromium-based desktop browser and open the HTML directly.

## Privacy and scope

Audio, transcripts, and imported data stay on your machine. This repository contains the reader and an original fictional demo only. Use material you have permission to access. Transcription and translation are separate steps performed before import. Machine translations and speaker labels may require review.

## License

MIT.

## Podcast transcription skill

The [podcast-deep-reader skill](skills/podcast-deep-reader/SKILL.md) covers authorized audio acquisition, local Whisper transcription, timestamped exports, translation batches, and reader import. It can be copied into an agent's skill directory or used directly from this repository. Translation uses the agent or a configured translation model; the supplied CLI handles deterministic audio and document processing.
