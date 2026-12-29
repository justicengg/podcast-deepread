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


def import_episode(folder, inferred_group="", id_prefix=""):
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
    episode_id = meta.get("id") or (f"{id_prefix}/{folder.name}" if id_prefix else folder.name)
    group = meta.get("group") or meta.get("person") or inferred_group
    date = meta.get("date") or meta.get("published_at") or meta.get("upload_date") or ""
    if len(str(date)) == 8 and str(date).isdigit():
        date = f"{date[:4]}-{date[4:6]}-{date[6:]}"
    ep = dict(id=episode_id, name=meta.get("name", meta["title"]), title=meta["title"],
              channel=meta.get("channel", ""), duration=duration,
              url=meta.get("webpage_url", ""), audio=audio.resolve().as_uri() if audio.is_file() else "",
              rows=rows)
    if group:
        ep["group"] = group
    if date:
        ep["date"] = str(date)
    return ep


def discover_episodes(library_root):
    """Discover one-level (library/ep) and two-level (library/group/ep) episode folders."""
    entries = []
    for child in sorted(p for p in library_root.iterdir() if p.is_dir() and not p.name.startswith(".")):
        if (child / "transcript_bilingual.md").is_file():
            entries.append((child, "", False))
        else:
            nested = sorted(
                sub for sub in child.iterdir()
                if sub.is_dir() and not sub.name.startswith(".") and (sub / "transcript_bilingual.md").is_file()
            )
            for sub in nested:
                entries.append((sub, child.name, True))
    return entries


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("library", type=Path, help="Folder containing episode or group/episode subfolders")
    args = parser.parse_args()
    entries = discover_episodes(args.library)
    if not entries:
        parser.error("No episode folders found")
    seen_ep_ids = set()
    episodes = []
    for folder, group_name, is_nested in entries:
        ep = import_episode(folder, inferred_group=group_name)
        if ep["id"] in seen_ep_ids and is_nested:
            ep = import_episode(folder, inferred_group=group_name, id_prefix=group_name)
        seen_ep_ids.add(ep["id"])
        episodes.append(ep)
    destination = ROOT / "data.js"
    destination.write_text("window.EPISODES=" + json.dumps(episodes, ensure_ascii=False) + ";\n", encoding="utf-8")
    groups = sorted({ep["group"] for ep in episodes if ep.get("group")})
    group_info = f" across {len(groups)} groups" if groups else ""
    print(f"Imported {len(episodes)} episodes{group_info} into {destination}")


if __name__ == "__main__":
    main()
