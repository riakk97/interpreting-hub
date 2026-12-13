#!/usr/bin/env python3
"""
Interpreting Hub (口譯備課總部) 每週一鍵打包腳本（私人 Google Drive 資料輸出版）

功能：
1. 自動偵測本機 Google Drive 桌面版同步資料夾（`~/Library/CloudStorage/GoogleDrive-*/My Drive/Interpreting_Hub_Data`），亦可用環境變數 `INTERPRETING_HUB_DATA_DIR` 或 `--output-dir` 指定，找不到時才退回本機暫存目錄 `~/projects/interpreting-hub-local-data`。
2. 延遲檢查 ffmpeg：僅在實際需要轉檔音訊／抽軌（`.wav` / `.mp4`）時才檢查本機 ffmpeg（若無提示 `brew install ffmpeg`）。
3. 驗證 JSON 結構、ID 唯一性、`vocab[].cat` 與 `exhibits[].pillars` 參照完整性，以及必填課程欄位。
4. 自動轉換 `.wav` → 64 kbps 單聲道 `.mp3`，防止來源與目標同檔複製錯誤（SameFileError）。
5. 偵測 `podcast*.wav` / `podcast*.mp3` 並於發現多支時發出警告；亦驗證 `meta.podcast_audio` 檔案是否存在。
6. 支援 `--clean-audio` 清理該週目標資料夾內的孤兒 `.mp3`。
7. 以原子寫入（暫存檔 + os.replace）更新 `data/<week_id>.json` 與 `data/index.json`。
"""

import argparse
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


TRANSCODE_EXTS = {".wav", ".mp4", ".m4a", ".mov", ".webm", ".aac"}
AUDIO_INPUT_EXTS = TRANSCODE_EXTS | {".mp3"}


