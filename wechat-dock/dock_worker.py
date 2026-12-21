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


def _ledger_load():
    try:
        obj = json.loads(DOCK_LEDGER.read_text(encoding="utf-8"))
        if isinstance(obj, dict):
            obj.setdefault("intents", [])
            obj.setdefault("confirmed", [])
            return obj
    except Exception:
        pass
    return {"intents": [], "confirmed": []}


def _ledger_write(obj):
    try:
        DOCK_LEDGER.parent.mkdir(parents=True, exist_ok=True)
        tmp = str(DOCK_LEDGER) + ".tmp-%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
        os.replace(tmp, DOCK_LEDGER)
    except Exception as e:
        log("dock ledger write failed: %s" % e)


def _ledger_add_intent(ident, room, text):
    obj = _ledger_load()
    now = time.time()
    obj["intents"] = [x for x in obj["intents"] if now - float(x.get("at") or 0) < 120][-20:]
    obj["intents"].append({"id": ident, "room": room, "text": text, "at": now})
    _ledger_write(obj)


def _ledger_finish_intent(ident, echo=None, keep_seconds=300):
    """发送结束：移除意图；成功则记录回声 key 供桥识别自己的回声。只在插件读取，不改变对外消息正文。"""
    obj = _ledger_load()
    now = time.time()
    obj["intents"] = [x for x in obj["intents"] if x.get("id") != ident]
    obj["confirmed"] = [x for x in obj["confirmed"] if now - float(x.get("at") or 0) < keep_seconds][-50:]
    if echo:
        key = "%s|%s|%s" % (echo.get("shard") or "", echo.get("local_id"), echo.get("seq"))
        obj["confirmed"].append({"key": key, "at": now})
    _ledger_write(obj)

# 用户 2026-12-18 指定的接入名单（显示名与 username 已按微信 DB 逐一核对）。
# 只读展示与发送都只能在这 10 个会话里；名单外的会话不暴露给前端。
CONVERSATIONS = [
    {"id": "sample-group-a", "name": "{{SAMPLE_GROUP_A_NAME}}", "code": "00", "username": "{{SAMPLE_GROUP_A_ROOM}}", "kind": "group"},
    {"id": "sample-reply-group", "name": "{{REPLY_GROUP_NAME}}", "code": "02", "username": "{{REPLY_ROOM_ID}}", "kind": "group"},
    {"id": "sample-contact-2", "name": ".", "code": "04", "username": "{{SAMPLE_CONTACT_2_WXID}}", "kind": "direct"},
    {"id": "sample-contact-1", "name": "{{SAMPLE_CONTACT_1_NAME}}", "code": "03", "username": "{{SAMPLE_CONTACT_1_WXID}}", "kind": "direct"},
    {"id": "sample-inbound-group", "name": "{{INBOUND_GROUP_NAME}}", "code": "01", "username": "{{INBOUND_ROOM_ID}}", "kind": "group"},
    {"id": "sample-contact-4", "name": "{{SAMPLE_CONTACT_4_NAME}}", "code": "07", "username": "{{SAMPLE_CONTACT_4_WXID}}", "kind": "direct"},
    {"id": "{{MAIN_DISPLAY_NAME}}", "name": "{{MAIN_DISPLAY_NAME}}", "code": "08", "username": "{{MAIN_WXID}}", "kind": "direct"},
    {"id": "sample-contact-3", "name": "{{SAMPLE_CONTACT_3_NAME}}", "code": "05", "username": "{{SAMPLE_CONTACT_3_WXID}}", "kind": "direct"},
    {"id": "sample-group-b", "name": "{{SAMPLE_GROUP_B_NAME}}", "code": "06", "username": "{{SAMPLE_GROUP_B_ROOM}}", "kind": "group"},
    {"id": "sample-group-c", "name": "{{SAMPLE_GROUP_C_NAME}}", "code": "10", "username": "{{SAMPLE_GROUP_C_ROOM}}", "kind": "group"},
    {"id": "sample-contact-5", "name": "{{SAMPLE_CONTACT_5_NAME}}", "code": "09", "username": "{{SAMPLE_CONTACT_5_WXID}}", "kind": "direct"},
]
try:
    if str(HERE) not in sys.path: sys.path.insert(0, str(HERE))
    import registries as _registries
    _registries.init_files()
    _loaded, _warn = _registries.load_conversations()
    if _loaded: CONVERSATIONS = _loaded
    for _w in _warn: print("[registry] " + _w, file=sys.stderr)
