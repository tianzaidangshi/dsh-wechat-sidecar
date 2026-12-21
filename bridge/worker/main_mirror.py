# -*- coding: utf-8 -*-
"""主号微信镜像自愈：先看桌面二有没有主微信；没有再才看桌面一；两边都没有就不动作。

- 桌面二有主窗：健康。
- 桌面二没有、桌面一有且是真正的已登录主窗：把桌面一那份主窗固定到所有桌面（pin），使桌面二也显示同一 HWND。
- 两边都没有 / 桌面一只是登录界面：认为微信已退出或未登录，不重启、不拉起、不告警失败。
只做窗口固定，不发送消息、不拉前台、不重建独立窗。CLI exit 0 表示流程完成（无论健康、已修复或用户已退出）。
"""
from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

STATUS_FILE = Path(__file__).resolve().parent.parent / "state" / "worker" / "main-mirror-status.json"


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _write(info):
    try:
        STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = str(STATUS_FILE) + ".tmp-%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(info, f, ensure_ascii=False, indent=1)
        os.replace(tmp, STATUS_FILE)
    except Exception:
        pass


def _main_views(desktop_no):
    from pyvda import get_virtual_desktops
    import win32gui
    out = []
    for d in get_virtual_desktops():
        if int(d.number) != int(desktop_no):
            continue
        for a in d.apps_by_z_order(include_pinned=True):
            try:
                h = int(a.hwnd)
                if win32gui.IsWindow(h) and win32gui.GetWindowText(h) == "微信" and win32gui.GetClassName(h) == "Qt51514QWindowIcon":
                    out.append(a)
            except Exception:
                continue
    return out


def _is_logged_in_main(hwnd):
    try:
        from uiautomation import ControlFromHandle
        from wechatauto.uia_driver import WeChatUIA
        u = WeChatUIA(hwnd=hwnd)
        w = u._find_main()
        if w is None or not str(getattr(w, "ClassName", "")).startswith("mmui::"):
            try:
                u.ensure_materialized(timeout=5.0)
            except Exception:
                pass
            w = u._find_main()
        return bool(w is not None and w.ClassName == "mmui::MainWindow")
    except Exception:
        return False


def ensure_mirror(log=None):
    info = {"at": _now(), "ok": True, "state": "unknown", "hwnd": None, "repaired": False, "error": None}
    try:
        d2 = _main_views(2)
    except Exception as ex:
        info.update({"ok": False, "state": "probe_failed", "error": "读取桌面二窗口失败：%s" % str(ex)[:200]})
        _write(info)
        return info
    if d2:
        info.update({"state": "healthy_on_desktop2", "hwnd": int(d2[0].hwnd)})
        _write(info)
        return info
    # 只有桌面二没有时，才检查桌面一。
    try:
        d1 = _main_views(1)
    except Exception as ex:
        info.update({"ok": False, "state": "probe_failed", "error": "读取桌面一窗口失败：%s" % str(ex)[:200]})
        _write(info)
        return info
    if not d1:
        info.update({"state": "absent_on_both", "note": "桌面一、桌面二都没有主微信：视为用户已退出微信，不拉起、不修复"})
        _write(info)
        return info
    view = d1[0]
    hwnd = int(view.hwnd)
    info["hwnd"] = hwnd
    if not _is_logged_in_main(hwnd):
        info.update({"state": "login_or_unknown", "note": "桌面一只有登录/未知界面，不固定、不拉起"})
        _write(info)
        return info
    try:
        if log:
            log("桌面二没有主微信，桌面一有主窗 %s；执行固定到所有桌面" % hwnd)
        view.pin()
        deadline = time.time() + 3.0
        while time.time() < deadline:
            time.sleep(0.3)
            if any(int(a.hwnd) == hwnd for a in _main_views(2)):
                info.update({"state": "repaired_pinned_from_desktop1", "repaired": True})
                _write(info)
                return info
        info.update({"ok": False, "state": "pin_not_visible_on_desktop2", "repaired": False, "error": "已请求固定，但桌面二列表仍未出现主窗"})
    except Exception as ex:
        info.update({"ok": False, "state": "pin_failed", "repaired": False, "error": "固定主窗失败：%s" % str(ex)[:200]})
    _write(info)
    return info


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    res = ensure_mirror()
    print(json.dumps(res, ensure_ascii=False))
    raise SystemExit(0 if res.get("ok") else 2)
