# -*- coding: utf-8 -*-
"""发送模式开关：mirror（镜像主窗、允许自动切群）/ dedicated（桌面二独立验收窗、小窗只读）。"""
from __future__ import annotations
import argparse, json, os, sys, time, ctypes
from pathlib import Path
WORKSPACE = Path(__file__).resolve().parents[2]
MODE_FILE = WORKSPACE / "content" / "wechat-dock" / "send-mode.json"
VALID = ("mirror", "dedicated")


def get_mode():
    try:
        m = str(json.loads(MODE_FILE.read_text(encoding="utf-8-sig")).get("mode") or "")
        return m if m in VALID else "mirror"
    except Exception:
        return "mirror"


def _write(mode):
    MODE_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = MODE_FILE.with_name(".send-mode.tmp-%d" % os.getpid())
    tmp.write_text(json.dumps({"mode": mode, "updatedAt": int(time.time())}, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, MODE_FILE)


def apply_mode(mode, log=None):
    if mode not in VALID:
        raise ValueError("mode must be mirror or dedicated")
    log = log or (lambda *_: None)
    _write(mode)
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import main_mirror, output_window
    result = {"ok": True, "mode": mode, "actions": []}
    if mode == "mirror":
        # 关闭专用独立验收窗（若存在），把主窗重新固定到两个桌面。
        for w in output_window.list_weixin_windows():
            if w.get("title") == output_window.TARGET and w.get("class") == "Qt51514QWindowIcon":
                try:
                    ctypes.windll.user32.PostMessageW(int(w["hwnd"]), 0x0010, 0, 0)
                    result["actions"].append("closed-dedicated:%s" % w["hwnd"])
                except Exception:
                    pass
        try:
            r = main_mirror.ensure_mirror(log=lambda m: log(m))
            result["mirror"] = r
            result["actions"].append("repair-mirror:%s" % (r or {}).get("state"))
        except Exception as ex:
            result["mirrorError"] = str(ex)[:200]
        return result
    # dedicated：先打开/恢复桌面二独立窗，再把主窗取消跨桌面固定（只留桌面1）。
    try:
        r = output_window.ensure_output_window(recover=True, log=lambda m: log(m))
        pub = output_window._public(r)
        result["dedicated"] = pub
        if not pub.get("ok"):
            result["ok"] = False
            result["error"] = pub.get("error") or "独立验收窗不可用"
        elif pub.get("hwnd"):
            result["actions"].append("dedicated-hwnd:%s" % pub["hwnd"])
    except Exception as ex:
        result["ok"] = False
        result["error"] = "独立窗准备失败：%s" % str(ex)[:260]
    # 主窗 unpin 放最后；若独立窗失败仍保持镜像，避免两边都没有可用输出。
    if result.get("ok"):
        try:
            from pyvda import get_virtual_desktops
            seen = set()
            for d in get_virtual_desktops():
                for a in d.apps_by_z_order(include_pinned=True):
                    h = int(a.hwnd)
                    if h in seen: continue
                    seen.add(h)
                    try:
                        import win32gui
                        if win32gui.GetWindowText(h) == "微信" and win32gui.GetClassName(h) == "Qt51514QWindowIcon":
                            a.unpin(); result["actions"].append("unpinned-main:%s" % h); break
                    except Exception:
                        continue
        except Exception as ex:
            result["actions"].append("unpin-main-error:%s" % str(ex)[:100])
    return result


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(); ap.add_argument("action", choices=["get", "set", "apply"]); ap.add_argument("mode", nargs="?"); a = ap.parse_args()
    if a.action == "get": print(json.dumps({"mode": get_mode()}, ensure_ascii=False))
    else:
        if a.action == "set": _write(a.mode); print(json.dumps({"ok": True, "mode": a.mode}, ensure_ascii=False))
        else: print(json.dumps(apply_mode(a.mode), ensure_ascii=False))
