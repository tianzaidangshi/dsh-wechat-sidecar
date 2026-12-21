# -*- coding: utf-8 -*-
"""用户提供附件的来源登记表 + SHA-256 去重索引（可扩展，不写死目录）。

- inbox 是微信自动取回的唯一可写目录。
- DSH 默认附件库、以及用户以后用命令加入的任意本地文件夹都是只读来源，可直接用于发送；
  加入时会递归扫描并登记 SHA-256，供“同一内容不重复复制”查询。
- 配置文件：content/wechat-dock/attachment-sources.json；索引：content/wechat-dock/attachment-index.json。
- 命令行：python attachment_registry.py list | add <目录> [--id 名称] [--no-recursive] | remove <id> | reindex
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKSPACE = HERE.parent
RUNTIME = WORKSPACE / "content" / "wechat-dock"
CONFIG = RUNTIME / "attachment-sources.json"
INDEX = RUNTIME / "attachment-index.json"
INBOX = (RUNTIME / "inbox").resolve()
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".pytest_cache", "$RECYCLE.BIN", "System Volume Information"}
SKIP_NAMES = {"materialized.json", "attachment-index.json", "attachment-sources.json"}
ROLE_INBOX = "inbox-writable"
ROLE_DSH = "dsh-attachment"
ROLE_USER = "user-folder"


class RegistryError(RuntimeError):
    pass


def _default_config():
    return {"version": 1, "sources": [
        {"id": "wechat-inbox", "path": str(INBOX), "role": ROLE_INBOX, "recursive": False, "enabled": True},
        {"id": "user-library", "path": str((WORKSPACE / "微信附件库").resolve()), "role": "user-library", "recursive": True, "enabled": True},
        {"id": "dsh-attachments", "path": str((Path.home() / ".dsh" / "attachments" / "v1").resolve()), "role": ROLE_DSH, "recursive": True, "enabled": True},
    ]}


def _read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except Exception:
        return default


def load_config():
    RUNTIME.mkdir(parents=True, exist_ok=True)
    obj = _read_json(CONFIG, None)
    if not isinstance(obj, dict) or not isinstance(obj.get("sources"), list):
        obj = _default_config()
        save_config(obj)
    # 确保两个内建来源始终存在；用户新增来源不会被覆盖。
    ids = {s.get("id") for s in obj["sources"] if isinstance(s, dict)}
    changed = False
    for s in _default_config()["sources"]:
        if s["id"] not in ids:
            obj["sources"].append(s); changed = True
    if changed:
        save_config(obj)
    return obj


def save_config(obj):
    RUNTIME.mkdir(parents=True, exist_ok=True)
    tmp = CONFIG.with_name(".attachment-sources.tmp-%d" % os.getpid())
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, CONFIG)


def sources(enabled_only=True):
    out = []
    for s in load_config()["sources"]:
        if not isinstance(s, dict) or not s.get("path"):
            continue
        if enabled_only and not s.get("enabled", True):
            continue
        try:
            s = {**s, "resolved": Path(s["path"]).expanduser().resolve()}
            out.append(s)
        except Exception:
            continue
    return out


def normalize_input_path(path):
    return Path(str(path).strip().strip('"').strip("'")).expanduser().resolve()


def add_source(path, source_id=None, recursive=True):
    p = normalize_input_path(path)
    if not p.is_dir():
        raise RegistryError("不是已存在的文件夹：%s" % p)
    cfg = load_config()
    for s in cfg["sources"]:
        try:
            if Path(s["path"]).expanduser().resolve() == p:
                s["enabled"] = True; s["recursive"] = bool(recursive); save_config(cfg); return s
        except Exception:
            continue
    sid = (source_id or p.name or "folder").strip()
    base = sid; n = 2
    while any(s.get("id") == sid for s in cfg["sources"]):
        sid = "%s-%d" % (base, n); n += 1
    s = {"id": sid, "path": str(p), "role": ROLE_USER, "recursive": bool(recursive), "enabled": True}
    cfg["sources"].append(s); save_config(cfg)
    return s


def remove_source(sid):
    cfg = load_config()
    before = len(cfg["sources"])
    if sid in ("wechat-inbox", "dsh-attachments"):
        raise RegistryError("内建来源不可移除；可改 enabled=false")
    cfg["sources"] = [s for s in cfg["sources"] if s.get("id") != sid]
    if len(cfg["sources"]) == before:
        raise RegistryError("没有这个来源：%s" % sid)
    save_config(cfg)
    return True


def _is_under(path: Path, root: Path, recursive=True):
    try:
        rel = path.relative_to(root)
    except Exception:
        return False
    return recursive or len(rel.parts) == 1


def classify_path(path):
    """返回路径所属的已启用来源 dict；不在任何登记文件夹内返回 None。"""
    p = normalize_input_path(path)
    if not p.is_file():
        return None
    # inbox 优先（即使其它登记目录是其父目录，也保持微信自动素材的只写边界）。
    for s in sorted(sources(), key=lambda x: 0 if x.get("role") == ROLE_INBOX else 1):
        if _is_under(p, s["resolved"], bool(s.get("recursive", True))):
            return s
    return None


def sha256_file(path, chunk=1024 * 1024):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(chunk), b""):
            h.update(b)
    return h.hexdigest()


def _load_index():
    obj = _read_json(INDEX, None)
    if not isinstance(obj, dict) or not isinstance(obj.get("files"), dict):
        obj = {"version": 1, "files": {}, "by_sha256": {}}
    return obj


def _save_index(obj):
    tmp = INDEX.with_name(".attachment-index.tmp-%d" % os.getpid())
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, INDEX)


def index_file(path, sha256=None, source_id=None):
    p = normalize_input_path(path)
    if not p.is_file():
        return None
    src = classify_path(p)
    if src is None:
        return None
    st = p.stat(); digest = sha256 or sha256_file(p); key = str(p)
    idx = _load_index()
    rec = {"path": key, "sha256": digest, "size": int(st.st_size), "mtime_ns": int(st.st_mtime_ns), "sourceId": src["id"], "role": src["role"], "at": int(time.time())}
    idx["files"][key] = rec
    idx["by_sha256"].setdefault(digest, [])
    if key not in idx["by_sha256"][digest]:
        idx["by_sha256"][digest].append(key)
    _save_index(idx)
    return rec


def reindex(progress=None):
    idx = _load_index(); seen = set(); added = 0; changed = 0
    for src in sources():
        root = src["resolved"]
        if not root.is_dir():
            continue
        recursive = bool(src.get("recursive", True))
        it = root.rglob("*") if recursive else root.glob("*")
        for p in it:
            try:
                if not p.is_file() or p.name in SKIP_NAMES or p.name.startswith(".") or any(part in SKIP_DIRS for part in p.parts):
                    continue
                if p.name.lower().endswith((".tmp", ".part", ".crdownload", ".lock")):
                    continue
                key = str(p.resolve()); st = p.stat(); seen.add(key)
                old = idx["files"].get(key)
                if old and old.get("size") == st.st_size and old.get("mtime_ns") == int(st.st_mtime_ns) and old.get("sha256"):
                    continue
                digest = sha256_file(p); rec = {"path": key, "sha256": digest, "size": int(st.st_size), "mtime_ns": int(st.st_mtime_ns), "sourceId": src["id"], "role": src["role"], "at": int(time.time())}
                idx["files"][key] = rec; added += 1
                if progress:
                    progress(rec)
            except Exception:
                continue
    # 保留仍在登记目录中的旧记录；移除已删除文件及被移除来源的路径。
    for key in list(idx["files"]):
        p = Path(key)
        if not p.is_file() or classify_path(p) is None:
            idx["files"].pop(key, None)
    by = {}
    for rec in idx["files"].values():
        by.setdefault(rec["sha256"], [])
        if rec["path"] not in by[rec["sha256"]]:
            by[rec["sha256"]].append(rec["path"])
    idx["by_sha256"] = by; idx["updatedAt"] = int(time.time()); _save_index(idx)
    return {"sources": len(sources()), "indexed": len(idx["files"]), "hashedOrUpdated": added}


def find_duplicate(sha256, exclude=None):
    """在所有已登记来源中找同 SHA-256 且仍存在的文件；必要时即时核对哈希。"""
    idx = _load_index(); ex = str(Path(exclude).resolve()) if exclude else None
    for key in idx.get("by_sha256", {}).get(sha256, []):
        p = Path(key)
        if ex and key == ex:
            continue
        try:
            if p.is_file() and classify_path(p) is not None and p.stat().st_size == idx["files"][key].get("size") and sha256_file(p) == sha256:
                return idx["files"][key]["sourceId"] and key or None
        except Exception:
            continue
    return None


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description="微信附件只读来源登记与 SHA-256 去重索引")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("list")
    a = sub.add_parser("add"); a.add_argument("path"); a.add_argument("--id"); a.add_argument("--no-recursive", action="store_true")
    r = sub.add_parser("remove"); r.add_argument("id")
    sub.add_parser("reindex")
    q = sub.add_parser("lookup"); q.add_argument("sha256")
    args = ap.parse_args()
    if args.cmd == "list":
        print(json.dumps({"sources": [{k: s[k] for k in ("id", "path", "role", "recursive", "enabled") if k in s} for s in sources(False)]}, ensure_ascii=False, indent=1))
    elif args.cmd == "add":
        s = add_source(args.path, args.id, not args.no_recursive); print(json.dumps({"added": s}, ensure_ascii=False)); print(json.dumps(reindex(), ensure_ascii=False))
    elif args.cmd == "remove":
        remove_source(args.id); print(json.dumps(reindex(), ensure_ascii=False))
    elif args.cmd == "reindex":
        print(json.dumps(reindex(), ensure_ascii=False))
    elif args.cmd == "lookup":
        print(json.dumps({"sha256": args.sha256, "existing": find_duplicate(args.sha256)}, ensure_ascii=False))
    else:
        ap.print_help(); raise SystemExit(2)
