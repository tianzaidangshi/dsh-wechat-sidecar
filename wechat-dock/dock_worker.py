# -*- coding: utf-8 -*-
"""{{SAMPLE_GROUP_A_NAME}}群的常驻只读展示 + 文字发送侧车（WeChat Dock）。

stdout 只写协议 JSON 行；日志与 wechatauto 的杂项输出都去 stderr。
发送沿用 sent_guard 的硬绑定：群名 ↔ room 唯一、每次显式开群、回车前 UIA 回读两次。
"""
from __future__ import annotations

import html
import json
import os
import queue
import re
import sys
import threading
import time
import traceback
from pathlib import Path


HERE = Path(__file__).resolve().parent
WORKSPACE = HERE.parent
RUNTIME = WORKSPACE / "content" / "wechat-dock"
RUNTIME.mkdir(parents=True, exist_ok=True)
LOG_PATH = RUNTIME / "worker.log"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from code_registry import CodeRegistry, RegistryUnavailable
from dock_accounts import build_directory, read_contact_rows

REGISTRY_WORKSPACE = Path(os.environ.get("WECHAT_REGISTRY_WORKSPACE") or WORKSPACE)
REGISTRY_DSH_HOME = Path(os.environ.get("WECHAT_REGISTRY_DSH_HOME") or os.environ.get("DSH_HOME") or (Path.home() / ".dsh"))

# 协议通道先保存下来。wechatauto 或其它库若 print，也只去 stderr，绝不污染 JSON。
PROTO_OUT = sys.stdout
try:
    PROTO_OUT.reconfigure(encoding="utf-8", newline="\n")
except Exception:
    pass
try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
sys.stdout = sys.stderr

ACCOUNT = "{{MAIN_DB_ACCOUNT}}"
EXPECT_SELF = "{{MAIN_WXID}}"
MAX_MESSAGES = 60
POLL_SECONDS = 1.2
SEND_CONFIRM_SECONDS = 8.0
DOCK_LEDGER = WORKSPACE / "bridge" / "state" / "worker" / "dock-outbound.json"


def _ledger_load(path=None):
    path = Path(path or DOCK_LEDGER)
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(obj, dict):
            obj.setdefault("intents", [])
            obj.setdefault("confirmed", [])
            return obj
    except Exception:
        pass
    return {"intents": [], "confirmed": []}


def _ledger_write(obj, path=None):
    path = Path(path or DOCK_LEDGER)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = str(path) + ".tmp-%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    except Exception as e:
        log("dock ledger write failed: %s" % e)


def _ledger_add_intent(ident, room, text, path=None):
    obj = _ledger_load(path)
    now = time.time()
    obj["intents"] = [x for x in obj["intents"] if now - float(x.get("at") or 0) < 120][-20:]
    obj["intents"].append({"id": ident, "room": room, "text": text, "at": now})
    _ledger_write(obj, path)


def _ledger_finish_intent(ident, echo=None, keep_seconds=300, path=None):
    """发送结束：移除意图；成功则记录回声 key 供桥识别自己的回声。只在插件读取，不改变对外消息正文。"""
    obj = _ledger_load(path)
    now = time.time()
    obj["intents"] = [x for x in obj["intents"] if x.get("id") != ident]
    obj["confirmed"] = [x for x in obj["confirmed"] if now - float(x.get("at") or 0) < keep_seconds][-50:]
    if echo:
        key = "%s|%s|%s" % (echo.get("shard") or "", echo.get("local_id"), echo.get("seq"))
        obj["confirmed"].append({"key": key, "at": now})
    _ledger_write(obj, path)

def log(msg: str) -> None:
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    except Exception:
        pass
    try:
        print("%s %s" % (time.strftime("%H:%M:%S"), msg), file=sys.stderr, flush=True)
    except Exception:
        pass


def emit(obj: dict) -> None:
    try:
        PROTO_OUT.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
        PROTO_OUT.flush()
    except Exception:
        log("emit failed: " + traceback.format_exc()[-500:])


def _as_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value)


