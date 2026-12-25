# -*- coding: utf-8 -*-
"""微信小窗与桥 V2.3 统一登记表（纯标准库）。

两张独立四位编号表：
  dialogs       1..9999 顶层人类对话代号，用户可见/可改；DSH sessionId 为真值。
  conversations 1..9999 小窗内部会话键，绑定 (accountId, 微信 username)，界面不显示号。
另有 accounts 账号登记。

持久化：权威主表（工作区）+ DSH 用户目录副本（只读镜像）+ 每次变更前滚动备份
+ 追加式操作日志。全部本地明文；写主表用同目录临时文件 + flush/fsync + os.replace。
"""
from __future__ import annotations

import copy
import json
import msvcrt
import os
import re
import shutil
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

MIN_CODE, MAX_CODE = 1, 9999
SCHEMA = 4
DEFAULT_TOMBSTONE_SEC = 24 * 3600
TITLE_SUFFIX = re.compile(r"（\d{1,4}）\s*$")


class RegistryError(RuntimeError):
    pass


class RegistryUnavailable(RegistryError):
    pass


class CodeConflict(RegistryError):
    pass


class InvalidCode(RegistryError):
    pass


class InvalidState(RegistryError):
    pass


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def normalize_code(value) -> int:
    """接受 1/0001/'0001'；只接受正整数 1..9999，拒绝 bool/小数/符号。"""
    if isinstance(value, bool) or value is None:
        raise InvalidCode("代号无效")
    if isinstance(value, int):
        n = value
    elif isinstance(value, str) and re.fullmatch(r"\d{1,4}", value.strip()):
        n = int(value.strip())
    else:
        raise InvalidCode("代号必须是十进制正整数")
    if not (MIN_CODE <= n <= MAX_CODE):
        raise InvalidCode("代号必须在 1..9999")
    return n


def canonical_code(n: int) -> str:
    return str(n)  # 用户可见无前导零；机器存储宽度不限


def base_title(title: str) -> str:
    t = TITLE_SUFFIX.sub("", str(title or "")).strip()
    return t or "未命名对话"


def display_title(title: str, code: int) -> str:
    return "%s（%d）" % (base_title(title), normalize_code(code))


def _valid_doc(d):
    if not (isinstance(d, dict) and d.get("schema") == SCHEMA and isinstance(d.get("revision"), int)
            and not isinstance(d.get("revision"), bool) and d["revision"] >= 0
            and isinstance(d.get("dialogs"), dict) and isinstance(d.get("conversations"), dict)
            and isinstance(d.get("tombstones"), dict) and isinstance(d.get("accounts"), dict)):
        return False
    # 语义校验：主键必须是规范十进制数，同号/同会话不能多绑；坏表不能静默当作新表。
    try:
        sessions = set()
        for key, rec in d["dialogs"].items():
            n = normalize_code(key)
            if str(n) != key or not isinstance(rec, dict) or normalize_code(rec.get("code")) != n:
                return False
            sid = rec.get("sessionId")
            if not isinstance(sid, str) or not sid.startswith("session-") or sid in sessions:
                return False
            if rec.get("status") not in ("active", "archived", "deleted") or not isinstance(rec.get("titleBase"), str):
                return False
            sessions.add(sid)
        if not set(d["tombstones"]).issubset(set(d["dialogs"])):
            return False
        for key, t in d["tombstones"].items():
            rec = d["dialogs"][key]
            if normalize_code(key) != rec["code"] or rec.get("status") != "deleted" or t.get("sessionId") != rec.get("sessionId"):
                return False
        pairs = set()
        for key, rec in d["conversations"].items():
            cid = normalize_code(key)
            if str(cid) != key or not isinstance(rec, dict) or normalize_code(rec.get("id")) != cid:
                return False
            if rec.get("status") not in ("active", "hidden"):
                return False
            pair = (rec.get("accountId"), rec.get("username"))
            if not all(isinstance(x, str) and x for x in pair) or pair in pairs:
                return False
            pairs.add(pair)
        for _, acc in d["accounts"].items():
            if not isinstance(acc, dict) or not acc.get("id"):
                return False
        if any(rec.get("accountId") not in {acc["id"] for acc in d["accounts"].values()}
               for rec in d["conversations"].values()):
            return False
    except Exception:
        return False
    return True


