# -*- coding: utf-8 -*-
"""主号独立输出窗的生命周期管理：发现、恢复样式、缺失时自动重开、写健康状态。

- 输出窗只驻留桌面二：同时保持 WS_EX_NOACTIVATE | WS_EX_APPWINDOW。只有 NOACTIVATE
  会让窗口脱离任务栏并被虚拟桌面外壳复用到所有桌面；加 APPWINDOW 才能稳定归属桌面二。
- 定位/移动窗口用 pyvda 的虚拟桌面接口，程序化完成，不发键鼠、不切当前桌面。
- 正常检查只读；只有独立窗确实不存在时才走恢复：这是用户级 GUI 操作，会短暂把主窗调到前台，
  在主窗会话列表右键「{{REPLY_GROUP_NAME}}」→「独立窗口显示」，然后还原前台、鼠标和主窗最小化状态。
- output_window.py {check|ensure} 可供桥启动/定时健康检查，也可手工执行。
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

TARGET = "{{REPLY_GROUP_NAME}}"
ROOM = "{{REPLY_ROOM_ID}}"
GWL_EXSTYLE = -20
WS_EX_NOACTIVATE = 0x08000000
WS_EX_APPWINDOW = 0x00040000
WS_EX_TOPMOST = 0x00000008
SWP_FLAGS = 0x0037  # NOSIZE|NOMOVE|NOZORDER|NOACTIVATE|FRAMECHANGED
STATUS_FILE = Path(__file__).resolve().parent.parent / "state" / "worker" / "output-window-status.json"
OUTPUT_DESKTOP_INDEX = 1  # Windows「桌面 2」（桌面一留给用户；NOACTIVATE 窗只停在这里）


def _utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _u32():
    u = ctypes.windll.user32
    u.GetWindowLongW.restype = ctypes.c_long
    return u


def _weixin_pids():
    import psutil
    return {p.pid for p in psutil.process_iter(["name"]) if (p.info.get("name") or "").lower() == "weixin.exe"}


def list_weixin_windows():
    import win32gui
    import win32process
    pids = _weixin_pids()
    out = []

    def cb(h, _):
        try:
            _, pid = win32process.GetWindowThreadProcessId(h)
            if pid in pids:
                out.append({"hwnd": int(h), "pid": int(pid), "title": win32gui.GetWindowText(h), "class": win32gui.GetClassName(h),
                            "visible": bool(win32gui.IsWindowVisible(h)), "iconic": bool(win32gui.IsIconic(h)), "rect": list(win32gui.GetWindowRect(h)),
                            "exstyle": _u32().GetWindowLongW(h, GWL_EXSTYLE) & 0xFFFFFFFF})
        except Exception:
            pass
        return True

    win32gui.EnumWindows(cb, None)
    return out


def account_head_name(hwnd):
    """只读取得某个微信主窗左下角当前登录账号的显示名；用于同名多开时按账号绑定，绝不按窗口标题猜。"""
    import uiautomation as auto
    from wechatauto.uia_driver import WeChatUIA
    u = WeChatUIA(hwnd=hwnd, timeout=4.0)
    try:
        u.ensure_materialized(timeout=4.0)
    except Exception:
        pass
    root = auto.ControlFromHandle(hwnd)
    found = []

    def walk(c, d=0):
        if found or d > 22:
            return
        try:
            if str(getattr(c, "ClassName", "")).endswith("ContactHeadView"):
                nm = str(getattr(c, "Name", "") or "").strip()
                if nm:
                    found.append(nm)
                return
            for k in c.GetChildren():
                walk(k, d + 1)
        except Exception:
            pass

    walk(root)
    return found[0] if found else ""


def find_account_main_window(account_label):
    """按当前显示的账号名找唯一主窗，返回 {hwnd,pid,label}；找不到或重名时失败，不随便选第一个。"""
    matches = []
    for w in list_weixin_windows():
        if not (w["visible"] and w["title"] == "微信" and w["class"] == "Qt51514QWindowIcon"):
            continue
        try:
            nm = account_head_name(w["hwnd"])
            if nm == account_label:
                matches.append({"hwnd": int(w["hwnd"]), "pid": int(w["pid"]), "label": nm})
        except Exception:
            continue
    if len(matches) != 1:
        raise RuntimeError("账号「%s」的主窗匹配到 %d 个，拒绝绑定同名/未知窗口" % (account_label, len(matches)))
    return matches[0]


def find_chat_window(target=TARGET, room=ROOM, pid=None):
    """找指定账号（pid）为 room 开的独立聊天窗。新窗 UIA 是空壳时只热激活可访问性树，不聚焦/不点击。"""
    from wechatauto.uia_driver import WeChatUIA
    for w in list_weixin_windows():
        if pid is not None and int(w["pid"]) != int(pid):
            continue
        if not (w["visible"] and w["title"] == target and not w["iconic"]):
            continue
        try:
            u = WeChatUIA(hwnd=w["hwnd"])
            root = u._find_main()
            if root is None or not str(getattr(root, "ClassName", "")).startswith("mmui::"):
                try:
                    u.ensure_materialized(timeout=6.0)
                except Exception:
                    pass
                root = u._find_main()
            if root is not None and root.ClassName == "mmui::ChatSingleWindow" and root.AutomationId == "ChatSingleWindow" + room:
                return {"hwnd": w["hwnd"], "u": u, "w": root}
        except Exception:
            continue
    return None


def ensure_noactivate(hwnd, reassert=False):
    """给输出窗一起施加 WS_EX_NOACTIVATE | WS_EX_APPWINDOW；返回 (ok, changed, exstyle)。

    两个标志要同时加：只有 NOACTIVATE 时窗口会从任务栏/切换器消失，Windows 的虚拟桌面
    外壳也不再把它固定在某一个桌面（切换桌面后两边都能看到）。带上 APPWINDOW 后它保留
    任务栏/切换器身份，可以只停在桌面二。默认对已带双标志的窗口只读、不切换样式。
    """
    u = _u32()
    old = u.GetWindowLongW(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF
    want = WS_EX_NOACTIVATE | WS_EX_APPWINDOW
    had = (old & want) == want
    changed = not had
    if had and not reassert:
        return True, False, old
    # 旧版本只带 NOACTIVATE 的窗口只补 APPWINDOW，不能单独摘掉 NOACTIVATE（会把它搬到当前桌面）。
    u.SetWindowLongW(hwnd, GWL_EXSTYLE, ctypes.c_long((old | want) & 0xFFFFFFFF).value)
    u.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_FLAGS)
    time.sleep(0.3)
    now = u.GetWindowLongW(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF
    return (now & want) == want, changed, now


def _walk_find(root, pred, max_depth=45):
    if root is None:
        return None
    try:
        if pred(root):
            return root
    except Exception:
        pass
    if max_depth <= 0:
        return None
    try:
        kids = root.GetChildren()
    except Exception:
        return None
    for k in kids:
        hit = _walk_find(k, pred, max_depth - 1)
        if hit is not None:
            return hit
    return None


def _force_foreground(hwnd):
    from wechatauto.uia_driver import WeChatUIA
    return bool(WeChatUIA._force_foreground(hwnd))


def _restore_foreground_and_cursor(prev_fg, cursor):
    u = _u32()
    try:
        if prev_fg and u.IsWindow(prev_fg):
            u.keybd_event(0x12, 0, 0, 0)
            time.sleep(0.03)
            u.keybd_event(0x12, 0, 2, 0)
            time.sleep(0.1)
            u.SetForegroundWindow(prev_fg)
    except Exception:
        pass
    try:
        if cursor is not None:
            u.SetCursorPos(int(cursor[0]), int(cursor[1]))
    except Exception:
        pass


def _park_window(hwnd, target, log=None):
    """用 pyvda（虚拟桌面内部接口）把窗口移到桌面二，再同时施加 NOACTIVATE|APPWINDOW。

    全程不发键盘鼠标输入，不切换当前桌面，也不依赖任务视图焦点；因此看门狗在用户
    正使用其他应用时也能把重开的窗口直接停到桌面二。双标志使窗口仍归属桌面二、
    保留任务栏/切换器身份，不会像单独 NOACTIVATE 那样在两边桌面都可见。
    """
    from pyvda import AppView, get_virtual_desktops
    target_no = OUTPUT_DESKTOP_INDEX + 1
    desks = get_virtual_desktops()
    target_desktop = next((d for d in desks if d.number == target_no), None)
    if target_desktop is None:
        raise RuntimeError("没有找到桌面二（当前只有 %d 个虚拟桌面）" % len(desks))
    view = AppView(hwnd=hwnd)
    before = view.desktop.number
    if before != target_no:
        view.move(target_desktop)
        time.sleep(0.8)
    ok, changed, ex = ensure_noactivate(hwnd, reassert=False)
    if not ok:
        raise RuntimeError("输出窗双标志设置失败（exstyle=%#x）" % ex)
    after = AppView(hwnd=hwnd)
    if after.desktop.number != target_no:
        after.move(target_desktop)
        time.sleep(0.8)
        if AppView(hwnd=hwnd).desktop.number != target_no:
            raise RuntimeError("窗口移动后仍不在桌面二")
    if log:
        log("输出窗停靠桌面二：%d → %d，exstyle=%#x" % (before, target_no, ex))
    return AppView(hwnd=hwnd).desktop.number


def _reopen_independent(target=TARGET, room=ROOM, log=None, pid=None):
    """在独立窗缺失时通过主窗会话列表右键菜单重开；成功返回新 hwnd，否则抛错。"""
    import win32gui
    import uiautomation as auto
    from wechatauto.guia import WinInput

    pids = _weixin_pids()
    allw = list_weixin_windows()
    mains = [w for w in allw if w["pid"] in pids and w["title"] == "微信" and w["class"] == "Qt51514QWindowIcon" and (pid is None or int(w["pid"]) == int(pid))]
    if not mains:
        raise RuntimeError("找不到指定账号的微信主窗，无法自动重开输出窗")
    if len(mains) != 1:
        raise RuntimeError("匹配到多个微信主窗，拒绝猜测账号")
    main = mains[0]["hwnd"]
    u = _u32()
    pt = wt.POINT()
    u.GetCursorPos(ctypes.byref(pt))
    cursor = (pt.x, pt.y)
    prev_fg = u.GetForegroundWindow()
    placement = win32gui.GetWindowPlacement(main)
    was_iconic = bool(placement[1] == 2 or win32gui.IsIconic(main))
    try:
        if was_iconic:
            win32gui.ShowWindow(main, 4)  # SW_SHOWNOACTIVATE
            time.sleep(0.6)
        from wechatauto.uia_driver import WeChatUIA
        um = WeChatUIA(hwnd=main, timeout=5.0)
        try:
            um.ensure_materialized(timeout=6.0)
        except Exception:
            pass
        if not um.ensure_window():
            raise RuntimeError("主窗可访问性树不可用")
        time.sleep(0.4)
        root = auto.ControlFromHandle(main)
        if root is None:
            raise RuntimeError("取不到主窗 UIA 根")

        def is_cell(c):
            return c.ControlTypeName == "ListItemControl" and c.AutomationId == "session_item_" + target
        cell = _walk_find(root, is_cell)
        if cell is None:
            # 可能在通讯录/其他页；先尝试回聊天页，再找一次
            try:
                um.back_to_chat_tab()
            except Exception:
                pass
            time.sleep(0.5)
            root = auto.ControlFromHandle(main)
            cell = _walk_find(root, is_cell)
        if cell is None:
            raise RuntimeError("主窗会话列表里找不到「%s」" % target)
        r = cell.BoundingRectangle
        if not r or r.right <= r.left or r.bottom <= r.top:
            raise RuntimeError("「%s」会话行没有可点击区域" % target)
        cx, cy = (r.left + r.right) // 2, (r.top + r.bottom) // 2
        wi = WinInput()
        if log:
            log("在主窗会话列表右键「%s」" % target)
        wi.send_input_click(cx, cy, right=True)
        menu = None
        deadline = time.time() + 2.5
        while time.time() < deadline and menu is None:
            time.sleep(0.15)
            root = auto.ControlFromHandle(main)
            menu = _walk_find(root, lambda c: c.ControlTypeName == "MenuItemControl" and c.Name == "独立窗口显示")
        if menu is None:
            raise RuntimeError("右键菜单里没有出现「独立窗口显示」")
        mr = menu.BoundingRectangle
        wi.send_input_click((mr.left + mr.right) // 2, (mr.top + mr.bottom) // 2, right=False)
        if log:
            log("已点击「独立窗口显示」，等待新窗口")
        deadline = time.time() + 8.0
        while time.time() < deadline:
            time.sleep(0.4)
            found = find_chat_window(target, room, pid=pid)
            if found:
                return found["hwnd"]
        raise RuntimeError("点击「独立窗口显示」后 8 秒内没有出现标题为「%s」的独立窗" % target)
    finally:
        # 还原主窗原来的最小化状态，再把焦点/鼠标还给用户原来的位置
        try:
            if was_iconic:
                win32gui.ShowWindow(main, 7)  # SW_SHOWMINNOACTIVE
        except Exception:
            pass
        _restore_foreground_and_cursor(prev_fg, cursor)


def _write_status(info, status_path=None):
    try:
        target_status = Path(status_path) if status_path else STATUS_FILE
        target_status.parent.mkdir(parents=True, exist_ok=True)
        tmp = str(target_status) + ".tmp-%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(info, f, ensure_ascii=False, indent=1)
        os.replace(tmp, target_status)
    except Exception:
        pass


def _public(info):
    return {k: v for k, v in info.items() if k not in ("u", "w")}


def ensure_output_window(target=TARGET, room=ROOM, recover=True, log=None, pid=None, status_path=None, account_id=None):
    """确保独立输出窗可用且只停在桌面二。

    已带 NOACTIVATE|APPWINDOW 且在桌面二的窗：只读检查，不改样式、不切桌面。
    普通新窗/手动重开的窗：用 pyvda 直接移到桌面二，再同时施加双标志。
    缺失且 recover=True 才走 GUI 自动重开（仅这一刻可能短暂调出主窗），重开后同样只停桌面二。
    """
    if status_path is None and account_id and account_id != "main":
        status_path = STATUS_FILE.with_name("output-window-status-%s.json" % account_id)
    info = {"at": _utc_now(), "ok": False, "target": target, "room": room, "hwnd": None, "recovered": False, "accountId": account_id,
            "pid": pid,
            "style_fixed": False, "exstyle": None, "desk": OUTPUT_DESKTOP_INDEX, "desktop_number": OUTPUT_DESKTOP_INDEX + 1, "error": None}
    found = find_chat_window(target, room, pid=pid)
    if found is None and recover:
        try:
            if log:
                log("独立输出窗缺失，开始自动重开")
            hwnd = _reopen_independent(target, room, log=log, pid=pid)
            info["recovered"] = True
            time.sleep(0.5)
            # 新窗是普通样式；直接程序化移到桌面二并同时加 NOACTIVATE|APPWINDOW，不切当前桌面。
            _park_window(hwnd, target, log=log)
            time.sleep(0.3)
            found = find_chat_window(target, room, pid=pid)
        except Exception as ex:
            info["error"] = "自动重开输出窗失败：%s" % str(ex)[:300]
            if log:
                log(info["error"])
    if found is None:
        if not info["error"]:
            info["error"] = "独立输出窗未找到（需要主号已打开标题为「%s」的独立聊天窗）" % target
        _write_status(_public(info), status_path)
        return info
    hwnd = found["hwnd"]
    u = _u32()
    exs = u.GetWindowLongW(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF
    want = WS_EX_NOACTIVATE | WS_EX_APPWINDOW
    had_protected = (exs & want) == want
    try:
        _park_window(hwnd, target, log=log)
        exs = u.GetWindowLongW(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF
    except Exception as ex:
        info["error"] = "把输出窗停靠到桌面二失败：%s" % str(ex)[:300]
        if log:
            log(info["error"])
    ok = (exs & want) == want
    info.update({"hwnd": hwnd, "style_fixed": (not had_protected) and ok, "exstyle": int(exs), "u": found["u"], "w": found["w"]})
    if not ok and not info["error"]:
        info["error"] = "输出窗已找到，但无法同时设置 WS_EX_NOACTIVATE|WS_EX_APPWINDOW"
    if ok and not info["error"]:
        info["ok"] = True
    _write_status(_public(info), status_path)
    return info


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    action = sys.argv[1] if len(sys.argv) > 1 else "check"
    if action not in ("check", "ensure"):
        print(json.dumps({"ok": False, "error": "usage: output_window.py check|ensure"}, ensure_ascii=False))
        raise SystemExit(2)
    res = ensure_output_window(recover=(action == "ensure"))
    print(json.dumps(_public(res), ensure_ascii=False))
    raise SystemExit(0 if res.get("ok") else 2)