def _clean_xml_title(raw: str) -> str:
    """微信卡片/文件/链接多半是 XML；只取真实 <title>，取不到就返回空串（此条不展示）。"""
    m = re.search(r"<title[^>]*>(.*?)</title>", raw, re.S | re.I)
    if not m:
        return ""
    title = re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1", m.group(1), flags=re.S)
    title = html.unescape(re.sub(r"<[^>]+>", " ", title))
    title = re.sub(r"\s+", " ", title).strip()
    return (title[:200] + "…") if len(title) > 200 else title


def _clean_xml_url(raw: str) -> str:
    """链接卡片：取 <url> 地址（若有），与标题分开解析；没有就返回空串。"""
    m = re.search(r"<url[^>]*>(.*?)</url>", raw or "", re.S | re.I)
    if not m:
        return ""
    url = html.unescape(re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1", m.group(1), flags=re.S)).strip()
    return url[:1000]


FILE_CACHE_ROOT = Path(r"{{WECHAT_FILES_DIR}}\{{MAIN_DB_ACCOUNT}}\msg\file")


def _find_cached_file(title: str) -> str:
    """微信已落盘的文件（主号）；按标题在同月/全部月份缓存里找原文件。"""
    if not title:
        return ""
    try:
        stem, ext = os.path.splitext(title)
        for p in FILE_CACHE_ROOT.rglob("*"):
            if not p.is_file():
                continue
            if p.name == title or (p.stem.startswith(stem + "(") and p.suffix.lower() == ext.lower()):
                return str(p)
    except Exception:
        pass
    return ""


def _cached_media_record(local_id, room: str = "", account_id: str = "main") -> dict:
    """只按 (room, local_id) 查已显式落盘的素材记录，避免不同会话同号 local_id 串档。"""
    if account_id != "main":
        return {}
    try:
        lid = int(local_id or 0)
        store_dir = str(HERE)
        if store_dir not in sys.path:
            sys.path.insert(0, store_dir)
        import attachment_store
        if room:
            rec = attachment_store.find_materialized(room, lid)
            if rec and rec.get("kind") != "voice":
                return rec
        return {}
    except Exception:
        return {}


def _find_inbox_media(local_id, room: str = "", account_id: str = "main") -> str:
    rec = _cached_media_record(local_id, room, account_id)
    return rec.get("filePath") or ""


def describe_message(row: dict, names: dict[str, str], room: str = "", self_wxid: str = EXPECT_SELF, account_id: str = "main") -> dict | None:
    """把一条 DB 行变成窗口可读的气泡；读不出来的类型直接返回 None（不读、不塞乱码）。"""
    typ = _as_text(row.get("type")).strip()
    raw = _as_text(row.get("content"))
    username = _as_text(row.get("sender_username"))
    kind = "text"
    file_path = ""
    cache_tier = ""
    voice_transcript = False
    system = typ == "系统消息"
    if typ == "文本":
        body = raw.strip()
        if not body:
            return None
    elif typ == "图片":
        kind, body = "image", "[图片]"
        rec = _cached_media_record(row.get("local_id"), room, account_id)
        file_path = rec.get("filePath") or ""
        cache_tier = str(rec.get("tier") or "")
    elif typ == "语音":
        kind, body = "voice", "[语音]"
        try:
            lid = int(row.get("local_id") or 0)
            store_dir = str(HERE)
            if store_dir not in sys.path:
                sys.path.insert(0, store_dir)
            import attachment_store
            rec = attachment_store.find_materialized(room, lid, "voice") if room and account_id == "main" else None
            transcript = str(rec.get("transcript") or "").strip() if rec else ""
            if transcript:
                body = "[语音转文字] " + transcript[:2000]
                voice_transcript = True
        except Exception:
            pass
    elif typ == "视频":
        kind, body = "video", "[视频]"
        file_path = _find_inbox_media(row.get("local_id"), room, account_id)
    elif "文件" in typ or "链接" in typ or "卡片" in typ:
        title = _clean_xml_title(raw)
        if not title:
            return None
        kind = "card"
        body = (("📎 " if "文件" in typ else "🔗 ") + title)[:800]
        if "文件" not in typ:
            url = _clean_xml_url(raw)
            if url:
                body = (body + "\n" + url)[:1800]
        if "文件" in typ:
            # 只把已显式下载进指定 inbox 的原件交给前端；微信缓存原目录的路径不暴露，也不自动复制。
            try:
                store_dir = str(HERE)
                if store_dir not in sys.path:
                    sys.path.insert(0, store_dir)
                import attachment_store
                rec = attachment_store.find_materialized(room, int(row.get("local_id") or 0), "file") if room and account_id == "main" else None
                if rec and rec.get("filePath"):
                    file_path = rec["filePath"]
            except Exception:
                pass
    elif system:
        body = raw.strip()[:500]
        if not body or "<" in body:
            return None
    else:
        # 动画表情、音视频通话、尚未解析的 XML 等：项目还读不出来，先不读。
        return None
    if len(body) > 8000:
        body = body[:8000] + "\n…（已截断显示）"
    is_self = (not system) and username == (self_wxid or EXPECT_SELF)
    sender = "我" if is_self else ("系统" if system else (names.get(username) or username or "成员"))
    return {
        "id": "%s:%s:%s" % (row.get("shard") or "?", row.get("local_id"), row.get("sort_seq") or 0),
        "local_id": row.get("local_id"),
        "seq": int(row.get("sort_seq") or 0),
        "time": int(row.get("create_time") or 0),
        "type": typ,
        "kind": kind,
        "sender": sender,
        "mine": bool(is_self),
        "system": bool(system),
        "text": body,
        "filePath": file_path or None,
        "cacheTier": cache_tier or None,
        "needsMaterialize": bool(kind in ("image", "video", "card") and not file_path or (kind == "voice" and not voice_transcript)),
        "downloadable": bool(kind in ("image", "video", "card", "voice")),
    }



class AccountUnavailable(RuntimeError):
    pass


class AccountRuntime:
    """一个已登记账号的独立身份与易失状态；非当前账号不轮询、不留消息正文。"""

    def __init__(self, record, ledger_path):
        self.id = _as_text(record.get("id"))
        self.record = dict(record)
        self.wxid = _as_text(record.get("wxid"))
        self.label = _as_text(record.get("label") or self.id)
        self.db = None
        self.names = {}
        self.error = ""
        self.last_logged_error = ""
        self.messages = []
        self.conversations = []
        self.conv_usernames = {}
        self.entries = {}
        self.active_id = None
        self.last_signature = None
        self.dir_signature = None
        self.contact_cache = None
        self.contacts_at = 0.0
        self.ledger_path = ledger_path
        self.unavailable_reason = self._reason()

    def _reason(self):
        if not self.record.get("authorized", False):
            return "未授权"
        if not self.record.get("enabled", False):
            return "已停用"
        if self.record.get("logged", True) is False:
            return "未登录"
        if not self.wxid or not self.record.get("dbAccount"):
            return "账号绑定不完整"
        return ""

    def refresh_record(self, record):
        self.record = dict(record)
        self.label = _as_text(record.get("label") or self.id)
        self.unavailable_reason = self._reason()
        if self.unavailable_reason and self.db is not None:
            self.close(clear=True)
        return self.unavailable_reason

    def ensure_db(self):
        reason = self._reason()
        self.unavailable_reason = reason
        if reason:
            raise AccountUnavailable(reason)
        if self.db is not None:
            return self.db
        from wechatauto import WeChatDB

        db = WeChatDB(account=self.record.get("dbAccount"))
        info = db.get_self_info() or {}
        got = _as_text(info.get("username"))
        if got != self.wxid:
            raise AccountUnavailable("当前登录账号与「%s」登记不符，拒绝读取" % self.label)
        self.db = db
        self.names = {self.wxid: "我"}
        self.error = ""
        log("account opened id=%s label=%s db=%s" % (self.id, self.label, db.account))
        return db

    def close(self, clear=True):
        # DB 连接、成员名、联系人缓存和 GUI 绑定都是账号私有；切换时释放，正文快照清空。
        self.db = None
        self.names = {}
        self.contact_cache = None
        self.contacts_at = 0.0
        self.dir_signature = None
        self.last_signature = None
        if clear:
            self.messages = []
            self.conversations = []
            self.conv_usernames = {}
            self.entries = {}
            self.active_id = None


class DockWorker:
    def __init__(self) -> None:
        self.registry = CodeRegistry(
            REGISTRY_WORKSPACE / "state" / "registry" / "dialog-registry.json",
            REGISTRY_DSH_HOME / "wechat-secretary" / "dialog-registry.json",
        )
        self.cmd_queue: queue.Queue = queue.Queue()
        self.runtimes: dict[str, AccountRuntime] = {}
        self.active_account_id = None
        self.by_account: dict[str, str] = {}
        self.legacy_username = None
        self.registry_error = ""
        self.last_registry_log = ""
        self.started_at = int(time.time())
        self.active_path = RUNTIME / "active.json"
        self._load_active()
        self.reload_accounts()

    def runtime(self) -> AccountRuntime | None:
        return self.runtimes.get(self.active_account_id)

    def _load_active(self):
        try:
            old = json.loads(self.active_path.read_text(encoding="utf-8"))
            if isinstance(old, dict):
                self.active_account_id = old.get("accountId") if isinstance(old.get("accountId"), str) else None
                self.by_account = {str(k): str(v) for k, v in (old.get("byAccount") or {}).items() if v is not None}
                if not self.by_account and isinstance(old.get("activeId"), str):
                    # 旧版单账号 activeId（slug 键）：按稳定 username 找回新的数字目录键，不把旧显示码当新键。
                    try:
                        from registries import BUILTIN_CONVS
                        legacy = {c["id"]: c["username"] for c in BUILTIN_CONVS}
                        self.legacy_username = legacy.get(old["activeId"])
                    except Exception:
                        pass
        except Exception:
            pass

    def _save_active(self):
        try:
            self.active_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.active_path.with_name(self.active_path.name + ".tmp-%d" % os.getpid())
            data = {"version": 2, "accountId": self.active_account_id, "byAccount": self.by_account}
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
            os.replace(tmp, self.active_path)
        except Exception as e:
            log("active account save failed: %s" % e)

    def reload_accounts(self) -> bool:
        try:
            doc = self.registry.snapshot()
        except Exception as e:
            self.registry_error = "登记表不可用：%s" % str(e)[:240]
            if self.registry_error != self.last_registry_log:
                log(self.registry_error); self.last_registry_log = self.registry_error
            return False
        self.registry_error = ""
        self.last_registry_log = ""
        accounts = doc.get("accounts") or {}
        for aid, rec in accounts.items():
            if aid in self.runtimes:
                self.runtimes[aid].refresh_record(rec)
            else:
                ledger = DOCK_LEDGER if aid == "main" else DOCK_LEDGER.with_name("dock-outbound-%s.json" % re.sub(r"[^A-Za-z0-9_-]", "_", aid))
                self.runtimes[aid] = AccountRuntime(rec, ledger)
        if self.active_account_id not in self.runtimes:
            # 只保存过旧单账号状态时选主号；首次无偏好才选第一个可用账号。
            if "main" in self.runtimes:
                self.active_account_id = "main"
            else:
                self.active_account_id = next((a for a in self.runtimes if not self.runtimes[a].unavailable_reason), None)
                if self.active_account_id is None and self.runtimes:
                    self.active_account_id = next(iter(self.runtimes))
        return True

    def _accounts_view(self):
        out = []
        for aid, rt in self.runtimes.items():
            reason = rt._reason()
            rt.unavailable_reason = reason
            if reason:
                status = reason
            elif aid == self.active_account_id and rt.db is not None and not rt.error:
                status = "ready"
            elif aid == self.active_account_id and rt.error:
                status = "error"
            else:
                status = "available"
            out.append({"id": aid, "label": rt.label, "available": not bool(reason), "status": status,
                        "active": aid == self.active_account_id,
                        # 仅绑定已适配的账号；实际发送逐个走账号自己的输出通道与群白名单。
                        "canSend": (not bool(reason)) and aid in ("main", "{{SECOND_ACCOUNT_ID}}")})
        return out

    def _sync_directory(self, rt: AccountRuntime, force=False):
        db = rt.ensure_db()
        now = time.time()
        if rt.contact_cache is None or now - rt.contacts_at > 15.0:
            rt.contact_cache = read_contact_rows(db)
            rt.contacts_at = now
        sessions = db.get_sessions(limit=5000) or []
        entries = build_directory(rt.contact_cache, sessions, rt.wxid)
        sig = tuple((e["username"], e["name"], e["kind"]) for e in entries)
        doc = None
        if force or sig != rt.dir_signature:
            last = None
            for attempt in range(3):
                try:
                    doc = self.registry.sync_conversations(rt.id, [{"username": e["username"], "name": e["name"], "kind": e["kind"]} for e in entries])
                    last = None
                    break
                except RegistryUnavailable as e:
                    last = e; time.sleep(0.06)
                except Exception as e:
                    last = e; break
            if last is not None:
                raise last
            rt.dir_signature = sig
        if doc is None:
            doc = self.registry.snapshot()
        all_recs = {r["username"]: r for r in doc.get("conversations", {}).values() if r.get("accountId") == rt.id}
        recs = {u: r for u, r in all_recs.items() if r.get("status") == "active"}
        convs = []
        usernames = {}
        by_id = {}
        for e in entries:
            rec = recs.get(e["username"])
            if not rec:
                if all_recs.get(e["username"], {}).get("status") == "hidden":
                    continue  # 用户指定从小窗隐藏：目录仍发现得到，但不展示、不重登记。
                raise RuntimeError("目录登记回执缺少会话，暂停本次状态更新")
            cid = str(int(rec["id"]))
            usernames[cid] = e["username"]
            by_id[cid] = e
            convs.append({"id": cid, "name": _as_text(rec.get("name") or e["name"]), "kind": rec.get("kind") or e["kind"],
                          "last_time": int(e.get("last_time") or 0), "last_text": e.get("last_text") or "", "unread": int(e.get("unread") or 0)})
        return convs, usernames, by_id

    def _choose_active(self, rt: AccountRuntime):
        ids = {c["id"]: c for c in rt.conversations}
        want = self.by_account.get(rt.id) or rt.active_id
        if self.legacy_username and rt.id == "main":
            want = next((cid for cid, u in rt.conv_usernames.items() if u == self.legacy_username), None)
            self.legacy_username = None
        if want not in ids:
            # 默认回到既有工作群「{{SAMPLE_GROUP_A_NAME}}」（稳定 room）；找不到则取第一个群/第一个会话。
            want = next((cid for cid, u in rt.conv_usernames.items() if u == "{{SAMPLE_GROUP_A_ROOM}}"), None)
            if want not in ids:
                want = next((c["id"] for c in rt.conversations if c["kind"] == "group"), None)
            if want not in ids:
                want = rt.conversations[0]["id"] if rt.conversations else None
        return want

    def poll_once(self, force=False) -> None:
        if not self.reload_accounts():
            rt = self.runtime()
            if rt is not None:
                rt.close(clear=True)
            self.emit_state()
            return
        rt = self.runtime()
        if rt is None:
            self.emit_state()
            return
        reason = rt._reason()
        rt.unavailable_reason = reason
        if reason:
            rt.close(clear=True)
            rt.error = reason
            self.emit_state()
            return
        try:
            if rt.db is None and rt.error:
                rt.error = ""  # 主动重试连接/读取；成功后恢复。
            convs, usernames, by_id = self._sync_directory(rt, force=force)
            rt.conversations = convs
            rt.conv_usernames = usernames
            rt.entries = by_id
            rt.active_id = self._choose_active(rt)
            if rt.active_id is None:
                raise RuntimeError("这个账号没有可显示的好友或群聊")
            active = by_id[rt.active_id]
            self.by_account[rt.id] = rt.active_id
            self._save_active()
            rows = rt.db.get_messages(active["username"], limit=MAX_MESSAGES + 30) or []
            rows = sorted(rows, key=lambda r: (int(r.get("sort_seq") or 0), int(r.get("local_id") or 0)))
            msgs = [m for m in (describe_message(r, rt.names, active["username"], rt.wxid, rt.id) for r in rows) if m is not None][-MAX_MESSAGES:]
            sig = (
                rt.id, rt.active_id, len(msgs),
                msgs[-1]["id"] if msgs else "",
                msgs[-1]["text"][:80] if msgs else "",
                tuple((m["id"], bool(m.get("filePath")), bool(m.get("needsMaterialize"))) for m in msgs),
                tuple((c["id"], c["name"], c["last_time"], c["last_text"][:120], c["unread"]) for c in convs),
            )
            recovered = bool(rt.error)
            if rt.error:
                log("account recovered id=%s" % rt.id)
                rt.error = ""; rt.last_logged_error = ""
            if recovered or force or sig != rt.last_signature:
                rt.last_signature = sig
                rt.messages = msgs
                self.emit_state()
        except Exception as e:
            text = str(e)[:500]
            rt.error = text
            rt.close(clear=True)
            if text != rt.last_logged_error:
                rt.last_logged_error = text
                log("poll failed account=%s: %s" % (rt.id, traceback.format_exc()[-900:]))
            self.emit_state()

    def emit_state(self) -> None:
        rt = self.runtime()
        convs = rt.conversations if rt else []
        msgs = rt.messages if rt else []
        active = next((c for c in convs if c["id"] == rt.active_id), None) if rt else None
        status = "starting"
        error = None
        if self.registry_error:
            status, error = "error", self.registry_error
        elif rt is None:
            status, error = "error", "登记表没有已授权账号"
        elif rt.error:
            status, error = "error", rt.error
        elif rt.db is not None and not rt.unavailable_reason:
            status = "ready"
        accounts = self._accounts_view()
        emit({
            "type": "state",
            "state": {
                "ok": status == "ready", "status": status,
                "accountId": rt.id if rt else None,
                "accountLabel": rt.label if rt else "",
                "accounts": accounts,
                "group": active["name"] if active else "",
                "room": rt.conv_usernames.get(rt.active_id, "") if rt and rt.active_id else "",
                "activeId": rt.active_id if rt else None,
                "conversations": convs, "messages": msgs,
                "error": error, "messageLimit": MAX_MESSAGES,
                "updated_at": int(time.time()), "started_at": self.started_at,
            },
        })

    def handle_send(self, cmd: dict) -> None:
        cid = _as_text(cmd.get("id"))
        text = cmd.get("text")
        result = {"type": "send_result", "id": cid, "ok": False, "confirmed": False, "error": ""}
        rt = self.runtime()
        if rt is None or _as_text(cmd.get("accountId")) != self.active_account_id:
            result["error"] = "账号已切换，请确认当前账号后再发送"; emit(result); return
        if rt.id not in ("main", "{{SECOND_ACCOUNT_ID}}"):
            result["error"] = "「%s」尚未适配发送通道，已拒绝，避免发到同名窗口。" % rt.label
            emit(result); return
        try:
            bw = str(WORKSPACE / "bridge" / "worker")
            if bw not in sys.path: sys.path.insert(0, bw)
            from send_mode import get_mode
            if get_mode() == "dedicated":
                result["error"] = "独立模式：小窗输入已关闭，仅保留读取与复制；请到微信端发送"
                emit(result); return
        except Exception:
            pass
        if _as_text(cmd.get("convId")) != rt.active_id:
            result["error"] = "会话已切换，请确认当前会话后再发送"; emit(result); return
        active = rt.entries.get(rt.active_id)
        if not active:
            result["error"] = "当前会话暂无可用绑定"; emit(result); return
        target_name, room = active["name"], active["username"]
        if not isinstance(text, str) or not text.strip():
            result["error"] = "不能发送空消息"; emit(result); return
        if len(text) > 8000:
            result["error"] = "文字太长（最多 8000 字符）"; emit(result); return
        wire_text = text.strip()
        intent = "dock-%s-%d" % (cid, int(time.time() * 1000))
        _ledger_add_intent(intent, room, wire_text, rt.ledger_path)
        log("send begin account=%s id=%s target=%r len=%s via mirrored-main-bg" % (rt.id, cid, target_name, len(wire_text)))
        res = None
        deadline = time.time() + 120.0
        try:
            if rt.id == "main":
                from bg_output import send_text_background
            else:
                from account_output import send_account_text
            while True:
                if rt.id == "main":
                    res = send_text_background(wire_text, target=target_name, room=room, account=rt.record["dbAccount"], echo_timeout=8.0)
                else:
                    res = send_account_text(rt.id, wire_text, target_name, room, echo_timeout=8.0)
                if res.get("ok"):
                    break
                if res.get("retryable") and res.get("code") in ("main_draft_busy", "main_target_draft_busy", "main_uia_busy", "target_input_unreadable") and time.time() < deadline:
                    time.sleep(0.5)
                    continue
                break
            if res.get("ok"):
                result["ok"] = True; result["confirmed"] = True
                result["echo"] = res.get("echo"); result["transport"] = res.get("transport")
                result["switched"] = bool(res.get("switched")); result["sample_source"] = res.get("sample_source")
                log("send done id=%s ok=True confirmed=True echo=%s switched=%s" % (cid, res.get("echo"), res.get("switched")))
            else:
                result["error"] = str(res.get("error") or "发送失败")[:1000]
                result["retryable"] = bool(res.get("retryable")); result["code"] = res.get("code")
                log("send failed id=%s code=%s error=%s" % (cid, res.get("code"), result["error"]))
        except Exception as e:
            result["error"] = "发送过程出错：%s" % str(e)[:1000]
            log("send exception id=%s: %s" % (cid, traceback.format_exc()[-1200:]))
        finally:
            try:
                _ledger_finish_intent(intent, (res or {}).get("echo") if (res or {}).get("ok") else None, path=rt.ledger_path)
            except Exception as e:
                log("ledger finish failed: %s" % e)
            emit(result)
            try: self.poll_once()
            except Exception: pass

    def handle_materialize(self, cmd: dict) -> None:
        rid = str(cmd.get("id") or ""); mid = str(cmd.get("mid") or "")
        result = {"type": "attachment_result", "id": rid, "ok": False, "error": ""}
        rt = self.runtime()
        try:
            if rt is None or _as_text(cmd.get("accountId")) != self.active_account_id or rt.id != "main":
                raise RuntimeError("该账号暂不开放附件落盘，避免与主号 inbox/manifest 串线")
            m = next((x for x in rt.messages if x.get("id") == mid), None)
            if not m: raise RuntimeError("消息不在当前列表")
            kind = m.get("kind"); kind = "file" if kind == "card" else kind
            if kind not in ("image", "video", "voice", "file"): raise RuntimeError("这条不是可下载的非文字附件")
            db = rt.ensure_db(); active = rt.entries[rt.active_id]; room = active["username"]; lid = int(m["local_id"]); shard = str(m["id"]).split(":")[0]
            rows = db.get_messages(room, limit=120) or []
            row = next((x for x in rows if int(x.get("local_id") or 0) == lid and str(x.get("shard") or shard) == shard), {})
            raw = _as_text(row.get("content"))
            title = _clean_xml_title(raw) or m.get("text", "").lstrip("📎🔗 ").strip()
            if str(HERE) not in sys.path: sys.path.insert(0, str(HERE))
            import attachment_store
            chat_or_title = active["name"] if kind == "image" else title
            res = attachment_store.materialize(db, room, lid, kind, "dock_copy_click", shard=shard, display_name=chat_or_title, content=raw)
            result.update(res); result["ok"] = True
            log("materialize done account=main mid=%s kind=%s path=%s" % (mid, kind, res.get("filePath")))
            self.poll_once(force=True)
        except Exception as e:
            result["error"] = str(e)[:500]
            log("materialize failed account=%s mid=%s: %s" % (rt.id if rt else "?", mid, traceback.format_exc()[-700:]))
        emit(result)

    def handle_select(self, cmd: dict) -> None:
        req_id = _as_text(cmd.get("id")); conv_id = _as_text(cmd.get("convId")); rt = self.runtime()
        if rt is None or _as_text(cmd.get("accountId")) != self.active_account_id:
            emit({"type": "select_result", "id": req_id, "ok": False, "error": "账号已切换，请重选会话"}); return
        if conv_id not in rt.conv_usernames:
            emit({"type": "select_result", "id": req_id, "ok": False, "error": "该会话不在当前账号目录"}); return
        rt.active_id = conv_id; self.by_account[rt.id] = conv_id; self._save_active()
        rt.last_signature = None; rt.messages = []
        self._save_active()
        try:
            self.poll_once(force=True)
            ok, err = (not bool(rt.error)), rt.error
        except Exception as e:
            ok, err = False, str(e)[:300]
        emit({"type": "select_result", "id": req_id, "ok": ok, "error": err, "activeId": conv_id, "accountId": rt.id})

    def handle_account(self, cmd: dict) -> None:
        rid = _as_text(cmd.get("id")); target_id = _as_text(cmd.get("accountId"))
        result = {"type": "account_result", "id": rid, "ok": False, "error": "", "accountId": self.active_account_id}
        if not self.reload_accounts():
            result["error"] = self.registry_error or "登记表不可用"; emit(result); return
        target = self.runtimes.get(target_id)
        if target is None:
            result["error"] = "未知账号"; emit(result); return
        if target_id == self.active_account_id:
            result.update({"ok": True, "accountId": target_id}); emit(result); return
        if target.unavailable_reason:
            result["error"] = "「%s」%s，当前不可切换" % (target.label, target.unavailable_reason); emit(result); return
        old = self.runtime()
        try:
            # 先在目标账号上完成 DB 身份校验/目录发现；失败时旧账号不受影响。
            self._sync_directory(target, force=False)
        except Exception as e:
            target.close(clear=True); target.error = str(e)[:300]
            result["error"] = target.error; emit(result); return
        if old is not None:
            old.close(clear=True)
        self.active_account_id = target_id
        target.active_id = self.by_account.get(target_id)
        self._save_active()
        self.poll_once(force=True)
        if target.error:
            result["error"] = target.error
        else:
            result.update({"ok": True, "accountId": target_id})
        emit(result)

    def _stdin_reader(self) -> None:
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line: continue
                try: cmd = json.loads(line)
                except Exception:
                    log("bad stdin JSON: " + line[:200]); continue
                self.cmd_queue.put(cmd)
        except Exception:
            log("stdin reader ended: " + traceback.format_exc()[-400:])
        finally:
            self.cmd_queue.put({"cmd": "__eof__"})

    def run(self) -> int:
        try:
            import wechatauto.uia_driver  # noqa: F401
        except Exception:
            log("uia warmup failed: " + traceback.format_exc()[-500:])
        threading.Thread(target=self._stdin_reader, name="dock-stdin", daemon=True).start()
        rt = self.runtime()
        emit({"type": "hello", "pid": os.getpid(), "group": rt.label if rt else "", "accountId": self.active_account_id,
              "conversations": len(rt.conversations) if rt else 0, "started_at": self.started_at})
        log("dock-worker started pid=%s active_account=%s registered=%s" % (os.getpid(), self.active_account_id, ",".join(self.runtimes)))
        self.poll_once(force=True)
        while True:
            cmd = None
            try:
                cmd = self.cmd_queue.get(timeout=POLL_SECONDS)
            except queue.Empty:
                pass
            if cmd is not None:
                if cmd.get("cmd") in ("shutdown", "__eof__"):
                    log("dock-worker stopping")
                    rt = self.runtime()
                    if rt is not None: rt.close(clear=True)
                    break
                if cmd.get("cmd") == "send_text": self.handle_send(cmd)
                elif cmd.get("cmd") == "materialize_attachment": self.handle_materialize(cmd)
                elif cmd.get("cmd") == "select": self.handle_select(cmd)
                elif cmd.get("cmd") == "select_account": self.handle_account(cmd)
                else: emit({"type": "send_result", "id": str(cmd.get("id") or ""), "ok": False, "error": "未知命令"})
            self.poll_once()
        return 0


if __name__ == "__main__":
    try:
        if str(WORKSPACE / "bridge" / "worker") not in sys.path:
            sys.path.insert(0, str(WORKSPACE / "bridge" / "worker"))
        raise SystemExit(DockWorker().run())
    except SystemExit:
        raise
    except Exception:
        err = traceback.format_exc()
        log("FATAL: " + err[-2000:])
        emit({"type": "fatal", "error": err[-1500:]})
        raise SystemExit(2)
