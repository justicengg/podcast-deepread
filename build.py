"""Import locally owned or authorized bilingual transcripts into Podcast DeepRead."""
import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent

def seconds(value):
    hours, minutes, secs = value.split(":")
    return int(hours) * 3600 + int(minutes) * 60 + float(secs)

def normalize_text(value):
    return re.sub(r"\s+", " ", value.strip().lower())[:80]


def fnv1a_32_hex(text):
    h = 0x811C9DC5
    for byte in text.encode("utf-8"):
        h ^= byte
        h = (h * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


def paragraph_id(start, english):
    return f"seg-{int(round(start))}-{fnv1a_32_hex(normalize_text(english))}"


def import_episode(folder):
    meta = json.loads((folder / "source.json").read_text(encoding="utf-8"))
    text = (folder / "transcript_bilingual.md").read_text(encoding="utf-8")
    rows = []
    seen_ids = {}
    for block in re.split(r"^### ", text, flags=re.M)[1:]:
        heading, english, chinese = block.strip().split("\n\n", 2)
        times, speaker = heading.split(" · ", 1)
        start, *end = times.split(" – ")
        start_sec = seconds(start)
        base_id = paragraph_id(start_sec, english)
        count = seen_ids.get(base_id, 0)
        seen_ids[base_id] = count + 1
        row_id = base_id if count == 0 else f"{base_id}-{count + 1}"
        rows.append(dict(id=row_id, start=start_sec, end=seconds(end[0]) if end else None,
                         speaker=speaker, en=english, zh=chinese))
    if not rows:
        raise ValueError(f"No bilingual paragraphs: {folder}")
    duration = float(meta["duration"])
    for index, row in enumerate(rows):
        if row["end"] is None:
            row["end"] = rows[index + 1]["start"] if index + 1 < len(rows) else duration
        if not (0 <= row["start"] <= row["end"] <= duration + 3):
            raise ValueError(f"Invalid timestamp: {folder}, paragraph {index + 1}")
    audio = folder / meta.get("audio_file", "original_audio.m4a")
    episode_id = meta.get("id") or folder.name
    return dict(id=episode_id, name=meta.get("name", meta["title"]), title=meta["title"],
                channel=meta.get("channel", ""), duration=duration,
                url=meta.get("webpage_url", ""), audio=audio.resolve().as_uri() if audio.is_file() else "",
                rows=rows)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("library", type=Path, help="Folder containing episode subfolders")
    args = parser.parse_args()
    folders = sorted(p for p in args.library.iterdir() if p.is_dir() and (p / "transcript_bilingual.md").is_file())
    if not folders:
        parser.error("No episode folders found")
    episodes = [import_episode(folder) for folder in folders]
    destination = ROOT / "data.js"
    destination.write_text("window.EPISODES=" + json.dumps(episodes, ensure_ascii=False) + ";\n", encoding="utf-8")
    print(f"Imported {len(episodes)} episodes into {destination}")

if __name__ == "__main__":
    main()
