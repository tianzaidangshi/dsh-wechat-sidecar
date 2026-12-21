# -*- coding: utf-8 -*-
"""dedicated 模式：通过桌面二独立「{{REPLY_GROUP_NAME}}」窗后台提交文字（固定会话，不切群、不抬主窗）。"""
from __future__ import annotations
import ctypes, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import output_window as ow


def send_dedicated_text(text, target=ow.TARGET, room=ow.ROOM, account="{{MAIN_DB_ACCOUNT}}", echo_timeout=8.0):
    text = str(text or "").strip()
    if not text:
        return {"ok": False, "error": "empty text"}
    try:
        from wechatauto import WeChatDB
    except Exception as e:
        return {"ok": False, "error": "import wechatauto: %s" % e}
    ensured = ow.ensure_output_window(target, room, recover=True, log=lambda m: print("[dedicated]", m, file=sys.stderr))
    if not ensured.get("ok"):
        return {"ok": False, "retryable": True, "code": "dedicated_window_unavailable", "error": ensured.get("error") or "独立验收窗不可用"}
    hwnd, u, w = ensured["hwnd"], ensured["u"], ensured["w"]
    u._win = w
    e = u._chat_input()
    if e is None:
        return {"ok": False, "retryable": True, "error": "独立验收窗找不到输入框"}
    vp = e.GetValuePattern(); pre = vp.Value if vp is not None else None
    if vp is None or pre is None:
        return {"ok": False, "retryable": True, "error": "独立验收窗输入框不可读"}
    if pre:
        return {"ok": False, "retryable": True, "code": "dedicated_draft_busy", "error": "独立验收窗输入框有草稿，不覆盖"}
    try:
        db = WeChatDB(account=account)
        rows = lambda: sorted(db.get_messages(room, limit=12) or [], key=lambda r: int(r.get("sort_seq") or 0))
        before = max([int(r.get("sort_seq") or 0) for r in rows()] or [0])
    except Exception as ex:
        return {"ok": False, "retryable": True, "error": "读主号 DB 失败：%s" % str(ex)[:160]}
    u32 = ctypes.windll.user32
    ok, changed, ex = ow.ensure_noactivate(hwnd, reassert=True)
    if not ok:
        return {"ok": False, "retryable": True, "error": "NOACTIVATE|APPWINDOW 设置失败 %#x" % ex}
    try:
        vp.SetValue(text); time.sleep(.2)
        if vp.Value != text:
            try: vp.SetValue("")
            except Exception: pass
            return {"ok": False, "retryable": False, "code": "dedicated_draft_mismatch", "error": "草稿回读不一致，未回车"}
        u32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
        u32.PostMessageW(hwnd, 0x0100, 0x0D, 0x001C0001); time.sleep(.05); u32.PostMessageW(hwnd, 0x0101, 0x0D, 0xC01C0001)
        cleared = False
        for _ in range(30):
            time.sleep(.1)
            if vp.Value == "": cleared = True; break
    except Exception as ex2:
        return {"ok": False, "retryable": False, "error": str(ex2)[:240]}
    deadline = time.time() + echo_timeout; hit = None
    while time.time() < deadline:
        try:
            for r in rows():
                if int(r.get("sort_seq") or 0) > before and str(r.get("content") or "").strip() == text:
                    hit = r; break
        except Exception:
            pass
        if hit: break
        time.sleep(.05)
    if not hit:
        return {"ok": False, "retryable": False, "code": "no_echo", "error": "已回车内未读到回声，不自动重发", "inputCleared": cleared}
    return {"ok": True, "confirmed": True, "account": "main", "target": target, "transport": "dedicated-desktop2-bg", "chars": len(text), "inputCleared": cleared,
            "echo": {"seq": int(hit.get("sort_seq") or 0), "local_id": hit.get("local_id"), "shard": hit.get("shard")}}