except Exception as _ex:
    print("[registry] 外部会话登记不可用，使用内置名单: %s" % _ex, file=sys.stderr)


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


def _find_inbox_media(local_id, room: str = "") -> str:
    """只按 (room, local_id) 查 inbox 已显式落盘的素材，避免不同会话同号 local_id 串档。"""
    try:
        lid = int(local_id or 0)
        store_dir = str(HERE)
        if store_dir not in sys.path:
            sys.path.insert(0, store_dir)
        import attachment_store
        if room:
            rec = attachment_store.find_materialized(room, lid)
            if rec and rec.get("kind") != "voice":
                return rec["filePath"]
        return ""
    except Exception:
        pass
    return ""


def describe_message(row: dict, names: dict[str, str], room: str = "") -> dict | None:
    """把一条 DB 行变成窗口可读的气泡；读不出来的类型直接返回 None（不读、不塞乱码）。"""
    typ = _as_text(row.get("type")).strip()
    raw = _as_text(row.get("content"))
    username = _as_text(row.get("sender_username"))
    kind = "text"
    file_path = ""
    voice_transcript = False
    system = typ == "系统消息"
    if typ == "文本":
        body = raw.strip()
        if not body:
            return None
    elif typ == "图片":
        kind, body = "image", "[图片]"
        file_path = _find_inbox_media(row.get("local_id"), room)
    elif typ == "语音":
        kind, body = "voice", "[语音]"
        try:
            lid = int(row.get("local_id") or 0)
            store_dir = str(HERE)
            if store_dir not in sys.path:
                sys.path.insert(0, store_dir)
            import attachment_store
            rec = attachment_store.find_materialized(room, lid, "voice") if room else None
            transcript = str(rec.get("transcript") or "").strip() if rec else ""
            if transcript:
                body = "[语音转文字] " + transcript[:2000]
                voice_transcript = True
        except Exception:
            pass
    elif typ == "视频":
        kind, body = "video", "[视频]"
        file_path = _find_inbox_media(row.get("local_id"), room)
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
                rec = attachment_store.find_materialized(room, int(row.get("local_id") or 0), "file") if room else None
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
    is_self = (not system) and username == EXPECT_SELF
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
        "needsMaterialize": bool(kind in ("image", "video", "card") and not file_path or (kind == "voice" and not voice_transcript)),
        "downloadable": bool(kind in ("image", "video", "card", "voice")),
    }