def detect_default_output_dir() -> Path:
    env_dir = os.environ.get("INTERPRETING_HUB_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()

    cloud_root = Path.home() / "Library" / "CloudStorage"
    try:
        if cloud_root.is_dir():
            for pattern in (
                "GoogleDrive-*/My Drive/Interpreting_Hub_Data",
                "GoogleDrive-*/*/Interpreting_Hub_Data",
            ):
                matches = sorted(p for p in cloud_root.glob(pattern) if p.is_dir())
                if matches:
                    return matches[0]
    except OSError:
        pass

    return Path.home() / "projects" / "interpreting-hub-local-data"


def find_ffmpeg() -> str:
    ffmpeg_path = shutil.which("ffmpeg")
    if ffmpeg_path:
        return ffmpeg_path
    brew_fallback = Path("/opt/homebrew/bin/ffmpeg")
    if brew_fallback.exists():
        return str(brew_fallback)
    print("錯誤：需要轉檔音訊／抽軌（.wav / .mp4）但找不到 ffmpeg。請先執行 `brew install ffmpeg` 後再重試。", file=sys.stderr)
    sys.exit(1)


def atomic_write_json(target_path: Path, payload: dict) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", suffix=".json", dir=str(target_path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp_path, target_path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def convert_or_copy_audio(ffmpeg_bin: str | None, src: Path, dst: Path, force: bool = False) -> tuple[int, int]:
    dst.parent.mkdir(parents=True, exist_ok=True)
    src_size = src.stat().st_size

    if src.resolve() == dst.resolve():
        return src_size, dst.stat().st_size

    if dst.exists() and not force and dst.stat().st_size > 0:
        return src_size, dst.stat().st_size

    if src.suffix.lower() == ".mp3":
        shutil.copy2(src, dst)
        return src_size, dst.stat().st_size

    if not ffmpeg_bin:
        ffmpeg_bin = find_ffmpeg()

    cmd = [
        ffmpeg_bin,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(src),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-b:a",
        "64k",
        "-codec:a",
        "libmp3lame",
        str(dst),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"ffmpeg 轉檔失敗 ({src.name}): {res.stderr.strip()}")
    return src_size, dst.stat().st_size


def normalize_mp3_name(name: str) -> str:
    if not name:
        return ""
    return f"{Path(name).stem}.mp3"


def validate_week_json(data: dict, week_id: str) -> list[str]:
    warnings: list[str] = []
    if not isinstance(data, dict):
        raise ValueError("來源 JSON 根節點必須為物件")
    if "meta" not in data or not isinstance(data["meta"], dict):
        raise ValueError("來源 JSON 缺少 meta 物件")

    for list_key in ("vocab", "exhibits"):
        items = data.get(list_key) or []
        seen = set()
        for item in items:
            item_id = item.get("id")
            if not item_id:
                raise ValueError(f"{list_key} 內有項目缺少 id")
            if item_id in seen:
                raise ValueError(f"{list_key} 內有重複 id: {item_id}")
            seen.add(item_id)

    valid_cats = {c.get("id") for c in (data.get("vocab_categories") or []) if c.get("id")}
    if valid_cats:
        for v in data.get("vocab") or []:
            if v.get("cat") not in valid_cats:
                warnings.append(f"詞彙 {v.get('id')} 的分類 `{v.get('cat')}` 不在 vocab_categories 中")

    valid_pillars = {p.get("id") for p in (data.get("pillars") or []) if p.get("id")}
    if valid_pillars:
        for ex in data.get("exhibits") or []:
            for pid in ex.get("pillars") or []:
                if pid not in valid_pillars:
                    warnings.append(f"Exhibit {ex.get('id')} 參照的 pillar `{pid}` 不在 pillars 中")

    speech = data.get("speech") or {}
    segs = speech.get("segments") or []
    seg_seen = set()
    for seg in segs:
        sid = seg.get("id")
        if not sid:
            raise ValueError("speech.segments 內有段落缺少 id")
        if sid in seg_seen:
            raise ValueError(f"speech.segments 內有重複 id: {sid}")
        seg_seen.add(sid)

    data["week_id"] = week_id
    return warnings


def load_existing_index(index_path: Path) -> dict:
    if not index_path.exists():
        return {"schema_version": 1, "updated_at": "", "courses": []}
    with index_path.open("r", encoding="utf-8") as f:
        index_data = json.load(f)
    if not isinstance(index_data, dict) or not isinstance(index_data.get("courses"), list):
        raise ValueError(f"既有 index.json 格式毀損：{index_path}")
    return index_data


def update_index_json(
    index_data: dict,
    index_path: Path,
    data: dict,
    week_id: str,
    course_id: str,
    course_name: str,
    semester: str,
) -> None:
    meta = data["meta"]
    speaker_obj = meta.get("speaker") or {}
    speaker_name = speaker_obj.get("name", "") if isinstance(speaker_obj, dict) else str(speaker_obj)
    pillars = data.get("pillars") or []
    topic_tags = [p.get("title", "").split("、", 1)[-1] for p in pillars if p.get("title")]

    segs = (data.get("speech") or {}).get("segments") or []
    week_entry = {
        "week_id": week_id,
        "week_num": meta.get("week_num", 1),
        "date": meta.get("class_date", ""),
        "title": meta.get("title", week_id),
        "speaker": speaker_name,
        "topic_tags": topic_tags,
        "data_file": f"data/{week_id}.json",
        "stats": {
            "vocab_count": len(data.get("vocab") or []),
            "exhibit_count": len(data.get("exhibits") or []),
            "segment_count": len(segs),
            "audio_ready_count": sum(1 for s in segs if s.get("has_audio")),
        },
    }

    courses = index_data.setdefault("courses", [])
    course_obj = next((c for c in courses if c.get("course_id") == course_id), None)
    if not course_obj:
        course_obj = {
            "course_id": course_id,
            "semester": semester,
            "name": course_name,
            "direction": meta.get("direction", "雙向"),
            "weeks": [],
        }
        courses.append(course_obj)
    else:
        course_obj["semester"] = semester
        course_obj["name"] = course_name

    weeks = course_obj.setdefault("weeks", [])
    replaced = False
    for i, w in enumerate(weeks):
        if w.get("week_id") == week_id:
            weeks[i] = week_entry
            replaced = True
            break
    if not replaced:
        weeks.append(week_entry)

    weeks.sort(key=lambda w: (int(w.get("week_num") or 0), str(w.get("week_id") or "")), reverse=True)
    index_data["updated_at"] = datetime.date.today().isoformat()
    atomic_write_json(index_path, index_data)


def main() -> None:
    parser = argparse.ArgumentParser(description="打包單週口譯備課資料至本機 Google Drive 同步資料夾")
    parser.add_argument("--week-id", required=True, help="週次識別碼，例如 115-1_interp3_w15_koo")
    parser.add_argument("--json", required=True, help="來源週次 JSON 檔案路徑")
    parser.add_argument(
        "--output-dir",
        default="",
        help="輸出根目錄（預設自動偵測本機 Google Drive 同步資料夾 Interpreting_Hub_Data）",
    )
    parser.add_argument("--audio-dir", default="", help="來源音檔資料夾路徑（含 .wav 或 podcast*.wav）")
    parser.add_argument("--podcast", default="", help="指定男女雙人 Podcast 音檔路徑（可選）")
    parser.add_argument("--course-id", default="", help="課程 ID（若 JSON meta 未提供時必填）")
    parser.add_argument("--course-name", default="", help="課程名稱（若 JSON meta 未提供時必填）")
    parser.add_argument("--semester", default="", help="學期（若 JSON meta 未提供時必填）")
    parser.add_argument("--clean-audio", action="store_true", help="清除目標 audio/<week_id>/ 內未被 JSON 參照的孤兒 .mp3")
    parser.add_argument("--force", action="store_true", help="強制重新轉檔既有 .mp3")
    args = parser.parse_args()

    out_root = (Path(args.output_dir) if args.output_dir else detect_default_output_dir()).expanduser().resolve()
    src_json = Path(args.json).expanduser().resolve()
    if not src_json.exists():
        print(f"錯誤：找不到來源 JSON：{src_json}", file=sys.stderr)
        sys.exit(1)

    with src_json.open("r", encoding="utf-8") as f:
        data = json.load(f)

    warnings = validate_week_json(data, args.week_id)
    meta = data["meta"]
    course_id = (args.course_id or meta.get("course_id") or "").strip()
    course_name = (args.course_name or meta.get("course_name") or "").strip()
    semester = (args.semester or meta.get("semester") or "").strip()
    if not course_id or not course_name or not semester:
        print(
            "錯誤：meta 缺少 course_id / course_name / semester，請於 JSON 補齊或透過 CLI 參數指定。",
            file=sys.stderr,
        )
        sys.exit(1)

    meta["course_id"] = course_id
    meta["course_name"] = course_name
    meta["semester"] = semester

    # Pre-validate index.json before writing anything
    index_path = out_root / "data" / "index.json"
    existing_index = load_existing_index(index_path)

    target_audio_dir = out_root / "audio" / args.week_id
    converted_stats: list[tuple[str, str, int, int]] = []
    ffmpeg_bin: str | None = None

    def get_ffmpeg() -> str:
        nonlocal ffmpeg_bin
        if not ffmpeg_bin:
            ffmpeg_bin = find_ffmpeg()
        return ffmpeg_bin

    if args.audio_dir:
        src_audio_dir = Path(args.audio_dir).expanduser().resolve()
        if not src_audio_dir.is_dir():
            print(f"錯誤：音檔來源不是有效資料夾：{src_audio_dir}", file=sys.stderr)
            sys.exit(1)
        src_files = sorted(
            [p for p in src_audio_dir.iterdir() if p.is_file() and p.suffix.lower() in AUDIO_INPUT_EXTS]
        )
        if any(p.suffix.lower() in TRANSCODE_EXTS for p in src_files):
            get_ffmpeg()

        podcast_candidates = [p for p in src_files if p.stem.lower().startswith("podcast")]
        if not args.podcast and len(podcast_candidates) > 1:
            names = ", ".join(p.name for p in podcast_candidates)
            warnings.append(f"偵測到多支 podcast* 音檔（{names}），將套用最後一支：{podcast_candidates[-1].stem}.mp3")

        for src_file in src_files:
            out_mp3 = target_audio_dir / f"{src_file.stem}.mp3"
            in_sz, out_sz = convert_or_copy_audio(ffmpeg_bin, src_file, out_mp3, force=args.force)
            converted_stats.append((src_file.name, out_mp3.name, in_sz, out_sz))
            if not args.podcast and src_file.stem.lower().startswith("podcast"):
                meta["podcast_audio"] = f"audio/{args.week_id}/{out_mp3.name}"

    if args.podcast:
        pod_src = Path(args.podcast).expanduser().resolve()
        if not pod_src.is_file():
            print(f"錯誤：找不到指定 Podcast 音檔：{pod_src}", file=sys.stderr)
            sys.exit(1)
        if pod_src.suffix.lower() in TRANSCODE_EXTS:
            get_ffmpeg()
        pod_out = target_audio_dir / f"{pod_src.stem}.mp3"
        in_sz, out_sz = convert_or_copy_audio(ffmpeg_bin, pod_src, pod_out, force=args.force)
        converted_stats.append((pod_src.name, pod_out.name, in_sz, out_sz))
        meta["podcast_audio"] = f"audio/{args.week_id}/{pod_out.name}"

    # Verify speech audio files (supports both dual-track and single-track segments)
    speech = data.get("speech") or {}
    speech["audio_base"] = f"audio/{args.week_id}/"
    referenced_mp3s: set[str] = set()
    missing_audio: list[str] = []

    for seg in speech.get("segments") or []:
        en_file = normalize_mp3_name(seg.get("audio_en", ""))
        zh_file = normalize_mp3_name(seg.get("audio_zh", ""))
        seg["audio_en"] = en_file
        seg["audio_zh"] = zh_file
        if en_file:
            referenced_mp3s.add(en_file)
        if zh_file:
            referenced_mp3s.add(zh_file)
        en_ok = bool(en_file) and (target_audio_dir / en_file).exists()
        zh_ok = bool(zh_file) and (target_audio_dir / zh_file).exists()
        seg["has_audio"] = en_ok or zh_ok
        if not en_ok and en_file and en_file not in missing_audio:
            missing_audio.append(en_file)
        if not zh_ok and zh_file and zh_file not in missing_audio:
            missing_audio.append(zh_file)

    data["speech"] = speech

    pod_path = meta.get("podcast_audio", "").strip()
    if pod_path:
        pod_name = Path(pod_path).name
        referenced_mp3s.add(pod_name)
        if not (target_audio_dir / pod_name).exists():
            warnings.append(f"meta.podcast_audio 指定的檔案尚未存在：{target_audio_dir / pod_name}")

    removed_orphans: list[str] = []
    if args.clean_audio and target_audio_dir.is_dir():
        for existing_mp3 in sorted(target_audio_dir.glob("*.mp3")):
            if existing_mp3.name not in referenced_mp3s:
                existing_mp3.unlink()
                removed_orphans.append(existing_mp3.name)

    target_json = out_root / "data" / f"{args.week_id}.json"
    atomic_write_json(target_json, data)
    update_index_json(existing_index, index_path, data, args.week_id, course_id, course_name, semester)

    total_in = sum(s[2] for s in converted_stats)
    total_out = sum(s[3] for s in converted_stats)
    print(f"✅ 已打包週次：{args.week_id}")
    print(f"   輸出目錄：{out_root}")
    print(f"   JSON 寫入：{target_json.relative_to(out_root)}")
    print(f"   Podcast：{meta.get('podcast_audio') or '（未設定）'}")
    if converted_stats:
        ratio = (1 - total_out / total_in) * 100 if total_in > 0 else 0.0
        print(
            f"   音檔處理：{len(converted_stats)} 支 | "
            f"{total_in / (1024 * 1024):.2f} MB → {total_out / (1024 * 1024):.2f} MB（節省 {ratio:.1f}%）"
        )
    if missing_audio:
        print(f"ℹ️  音檔待補（已標為 has_audio=false）：{len(missing_audio)} 支（{', '.join(missing_audio[:4])}{'...' if len(missing_audio) > 4 else ''}）")
    else:
        print("   音檔驗證：所有段落指定音軌 .mp3 均已就緒")
    if removed_orphans:
        print(f"🧹 已清理孤兒音檔：{', '.join(removed_orphans)}")
    for w in warnings:
        print(f"⚠️  警告：{w}")


if __name__ == "__main__":
    main()
