# -*- coding: utf-8 -*-
"""{{INBOUND_GROUP_NAME}}微信通道 · 本机长驻 worker（由 DSH 插件 wechat-bridge 拉起）。

职责：
  1. 用 wechatauto 只读增量轮询绑定群（默认 {{INBOUND_GROUP_NAME}} / {{INBOUND_ROOM_ID}}）的新消息；
  2. 把白名单房间里的非系统新消息交给 DSH 插件（stdout JSON 行），等插件 ack；
  3. 接收插件命令，用 wechatauto.WeChatGUI（UIA/OCR）向绑定群发送文本 / 图片 / 文件；
  4. 发送前拍 DB 水位，发送后回读 DB 确认并把「桥自己发出的回声」记入持久台账；
     非台账的新消息（哪怕是 sender_id==2 的本账号自聊消息）一律视为用户输入。

协议（每行一个 JSON，UTF-8）：
  worker -> plugin
    {"type":"ready", ...}
    {"type":"inbound","msg":{key,seq,local_id,shard,create_time,type,content,text,sender_id,sender_username,roomId,selfWxid}}
    {"type":"result","id":...,"ok":bool,"data":{...},"error":...}
    {"type":"warning","code":...,"message":...}
  plugin -> worker
    {"id":"...","cmd":"ack","key":"<msg key>"}
    {"id":"...","cmd":"send_text","text":"...","meta":{...}}
    {"id":"...","cmd":"send_image","path":"...","meta":{...}}
    {"id":"...","cmd":"send_file","path":"...","meta":{...}}
    {"id":"...","cmd":"status"}
    {"id":"...","cmd":"shutdown"}

只读微信数据库：本进程绝不写微信 DB；状态写到 --state-dir 下自己的 worker-state.json。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
import logging.handlers
import os
import queue
import sys
import tempfile
import threading
import time
import traceback
from datetime import datetime, timezone, timedelta

from echo_rules import (
    ECHO_CLAIM_TTL_SECONDS,
    VIDEO_WAIT_ECHO_SECONDS,
    entry_age_seconds,
    is_video_entry,
    match_echo,
    prepare_entry_facts,
)
from send_guard import (
    SendGuardError,
    resolve_bound_room,
    safe_send_attachment,
    safe_send_text,
)

# ---------------------------------------------------------------------------
# 先把真实 stdout 留下来做协议通道，再把 fd 1 重定向到 stderr：
# wechatauto / uiautomation 任何 print 都不会污染 JSON 行协议。
# ---------------------------------------------------------------------------
_PROTO_FD = os.dup(1)
try:
    os.dup2(2, 1)
except Exception:
    pass

LOG = logging.getLogger("wechat-bridge.worker")

MSG_SYSTEM_TYPES = {"系统消息"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp"}
TZ = timezone(timedelta(hours=8))

# 2026-12-17 越群事故后加的硬绑定：worker 只服务「{{INBOUND_GROUP_NAME}}」这一个人群。
# 不依赖 GUI 进程内缓存；发送前还要求 DB 里“群名→room”精确且唯一解析回下面的 room。
BOUND_ROOM = "{{INBOUND_ROOM_ID}}"
BOUND_GROUP = "{{INBOUND_GROUP_NAME}}"


def now_iso() -> str:
    return datetime.now(TZ).isoformat(timespec="seconds")


def emit(obj: dict) -> None:
    """写一行 JSON 到真实 stdout 并立即 flush。"""
    try:
        line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), default=str)
        os.write(_PROTO_FD, (line + "\n").encode("utf-8"))
    except Exception:
        # 协议通道坏了（插件已退出）——日志里留痕，主循环会因 stdin EOF 退出
        try:
            LOG.warning("emit failed: %s", traceback.format_exc().replace("\n", " | ")[:500])
        except Exception:
            pass


def msg_key(m: dict) -> str:
    """跨分片唯一的稳定消息标识：shard + local_id + sort_seq。"""
    return "%s|%s|%s" % (m.get("shard") or "", m.get("local_id"), m.get("sort_seq"))


def atomic_write_json(path: str, data: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass


def norm_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        value = value.decode("utf-8", "replace")
    s = str(value).replace("\r\n", "\n").replace("\r", "\n")
    return s.strip()


def find_main_window():
    """构建 WeChatGUI；失败时抛异常（调用方记 failed）。

    2026-12-19 双开后：WeChatGUI() 按窗口面积会选到另一个小号的新窗口，
    旧桥发送就会一直去 open_chat('{{INBOUND_GROUP_NAME}}') 失败。主号窗口由验证过的 CUA/DB
    定位后写入 state/worker/main-hwnd.txt，这里优先按保存的 HWND 绑定；
    文件不存在或已失效时再退回原来的自动选择。
    """
    from wechatauto import WeChatGUI
    hwnd_path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "state", "worker", "main-hwnd.txt")
    try:
        with open(hwnd_path, "r", encoding="utf-8") as f:
            saved = int(str(f.read()).strip())
        if saved:
            return WeChatGUI(hwnd=saved)
    except Exception as e:
        try:
            LOG.warning("saved main WeChat HWND unavailable (%s); fallback auto-select", e)
        except Exception:
            pass
    return WeChatGUI()


class Worker:
    def __init__(self, args):
        self.args = args
        self.room = args.room
        self.group = args.group
        if self.room != BOUND_ROOM or self.group != BOUND_GROUP:
            raise RuntimeError(
                "绑定校验失败：worker 只允许 room=%r group=%r，收到 room=%r group=%r（拒绝启动，防止发错群）"
                % (BOUND_ROOM, BOUND_GROUP, self.room, self.group)
            )
        self.account = args.account or ""
        self.expect_self = args.expect_self or ""
        self.poll_interval = max(0.3, float(args.poll_interval))
        self.state_path = os.path.join(args.state_dir, "worker-state.json")
        self.state = None
        self.db = None
        self.db_broken_since = None
        self.db_errors = 0
        self.next_db_retry = 0.0
        self.gui = None
        self.cmd_queue: "queue.Queue[dict]" = queue.Queue()
        self.stop = False
        self.emitted_keys = set()
        self.last_poll_ok = 0.0
        self.last_poll_error = ""
        self.started_at = now_iso()
        self._stdin_eof = False

    # ------------------------------------------------------------------ state
    def load_or_init_state(self):
        if os.path.isfile(self.state_path):
            with open(self.state_path, "r", encoding="utf-8") as f:
                st = json.load(f)
            if st.get("room") != self.room:
                raise RuntimeError(
                    "state room mismatch: state=%r config=%r（拒绝混用两个群的台账）" % (st.get("room"), self.room)
                )
            if self.expect_self and st.get("self_wxid") and st.get("self_wxid") != self.expect_self:
                raise RuntimeError(
                    "state self_wxid mismatch: state=%r config=%r" % (st.get("self_wxid"), self.expect_self)
                )
            for k, default in (
                ("pending_inbound", []), ("outbound", []), ("echo_keys", []),
                ("decided_keys", []), ("processed_keys", []),
            ):
                st.setdefault(k, default)
            self.state = st
            LOG.info("state loaded: cursor_seq=%s pending=%d decided=%d echo=%d",
                     st.get("cursor_seq"), len(st["pending_inbound"]), len(st["decided_keys"]), len(st["echo_keys"]))
            return False
        # 首次启用：从当前最新位置起算，绝不回放历史。
        db = self.open_db()
        rows = db.get_messages(self.room, limit=60)
        baseline_seq = max([int(r.get("sort_seq") or 0) for r in rows] or [0])
        decided = [msg_key(r) for r in rows]
        self.state = {
            "version": 1,
            "room": self.room,
            "group": self.group,
            "self_wxid": self.expect_self,
            "account": db.account,
            "initialized_at": now_iso(),
            "cursor_seq": baseline_seq,
            "pending_inbound": [],
            "outbound": [],
            "echo_keys": [],
            "decided_keys": decided[-2000:],
            "processed_keys": [],
            "stats": {"inbound_total": 0, "outbound_total": 0, "outbound_confirmed": 0},
        }
        self.save_state()
        LOG.info("FIRST ENABLE baseline: cursor_seq=%s, %d recent rows marked decided (history not replayed)",
                 baseline_seq, len(decided))
        return True

    def save_state(self):
        if self.state is not None:
            self.state["updated_at"] = now_iso()
            atomic_write_json(self.state_path, self.state)

    def _remember(self, bucket: str, key: str, cap: int = 4000):
        arr = self.state.setdefault(bucket, [])
        if key not in arr:
            arr.append(key)
            if len(arr) > cap:
                del arr[: len(arr) - cap]

    # --------------------------------------------------------------------- db
    def open_db(self):
        from wechatauto import WeChatDB, auto_detect_db_dir
        db_dir = self.args.db_dir or auto_detect_db_dir()
        if not db_dir:
            raise RuntimeError("未找到微信数据库目录（auto_detect_db_dir 为空）")
        kwargs = {"db_dir": db_dir}
        if self.account:
            kwargs["account"] = self.account
        db = WeChatDB(**kwargs)
        selfinfo = db.get_self_info() or {}
        wxid = selfinfo.get("username")
        if self.expect_self and wxid != self.expect_self:
            raise RuntimeError(
                "当前登录账号(%s)与绑定账号(%s)不一致，拒绝读取/发送" % (wxid, self.expect_self)
            )
        if not self.state or not self.state.get("account"):
            self.account = db.account
        elif self.account and db.account != self.account:
            raise RuntimeError("wechatauto 选中的账号目录(%s)与绑定(%s)不一致" % (db.account, self.account))
        return db

    def ensure_db(self):
        if self.db is not None:
            return True
        now = time.time()
        if now < self.next_db_retry:
            return False
        try:
            self.db = self.open_db()
            self.db_errors = 0
            self.db_broken_since = None
            LOG.info("WeChatDB opened (account=%s)", self.db.account)
            return True
        except Exception as e:
            self.db_errors += 1
            self.db = None
            self.next_db_retry = now + min(15.0, 1.0 + 2.0 * self.db_errors)
            self.last_poll_error = str(e)
            LOG.warning("open WeChatDB failed (%d): %s", self.db_errors, e)
            emit({"type": "warning", "code": "db-open-failed", "message": str(e)[:300]})
            return False

    def drop_db(self, reason: str):
        self.db = None
        self.db_broken_since = self.db_broken_since or now_iso()
        self.db_errors += 1
        self.next_db_retry = time.time() + min(15.0, 1.0 + 2.0 * self.db_errors)
        self.last_poll_error = reason
        LOG.warning("WeChatDB dropped (%d): %s", self.db_errors, reason[:400])
        if self.db_errors == 1 or self.db_errors % 5 == 0:
            emit({"type": "warning", "code": "db-read-failed", "message": reason[:300]})

    # ------------------------------------------------------------------ poll
    def normalize(self, m: dict) -> dict:
        typ = m.get("type") or ""
        content = m.get("content")
        if isinstance(content, bytes):
            content = content.decode("utf-8", "replace")
        content = "" if content is None else str(content)
        if typ == "文本":
            text = content
        elif typ == "图片":
            text = "[微信用户发来一张图片]"
        elif typ == "文件/链接/卡片":
            text = "[微信用户发来文件/链接/卡片] %s" % (content[:300],)
        else:
            text = "[微信用户发来%s消息] %s" % (typ or "未知类型", content[:300])
        if len(text) > 20000:
            text = text[:20000] + "\n…（消息过长，已截断）"
        # 只引用用户已显式点击/要求后落到指定 inbox 的素材；轮询本身绝不下载。
        inbox_path = None
        inbox_transcript = None
        if typ != "文本":
            try:
                inbox = Path(__file__).resolve().parents[2] / "content" / "wechat-dock" / "inbox"
                manifest = json.loads((inbox / "materialized.json").read_text(encoding="utf-8"))
                rec = manifest.get("%s|%s" % (self.room, m.get("local_id")))
                if isinstance(rec, dict) and rec.get("filePath") and Path(rec["filePath"]).is_file():
                    inbox_path = str(Path(rec["filePath"]).resolve())
                    inbox_transcript = rec.get("transcript")
            except Exception:
                pass
        return {
            "key": msg_key(m),
            "seq": int(m.get("sort_seq") or 0),
            "local_id": m.get("local_id"),
            "shard": m.get("shard"),
            "create_time": m.get("create_time"),
            "type": typ,
            "content": content,
            "text": text,
            "filePath": inbox_path,
            "transcript": inbox_transcript,
            "sender_id": m.get("sender_id"),
            "sender_username": m.get("sender_username"),
            "roomId": self.room,
            "selfWxid": self.expect_self,
            "discovered_at": now_iso(),
        }

    def poll_once(self):
        if not self.ensure_db():
            return
        st = self.state
        since = max(-1, int(st.get("cursor_seq") or 0) - 1)
        known = set(st["decided_keys"]) | set(st["echo_keys"]) | {p["key"] for p in st["pending_inbound"]}
        progressed = False
        for _ in range(25):
            try:
                rows = self.db.get_new_messages(self.room, since_seq=since, limit=200)
            except Exception as e:
                self.drop_db("get_new_messages: %s" % e)
                return
            if not rows:
                break
            advanced = False
            for m in rows:
                try:
                    seq = int(m.get("sort_seq") or 0)
                    key = msg_key(m)
                    if seq > int(st.get("cursor_seq") or 0):
                        st["cursor_seq"] = seq
                        advanced = True
                    if key in known:
                        continue
                    # 迟到回声认领：视频发送超时判 unverified 后，若它自己的视频行稍后才被
                    # 轮询到（指纹吻合、仍在 TTL 内），应先归为 outbound echo，绝不能当用户输入。
                    claimed = self._claim_late_echo_row(m)
                    if claimed is not None:
                        known.add(key)
                        continue
                    known.add(key)
                    if (m.get("type") or "") in MSG_SYSTEM_TYPES:
                        self._remember("decided_keys", key)
                        continue
                    item = self.normalize(m)
                    st["pending_inbound"].append(item)
                    st["stats"]["inbound_total"] = int(st["stats"].get("inbound_total", 0)) + 1
                    LOG.info("INBOUND new: key=%s type=%s sender_id=%s content=%r",
                             key, m.get("type"), m.get("sender_id"), (item["text"] or "")[:120])
                except Exception:
                    LOG.exception("normalize message failed: %r", str(m)[:300])
            progressed = progressed or advanced
            if len(rows) < 200 or not advanced:
                break
            since = max(-1, int(st["cursor_seq"]) - 1)
        if progressed or not st.get("last_poll_ok"):
            st["last_poll_ok"] = now_iso()
            self.save_state()
        self.last_poll_ok = time.time()
        self.last_poll_error = ""
        self.emit_pending()

    def emit_pending(self):
        """把尚未 ack 的入站消息发给插件；同连接内不重复，重连后重发直至 ack。"""
        for item in self.state["pending_inbound"]:
            if item["key"] in self.emitted_keys:
                continue
            emit({"type": "inbound", "msg": item})
            self.emitted_keys.add(item["key"])
            LOG.info("INBOUND emitted to plugin: key=%s", item["key"])

    # --------------------------------------------------------------- commands
    def handle_ack(self, cmd: dict):
        key = cmd.get("key")
        st = self.state
        before = len(st["pending_inbound"])
        st["pending_inbound"] = [p for p in st["pending_inbound"] if p["key"] != key]
        if len(st["pending_inbound"]) != before:
            self._remember("decided_keys", key)
            self._remember("processed_keys", key)
            self.emitted_keys.discard(key)
            self.save_state()
            LOG.info("INBOUND acked by plugin: key=%s (pending=%d)", key, len(st["pending_inbound"]))
        else:
            # 幂等：重复 ack 也补记 decided，防止 tie 重放
            self._remember("decided_keys", key)
            self.save_state()

    def handle_status(self, cmd: dict):
        st = self.state or {}
        out = [o for o in st.get("outbound", []) if o.get("state") in ("sending", "confirmed", "unverified", "failed")]
        data = {
            "pid": os.getpid(),
            "room": self.room,
            "group": self.group,
            "account": st.get("account"),
            "self_wxid": st.get("self_wxid"),
            "cursor_seq": st.get("cursor_seq"),
            "pending_inbound": len(st.get("pending_inbound", [])),
            "outbound_recent": out[-20:],
            "echo_keys": st.get("echo_keys", [])[-20:],
            "db_ok": self.db is not None,
            "db_errors": self.db_errors,
            "last_poll_error": self.last_poll_error,
            "last_poll_ok_at": datetime.fromtimestamp(self.last_poll_ok, TZ).isoformat(timespec="seconds") if self.last_poll_ok else None,
            "gui_alive": bool(self.gui is not None and self.gui.is_alive()) if self.gui is not None else False,
            "initialized_at": st.get("initialized_at"),
            "started_at": self.started_at,
            "now": now_iso(),
        }
        self.reply_ok(cmd, data)

    def reply_ok(self, cmd: dict, data):
        emit({"type": "result", "id": cmd.get("id"), "cmd": cmd.get("cmd"), "ok": True, "data": data})

    def reply_err(self, cmd: dict, error: str, extra: dict | None = None):
        payload = {"type": "result", "id": cmd.get("id"), "cmd": cmd.get("cmd"), "ok": False, "error": error}
        if extra:
            payload.update(extra)
        emit(payload)

    # ------------------------------------------------------------------- send
    def _capture_before(self):
        """发送前：取近 30 条消息的身份集合 + 最大 sort_seq 作为水位。"""
        try:
            rows = self.db.get_messages(self.room, limit=30) if self.db is not None else []
        except Exception as e:
            LOG.warning("capture before-watermark failed: %s", e)
            rows = []
        before_keys = {msg_key(r) for r in rows}
        before_seq = max([int(self.state.get("cursor_seq") or 0)] + [int(r.get("sort_seq") or 0) for r in rows])
        return before_keys, before_seq

    def _match_echo(self, entry: dict, m: dict) -> bool:
        # 具体匹配规则在 echo_rules.py（纯逻辑、可单测）；这里只补视频项的文件 facts。
        try:
            prepare_entry_facts(entry)
        except Exception:
            pass
        return match_echo(entry, m)

    # --------------------------------------------------- late echo / reconcile
    def _entry_late_claimable(self, entry: dict, now=None) -> bool:
        """超时后仍可迟到认领的 outbound：仅 gui_ok 的视频类 unverified 项，且 TTL 内。

        只对视频类开放迟到认领：文本/图片/普通文件的回声通常在即时等待里已确认；
        若它们真的超时，再拿“任意同类新消息”补认领会增加误吞用户消息的风险。
        """
        if entry.get("state") != "unverified" or not entry.get("gui_ok"):
            return False
        if not is_video_entry(entry):
            return False
        return entry_age_seconds(entry, now=now) <= ECHO_CLAIM_TTL_SECONDS

    def _claim_late_echo_row(self, m: dict):
        """poll 到的新行若是某条未决视频发送的迟到回声，返回被确认的 entry；否则 None。"""
        try:
            if int(m.get("sender_id") or 0) != 2:
                return None
        except Exception:
            return None
        typ = m.get("type") or ""
        if typ not in ("视频", "文件/链接/卡片"):
            return None
        key = msg_key(m)
        now = time.time()
        for entry in reversed(self.state.get("outbound", [])):
            if not self._entry_late_claimable(entry, now=now):
                continue
            if key in set(entry.get("before_keys") or []):
                continue
            if key in self.state.get("echo_keys", []):
                continue
            if not self._match_echo(entry, m):
                continue
            self._confirm_outbound(entry, m, late=True, source="poll")
            LOG.info("OUTBOUND late-confirmed: client_id=%s kind=%s echo=%s source=poll",
                     entry.get("client_id"), entry.get("kind"), key)
            return entry
        return None

    def _sweep_pending_echoes(self):
        """启动时：旧 pending_inbound 里若混入了未决视频发送的回声，先认领并移除，避免当用户输入。"""
        st = self.state
        pending = st.get("pending_inbound") or []
        if not pending:
            return
        now = time.time()
        if not any(self._entry_late_claimable(e, now=now) for e in st.get("outbound", [])):
            return
        keep = []
        changed = False
        for item in pending:
            key = item.get("key") or msg_key(item)
            matched = None
            for entry in reversed(st.get("outbound", [])):
                if not self._entry_late_claimable(entry, now=now):
                    continue
                if key in set(entry.get("before_keys") or []):
                    continue
                if key in st.get("echo_keys", []):
                    continue
                if self._match_echo(entry, item):
                    matched = entry
                    break
            if matched is not None:
                self._confirm_outbound(matched, item, late=True, source="pending-sweep")
                self._remember("decided_keys", key)
                changed = True
                LOG.info("OUTBOUND late-confirmed: client_id=%s kind=%s echo=%s source=pending-sweep (removed from pending_inbound)",
                         matched.get("client_id"), matched.get("kind"), key)
            else:
                keep.append(item)
        if changed:
            st["pending_inbound"] = keep
            self.save_state()

    def _wait_echo(self, entry: dict, timeout: float):
        """发送后轮询 DB 回读本条回声；返回匹配的消息行或 None。"""
        deadline = time.time() + timeout
        before_keys = set(entry.get("before_keys") or [])
        while time.time() < deadline:
            rows = []
            try:
                if self.db is None:
                    # 发送期间 DB 可能被 drop，重开
                    if not self.ensure_db():
                        time.sleep(0.5)
                        continue
                rows = self.db.get_messages(self.room, limit=40)
            except Exception as e:
                LOG.warning("echo read failed: %s", e)
                self.drop_db("echo read: %s" % e)
                time.sleep(0.5)
                continue
            for m in rows:  # 最近在前
                key = msg_key(m)
                if key in before_keys:
                    continue
                if key in self.state["echo_keys"]:
                    continue
                if self._match_echo(entry, m):
                    return m
            time.sleep(0.4)
        return None

    def _confirm_outbound(self, entry: dict, echo: dict, late: bool = False, source: str = "wait"):
        """把 outbound 项标为 confirmed 并写入 echo 台账（即时确认与迟到认领共用，幂等）。"""
        if entry.get("state") == "confirmed":
            return
        ekey = echo.get("key") or msg_key(echo)
        prev_state = entry.get("state")
        entry["state"] = "confirmed"
        entry["confirmed_at"] = now_iso()
        if late:
            entry["late_confirmed"] = True
            entry["late_confirmed_at"] = entry["confirmed_at"]
            entry["late_confirm_source"] = source
            entry["previous_state"] = prev_state
            if entry.get("error"):
                entry["previous_error"] = entry.get("error")
            entry["error"] = None
        entry["echo"] = {
            "key": ekey,
            "seq": int(echo.get("sort_seq") or echo.get("seq") or 0),
            "local_id": echo.get("local_id"),
            "shard": echo.get("shard"),
            "create_time": echo.get("create_time"),
            "type": echo.get("type"),
            "sender_id": echo.get("sender_id"),
            "content_preview": str(echo.get("content") or "")[:200],
        }
        self._remember("echo_keys", ekey)
        self._remember("decided_keys", ekey)
        self._remember("processed_keys", ekey)
        self.state["stats"]["outbound_confirmed"] = int(self.state["stats"].get("outbound_confirmed", 0)) + 1
        self.save_state()

    def _ensure_gui(self):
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
        self.gui = find_main_window()
        LOG.info("WeChatGUI created (hwnd=%s)", getattr(self.gui, "main_hwnd", "?"))
        return self.gui

    def _assert_room_identity(self):
        """发送前用只读 DB 复核“群名↔room”硬绑定（群名必须唯一解析回绑定 room）。"""
        if not self.ensure_db():
            raise SendGuardError("WeChat DB 不可用，无法复核群名→room 硬绑定；拒绝发送")
        return resolve_bound_room(self.db, self.group, self.room)

    def _gui_send(self, entry: dict):
        """安全发送：不再调用 guia 的 send_msg/send_file/send_image（2026-12-17 越群事故）。

        顺序：bring_to_front → DB 群名↔room 复核 → 清 guia 缓存 → 显式 open_chat(绑定群)
        → UIA 回读当前会话 → 自粘贴 → 回车前再次回读 → 才回车。任何校验失败都不回车。
        返回 (ok_status, message)。SendGuardError 表示“未发送/未回车/结果不确定”。
        """
        gui = self._ensure_gui()
        kind = entry["kind"]
        target_kind = "text-guard" if kind == "text" else ("image-guard" if kind == "image" else "file-guard")
        log = lambda msg: LOG.info("GUI %s: %s", target_kind, msg)
        try:
            try:
                gui.bring_to_front(keep_topmost=True)
            except Exception as e:
                LOG.warning("bring_to_front failed (continue): %s", e)
            self._assert_room_identity()
            if kind == "text":
                safe_send_text(gui, entry["text"], self.group, log=log)
            elif kind == "image":
                safe_send_attachment(gui, entry["path"], self.group, is_image=True, log=log)
            else:
                safe_send_attachment(gui, entry["path"], self.group, is_image=False, log=log)
            message = "已安全发送：已显式打开 %r 并经 UIA 回读确认当前会话（回车前复核通过）" % self.group
            LOG.info("GUI %s -> status=已投递 message=%s", target_kind, message)
            return True, message
        except SendGuardError as e:
            message = "发送安全校验拒绝：%s" % e
            LOG.warning("GUI %s -> status=拒绝 message=%s", target_kind, message[:300])
            return False, message
        finally:
            try:
                gui.release_foreground()
            except Exception as e:
                LOG.debug("release_foreground failed: %s", e)

    def do_send(self, cmd: dict):
        # 隔离锁：旧 GUI 发送依赖 bring_to_front + SendKeys/剪贴板，自动渠道一律停用；只保留入站/读库/对账。
        self.reply_err(cmd, "隔离锁：旧 worker 前台发送通道已停用，请使用镜像主窗后台文字通道")
        return
        kind = {"send_text": "text", "send_image": "image", "send_file": "file"}.get(cmd.get("cmd"))
        if kind is None:
            self.reply_err(cmd, "unknown send command")
            return
        meta = cmd.get("meta") or {}
        client_id = meta.get("replyId") or meta.get("clientId") or cmd.get("id")
        entry = {
            "client_id": client_id,
            "meta": meta,
            "kind": kind,
            "client_cmd_id": cmd.get("id"),
            "state": "sending",
            "created_at": now_iso(),
            "created_ts": time.time(),
            "before_keys": [],
            "before_seq": 0,
            "attempts": 1,
            "error": None,
            "echo": None,
        }
        if kind == "text":
            text = cmd.get("text")
            if not isinstance(text, str) or not text.strip():
                self.reply_err(cmd, "empty text")
                return
            entry["text"] = text
            entry["preview"] = text[:80]
        else:
            path = cmd.get("path")
            if not isinstance(path, str) or not os.path.isfile(path):
                self.reply_err(cmd, "file not found: %r" % (path,))
                return
            entry["path"] = os.path.abspath(path)
            entry["filename"] = os.path.basename(path)
            entry["preview"] = entry["filename"]
            if is_video_entry(entry):
                # 记下本地大小/时长/md5，供回声指纹匹配（视频 XML 没有文件名，且会被微信改写）
                try:
                    prepare_entry_facts(entry)
                except Exception as e:
                    LOG.warning("prepare video entry facts failed: %s", e)
        if not self.ensure_db():
            self.reply_err(cmd, "WeChat DB unavailable; cannot record outbound ledger / verify")
            return
        # 1) 发送前把台账先落盘：即使进程随后崩溃，重启后也能据 before_keys 对账。
        before_keys, before_seq = self._capture_before()
        entry["before_keys"] = sorted(before_keys)
        entry["before_seq"] = before_seq
        self.state["outbound"].append(entry)
        self._trim_outbound()
        self.save_state()
        # 2) 调 GUI 发送
        try:
            gui_ok, gui_msg = self._gui_send(entry)
            entry["gui_ok"] = bool(gui_ok)
            entry["gui_message"] = gui_msg[:500]
        except Exception as e:
            entry["gui_ok"] = False
            entry["gui_message"] = ("GUI exception: %s" % e)[:500]
            LOG.exception("GUI send exception")
        # 3) 回读 DB 确认回声
        timeout = 8.0 if kind == "text" else (
            10.0 if kind == "image" else (VIDEO_WAIT_ECHO_SECONDS if is_video_entry(entry) else 15.0)
        )
        echo = self._wait_echo(entry, timeout)
        if echo is not None:
            self._confirm_outbound(entry, echo, late=False, source="wait")
            ekey = entry["echo"]["key"]
            self.state["stats"]["outbound_total"] = int(self.state["stats"].get("outbound_total", 0)) + 1
            self.save_state()
            LOG.info("OUTBOUND confirmed: client_id=%s kind=%s echo=%s", client_id, kind, ekey)
            emit({
                "type": "result", "id": cmd.get("id"), "cmd": cmd.get("cmd"), "ok": True,
                "data": {
                    "client_id": client_id, "kind": kind, "state": "confirmed",
                    "echo": entry["echo"], "gui_ok": entry.get("gui_ok"), "gui_message": entry.get("gui_message"),
                    "filename": entry.get("filename"), "chars": len(entry.get("text") or ""),
                },
            })
            return
        # 未回读到
        entry["state"] = "unverified" if entry.get("gui_ok") else "failed"
        if entry.get("gui_ok"):
            entry["unverified_at"] = now_iso()
        entry["error"] = (
            "GUI 报告成功但 %ss 内未在微信 DB 回读到对应消息（可能延迟落库/转码；未自动重发以免重复；稍后若回读到匹配回声会自动记为已确认）" % timeout
            if entry.get("gui_ok") else ("微信发送失败：%s" % (entry.get("gui_message") or "unknown"))
        )
        self.state["stats"]["outbound_total"] = int(self.state["stats"].get("outbound_total", 0)) + 1
        self.save_state()
        LOG.warning("OUTBOUND %s: client_id=%s kind=%s err=%s", entry["state"], client_id, kind, entry["error"])
        self.reply_err(cmd, entry["error"], extra={"data": {
            "client_id": client_id, "kind": kind, "state": entry["state"],
            "gui_ok": entry.get("gui_ok"), "gui_message": entry.get("gui_message"),
            "filename": entry.get("filename"), "echo": None,
        }})

    def _trim_outbound(self):
        arr = self.state.get("outbound", [])
        if len(arr) > 300:
            # 保留最近 300 条，但不要丢掉尚未确认的；TTL 内可迟到认领的视频 unverified 也保留
            now = time.time()
            keep_unresolved = [
                o for o in arr[:-300]
                if o.get("state") == "sending" or self._entry_late_claimable(o, now=now)
            ]
            self.state["outbound"] = (keep_unresolved + arr[-300:])[-400:]

    # --------------------------------------------------------------- main loop
    def _stdin_reader(self, stream):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
        for line in stream:
            line = line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
                if isinstance(cmd, dict):
                    self.cmd_queue.put(cmd)
            except Exception:
                LOG.warning("bad stdin line: %r", line[:200])
        self.cmd_queue.put({"cmd": "__eof__"})

    def _reconcile_stale_sending(self):
        """启动/重启后对账：sending 项照旧处理；未决视频 unverified 项也补一次迟到认领。

        - sending（任意类型）：能匹配到回声 → confirmed；否则 → unverified/failed（不重发）。
        - unverified 且 gui_ok 的视频项（TTL 内）：能匹配到 → confirmed（late）；
          匹配不到则保持 unverified（交由 poll 继续迟到认领），绝不重发。
        """
        st = self.state
        changed = False
        now = time.time()
        for entry in st.get("outbound", []):
            cur = entry.get("state")
            retry_unverified = self._entry_late_claimable(entry, now=now)
            if cur != "sending" and not retry_unverified:
                continue
            if is_video_entry(entry):
                try:
                    prepare_entry_facts(entry)
                except Exception:
                    pass
            echo = None
            try:
                if self.ensure_db():
                    rows = self.db.get_messages(self.room, limit=40) or []
                    before_keys = set(entry.get("before_keys") or [])
                    for m in rows:  # 最近在前
                        key = msg_key(m)
                        if key in before_keys or key in st.get("echo_keys", []):
                            continue
                        if self._match_echo(entry, m):
                            echo = m
                            break
            except Exception as e:
                LOG.warning("reconcile stale outbound: echo check failed: %s", e)
            if echo is not None:
                late = cur != "sending"
                self._confirm_outbound(entry, echo, late=late, source="startup-reconcile")
                LOG.warning("reconcile stale outbound: client_id=%s -> confirmed by DB echo=%s (late=%s)",
                            entry.get("client_id"), entry.get("echo", {}).get("key"), late)
                changed = True
            elif cur == "sending":
                entry["state"] = "unverified" if entry.get("gui_ok") else "failed"
                if entry.get("gui_ok"):
                    entry["unverified_at"] = now_iso()
                entry["error"] = "worker 在发送/确认途中退出；重启后未重发（避免重复）。可查 DB 确认是否已落库。"
                LOG.warning("reconcile stale outbound: client_id=%s -> %s", entry.get("client_id"), entry["state"])
                changed = True
            else:
                LOG.info("reconcile: video outbound %s still unverified (no matching echo yet)", entry.get("client_id"))
        if changed:
            self.save_state()

    def run(self):
        self.load_or_init_state()
        # 启动时捕获 stdin 线程
        t = threading.Thread(target=self._stdin_reader, args=(sys.stdin,), name="stdin-reader", daemon=True)
        t.start()
        self._reconcile_stale_sending()
        self._sweep_pending_echoes()
        ready = {
            "type": "ready",
            "version": 1,
            "pid": os.getpid(),
            "room": self.room,
            "group": self.group,
            "account": (self.state or {}).get("account"),
            "self_wxid": (self.state or {}).get("self_wxid"),
            "cursor_seq": (self.state or {}).get("cursor_seq"),
            "pending_inbound": len((self.state or {}).get("pending_inbound", [])),
            "initialized_at": (self.state or {}).get("initialized_at"),
            "now": now_iso(),
        }
        emit(ready)
        LOG.info("worker ready pid=%s room=%s group=%s", os.getpid(), self.room, self.group)
        self.emit_pending()
        while not self.stop:
            cmd = None
            try:
                cmd = self.cmd_queue.get(timeout=self.poll_interval)
            except queue.Empty:
                pass
            if cmd is not None:
                try:
                    self._dispatch(cmd)
                except Exception:
                    LOG.exception("command failed: %r", str(cmd)[:200])
                    if cmd.get("cmd") not in ("ack", "__eof__", None):
                        try:
                            self.reply_err(cmd, "worker internal error: %s" % traceback.format_exc().splitlines()[-1])
                        except Exception:
                            pass
                if cmd.get("cmd") == "__eof__":
                    LOG.info("stdin EOF -> worker exiting")
                    break
                # 命令（ack/发送/状态）之后立刻轮询一次，让状态与台账尽快收敛
                try:
                    self.poll_once()
                except Exception:
                    LOG.exception("poll after command failed")
                continue
            try:
                self.poll_once()
            except Exception as e:
                LOG.exception("poll loop error")
                self.last_poll_error = str(e)
                time.sleep(0.5)
        self.save_state()
        LOG.info("worker stopped")
        return 0

    def _dispatch(self, cmd: dict):
        name = cmd.get("cmd")
        if name == "ack":
            self.handle_ack(cmd)
        elif name == "send_text":
            self.do_send(cmd)
        elif name == "send_image":
            self.do_send(cmd)
        elif name == "send_file":
            self.do_send(cmd)
        elif name == "status":
            self.handle_status(cmd)
        elif name == "shutdown":
            self.reply_ok(cmd, {"stopping": True})
            self.stop = True
        elif name == "__eof__":
            pass
        else:
            self.reply_err(cmd, "unknown command: %r" % (name,))


def setup_logging(log_dir: str, level: str = "INFO"):
    """只配置本模块自己的 logger（propagate=False）。

    注意：wechatauto 在 import 时会 clear() 根 logger 的 handlers（logger.py 的
    setup_logger），所以绝不能把文件 handler 挂在 root 上，否则导入 wechatauto 之后
    我们的日志会全部丢失。独立 logger + propagate=False 不受它影响；同时 wechatauto
    的 wxlog 仍走它自己的 stderr handler（由插件重定向进 worker-stderr.log）。
    """
    os.makedirs(log_dir, exist_ok=True)
    path = os.path.join(log_dir, "worker.log")
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    LOG.setLevel(getattr(logging, level.upper(), logging.INFO))
    LOG.propagate = False
    for h in list(LOG.handlers):
        LOG.removeHandler(h)
        try:
            h.close()
        except Exception:
            pass
    fh = logging.handlers.RotatingFileHandler(path, maxBytes=4 * 1024 * 1024, backupCount=3, encoding="utf-8")
    fh.setFormatter(fmt)
    LOG.addHandler(fh)
    sh = logging.StreamHandler(sys.stderr)
    sh.setFormatter(fmt)
    LOG.addHandler(sh)


def parse_args(argv):
    ap = argparse.ArgumentParser(description="{{INBOUND_GROUP_NAME}}微信通道 worker")
    ap.add_argument("--room", required=True, help="群 chatroom id，例如 {{INBOUND_ROOM_ID}}")
    ap.add_argument("--group", required=True, help="群显示名，例如 {{INBOUND_GROUP_NAME}}")
    ap.add_argument("--state-dir", required=True)
    ap.add_argument("--log-dir", required=True)
    ap.add_argument("--account", default="", help="账号目录名，例如 wxid_xxx_abcd")
    ap.add_argument("--expect-self", default="", help="期望当前登录 wxid")
    ap.add_argument("--db-dir", default="", help="微信数据根（默认自动探测）")
    ap.add_argument("--poll-interval", type=float, default=1.5)
    ap.add_argument("--log-level", default="INFO")
    return ap.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    setup_logging(args.log_dir, args.log_level)
    LOG.info("=" * 70)
    LOG.info("worker starting pid=%s room=%s group=%s", os.getpid(), args.room, args.group)
    w = Worker(args)
    try:
        rc = w.run()
    except Exception as e:
        LOG.exception("worker fatal: %s", e)
        emit({"type": "fatal", "error": str(e)[:500], "trace": traceback.format_exc()[-1000:]})
        rc = 2
    return rc


if __name__ == "__main__":
    sys.exit(main())
