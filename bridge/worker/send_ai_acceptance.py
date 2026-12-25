# -*- coding: utf-8 -*-
"""把 A 类正式回复/桥提示用主号 {{MAIN_DISPLAY_NAME}} 发回配置的输出群（V2.2 默认与输入同为{{INBOUND_GROUP_NAME}}）。

小号已停用：所有收发统一主号 {{MAIN_DB_ACCOUNT}}，窗口 HWND 41616422。
提交原文（保留 C110 换行）→ 回车 → 在主号 DB 回读该群回声。输入输出同群时，提交前先落盘
bridge-outbound 台账，桥据此识别自己的回声，绝不再把回复当用户命令送入模型。
stdin 给待发纯文本；stdout 输出一行 JSON。
"""
from __future__ import annotations

import json
import sys
import time
import ctypes
import os
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ACCOUNT = "{{MAIN_DB_ACCOUNT}}"
ROOM = "{{REPLY_ROOM_ID}}"
TARGET = "{{REPLY_GROUP_NAME}}"
HWND_FILE = Path(__file__).resolve().parent.parent / "state" / "worker" / "ai-acceptance-hwnd.txt"
BRIDGE_LEDGER = Path(__file__).resolve().parent.parent / "state" / "worker" / "bridge-outbound.json"
DOCK_LEDGER = Path(__file__).resolve().parent.parent / "state" / "worker" / "dock-outbound.json"
UNIFIED_TARGET = ("{{INBOUND_GROUP_NAME}}", "{{INBOUND_ROOM_ID}}")
ALLOWED_TARGETS = {UNIFIED_TARGET}


def _ledger_load(path=None):
    path = Path(path or BRIDGE_LEDGER)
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
    path = Path(path or BRIDGE_LEDGER)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp-%d-%d" % (os.getpid(), time.time_ns()))
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except Exception:
            pass


def _ledger_add_intent(ident, target, room, text):
    now = time.time()
    # 新桥读 bridge-outbound；同时镜像到既有 dock-outbound，已加载的旧桥也能识别同群回声。
    for path in (BRIDGE_LEDGER, DOCK_LEDGER):
        obj = _ledger_load(path)
        obj["intents"] = [x for x in obj["intents"] if now - float(x.get("at") or 0) < 120][-30:]
        obj["confirmed"] = [x for x in obj["confirmed"] if now - float(x.get("at") or 0) < 300][-80:]
        obj["intents"].append({"id": ident, "target": target, "room": room, "text": text, "at": now})
        _ledger_write(obj, path)


def _ledger_finish_intent(ident, echo=None):
    """确认回声：移除意图并登记 DB 键。未拿到确认时保留意图到 TTL，覆盖已回车但没读到回声的窗口。"""
    now = time.time()
    for path in (BRIDGE_LEDGER, DOCK_LEDGER):
        obj = _ledger_load(path)
        obj["intents"] = [x for x in obj["intents"] if now - float(x.get("at") or 0) < 120][-30:]
        obj["confirmed"] = [x for x in obj["confirmed"] if now - float(x.get("at") or 0) < 300][-80:]
        if echo:
            obj["intents"] = [x for x in obj["intents"] if x.get("id") != ident]
            obj["confirmed"].append({"key": "%s|%s|%s" % (echo.get("shard") or "", echo.get("local_id"), echo.get("seq")), "at": now})
        _ledger_write(obj, path)


