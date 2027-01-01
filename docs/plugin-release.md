# Podcast DeepRead desktop plugin

The plugin bundles the existing reader and podcast transcription skill. It runs on the desktop with Python 3.10+, FFmpeg, yt-dlp and either MLX Whisper (Apple Silicon) or faster-whisper. The agent translates the timestamped reading groups. The reader stores the library and SQLite database locally.

## Install from GitHub

```sh
codex plugin marketplace add justicengg/podcast-deepread && codex plugin add podcast-deepread@deepread
codex plugin list --marketplace deepread --json
```

The repository contains the marketplace catalog at `.agents/plugins/marketplace.json` and the plugin manifest at `.codex-plugin/plugin.json`. The catalog resolves the checked-out repository root as the plugin, so the reader and skill are installed together. The reader copies its public runtime files into a persistent user directory on first use.

When a release changes, refresh the marketplace using `codex plugin marketplace upgrade deepread` and reinstall using `codex plugin add podcast-deepread@deepread`. Open a new local conversation to load the updated skill. Existing note data and reader configuration persist independently of the installed plugin cache.

## Build and install an isolated ZIP package

From the repository root:

```sh
python3 scripts/package_plugin.py /absolute/path/to/deepread-marketplace
codex plugin marketplace add /absolute/path/to/deepread-marketplace
codex plugin add podcast-deepread@deepread-local
codex plugin list --marketplace deepread-local --json
```

The package builder copies only explicitly listed source files, the skill and the icon. Imported transcripts, audio, databases, local configuration, private notes and model caches are excluded. The ZIP is ready for local validation and submission preparation.

In Codex desktop, choose the Podcast DeepRead Local marketplace and invoke Podcast DeepRead in a local thread. On a fresh installation, run the bundled reader script's status and configure commands. If you already use a reader, configure its existing library, checkout, database and port rather than creating a second library. Use an authorized podcast link or audio file.

## Submission checklist

- Confirm the verified publisher name and account submission access.
- Review dependencies, instructions, permissions, source rights, and clean installation.
- Run the package and skill checks in the [submission portal](https://platform.openai.com/plugins); confirm the Desktop only designation.
- Use a synthetic or openly licensed demo and keep private user content outside the ZIP.
- Resolve findings and obtain approval before submitting or publishing.
- Follow the [desktop-only guidance](https://developers.openai.com/plugins/deploy/desktop-only) and [submission flow](https://developers.openai.com/plugins/deploy/submission).

The local package uses the supported Codex compatibility manifest and requires local execution. It does not include an MCP server. The publisher name is provisional until verified. Submission eligibility, automated review and approval remain to be verified on the publisher account.

## Local acceptance

A clean local Codex thread discovered and invoked plugin version 0.1.3. The test used the public-domain LibriVox Short Nonfiction Collection 107, episode 3, [official program page](https://librivox.org/short-nonfiction-collection-vol-107-by-various/) and [RSS feed](https://librivox.org/rss/21871). The full 111.67-second audio decoded successfully; the local MLX Whisper transcript produced 16 reviewed segments and four complete bilingual groups. The isolated reader served the imported episode and both initial and final byte-range requests returned HTTP 206 with matching file bytes.

The initial ASR output included repeated text beyond the audio duration. The existing timestamp guard rejected it. A review against the recorded audio and detected trailing silence removed the erroneous tail, followed by successful re-export and import. Preserve the original raw output when reviewing such errors; do not automatically discard uncertain spoken material.

The reader's 16 automated data reliability tests passed. No personal content or test audio is included in the release ZIP.