class DockWorker:
    def __init__(self) -> None:
        self.db = None
        self.gui = None
        self.names: dict[str, str] = {}
        self.cmd_queue: queue.Queue = queue.Queue()
        self.last_signature = None
        self.current_messages: list[dict] = []
        self.current_conversations: list[dict] = []
        self.active_id = "sample-group-a"
        self.active_path = RUNTIME / "active.json"
        try:
            saved = json.loads(self.active_path.read_text(encoding="utf-8"))
            if any(c["id"] == saved.get("activeId") for c in CONVERSATIONS):
                self.active_id = saved["activeId"]
        except Exception:
            pass
        self.last_max_seq = 0
        self.last_error = ""
        self.started_at = int(time.time())

    def active_conv(self) -> dict:
        for c in CONVERSATIONS:
            if c["id"] == self.active_id:
                return c
        return CONVERSATIONS[0]

    # ------------------------------------------------------------------ DB
    def ensure_db(self):
        if self.db is not None:
            return self.db
        from wechatauto import WeChatDB

        db = WeChatDB(account=ACCOUNT)
        selfinfo = db.get_self_info() or {}
        wxid = _as_text(selfinfo.get("username"))
        if wxid and wxid != EXPECT_SELF:
            raise RuntimeError("当前登录账号 %r 与绑定账号 %r 不一致，拒绝读取/发送" % (wxid, EXPECT_SELF))
        self.db = db
        # 接入名单与微信 DB 的硬校验：只在启动时核一次，对不上整个侧车就不工作。
        self.names = {EXPECT_SELF: "我"}
        for c in CONVERSATIONS:
            u = c["username"]
            if c["kind"] == "group":
                got = db.group_id_to_name(u)
                if got != c["name"]:
                    raise RuntimeError("群名校验失败：%r 实际=%r 期望=%r" % (u, got, c["name"]))
                for m in db.get_group_members(u) or []:
                    mu = _as_text(m.get("username"))
                    if mu and mu != EXPECT_SELF:
                        self.names[mu] = _as_text(m.get("remark") or m.get("nick_name") or mu)
            else:
                got = db.get_nickname(u)
                if got != c["name"]:
                    raise RuntimeError("联系人显示名校验失败：%r 实际=%r 期望=%r" % (u, got, c["name"]))
                if u != EXPECT_SELF:
                    self.names[u] = c["name"]
        log("DB opened account=%s allowed=%d: %s" % (
            db.account, len(CONVERSATIONS), ", ".join(c["name"] for c in CONVERSATIONS)))
        return db

    def poll_once(self) -> None:
        try:
            db = self.ensure_db()
            by_user = {}
            try:
                for s in db.get_sessions() or []:
                    u = _as_text(s.get("username"))
                    if u:
                        by_user[u] = s
            except Exception:
                pass
            convs = []
            for c in CONVERSATIONS:
                s = by_user.get(c["username"]) or {}
                convs.append({
                    "id": c["id"], "name": c["name"], "kind": c["kind"],
                    "code": c.get("code", ""),
                    "last_time": int(s.get("last_time") or 0),
                    "last_text": _as_text(s.get("summary"))[:240],
                })
            convs.sort(key=lambda x: (x["last_time"], x["name"]), reverse=True)
            self.current_conversations = convs
            active = self.active_conv()
            rows = db.get_messages(active["username"], limit=MAX_MESSAGES + 30) or []
            rows = sorted(rows, key=lambda r: (int(r.get("sort_seq") or 0), int(r.get("local_id") or 0)))
            msgs = [m for m in (describe_message(r, self.names, active["username"]) for r in rows) if m is not None][-MAX_MESSAGES:]
            self.last_max_seq = int(msgs[-1]["seq"]) if msgs else 0
            sig = (
                self.active_id, len(msgs),
                msgs[-1]["id"] if msgs else "",
                msgs[-1]["text"][:80] if msgs else "",
                tuple((m["id"], bool(m.get("filePath")), bool(m.get("needsMaterialize"))) for m in msgs),
                tuple((c["id"], c["last_time"], c["last_text"][:120]) for c in convs),
            )
            recovered = bool(self.last_error)
            if self.last_error:
                self.last_error = ""
            if recovered or sig != self.last_signature:
                self.last_signature = sig
                self.current_messages = msgs
                self.emit_state()
        except Exception as e:
            text = str(e)[:500]
            if text != self.last_error:
                self.last_error = text
                log("poll failed: " + traceback.format_exc()[-700:])
                self.emit_state()
                # DB 连接可能坏了，下次重新打开
                self.db = None

    def emit_state(self) -> None:
        active = self.active_conv()
        emit({
            "type": "state",
            "state": {
                "ok": not bool(self.last_error),
                "status": "ready" if self.db is not None and not self.last_error else ("error" if self.last_error else "starting"),
                "group": active["name"],
                "room": active["username"],
                "activeId": self.active_id,
                "conversations": self.current_conversations,
                "messages": self.current_messages,
                "error": self.last_error or None,
                "messageLimit": MAX_MESSAGES,
                "updated_at": int(time.time()),
                "started_at": self.started_at,
            },
        })

    # ------------------------------------------------------------------ send
    def ensure_gui(self):
        if self.gui is not None:
            try:
                if self.gui.is_alive():
                    return self.gui
            except Exception:
                pass
            try:
                self.gui.release_foreground()
            except Exception:
                pass
            self.gui = None
        from wechatauto import WeChatGUI

        self.gui = WeChatGUI()
        log("WeChatGUI created (hwnd=%s)" % (getattr(self.gui, "main_hwnd", "?"),))
        return self.gui

    def handle_send(self, cmd: dict) -> None:
        """小窗手动发送：走与自动回复同一套镜像主窗后台通道。

        对外的微信消息正文只有用户在小窗里输入的原文；D+位号只是旧桥内部标记，不再拼进正文。
        草稿优先：当前可见输入框有草稿就等待，直到用户清空或发送后再切会话/提交。
        """
        cid = _as_text(cmd.get("id"))
        text = cmd.get("text")
        result = {"type": "send_result", "id": cid, "ok": False, "confirmed": False, "error": ""}
        try:
            bw = str(WORKSPACE / "bridge" / "worker")
            if bw not in sys.path: sys.path.insert(0, bw)
            from send_mode import get_mode
            if get_mode() == "dedicated":
                result["error"] = "独立模式：小窗输入已关闭，仅保留读取与复制；请到微信端发送"
                emit(result); return
        except Exception:
            pass
        requested = _as_text(cmd.get("convId") or self.active_id)
        if requested != self.active_id:
            result["error"] = "会话已切换，请确认当前会话后再发送"
            emit(result)
            return
        active = self.active_conv()
        target_name = active["name"]
        room = active["username"]
        if not isinstance(text, str) or not text.strip():
            result["error"] = "不能发送空消息"
            emit(result)
            return
        if len(text) > 8000:
            result["error"] = "文字太长（最多 8000 字符）"
            emit(result)
            return
        # 不添加 Dxx、不裁剪、不改写正文；只发用户输入的内容。
        wire_text = text.strip()
        sender_dir = str(WORKSPACE / "bridge" / "worker")
        if sender_dir not in sys.path:
            sys.path.insert(0, sender_dir)
        intent = "dock-%s-%d" % (cid, int(time.time() * 1000))
        _ledger_add_intent(intent, room, wire_text)
        log("send begin id=%s target=%r len=%s via mirrored-main-bg" % (cid, target_name, len(wire_text)))
        res = None
        deadline = time.time() + 120.0
        try:
            from bg_output import send_text_background
            while True:
                res = send_text_background(wire_text, target=target_name, room=room, account=ACCOUNT, echo_timeout=8.0)
                if res.get("ok"):
                    break
                # 草稿优先：有草稿/刚好读不到界面时继续等；其他失败按结果返回。
                if res.get("retryable") and res.get("code") in ("main_draft_busy", "main_target_draft_busy", "main_uia_busy", "target_input_unreadable") and time.time() < deadline:
                    time.sleep(0.5)
                    continue
                break
            if res.get("ok"):
                result["ok"] = True
                result["confirmed"] = True
                result["echo"] = res.get("echo")
                result["transport"] = res.get("transport")
                result["switched"] = bool(res.get("switched"))
                result["sample_source"] = res.get("sample_source")
                log("send done id=%s ok=True confirmed=True echo=%s switched=%s" % (cid, res.get("echo"), res.get("switched")))
            else:
                result["error"] = str(res.get("error") or "发送失败")[:1000]
                result["retryable"] = bool(res.get("retryable"))
                result["code"] = res.get("code")
                log("send failed id=%s code=%s error=%s" % (cid, res.get("code"), result["error"]))
        except Exception as e:
            result["error"] = "发送过程出错：%s" % str(e)[:1000]
            log("send exception id=%s: %s" % (cid, traceback.format_exc()[-1200:]))
        finally:
            try:
                _ledger_finish_intent(intent, (res or {}).get("echo") if (res or {}).get("ok") else None)
            except Exception as e:
                log("ledger finish failed: %s" % e)
            emit(result)
            try:
                self.poll_once()
            except Exception:
                pass

    def handle_materialize(self, cmd: dict) -> None:
        """用户在小窗点击某条非文字消息的下载/复制按钮：这是显式授权，才可把原件落到指定 inbox。"""
        rid = str(cmd.get("id") or "")
        mid = str(cmd.get("mid") or "")
        result = {"type": "attachment_result", "id": rid, "ok": False, "error": ""}
        try:
            m = next((x for x in self.current_messages if x.get("id") == mid), None)
            if not m:
                raise RuntimeError("消息不在当前列表")
            kind = m.get("kind")
            if kind == "card":
                kind = "file"
            if kind not in ("image", "video", "voice", "file"):
                raise RuntimeError("这条不是可下载的非文字附件")
            db = self.ensure_db(); room = self.active_conv()["username"]; lid = int(m["local_id"]); shard = str(m["id"]).split(":")[0]
            rows = db.get_messages(room, limit=120) or []
            row = next((x for x in rows if int(x.get("local_id") or 0) == lid and str(x.get("shard") or shard) == shard), {})
            raw = _as_text(row.get("content"))
            title = _clean_xml_title(raw) or m.get("text", "").lstrip("📎🔗 ").strip()
            store_dir = str(HERE)
            if store_dir not in sys.path:
                sys.path.insert(0, store_dir)
            import attachment_store
            log("materialize click mid=%s kind=%s" % (mid, kind))
            # 图片的原图下载按会话名定位气泡（不是 XML title）；文件才用原文件名。
            chat_or_title = self.active_conv()["name"] if kind == "image" else title
            res = attachment_store.materialize(db, room, lid, kind, "dock_copy_click", shard=shard, display_name=chat_or_title, content=raw)
            result.update(res); result["ok"] = True
            log("materialize done mid=%s kind=%s path=%s" % (mid, kind, res.get("filePath")))
            self.poll_once()
            # 元数据（filePath/needsMaterialize）改变也要让前端立刻拿到新 state。
            self.emit_state()
        except Exception as e:
            result["error"] = str(e)[:500]
            log("materialize failed mid=%s: %s" % (mid, traceback.format_exc()[-700:]))
        emit(result)

    # ------------------------------------------------------------------ loop
    def handle_select(self, cmd: dict) -> None:
        req_id = _as_text(cmd.get("id"))
        conv_id = _as_text(cmd.get("convId"))
        if not any(c["id"] == conv_id for c in CONVERSATIONS):
            emit({"type": "select_result", "id": req_id, "ok": False, "error": "不在接入名单里"})
            return
        self.active_id = conv_id
        self.last_signature = None
        self.last_max_seq = 0
        self.current_messages = []
        try:
            self.active_path.write_text(json.dumps({"activeId": conv_id}, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
        try:
            self.poll_once()
            ok, err = True, ""
        except Exception as e:
            ok, err = False, str(e)[:300]
        emit({"type": "select_result", "id": req_id, "ok": ok, "error": err, "activeId": conv_id})

    def _stdin_reader(self) -> None:
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    cmd = json.loads(line)
                except Exception:
                    log("bad stdin JSON: " + line[:200])
                    continue
                self.cmd_queue.put(cmd)
        except Exception:
            log("stdin reader ended: " + traceback.format_exc()[-400:])
        finally:
            self.cmd_queue.put({"cmd": "__eof__"})

    def run(self) -> int:
        # 在启动 stdin 线程之前先导入 UIA 依赖：实测首次发信时在子线程存在的情况下
        # 才懒导入 numpy/UIA，会卡在 import 数分钟；预热后读 current_chat 恢复正常。
        try:
            import wechatauto.uia_driver  # noqa: F401
        except Exception:
            log("uia warmup failed: " + traceback.format_exc()[-500:])
        threading.Thread(target=self._stdin_reader, name="dock-stdin", daemon=True).start()
        active = self.active_conv()
        emit({"type": "hello", "pid": os.getpid(), "group": active["name"], "room": active["username"],
              "conversations": len(CONVERSATIONS), "started_at": self.started_at})
        log("dock-worker started pid=%s" % os.getpid())
        while True:
            cmd = None
            try:
                cmd = self.cmd_queue.get(timeout=POLL_SECONDS)
            except queue.Empty:
                pass
            if cmd is not None:
                if cmd.get("cmd") == "shutdown" or cmd.get("cmd") == "__eof__":
                    log("dock-worker stopping")
                    break
                if cmd.get("cmd") == "send_text":
                    self.handle_send(cmd)
                elif cmd.get("cmd") == "materialize_attachment":
                    self.handle_materialize(cmd)
                elif cmd.get("cmd") == "select":
                    self.handle_select(cmd)
                else:
                    emit({"type": "send_result", "id": str(cmd.get("id") or ""), "ok": False, "error": "未知命令"})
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
