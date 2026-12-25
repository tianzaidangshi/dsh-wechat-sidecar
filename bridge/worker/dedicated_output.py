# -*- coding: utf-8 -*-
"""dedicated 模式：通过桌面二独立「{{REPLY_GROUP_NAME}}」窗后台提交文字（固定会话，不切群、不抬主窗）。"""
from __future__ import annotations
import ctypes, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import output_window as ow


def send_dedicated_text(text, target=ow.TARGET, room=ow.ROOM, account="{{MAIN_DB_ACCOUNT}}", echo_timeout=8.0,
                        account_id="main", pid=None, status_path=None):
    text = str(text or "").strip()
    if not text:
        return {"ok": False, "error": "empty text"}
    try:
        from wechatauto import WeChatDB
    except Exception as e:
        return {"ok": False, "error": "import wechatauto: %s" % e}
    ensured = ow.ensure_output_window(target, room, recover=True, log=lambda m: print("[dedicated]", m, file=sys.stderr),
                                       pid=pid, status_path=status_path, account_id=account_id)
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
    # 只允许恢复本通道上一轮留下的同一份草稿：不重写、不修改，只重新提交。
    # dedicated 窗口是自动化专用的 NOACTIVATE 窗，草稿与待发原文完全相同才可恢复。
    resuming = bool(pre and pre.strip() == text)
    if pre and not resuming:
        return {"ok": False, "retryable": True, "code": "dedicated_draft_busy", "error": "独立验收窗输入框有草稿，不覆盖"}
    try:
        db = WeChatDB(account=account)
        rows = lambda: sorted(db.get_messages(room, limit=60) or [], key=lambda r: int(r.get("sort_seq") or 0))
        before = max([int(r.get("sort_seq") or 0) for r in rows()] or [0])
    except Exception as ex:
        return {"ok": False, "retryable": True, "error": "读主号 DB 失败：%s" % str(ex)[:160]}
    u32 = ctypes.windll.user32
    ok, changed, ex = ow.ensure_noactivate(hwnd, reassert=True)
    if not ok:
        return {"ok": False, "retryable": True, "error": "NOACTIVATE|APPWINDOW 设置失败 %#x" % ex}
    try:
        if not resuming:
            vp.SetValue(text); time.sleep(.2)
            if vp.Value != text:
                try: vp.SetValue("")
                except Exception: pass
                return {"ok": False, "retryable": False, "code": "dedicated_draft_mismatch", "error": "草稿回读不一致，未回车"}
        u32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
        cleared = False
        if resuming:
            print("[dedicated] 恢复同文本未确认草稿，仅重新提交不重写", file=sys.stderr)
    except Exception as ex2:
        return {"ok": False, "retryable": False, "error": str(ex2)[:240]}

    deadline = time.time() + echo_timeout
    hit = None
    last_rows_error = ""
    enter_attempts = 0

    def find_echo():
        nonlocal hit, last_rows_error
        try:
            for r in rows():
                if int(r.get("sort_seq") or 0) > before and str(r.get("content") or "").strip() == text:
                    hit = r
                    return r
        except Exception as ex:
            last_rows_error = str(ex)[:160]
        return None

    # NOACTIVATE 独立窗偶尔不处理第一次 PostMessage 回车（草稿仍在输入框）。
    # 每次提交后同时看 UI 是否清空、DB 是否出现同文回声；只有草稿仍在才重发回车，
    # 一旦清空或读到回声立即停止，避免重复消息。最多三次，不修改原文。
    for attempt in range(3):
        if time.time() >= deadline or find_echo():
            break
        u32.PostMessageW(hwnd, 0x0100, 0x0D, 0x001C0001); time.sleep(.08); u32.PostMessageW(hwnd, 0x0101, 0x0D, 0xC01C0001)
        enter_attempts = attempt + 1
        settle_until = min(deadline, time.time() + 1.5)
        while time.time() < settle_until:
            if find_echo():
                break
            try:
                if vp.Value.strip() == "":
                    cleared = True
                    break
            except Exception:
                pass
            time.sleep(.1)
        if hit or cleared:
            break
        time.sleep(min(.35, max(0.0, deadline - time.time())))

    while not hit and time.time() < deadline:
        find_echo()
        if hit:
            break
        time.sleep(.05)
    if hit and not cleared:
        # 回声可能比 UIA 的 Value 刷新更早出现；短暂复核一次界面实际状态，避免把成功误报为草稿仍在。
        for _ in range(6):
            try:
                if vp.Value.strip() == "":
                    cleared = True
                    break
            except Exception:
                break
            time.sleep(.03)
    if not hit:
        extra = {"dbReadError": last_rows_error} if last_rows_error else {}
        if not cleared:
            return {"ok": False, "retryable": True, "code": "dedicated_draft_not_submitted",
                    "error": "独立输出窗回车后草稿仍保留，未确认发送；保留原草稿等待仅重新提交", "inputCleared": False,
                    "enterAttempts": enter_attempts, "resumedDraft": resuming, **extra}
        return {"ok": False, "retryable": False, "code": "no_echo", "error": "输入框已清空但主号 DB 未读到匹配回声，不自动重发", "inputCleared": True,
                "enterAttempts": enter_attempts, "resumedDraft": resuming, **extra}
    return {"ok": True, "confirmed": True, "account": account_id, "target": target, "transport": "dedicated-desktop2-bg", "chars": len(text), "inputCleared": cleared,
            "enterAttempts": enter_attempts, "resumedDraft": resuming,
            "echo": {"seq": int(hit.get("sort_seq") or 0), "local_id": hit.get("local_id"), "shard": hit.get("shard")}}
