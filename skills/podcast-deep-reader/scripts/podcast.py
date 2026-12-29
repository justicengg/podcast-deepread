"""Local audio acquisition, Whisper transcription and bilingual export."""
import argparse
import json
import subprocess
from pathlib import Path

def load(path):
    return json.loads(path.read_text(encoding="utf-8"))

def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

def duration(path):
    return float(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "csv=p=0", str(path)
    ], text=True).strip())

def stamp(value, separator="."):
    h, rem = divmod(round(value * 1000), 3600000)
    m, rem = divmod(rem, 60000)
    return f"{h:02}:{m:02}:{rem // 1000:02}{separator}{rem % 1000:03}"

def acquire(args):
    folder = args.folder
    folder.mkdir(parents=True, exist_ok=True)
    audio = folder / "original_audio.m4a"
    metadata = folder / "source.json"
    if audio.exists() and metadata.exists():
        print(f"Reusing {audio}")
        return
    if audio.exists() or metadata.exists():
        raise SystemExit("Partial episode exists; inspect it before retrying.")
    temp = folder / "acquiring.m4a"
    source = Path(args.source).expanduser()
    if source.is_file():
        subprocess.run(["ffmpeg", "-nostdin", "-y", "-i", str(source), "-vn",
                        "-c:a", "aac", "-b:a", "128k", str(temp)], check=True)
        meta = {"title": source.stem, "channel": "", "webpage_url": ""}
    else:
        if not args.source.startswith(("https://", "http://")):
            raise SystemExit("Provide an existing local audio path or HTTP(S) URL.")
        command = ["yt-dlp", "--ignore-config", "--no-playlist"]
        info = json.loads(subprocess.check_output(command + ["-J", args.source], text=True))
        subprocess.run(command + ["--abort-on-unavailable-fragments", "-f", "bestaudio/best",
                                  "-x", "--audio-format", "m4a", "-o",
                                  str(folder / "acquiring.%(ext)s"), args.source], check=True)
        meta = {key: info.get(key) for key in ("title", "channel", "webpage_url", "id", "upload_date")}
        expected = info.get("duration")
        if expected and abs(expected - duration(temp)) > 3:
            raise SystemExit("Downloaded audio duration differs from source metadata.")
    meta["duration"] = duration(temp)
    meta["audio_file"] = audio.name
    temp.replace(audio)
    write(metadata, meta)
    print(audio)

def transcribe(args):
    folder = args.folder
    audio = folder / "original_audio.m4a"
    raw = folder / "raw.json"
    if raw.exists() and not args.force:
        result = load(raw)
        print("Reusing raw transcription")
    elif args.backend == "mlx":
        import mlx_whisper
        result = mlx_whisper.transcribe(str(audio), path_or_hf_repo=args.model or
                                       "mlx-community/whisper-large-v3-turbo",
                                       language=args.language, verbose=False)
        write(raw, result)
    else:
        from faster_whisper import WhisperModel
        model = WhisperModel(args.model or "large-v3-turbo", device="cpu", compute_type="int8")
        segments, info = model.transcribe(str(audio), language=args.language)
        result = {"language": info.language, "segments": [
            {"start": row.start, "end": row.end, "text": row.text,
             "avg_logprob": row.avg_logprob} for row in segments]}
        write(raw, result)
    rows = []
    for item in result["segments"]:
        text = item["text"].strip()
        if text:
            rows.append(dict(start=item["start"], end=item["end"], text=text,
                             speaker=item.get("speaker", "Speaker (unverified)")))
    length = duration(audio)
    if not rows or any(not 0 <= r["start"] < r["end"] <= length + 3 for r in rows):
        raise SystemExit("No speech or invalid timestamps; inspect raw transcription.")
    write(folder / "transcript_en.json", {"language": args.language, "segments": rows})
    (folder / "transcript_en.txt").write_text("\n".join(
        f"[{stamp(r['start'])}] {r['speaker']}: {r['text']}" for r in rows) + "\n", encoding="utf-8")
    (folder / "transcript_en.srt").write_text("\n\n".join(
        f"{i}\n{stamp(r['start'], ',')} --> {stamp(r['end'], ',')}\n{r['text']}"
        for i, r in enumerate(rows, 1)) + "\n", encoding="utf-8")
    report = {"audio_seconds": length, "segments": len(rows), "first_start": rows[0]["start"],
              "last_end": rows[-1]["end"],
              "gaps_over_3_seconds": [
                  {"start": a["end"], "end": b["start"]}
                  for a, b in zip(rows, rows[1:]) if b["start"] - a["end"] > 3],
              "manual_review_required": True}
    write(folder / "validation.json", report)
    print(json.dumps(report, indent=2))

def group(args):
    folder = args.folder
    rows = load(folder / "transcript_en.json")["segments"]
    groups = []
    for row in rows:
        if (groups and groups[-1]["speaker"] == row["speaker"] and
                len(groups[-1]["text"]) < 620 and
                not (len(groups[-1]["text"]) > 265 and groups[-1]["text"].endswith((".", "?", "!")))):
            groups[-1]["text"] += " " + row["text"]
            groups[-1]["end"] = row["end"]
        else:
            groups.append(dict(row, index=len(groups)))
    if " ".join(r["text"] for r in rows) != " ".join(g["text"] for g in groups):
        raise ValueError("Grouping changed English transcript")
    write(folder / "reading_groups.json", groups)
    print(f"{len(groups)} reading groups")

def export(args):
    folder = args.folder
    groups = load(folder / "reading_groups.json")
    translations = load(folder / "translations.json")
    if (len(groups) != len(translations) or
            any(g["index"] != t["index"] or not isinstance(t["text"], str) or not t["text"].strip()
                for g, t in zip(groups, translations))):
        raise SystemExit("Translations must contain every matching index and nonempty text.")
    meta = load(folder / "source.json")
    lines = ["# " + meta["title"], meta.get("webpage_url") or "",
             "English transcription with translated paragraphs. Review important quotations against the audio."]
    for g, t in zip(groups, translations):
        lines.extend([f"### {stamp(g['start'])} – {stamp(g['end'])} · {g['speaker']}",
                      g["text"], t["text"].strip()])
    (folder / "transcript_bilingual.md").write_text("\n\n".join(lines) + "\n", encoding="utf-8")
    print(f"Exported {len(groups)} bilingual groups")

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    p = commands.add_parser("acquire")
    p.add_argument("source")
    p.add_argument("folder", type=Path)
    p.set_defaults(run=acquire)
    p = commands.add_parser("transcribe")
    p.add_argument("folder", type=Path)
    p.add_argument("--backend", choices=["mlx", "faster"], default="mlx")
    p.add_argument("--model")
    p.add_argument("--language", default="en")
    p.add_argument("--force", action="store_true")
    p.set_defaults(run=transcribe)
    for name, action in [("group", group), ("export", export)]:
        p = commands.add_parser(name)
        p.add_argument("folder", type=Path)
        p.set_defaults(run=action)
    args = parser.parse_args()
    args.run(args)

if __name__ == "__main__":
    main()
