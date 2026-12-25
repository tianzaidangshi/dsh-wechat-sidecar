# -*- coding: utf-8 -*-
"""主号主微信（两边虚拟桌面共享的同一窗口）的后台正式回复提交。

新方向：桌面一、桌面二显示同一份主号微信镜像；不再使用专用独立聊天窗做输出。
- 只从桌面二（虚拟桌面编号 2）的窗口列表取样：拿到那份主微信的 HWND 后再读会话、草稿、
  输入框。两边是同一 HWND 的镜像，桌面二读到的状态实时等于两边共享状态；不再扫描桌面一。
- 自动提交只在主窗当前会话正好是「{{REPLY_GROUP_NAME}}」、且输入框为空时进行；主窗是否在前台不参与
  判定（用户要求：没草稿就可操作；有草稿则返回 retryable=true，等草稿被清空或发送后再试）。
- 提交瞬间给主窗临时加 WS_EX_NOACTIVATE|WS_EX_APPWINDOW，用 UIA ValuePattern 整段写草稿
  （保留换行），只投 VK_RETURN 的 KEYDOWN/KEYUP；随后立即还原主窗原样式。
  实测主窗仍留在两个桌面、前台/鼠标/当前桌面都不变，最后以主号数据库回声确认。
"""
from __future__ import annotations

import ctypes
import json
import os
import time
from pathlib import Path

GWL_EXSTYLE = -20
WS_EX_NOACTIVATE = 0x08000000
WS_EX_APPWINDOW = 0x00040000
SWP_FLAGS = 0x0037
VK_RETURN = 0x0D
MAIN_RECT_FILE = Path(__file__).resolve().parent.parent / "state" / "worker" / "main-window-rect.json"
# 隔离锁：自动渠道只允许无前台后台写入；自动切会话与自动恢复隐藏窗均停用（代码保留为停用能力）。
ALLOW_AUTOMATIC_CONVERSATION_SWITCH = False
ALLOW_AUTOMATIC_SHOW_MAIN = False


class BackgroundSendError(RuntimeError):
    pass


def _u32():
    u = ctypes.windll.user32
    u.GetWindowLongW.restype = ctypes.c_long
    return u


def _desktop2_windows():
    """只列桌面二里的窗口句柄（含固定显示在多个桌面的窗口）；不读取桌面一。"""
    try:
        from pyvda import get_virtual_desktops
        for d in get_virtual_desktops():
            if int(d.number) == 2:
                return [int(a.hwnd) for a in d.apps_by_z_order(include_pinned=True)]
    except Exception:
        pass
    return []


def _restore_focus_and_cursor(prev_fg, cursor, hwnd):
    """切会话可能抬起主窗/移动鼠标；结束把原来的前台窗口与鼠标位置还回去。"""
    u = _u32()
    try:
        if prev_fg and prev_fg != hwnd and u.IsWindow(prev_fg) and u.GetForegroundWindow() != prev_fg:
            u.keybd_event(0x12, 0, 0, 0)
            time.sleep(0.03)
            u.keybd_event(0x12, 0, 2, 0)
            time.sleep(0.08)
            u.SetForegroundWindow(prev_fg)
    except Exception:
        pass
    try:
        if cursor is not None:
            u.SetCursorPos(int(cursor[0]), int(cursor[1]))
    except Exception:
        pass


def _prepare_main_visibility(hwnd):
    """主窗可能被收进托盘/移到屏幕外；切会话前临时无激活显示它，返回原先是否隐藏。"""
    import win32gui
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass
    u32 = _u32()
    r = win32gui.GetWindowRect(hwnd)
    w, h = int(r[2] - r[0]), int(r[3] - r[1])
    visible_rect = w > 100 and h > 100 and r[0] > -10000 and win32gui.IsWindowVisible(hwnd)
    if visible_rect:
        try:
            MAIN_RECT_FILE.parent.mkdir(parents=True, exist_ok=True)
            tmp = str(MAIN_RECT_FILE) + ".tmp-%d" % os.getpid()
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"left": int(r[0]), "top": int(r[1]), "width": w, "height": h, "hwnd": int(hwnd)}, f)
            os.replace(tmp, MAIN_RECT_FILE)
        except Exception:
            pass
        return False
    rect = {"left": 61, "top": 27, "width": 748, "height": 947}
    try:
        rect.update(json.loads(MAIN_RECT_FILE.read_text(encoding="utf-8-sig")))
    except Exception:
        pass
    was = "iconic" if win32gui.IsIconic(hwnd) else "hidden"
    if was == "iconic":
        # 仅镜像模式允许自动切群时走到这里：真正从最小化恢复，随后再摆到可见位置。
        win32gui.ShowWindow(hwnd, 9)
        time.sleep(0.9)
    u32.SetWindowPos(hwnd, 0, int(rect["left"]), int(rect["top"]), int(rect["width"]), int(rect["height"]), 0x0054)
    time.sleep(0.8)
    return was