def main():
    # 可选参数：目标群/联系人名 + room id。默认 A 类回复的「{{REPLY_GROUP_NAME}}」。
    target = sys.argv[1] if len(sys.argv) > 1 else TARGET
    room = sys.argv[2] if len(sys.argv) > 2 else ROOM
    # V2.2 输入/输出统一{{INBOUND_GROUP_NAME}}。旧宿主进程若仍传历史默认「{{REPLY_GROUP_NAME}}」，也只把它当别名，绝不切去旧群。
    if (target, room) == (TARGET, ROOM):
        target, room = UNIFIED_TARGET
    text = sys.stdin.buffer.read().decode("utf-8").strip()
    if not text:
        print(json.dumps({"ok": False, "error": "empty text"}, ensure_ascii=False))
        return 2
    try:
        hwnd = int(HWND_FILE.read_text(encoding="utf-8").strip())
    except Exception as e:
        print(json.dumps({"ok": False, "error": "no hwnd: %s" % e}, ensure_ascii=False))
        return 2
    # A/C 正式回复与桥提示只允许已核对的主号目标：输入/输出同为{{INBOUND_GROUP_NAME}}，不再路由到旧验收群。
    # 真正提交前先落盘意图，进程随后崩溃或读不到回声也不会把自己的回复当成用户输入。
    if (target, room) in ALLOWED_TARGETS:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from bg_output import send_text_background

        ident = "bridge-%d-%d" % (os.getpid(), time.time_ns())
        _ledger_add_intent(ident, target, room, text)
        res = {"ok": False, "error": "background sender did not return"}
        try:
            res = send_text_background(text, target=target, room=room, account=ACCOUNT)
        except Exception as e:
            res = {"ok": False, "error": str(e)[:500]}
        try:
            _ledger_finish_intent(ident, res.get("echo") if res.get("ok") else None)
        except Exception as e:
            # 意图已在提交前落盘；确认键写失败时仍保留意图到 TTL，足以挡住自己的回声。
            print("[bridge-outbound] finish ledger failed: %s" % str(e)[:200], file=sys.stderr)
        print(json.dumps(res, ensure_ascii=False))
        return 0 if res.get("ok") else 3
    # 隔离锁：旧的非默认目标路径会 SetForegroundWindow/模拟鼠标键盘，默认停用。
    print(json.dumps({"ok": False, "retryable": False, "code": "isolation_lock_foreground_disabled",
                      "error": "隔离锁：旧前台 UI 发送路径已停用（target=%s）" % target}, ensure_ascii=False))
    return 3
    try:
        from wechatauto import WeChatDB
        from wechatauto.uia_driver import WeChatUIA

        db = WeChatDB(account=ACCOUNT)

        def rows():
            return sorted(db.get_messages(room, limit=12) or [], key=lambda r: int(r.get("sort_seq") or 0))

        before = max([int(r.get("sort_seq") or 0) for r in rows()] or [0])
        u = WeChatUIA(hwnd=hwnd)
        # 主号窗口被下载自动化最小化/挡在后面时 UIA 的 current_chat 可能为 None、剪贴板也落不进输入框。
        # 先把它显式置前，再读当前会话/切换。实测置前后 send_text 能保留 C100 后的换行。
        try:
            ctypes.windll.user32.SetForegroundWindow(hwnd)
            time.sleep(0.3)
            # WeChatUIA 的 current_chat() 依赖 ensure_window() 初始化；不先 warm 会返回 None，
            # 白白走一遍慢 open_chat（即使已经就在目标群）。这里先 warm 再判断。
            u.ensure_window()
            time.sleep(0.2)
        except Exception:
            pass
        cur = u.current_chat()
        if cur != target:
            if not u.open_chat(target):
                print(json.dumps({"ok": False, "error": "open_chat %s failed (current=%r)" % (target, cur)}, ensure_ascii=False))
                return 2
            time.sleep(0.3)
            if u.current_chat() != target:
                print(json.dumps({"ok": False, "error": "current_chat after open=%r (want %s)" % (u.current_chat(), target)}, ensure_ascii=False))
                return 2
            try:
                ctypes.windll.user32.SetForegroundWindow(hwnd)
                time.sleep(0.2)
            except Exception:
                pass
        sent = u.send_text(text)
        if not sent:
            print(json.dumps({"ok": False, "error": "WeChatUIA.send_text returned False"}, ensure_ascii=False))
            return 2
        deadline = time.time() + 8
        hit = None
        while time.time() < deadline:
            rr = rows()
            for r in rr:
                if int(r.get("sort_seq") or 0) > before and str(r.get("content") or "") == text:
                    hit = r
                    break
            if hit:
                break
            time.sleep(0.05)
        if not hit:
            print(json.dumps({"ok": False, "error": "sent but no DB echo in %s within 8s" % target}, ensure_ascii=False))
            return 3
        print(json.dumps({
            "ok": True,
            "confirmed": True,
            "account": "main",
            "target": target,
            "echo": {"seq": int(hit.get("sort_seq") or 0), "local_id": hit.get("local_id"), "shard": hit.get("shard")},
        }, ensure_ascii=False))
        return 0
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)[:800]}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