def _empty_doc():
    return {"schema": SCHEMA, "revision": 0, "createdAt": now_iso(), "updatedAt": now_iso(),
            "dialogs": {}, "conversations": {}, "tombstones": {}, "accounts": {}}


class CodeRegistry:
    def __init__(self, primary, replica, backup_dir=None, log_file=None, keep_recent=30, daily_days=14,
                 tombstone_seconds=DEFAULT_TOMBSTONE_SEC):
        self.primary = Path(primary)
        self.replica = Path(replica)
        self.backup_dir = Path(backup_dir or (self.primary.parent / "backups"))
        self.log_file = Path(log_file or (self.primary.parent / "registry-events.jsonl"))
        self.replica_log = self.replica.parent / "registry-events.jsonl"
        self.lock_file = self.primary.parent / "registry.lock"
        self.keep_recent = int(keep_recent)
        self.daily_days = int(daily_days)
        self.tombstone_seconds = float(tombstone_seconds)

    # ------------------------------------------------------------ persistence
    @contextmanager
    def _lock(self):
        for p in (self.primary.parent, self.replica.parent, self.backup_dir):
            p.mkdir(parents=True, exist_ok=True)
        f = open(self.lock_file, "a+b")
        try:
            f.seek(0)
            deadline = time.monotonic() + 3.0
            while True:
                try:
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise RegistryUnavailable("登记表正被另一个进程写入，请稍后重试")
                    time.sleep(0.025)
            yield
        finally:
            try:
                f.seek(0); msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            except Exception:
                pass
            f.close()

    def _stage(self, path: Path, data: bytes) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        json.loads(data.decode("utf-8"))
        tmp = path.with_name(path.name + ".tmp-%d-%d" % (os.getpid(), time.time_ns()))
        try:
            with open(tmp, "wb") as f:
                f.write(data); f.flush(); os.fsync(f.fileno())
        finally:
            pass
        return tmp

    @staticmethod
    def _unlink_quiet(path):
        try:
            if path is not None and path.exists():
                path.unlink()
        except Exception:
            pass

    def _atomic_write(self, path: Path, doc: dict):
        data = (json.dumps(doc, ensure_ascii=False, indent=1) + "\n").encode("utf-8")
        tmp = self._stage(path, data)
        try:
            os.replace(tmp, path)
        finally:
            self._unlink_quiet(tmp)

    def _read(self, path: Path):
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
            return d if _valid_doc(d) else None
        except Exception:
            return None

    def _backup_files(self):
        try:
            return sorted(self.backup_dir.glob("registry-*.json"), key=lambda p: p.name, reverse=True)
        except Exception:
            return []

    def _append_event(self, path: Path, event: dict):
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with open(path, "a", encoding="utf-8", newline="\n") as f:
                f.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n"); f.flush(); os.fsync(f.fileno())
        except Exception:
            pass

    def _load_or_recover(self, allow_new=False):
        valid = []
        for source, path in (("primary", self.primary), ("replica", self.replica)):
            d = self._read(path)
            if d:
                valid.append((int(d["revision"]), 2 if source == "primary" else 1, source, d))
        for p in self._backup_files():
            d = self._read(p)
            if d:
                valid.append((int(d["revision"]), 0, "backup:" + p.name, d))
        # 日志每条保存完整 after（只含登记元数据）；比所有文件新时可恢复最后一次提交。
        seen_logs = set()
        for lp in (self.log_file, self.replica_log):
            try:
                if lp.resolve() in seen_logs:
                    continue
                seen_logs.add(lp.resolve())
                for line in lp.read_text(encoding="utf-8").splitlines():
                    ev = json.loads(line)
                    d = ev.get("after")
                    if isinstance(ev.get("rev"), int) and _valid_doc(d) and int(d["revision"]) == int(ev["rev"]):
                        valid.append((int(d["revision"]), 0, "journal", d))
            except Exception:
                continue
        if valid:
            valid.sort(key=lambda x: (x[0], x[1]), reverse=True)
            return copy.deepcopy(valid[0][3]), valid[0][2]
        if allow_new:
            return _empty_doc(), "new"
        raise RegistryUnavailable("主表、DSH 副本和滚动备份全部不可用；暂停发号/改号")

    def _prune_backups(self):
        files = self._backup_files()
        keep = set(files[:self.keep_recent])
        # 每天保留最后一份，按修改日期归组，最多 daily_days 天。
        daily = {}
        for p in files:
            day = datetime.fromtimestamp(p.stat().st_mtime).strftime("%Y-%m-%d")
            daily.setdefault(day, p)
        for day in sorted(daily, reverse=True)[:self.daily_days]:
            keep.add(daily[day])
        for p in files:
            if p not in keep:
                try: p.unlink()
                except Exception: pass

    def _save(self, doc: dict, action: str, detail=None, before_bytes=None):
        doc["revision"] = int(doc.get("revision") or 0) + 1
        doc["updatedAt"] = now_iso()
        data = (json.dumps(doc, ensure_ascii=False, indent=1) + "\n").encode("utf-8")
        json.loads(data.decode("utf-8"))
        if before_bytes:
            self.backup_dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%dT%H%M%S")
            bp = self.backup_dir / ("registry-rev-%06d-%s-%d.json" % (doc["revision"] - 1, stamp, time.time_ns() % 1000000))
            bp.write_bytes(before_bytes)
        ptmp = rtmp = None
        try:
            ptmp = self._stage(self.primary, data)
            rtmp = self._stage(self.replica, data)
            # 先落副本、最后原子替换权威主表；任何一步失败都不让调用方误以为已提交。
            os.replace(rtmp, self.replica)
            rtmp = None
            try:
                os.replace(ptmp, self.primary)
                ptmp = None
            except Exception as ex:
                # 尽力把已更新的副本回滚到旧版本，下轮仍会从主表读到旧状态。
                try:
                    if before_bytes:
                        self._atomic_write(self.replica, json.loads(before_bytes.decode("utf-8")))
                except Exception:
                    pass
                raise RegistryUnavailable("主表写入失败，操作未确认：%s" % str(ex)[:120])
        except Exception as ex:
            if isinstance(ex, RegistryUnavailable):
                raise
            raise RegistryUnavailable("DSH 目录副本写入失败，操作未提交，暂停发号/改号：%s" % str(ex)[:120])
        finally:
            self._unlink_quiet(ptmp); self._unlink_quiet(rtmp)
        mirror_ok = True
        ev = {"at": now_iso(), "rev": doc["revision"], "action": action, "mirror_ok": mirror_ok,
              "detail": detail or {}, "after": copy.deepcopy(doc)}
        self._append_event(self.log_file, ev); self._append_event(self.replica_log, ev)
        self._prune_backups()

    @staticmethod
    def _before_bytes():
        # placeholder overwritten by _load_raw
        return None

    def _loaded(self, allow_new=False):
        raw = None
        doc, src = self._load_or_recover(allow_new)
        try:
            if src == "primary":
                raw = self.primary.read_bytes()
            elif src == "replica":
                raw = self.replica.read_bytes()
            elif src.startswith("backup:"):
                raw = (self.backup_dir / src.split(":", 1)[1]).read_bytes()
        except Exception:
            raw = None
        return copy.deepcopy(doc), raw

    # ------------------------------------------------------------ public reads
    def snapshot(self):
        d, src = self._load_or_recover(False)
        out = copy.deepcopy(d); out["_loadedFrom"] = src
        return out

    def recover(self):
        """把最新有效来源恢复到主表和副本；不改 revision，不覆盖成空表。"""
        with self._lock():
            d, src = self._load_or_recover(False)
            self._atomic_write(self.replica, d)
            self._atomic_write(self.primary, d)
            return {"ok": True, "source": src, "restoredRevision": d["revision"]}

    def status(self):
        try:
            d, src = self._load_or_recover(False)
            return {"ok": True, "revision": d["revision"], "source": src, "dialogs": len(d["dialogs"]),
                    "conversations": len(d["conversations"]), "tombstones": len(d["tombstones"]), "accounts": len(d["accounts"])}
        except Exception as ex:
            return {"ok": False, "error": str(ex)}

    # ------------------------------------------------------------ mutations
    def _mutate(self, fn, action, allow_new=False):
        with self._lock():
            doc, raw = self._loaded(allow_new=allow_new)
            detail = fn(doc) or {}
            if detail.get("_nochange"):
                return copy.deepcopy(doc)
            detail.pop("_nochange", None)
            self._save(doc, action, detail, before_bytes=raw)
            return copy.deepcopy(doc)

    @staticmethod
    def _dialog_by_session(doc, sid):
        for code, rec in doc["dialogs"].items():
            if rec.get("sessionId") == sid:
                return code, rec
        return None, None

    def initialize(self):
        """显式首次初始化。主表、副本、备份、日志全无时，普通登记不会偷偷新建空表。"""
        with self._lock():
            try:
                self._load_or_recover(False)
                raise CodeConflict("登记表或可恢复来源已存在；拒绝覆盖初始化")
            except RegistryUnavailable:
                pass
            doc = _empty_doc()
            self._save(doc, "registry.init", {})
            return copy.deepcopy(doc)

    def register_dialog(self, session_id, title=None, *, top_level=True, now=None, kind="normal"):
        """命名完成后调用：只给顶层人类对话；已有则返回原记录。"""
        if not isinstance(session_id, str) or not session_id.startswith("session-"):
            raise RegistryError("无效 sessionId")
        if not top_level:
            raise InvalidState("子智能体/内部会话不发对外代号")
        if kind not in ("normal", "fork"):
            raise InvalidState("未知对话类型")
        now = time.time() if now is None else float(now)

        def fn(doc):
            old_code, old = self._dialog_by_session(doc, session_id)
            if old:
                code = int(old_code)
                if old.get("status") == "deleted":
                    return {"sessionId": session_id, "code": code, "existing": True, "status": "deleted",
                            "titleChanged": False, "_nochange": True}
                new_base = base_title(title) if title is not None else old["titleBase"]
                changed = new_base != old.get("titleBase")
                if changed:
                    old["titleBase"] = new_base
                    old["titleStatus"] = "pending"
                    old.pop("titleRendered", None)
                    old["updatedAt"] = now_iso()
                return {"sessionId": session_id, "code": code, "existing": True, "titleChanged": changed,
                        "status": old.get("status"), "title": display_title(new_base, code),
                        **({} if changed else {"_nochange": True})}
            used = {int(c) for c in doc["dialogs"]}
            used |= {int(c) for c in doc["tombstones"]}
            code = next((n for n in range(1, MAX_CODE + 1) if n not in used), None)
            if code is None:
                raise RegistryUnavailable("1..9999 代号已用尽，停止自动发号")
            doc["dialogs"][str(code)] = {"code": code, "sessionId": session_id, "titleBase": base_title(title), "status": "active",
                                         "kind": kind, "generation": 1, "titleStatus": "pending",
                                         "createdAt": now_iso(), "updatedAt": now_iso(), "activatedAt": now_iso()}
            return {"sessionId": session_id, "code": code, "existing": False, "title": display_title(title, code)}
        return self._mutate(fn, "dialog.register")

    def import_existing(self, session_id, code, title=None, *, kind="normal", archived=False):
        """一次性迁移：只导入当前保留的已有代号，不参与自动最低号分配。"""
        c = normalize_code(code)
        if not isinstance(session_id, str) or not session_id.startswith("session-"):
            raise RegistryError("无效 sessionId")
        def fn(doc):
            old_code, old = self._dialog_by_session(doc, session_id)
            if old:
                if old.get("status") == "deleted":
                    raise CodeConflict("该会话的登记已删除")
                if int(old_code) != c: raise CodeConflict("该会话已登记为 %s" % old_code)
                return {"code": c, "existing": True}
            if str(c) in doc["dialogs"] or str(c) in doc["tombstones"]:
                raise CodeConflict("代号 %d 已被其他会话占用或冷却" % c)
            if any(r.get("sessionId") == session_id for r in doc["dialogs"].values()):
                raise CodeConflict("sessionId 已绑定其他代号")
            doc["dialogs"][str(c)] = {"code": c, "sessionId": session_id, "titleBase": base_title(title), "status": "archived" if archived else "active",
                                      "kind": kind, "generation": 1, "titleStatus": "pending" if not archived else "paused",
                                      "createdAt": now_iso(), "updatedAt": now_iso(), "activatedAt": now_iso(), "migrated": True}
            return {"code": c, "sessionId": session_id, "title": display_title(title, c)}
        return self._mutate(fn, "dialog.import", allow_new=True)

    def rename_dialog(self, old_code, new_code):
        old_n, new_n = normalize_code(old_code), normalize_code(new_code)

        def fn(doc):
            old_key, new_key = str(old_n), str(new_n)
            if old_key not in doc["dialogs"] or doc["dialogs"][old_key]["status"] == "deleted":
                raise InvalidCode("旧代号不存在")
            if old_key == new_key:
                return {"code": new_n, "unchanged": True}
            if new_key in doc["dialogs"] or new_key in doc["tombstones"]:
                raise CodeConflict("新代号 %d 已被占用或处于删除冷却期" % new_n)
            rec = doc["dialogs"].pop(old_key)
            rec.update({"code": new_n, "updatedAt": now_iso(), "titleStatus": "pending",
                        "generation": int(rec.get("generation") or 1) + 1})
            rec.pop("titleRendered", None)
            doc["dialogs"][new_key] = rec
            doc.setdefault("aliases", {})[old_key] = {"sessionId": rec["sessionId"], "movedTo": new_n, "at": now_iso()}
            return {"from": old_n, "to": new_n, "sessionId": rec["sessionId"], "title": display_title(rec["titleBase"], new_n)}
        return self._mutate(fn, "dialog.rename")

    def archive_dialog(self, code):
        n = normalize_code(code)

        def fn(doc):
            rec = doc["dialogs"].get(str(n))
            if not rec or rec["status"] == "deleted": raise InvalidCode("代号不存在")
            if rec["status"] == "archived":
                return {"_nochange": True}
            rec["status"] = "archived"; rec["archivedAt"] = now_iso(); rec["updatedAt"] = now_iso()
            return {"code": n, "sessionId": rec["sessionId"]}
        return self._mutate(fn, "dialog.archive")

    def unarchive_dialog(self, code):
        n = normalize_code(code)

        def fn(doc):
            rec = doc["dialogs"].get(str(n))
            if not rec or rec["status"] == "deleted": raise InvalidCode("代号不存在")
            if rec["status"] == "active":
                return {"_nochange": True}
            rec["status"] = "active"; rec.pop("archivedAt", None); rec["updatedAt"] = now_iso()
            rec["activatedAt"] = now_iso(); rec["titleStatus"] = "pending"; rec.pop("titleRendered", None)
            return {"code": n, "sessionId": rec["sessionId"]}
        return self._mutate(fn, "dialog.unarchive")

    def delete_dialog(self, code, now=None):
        n = normalize_code(code); now = time.time() if now is None else float(now)

        def fn(doc):
            rec = doc["dialogs"].get(str(n))
            if not rec or rec.get("status") == "deleted": raise InvalidCode("代号不存在或已删除")
            rec["status"] = "deleted"; rec["updatedAt"] = now_iso(); rec["deletedAt"] = now_iso()
            doc["tombstones"][str(n)] = {"code": n, "sessionId": rec["sessionId"], "deletedAt": now, "expiresAt": now + self.tombstone_seconds}
            return {"code": n, "sessionId": rec["sessionId"], "quarantineUntil": now + self.tombstone_seconds}
        return self._mutate(fn, "dialog.delete")

    def purge_tombstones(self, now=None, blocked=None):
        now = time.time() if now is None else float(now)

        def fn(doc):
            gone = [k for k, v in doc["tombstones"].items() if float(v.get("expiresAt") or 0) <= now]
            held = []
            for k in list(gone):
                if blocked:
                    why = blocked(int(k))
                    if why:
                        held.append({"code": int(k), "reason": str(why)})
                        gone.remove(k)
            for k in gone:
                doc["tombstones"].pop(k, None); doc["dialogs"].pop(k, None)
            # 会话键的冷却：只删墓碑，不碰已删除的旧记录；下次登记只从空闲且非冷却号里选。
            ct = doc.setdefault("conversationTombstones", {})
            for k in [k for k, v in ct.items() if float(v.get("expiresAt") or 0) <= now]:
                ct.pop(k, None)
            if not gone and not held:
                return {"_nochange": True}
            return {"released": [int(x) for x in gone], **({"held": held} if held else {})}
        return self._mutate(fn, "tombstone.purge")

    def mark_title(self, session_id, code=None, rendered=None, synced=True):
        """登记命名结果；标题失败/待补只影响 titleStatus，不影响路由。返回 no-op 不增加修订。"""
        def fn(doc):
            old_code, rec = self._dialog_by_session(doc, session_id)
            if not rec:
                raise InvalidState("会话尚未登记")
            if code is not None and normalize_code(code) != int(old_code):
                raise CodeConflict("代号已变化（现为 %s），忽略旧标题回执" % old_code)
            want_status = "synced" if synced else "pending"
            changed = rec.get("titleStatus") != want_status or (synced and rendered is not None and rec.get("titleRendered") != rendered)
            if not changed:
                return {"_nochange": True}
            rec["titleStatus"] = want_status
            if synced and rendered is not None:
                rec["titleRendered"] = rendered
            else:
                rec.pop("titleRendered", None)
            rec["updatedAt"] = now_iso()
            return {"sessionId": session_id, "code": int(old_code), "titleStatus": want_status}
        return self._mutate(fn, "dialog.title")

    # ------------------------------------------------------ accounts/conversations
    def upsert_account(self, account_id, wxid, db_account, label, authorized=True, enabled=True, logged=None):
        if not account_id or not isinstance(account_id, str): raise RegistryError("账号标识无效")
        def fn(doc):
            old = doc["accounts"].get(account_id)
            if old and old.get("wxid") and old.get("wxid") != wxid:
                raise CodeConflict("账号标识 %s 已绑定其他 wxid" % account_id)
            old_logged = True if old is None else bool(old.get("logged", True))
            doc["accounts"][account_id] = {"id": account_id, "wxid": wxid, "dbAccount": db_account, "label": label or account_id,
                                           "authorized": bool(authorized), "enabled": bool(enabled),
                                           "logged": old_logged if logged is None else bool(logged), "updatedAt": now_iso()}
            return {"accountId": account_id}
        return self._mutate(fn, "account.upsert")

    def register_conversation(self, account_id, username, name, kind="group"):
        if not account_id or not username: raise RegistryError("accountId/username 不能为空")

        def fn(doc):
            if account_id not in doc["accounts"]: raise InvalidState("账号未登记：%s" % account_id)
            for k, rec in doc["conversations"].items():
                if rec.get("accountId") == account_id and rec.get("username") == username:
                    if name and rec.get("name") != name: rec["name"] = name; rec["updatedAt"] = now_iso()
                    return {"conversationId": int(rec["id"]), "existing": True}
            used = {int(k) for k in doc["conversations"]} | {int(c) for c in doc.get("conversationTombstones", {})}
            cid = next((n for n in range(1, MAX_CODE + 1) if n not in used), None)
            if cid is None: raise RegistryUnavailable("1..9999 会话标识已用尽")
            doc["conversations"][str(cid)] = {"id": cid, "accountId": account_id, "username": username, "name": name or username,
                                              "kind": kind, "status": "active", "createdAt": now_iso()}
            return {"conversationId": cid, "existing": False}
        return self._mutate(fn, "conversation.register")

    def sync_conversations(self, account_id, entries):
        """把一个账号刚读到的会话目录一次性查重/登记；群改名只改显示名，不改内部键。

        不从“这次没读到”推断删除：缓存、分片延迟或微信临时不可读都可能漏项。
        """
        if not account_id or not isinstance(entries, list):
            raise RegistryError("accountId/entries 无效")
        clean = []
        seen = set()
        for e in entries:
            if not isinstance(e, dict):
                raise RegistryError("会话目录项无效")
            username, name, kind = e.get("username"), e.get("name"), e.get("kind")
            if not all(isinstance(x, str) and x.strip() for x in (username, name)) or kind not in ("group", "direct"):
                raise RegistryError("会话目录项缺少 username/name/kind")
            if username in seen:
                continue
            seen.add(username); clean.append((username, name.strip(), kind))

        def fn(doc):
            if account_id not in doc["accounts"]:
                raise InvalidState("账号未登记：%s" % account_id)
            by_pair = {(r.get("accountId"), r.get("username")): r for r in doc["conversations"].values()}
            used = {int(k) for k in doc["conversations"]} | {int(k) for k in doc.get("conversationTombstones", {})}
            candidate = 1
            added = changed = 0
            for username, name, kind in clean:
                rec = by_pair.get((account_id, username))
                if rec:
                    if rec.get("name") != name:
                        rec["name"] = name; rec["updatedAt"] = now_iso(); changed += 1
                    if rec.get("kind") != kind:
                        rec["kind"] = kind; rec["updatedAt"] = now_iso()
                    continue
                while candidate in used and candidate <= MAX_CODE:
                    candidate += 1
                if candidate > MAX_CODE:
                    raise RegistryUnavailable("1..9999 会话标识已用尽，停止新增")
                rec = {"id": candidate, "accountId": account_id, "username": username, "name": name,
                       "kind": kind, "status": "active", "createdAt": now_iso()}
                doc["conversations"][str(candidate)] = rec
                by_pair[(account_id, username)] = rec
                used.add(candidate); added += 1; candidate += 1
            if not added and not changed:
                return {"_nochange": True}
            return {"accountId": account_id, "added": added, "renamed": changed, "observed": len(clean)}
        return self._mutate(fn, "conversation.sync")

    def delete_conversation(self, conversation_id, now=None):
        cid = normalize_code(conversation_id); now = time.time() if now is None else float(now)

        def fn(doc):
            rec = doc["conversations"].pop(str(cid), None)
            if not rec: raise InvalidCode("会话标识不存在")
            doc.setdefault("conversationTombstones", {})[str(cid)] = {"deletedAt": now, "expiresAt": now + self.tombstone_seconds}
            return {"conversationId": cid}
        return self._mutate(fn, "conversation.delete")

    def set_conversations_hidden(self, conversation_ids, hidden=True):
        """小窗目录的软隐藏：保留内部键/微信会话/历史，重启或重新发现都不再展示。"""
        ids = []
        for value in conversation_ids:
            cid = normalize_code(value)
            if cid not in ids:
                ids.append(cid)
        if not ids:
            raise InvalidCode("至少提供一个会话标识")
        target = "hidden" if hidden else "active"

        def fn(doc):
            changed = []
            for cid in ids:
                rec = doc["conversations"].get(str(cid))
                if not rec or rec.get("status") == "deleted":
                    raise InvalidCode("会话标识不存在或已删除：%d" % cid)
                if rec.get("status") == target:
                    continue
                rec["status"] = target
                rec["updatedAt"] = now_iso()
                if hidden:
                    rec["hiddenAt"] = now_iso()
                else:
                    rec.pop("hiddenAt", None)
                changed.append(cid)
            if not changed:
                return {"_nochange": True}
            return {"accountId": None, "changed": changed, "status": target}
        return self._mutate(fn, "conversation.hide" if hidden else "conversation.unhide")