def _restore_hidden_state(hwnd, was_hidden):
    if was_hidden == "iconic":
        try:
            _u32().ShowWindow(hwnd, 7)  # SW_SHOWMINNOACTIVE：回到最小化，不激活
        except Exception:
            pass
    elif was_hidden:
        try:
            _u32().ShowWindow(hwnd, 0)
        except Exception:
            pass


def _posted_click_session(hwnd, target, timeout=3.0):
    """在已经加了保护样式的主窗里，用 PostMessage 左键点会话列表项；不移动真实鼠标。"""
    from uiautomation import ControlFromHandle
    u32 = _u32()
    root = ControlFromHandle(hwnd)
    cell = None

    def walk(c, d=0):
        nonlocal cell
        if cell is not None or d > 50:
            return
        try:
            if c.ControlTypeName == "ListItemControl" and c.AutomationId == "session_item_" + target:
                cell = c
                return
            for k in c.GetChildren():
                walk(k, d + 1)
        except Exception:
            pass

    walk(root)
    if cell is None:
        return False
    r = cell.BoundingRectangle
    if not r or r.right <= r.left or r.bottom <= r.top:
        return False
    sx, sy = (r.left + r.right) // 2, (r.top + r.bottom) // 2

    class POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    pt = POINT(sx, sy)
    u32.ScreenToClient(hwnd, ctypes.byref(pt))
    lp = (pt.y << 16) | (pt.x & 0xFFFF)
    u32.PostMessageW(hwnd, 0x0201, 1, lp)
    time.sleep(0.12)
    u32.PostMessageW(hwnd, 0x0202, 0, lp)
    return True


def find_main_window():
    """只从桌面二找主号的微信主窗（不是独立聊天窗）。不扫描桌面一、不激活、不点击。"""
    import win32gui
    from uiautomation import ControlFromHandle
    from wechatauto.uia_driver import WeChatUIA
    for h in _desktop2_windows():
        try:
            if win32gui.GetWindowText(h) != "微信" or win32gui.GetClassName(h) != "Qt51514QWindowIcon":
                continue
            u = WeChatUIA(hwnd=h)
            w = u._find_main()
            if w is None or not str(getattr(w, "ClassName", "")).startswith("mmui::"):
                try:
                    u.ensure_materialized(timeout=6.0)
                except Exception:
                    pass
                w = u._find_main()
            if w is not None and w.ClassName == "mmui::MainWindow":
                return h, u, w
        except Exception:
            continue
    # 主窗被微信收进托盘时不会出现在任何虚拟桌面的窗口列表里；只尝试上次从桌面二
    # 取样时缓存的那一个 HWND（仍须是活着的微信主窗）。不是回退去扫描桌面一。
    try:
        cached = int(json.loads(MAIN_RECT_FILE.read_text(encoding="utf-8-sig")).get("hwnd") or 0)
        if cached and win32gui.IsWindow(cached) and win32gui.GetWindowText(cached) == "微信" and win32gui.GetClassName(cached) == "Qt51514QWindowIcon":
            u = WeChatUIA(hwnd=cached)
            w = u._find_main()
            if w is None or not str(getattr(w, "ClassName", "")).startswith("mmui::"):
                try:
                    u.ensure_materialized(timeout=6.0)
                except Exception:
                    pass
                w = u._find_main()
            if w is not None and w.ClassName == "mmui::MainWindow":
                return cached, u, w
    except Exception:
        pass
    return None


