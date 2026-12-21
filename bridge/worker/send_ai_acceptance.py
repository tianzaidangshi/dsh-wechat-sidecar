# -*- coding: utf-8 -*-
"""把 A 类回复用主号 {{MAIN_DISPLAY_NAME}} 的窗口发回微信端的「{{REPLY_GROUP_NAME}}」群。

小号已停用：所有收发统一主号 {{MAIN_DB_ACCOUNT}}，窗口 HWND 41616422。
用 WeChatUIA 切到「{{REPLY_GROUP_NAME}}」→ 粘贴原文（保留 C100 换行）→ 回车 → 在主号 DB 回读该群回声。
stdin 给待发纯文本；stdout 输出一行 JSON。
"""
from __future__ import annotations

import json
import sys
import time
import ctypes
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ACCOUNT = "{{MAIN_DB_ACCOUNT}}"
ROOM = "{{REPLY_ROOM_ID}}"
TARGET = "{{REPLY_GROUP_NAME}}"
HWND_FILE = Path(__file__).resolve().parent.parent / "state" / "worker" / "ai-acceptance-hwnd.txt"


def main():
    # 可选参数：目标群/联系人名 + room id。默认 A 类回复的「{{REPLY_GROUP_NAME}}」。
    target = sys.argv[1] if len(sys.argv) > 1 else TARGET
    room = sys.argv[2] if len(sys.argv) > 2 else ROOM
    text = sys.stdin.buffer.read().decode("utf-8").strip()
    if not text:
        print(json.dumps({"ok": False, "error": "empty text"}, ensure_ascii=False))
        return 2
    try:
        hwnd = int(HWND_FILE.read_text(encoding="utf-8").strip())
    except Exception as e:
        print(json.dumps({"ok": False, "error": "no hwnd: %s" % e}, ensure_ascii=False))
        return 2
    # A/C 正式回复默认走主号「{{REPLY_GROUP_NAME}}」的独立输出窗：纯后台投递，不抢前台/鼠标/桌面。
    # 其它 target（例如格式错误快路径回{{INBOUND_GROUP_NAME}}）没有独立输出窗，保留下面的主窗 UI 路径。
    if target == TARGET and room == ROOM:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from bg_output import send_text_background

        res = send_text_background(text, target=target, room=room, account=ACCOUNT)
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
