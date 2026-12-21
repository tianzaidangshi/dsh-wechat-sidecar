# -*- coding: utf-8 -*-
"""用户附件库：把 inbox 已下载素材移动为可读目录（图片/视频/文件/语音），更新 manifest 与哈希索引，记录版本。
用法：python library.py organize [--dry-run] | list
正常新下载后也可调用 organize_record(room, local_id, kind)。
"""
from __future__ import annotations
import argparse, datetime, hashlib, json, os, re, shutil, sys, time
from pathlib import Path
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path: sys.path.insert(0, str(HERE))
import attachment_registry as registry
INBOX = registry.INBOX
LIB = (registry.WORKSPACE / "微信附件库").resolve()
MANIFEST = INBOX / "materialized.json"
DIRS = {"image": "图片", "video": "视频", "file": "文件", "voice": "语音"}


def _safe(s):
    return re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(s)).strip().rstrip(".") or "file"


def _room_label(room):
    try:
        for c in registry._read_json(registry.RUNTIME / "dock-conversations.json", {}).get("conversations", []):
            if c.get("username") == room: return c.get("name") or room
    except Exception: pass
    return room


def organize_record(key, rec, dry_run=False):
    src = Path(rec.get("filePath", ""))
    if src.parent != INBOX or not src.is_file(): return None
    if not rec.get("sha256"):
        rec["sha256"] = registry.sha256_file(src)
    day = datetime.datetime.fromtimestamp(int(rec.get("at") or time.time())).strftime("%Y-%m-%d")
    folder = LIB / DIRS.get(rec.get("kind"), "文件") / day
    label = _room_label(rec.get("room", ""))
    orig = rec.get("name") or (src.stem if rec.get("kind") != "voice" else "语音_%s_%s.wav" % (label, rec.get("local_id")))
    base = "%s_%s_%s" % (day, label, orig)
    if not Path(base).suffix and src.suffix: base += src.suffix
    dst = folder / _safe(base)
    n = 2
    while dst.exists() and registry.sha256_file(dst) != rec["sha256"]:
        dst = folder / (_safe(Path(base).stem) + "_%d" % n + Path(base).suffix); n += 1
    if dry_run: return str(dst)
    folder.mkdir(parents=True, exist_ok=True)
    if dst.exists() and registry.sha256_file(dst) == rec["sha256"]:
        src.unlink()
    else:
        shutil.move(str(src), str(dst))
    rec.setdefault("history", []).append({"from": str(src), "to": str(dst), "sha256": rec["sha256"], "at": int(time.time())})
    rec["filePath"] = str(dst); rec["size"] = dst.stat().st_size; rec["library"] = True
    try:
        registry.index_file(dst, sha256=registry.sha256_file(dst))
    except Exception: pass
    return str(dst)


def organize_all(dry_run=False):
    obj = registry._read_json(MANIFEST, {})
    moved = []
    for k, rec in list(obj.items()):
        try:
            r = organize_record(k, rec, dry_run)
            if r: moved.append({"key": k, "to": r})
        except Exception as e:
            moved.append({"key": k, "error": str(e)[:120]})
    if not dry_run:
        tmp = MANIFEST.with_name(".materialized.tmp-%d" % os.getpid())
        tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8"); os.replace(tmp, MANIFEST)
    return {"moved": moved, "library": str(LIB)}


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(); ap.add_argument("action", choices=["organize", "list"]); ap.add_argument("--dry-run", action="store_true"); a = ap.parse_args()
    if a.action == "organize": print(json.dumps(organize_all(a.dry_run), ensure_ascii=False, indent=1))
    else:
        for p in sorted(LIB.rglob("*")):
            if p.is_file(): print(p)