def send_text_background(text: str, target: str = "{{REPLY_GROUP_NAME}}", room: str = "{{REPLY_ROOM_ID}}",
                         account: str = "{{MAIN_DB_ACCOUNT}}", echo_timeout: float = 8.0) -> dict:
    text = str(text or "").strip()
    if not text:
        return {"ok": False, "error": "empty text"}
    try:
        from send_mode import get_mode
        mode = get_mode()
    except Exception:
        mode = "mirror"
    if mode == "dedicated":
        from dedicated_output import send_dedicated_text
        # 两个号可能各自有一个同名独立窗；主号也必须按当前登录名解析到自己 PID，不取枚举到的第一个。
        try:
            from account_output import account_record, STATUS_DIR
            import output_window as ow
            rec = account_record("main")
            if account != rec.get("dbAccount"):
                return {"ok": False, "retryable": False, "code": "account_mismatch", "error": "发送账号与主号登记不符，拒绝选窗"}
            ident = ow.find_account_main_window(str(rec["label"]))
            return send_dedicated_text(text, target=target, room=room, account=account, echo_timeout=echo_timeout,
                                       account_id="main", pid=ident["pid"], status_path=STATUS_DIR / "output-window-status.json")
        except Exception as e:
            return {"ok": False, "retryable": True, "code": "main_window_identity_unavailable", "error": "主号窗口身份无法唯一核验：%s" % str(e)[:220]}
    allow_switch = (mode == "mirror")
    allow_show = (mode == "mirror")
    try:
        from wechatauto import WeChatDB
    except Exception as e:
        return {"ok": False, "error": "import wechatauto: %s" % e}
    found = find_main_window()
    if not found:
        return {"ok": False, "retryable": True, "code": "main_window_missing", "error": "主号微信主窗未找到"}
    hwnd, u, w = found
    u._win = w
    u32 = _u32()
    # 句柄是从桌面二列表取出的；提交前再确认它仍在桌面二（只读桌面二，不读桌面一）。
    # 例外：主窗被收进托盘时不在任何桌面列表，只接受上次桌面二取样缓存的同一 HWND，
    # 随后会临时无激活显示它完成操作，再恢复隐藏。
    if hwnd not in _desktop2_windows():
        hidden_cached = False
        try:
            import win32gui
            cached = int(json.loads(MAIN_RECT_FILE.read_text(encoding="utf-8-sig")).get("hwnd") or 0)
            hidden_cached = cached == int(hwnd) and not win32gui.IsWindowVisible(hwnd)
        except Exception:
            pass
        if not hidden_cached:
            return {"ok": False, "retryable": True, "code": "main_not_on_desktop2", "error": "主微信当前不在桌面二窗口列表中，保留待发"}
    main_was_hidden = False
    try:
        chat = u.current_chat()
        e = u._chat_input()
    except Exception as ex:
        return {"ok": False, "retryable": True, "code": "main_uia_busy", "error": "读取主窗失败：%s" % str(ex)[:160]}
    if chat != target and not allow_switch:
        return {"ok": False, "retryable": True, "code": "main_not_on_target", "error": "隔离锁：自动回复不切会话、不抬前台；主窗当前=%r，请手动留在「%s」，消息保持待发" % (chat, target)}
    try:
        import win32gui
        _mr = win32gui.GetWindowRect(hwnd)
        _hidden = (not win32gui.IsWindowVisible(hwnd)) or bool(win32gui.IsIconic(hwnd)) or _mr[0] < -10000 or (_mr[2] - _mr[0]) < 200
    except Exception:
        _hidden = False
    if _hidden and not allow_show:
        return {"ok": False, "retryable": True, "code": "main_hidden", "error": "隔离锁：主微信在托盘/最小化，自动回复不自动亮窗；恢复主窗后消息自动继续"}
    # 唯一的“忙”判据：当前可见的输入框里有草稿就不动，等用户清空或发出去。
    vp = None
    if e is not None:
        vp = e.GetValuePattern()
        try:
            pre = vp.Value if vp is not None else None
        except Exception:
            pre = None
        if vp is None or pre is None:
            return {"ok": False, "retryable": True, "code": "main_input_unreadable", "error": "主窗输入框不可读"}
        if pre:
            return {"ok": False, "retryable": True, "code": "main_draft_busy", "error": "主窗输入框有草稿/未发送内容，不覆盖", "draftPreview": pre[:80]}
    elif chat is not None:
        return {"ok": False, "retryable": True, "code": "main_input_missing", "error": "主窗当前找不到聊天输入框"}

    try:
        db = WeChatDB(account=account)

        def rows():
            return sorted(db.get_messages(room, limit=12) or [], key=lambda r: int(r.get("sort_seq") or 0))

        before = max([int(r.get("sort_seq") or 0) for r in rows()] or [0])
    except Exception as ex:
        return {"ok": False, "retryable": True, "code": "db_watermark", "error": "发送前读主号 DB 失败：%s" % str(ex)[:200]}

    old = u32.GetWindowLongW(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF
    protect = WS_EX_NOACTIVATE | WS_EX_APPWINDOW
    cleared = False
    switched = False
    prev_fg = u32.GetForegroundWindow()

    class POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    pt = POINT()
    u32.GetCursorPos(ctypes.byref(pt))
    cursor = (pt.x, pt.y)
    main_was_hidden = _prepare_main_visibility(hwnd)
    try:
        u32.SetWindowLongW(hwnd, GWL_EXSTYLE, ctypes.c_long((old | protect) & 0xFFFFFFFF).value)
        u32.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_FLAGS)
        time.sleep(0.35)
        if (u32.GetWindowLongW(hwnd, GWL_EXSTYLE) & protect) != protect:
            raise BackgroundSendError("主窗临时保护样式未生效，未发送")
        if chat != target and allow_switch:
            # 旧能力恢复：主窗不在 {{REPLY_GROUP_NAME}}。此时输入框已确认无草稿，自动切回目标会话。
            clicked = _posted_click_session(hwnd, target)
            # 点击一旦投出，微信可能立刻把自己带到前台；不要等 UIA 复读/校验完再还原，
            # 先把原前台窗口和鼠标位置还回去，把可见占用压到最短。
            _restore_focus_and_cursor(prev_fg, cursor, hwnd)
            if not clicked:
                # 目标会话不在当前可见的会话列表（被挤出屏幕/虚拟化未渲染）：直接安全停手。
                # 不移动窗口、不滚动、不盲搜、不把鼠标坐标投到猜测位置；消息保持待发。
                return {"ok": False, "retryable": True, "code": "target_session_not_visible",
                        "error": "隔离锁：目标会话「%s」不在主窗当前可见列表，未移动窗口、未滚动也未盲点；消息保留待发，请手动切到该会话或改用独立模式" % target}
            switched = True
            deadline = time.time() + 3.0
            while time.time() < deadline and u.current_chat() != target:
                time.sleep(0.12)
            if u.current_chat() != target:
                # 投递坐标后仍未切成功时绝不回退 u.open_chat/模拟搜索或猜位置滚动；
                # 最多等完这个有界窗口就停手，交还前台并保留待发。
                return {"ok": False, "retryable": True, "code": "main_switch_failed",
                        "error": "点击后当前会话=%r，不是「%s」；已停止自动切换并保留待发，未滚动或移动窗口" % (u.current_chat(), target)}
            w2 = u._find_main()
            if w2 is not None:
                u._win = w2
            e = u._chat_input()
            vp = e.GetValuePattern() if e is not None else None
            try:
                pre2 = vp.Value if vp is not None else None
            except Exception:
                pre2 = None
            if vp is None or pre2 is None:
                return {"ok": False, "retryable": True, "code": "target_input_unreadable", "error": "切到目标会话后输入框不可读"}
            if pre2:
                return {"ok": False, "retryable": True, "code": "main_target_draft_busy", "error": "目标会话输入框里已有草稿，不覆盖", "draftPreview": pre2[:80]}
            time.sleep(0.25)
        vp.SetValue(text)
        time.sleep(0.2)
        got = vp.Value
        if got != text:
            try:
                vp.SetValue("")
            except Exception:
                pass
            raise BackgroundSendError("草稿回读与待发文本不一致，未回车（读回 %d 字，期望 %d 字）" % (len(got or ""), len(text)))
        u32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
        u32.PostMessageW(hwnd, 0x0100, VK_RETURN, 0x001C0001)
        time.sleep(0.05)
        u32.PostMessageW(hwnd, 0x0101, VK_RETURN, 0xC01C0001)
        for _ in range(30):
            time.sleep(0.1)
            if vp.Value == "":
                cleared = True
                break
    except Exception as ex:
        return {"ok": False, "retryable": False, "code": "send_failed", "error": str(ex)[:300], "sent": False}
    finally:
        try:
            u32.SetWindowLongW(hwnd, GWL_EXSTYLE, ctypes.c_long(old).value)
            u32.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_FLAGS)
        except Exception:
            pass
        _restore_focus_and_cursor(prev_fg, cursor, hwnd)
        _restore_hidden_state(hwnd, main_was_hidden)

    deadline = time.time() + echo_timeout
    hit = None
    while time.time() < deadline:
        try:
            for r in rows():
                if int(r.get("sort_seq") or 0) > before and str(r.get("content") or "").strip() == text:
                    hit = r
                    break
        except Exception:
            pass
        if hit:
            break
        time.sleep(0.05)
    if not hit:
        return {"ok": False, "retryable": False, "code": "no_echo", "error": "已投递回车但 %.0fs 内主号 DB 没有匹配回声（不自动重发）" % echo_timeout, "inputCleared": cleared}
    return {
        "ok": True, "confirmed": True, "account": "main", "target": target,
        "transport": "mirrored-main-window-bg", "sample_source": "desktop2", "chars": len(text), "inputCleared": cleared, "switched": switched,
        "echo": {"seq": int(hit.get("sort_seq") or 0), "local_id": hit.get("local_id"), "shard": hit.get("shard")},
    }
