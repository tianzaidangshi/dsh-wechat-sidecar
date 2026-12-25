# -*- coding: utf-8 -*-
"""非文字外发：本地选材质量门槛 + 前台写入守卫。

两件事分开：
1. 图片选材（纯本地，不读界面、不置前）：只要真实完整档——original(_h) > full(非 _t 的 .dat)；
   只有 thumb(_t) 就直接拒绝，绝不拿低清缩略图冒充正式图片。视频要求本机完整 mp4；文件要求普通文件。
2. 媒体发送仍可能需要真实前台点击/剪贴板，统一走 ForegroundWriteSession：
   - 调用方必须显式传入 allow_foreground=True，且仅在用户要求发媒体时走这条；
   - 进入前只读检查主窗当前输入框：有草稿拒绝；记录原前台窗口、鼠标位置；
   - 执行期间若前台被非目标窗口抢走，标记 interrupted；退出时总是还原鼠标并把原前台窗口请回；
   - 后台状态巡检、镜像自愈、文字自动回复都不会 import/调用这里的发送入口。
"""
from __future__ import annotations

import ctypes
import os
import re
import sys
import time
from pathlib import Path

IMAGE_EXT = (".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp")
VIDEO_EXT = (".mp4", ".mov", ".mkv", ".webm", ".avi")
INBOX = Path(r"{{WORKSPACE_ROOT}}\content\wechat-dock\inbox").resolve()
# 允许来源不再写死：由 wechat-dock/attachment_registry.py 的登记表决定（inbox + DSH 默认库 + 用户加入的文件夹）。
_DOCK_DIR = str(Path(__file__).resolve().parents[2] / "wechat-dock")
if _DOCK_DIR not in sys.path:
    sys.path.insert(0, _DOCK_DIR)
import attachment_registry as _attachment_registry


def ensure_in_inbox(path):
    INBOX.mkdir(parents=True, exist_ok=True)
    p = Path(path).resolve()
    if p.parent != INBOX:
        raise MediaQualityError("只能读取/发送指定素材文件夹 inbox 内的原件：%s" % p)
    return p


def ensure_allowed_source(path):
    """允许外发的素材来源由可扩展登记表决定：inbox（微信写入）、DSH 默认库、用户以后加入的常用文件夹。"""
    p = Path(path).resolve()
    src = _attachment_registry.classify_path(p)
    if src is None:
        raise MediaQualityError("来源不在已登记附件文件夹中：%s（用 attachment_registry.py add 添加只读来源）" % p)
    return p, src["role"]


class MediaQualityError(RuntimeError):
    """本机素材达不到正式外发质量/完整性要求。绝不驱动界面自动补原图。"""


class ForegroundWriteRefused(RuntimeError):
    """前台写入前置检查不满足（未授权前台 / 有草稿 / 主窗不可用）。"""


def resolve_local_image(db, room: str, local_id: int, save_dir=None, shard: str | None = None):
    """只在本机已有解密素材中选图。返回 {path,tier,status}；只有缩略图时抛 MediaQualityError。"""
    from wechatauto.media import MediaDownloader
    save_dir = str(INBOX if save_dir is None else ensure_in_inbox(Path(save_dir) / "_"))
    os.makedirs(save_dir, exist_ok=True)
    m = MediaDownloader(db, save_dir=save_dir)
    status = m.image_status(room, local_id)
    # 原图 _h.dat 优先；full 只接受非 _t 的完整档。两者都不碰界面。
    for tier in ("original", "full"):
        try:
            p = m.download_image(room, local_id, save_dir=save_dir, tier=tier, shard=shard)
        except Exception:
            p = None
        if p and os.path.isfile(p) and os.path.getsize(p) > 0 and not re.search(r"_thumb(?:\.[a-z0-9]+)?$", os.path.basename(p), re.I):
            p = str(ensure_in_inbox(p))
            return {"path": p, "tier": tier, "status": status}
    raise MediaQualityError("本地只有缩略图或没有完整图片（status=%r）；拒绝用缩略图外发，也不自动驱动界面下载" % ({k: status.get(k) for k in ("available", "best", "reason", "tiers")} if isinstance(status, dict) else status))


def validate_local_video(path):
    p, source = ensure_allowed_source(path)
    if not p.is_file() or p.stat().st_size <= 0:
        raise MediaQualityError("视频文件不存在或为空：%s" % p)
    if source == _attachment_registry.ROLE_INBOX and p.suffix.lower() not in VIDEO_EXT:
        raise MediaQualityError("不是支持的视频扩展名：%s" % p.suffix)
    return str(p)


def validate_local_file(path):
    p, _source = ensure_allowed_source(path)
    if not p.is_file() or p.stat().st_size <= 0:
        raise MediaQualityError("文件不存在或为空：%s" % p)
    return str(p)


def classify_attachment(path):
    ext = Path(path).suffix.lower()
    if ext in IMAGE_EXT:
        return "image"
    if ext in VIDEO_EXT:
        return "video"
    return "file"


def _current_desktop_number():
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops") as k:
            cur = bytes(winreg.QueryValueEx(k, "CurrentVirtualDesktop")[0])
            ids = bytes(winreg.QueryValueEx(k, "VirtualDesktopIDs")[0])
        gs = [ids[i:i + 16] for i in range(0, len(ids), 16)]
        return gs.index(cur) + 1 if cur in gs else 0
    except Exception:
        return 0


def _u32():
    u = ctypes.windll.user32
    u.GetWindowLongW.restype = ctypes.c_long
    return u


class ForegroundWriteSession:
    """显式前台媒体写入的守卫。不要用于只读检测/定时任务/自动文字回复。

    用法：
        with ForegroundWriteSession(main_hwnd, allow_foreground=True) as s:
            gui = WeChatGUI(hwnd=main_hwnd)
            ... gui.send_image / gui.send_file ...
            s.check_still_ours()
    退出无论成败都还原原前台窗口和鼠标位置，并尽量 release_foreground。
    """

    def __init__(self, main_hwnd: int, allow_foreground: bool = False):
        self.main_hwnd = int(main_hwnd)
        self.allow_foreground = bool(allow_foreground)
        self.prev_fg = 0
        self.cursor = None
        self.gui = None
        self.entered = False

    def __enter__(self):
        if not self.allow_foreground:
            raise ForegroundWriteRefused("媒体发送需要显式 allow_foreground=True；后台巡检/自动文字回复不能调用")
        try:
            from send_mode import get_mode
            if get_mode() == "dedicated":
                raise ForegroundWriteRefused("独立模式：附件发送需要前台剪贴板与点击，实测会切换桌面并抢焦点；仅支持后台文字，附件请手动发送或切回镜像模式")
        except ForegroundWriteRefused:
            raise
        except Exception:
            pass
        import win32gui
        # 只读检查主窗当前草稿；不调用 ensure_window / bring_to_front。
        try:
            from wechatauto.uia_driver import WeChatUIA
            u = WeChatUIA(hwnd=self.main_hwnd)
            root = u._find_main()
            if root is None or getattr(root, "ClassName", "") != "mmui::MainWindow":
                raise ForegroundWriteRefused("主微信主窗当前不可读")
            u._win = root
            e = u._chat_input()
            vp = e.GetValuePattern() if e is not None else None
            val = vp.Value if vp is not None else None
            if val is None:
                raise ForegroundWriteRefused("输入框不可读，拒绝前台写入")
            if val:
                raise ForegroundWriteRefused("主窗输入框有草稿，拒绝覆盖；请先清空或发送")
        except ForegroundWriteRefused:
            raise
        except Exception as ex:
            raise ForegroundWriteRefused("前台写入前检查失败：%s" % str(ex)[:160])
        if not win32gui.IsWindowVisible(self.main_hwnd):
            raise ForegroundWriteRefused("主微信被收进托盘/隐藏；媒体前台写入必须由用户先恢复窗口")
        u32 = _u32()
        self.prev_fg = int(u32.GetForegroundWindow() or 0)
        class POINT(ctypes.Structure):
            _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]
        pt = POINT()
        u32.GetCursorPos(ctypes.byref(pt))
        self.cursor = (pt.x, pt.y)
        self.entered = True
        return self

    def check_still_ours(self):
        """每一步媒体操作前后调用：前台仍是主窗（或其弹出子窗）才继续；被用户抢走则停。"""
        fg = int(_u32().GetForegroundWindow() or 0)
        if fg not in (self.main_hwnd, self.prev_fg) and fg != 0:
            # 微信弹出确认/文件选择子窗通常也属于同进程；保守只拒绝明显被别的应用抢占。
            try:
                import win32process
                if win32process.GetWindowThreadProcessId(fg)[1] != win32process.GetWindowThreadProcessId(self.main_hwnd)[1]:
                    raise ForegroundWriteRefused("前台已切换到其他应用（%s），立即中止媒体写入" % fg)
            except ForegroundWriteRefused:
                raise
            except Exception:
                pass
        return True

    def release_gui(self):
        if self.gui is not None:
            try:
                self.gui.release_foreground()
            except Exception:
                pass
            self.gui = None
        # 兜底：WeChatGUI.ensure_visible 默认会把主窗设 HWND_TOPMOST；无论其收尾是否成功，
        # 这里都显式取消置顶，恢复普通 Z 序，绝不留成“要么托盘要么永远最上层”。
        try:
            u32 = _u32()
            u32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
            u32.SetWindowPos(self.main_hwnd, ctypes.c_void_p(-2), 0, 0, 0, 0, 0x0013)
        except Exception:
            pass

    def __exit__(self, exc_type, exc, tb):
        self.release_gui()
        u32 = _u32()
        try:
            if self.prev_fg and u32.IsWindow(self.prev_fg):
                u32.keybd_event(0x12, 0, 0, 0); time.sleep(0.02); u32.keybd_event(0x12, 0, 2, 0); time.sleep(0.06)
                u32.SetForegroundWindow(self.prev_fg)
        except Exception:
            pass
        try:
            if self.cursor is not None:
                u32.SetCursorPos(int(self.cursor[0]), int(self.cursor[1]))
        except Exception:
            pass
        return False


def send_media_foreground(main_hwnd, items, caption, target, target_room, account, allow_foreground=False):
    """显式前台媒体发送入口。items:[{path,kind}]；caption 是符合协议的纯文字（例如 C110\\n说明）。

    仅本函数允许创建 WeChatGUI；绝不由看门狗/巡检自动调用。图片入口会再次拒绝 _thumb。
    """
    if not allow_foreground:
        raise ForegroundWriteRefused("未显式允许前台：拒绝驱动微信窗口")
    for it in items:
        ensure_allowed_source(it["path"])
        if it.get("kind") == "image" and re.search(r"_thumb(?:\.[a-z0-9]+)?$", os.path.basename(it["path"]), re.I):
            raise MediaQualityError("拒绝发送缩略图：%s" % it["path"])
    # 以 v8 验证文字说明符合 C+代号 换行格式；不匹配不发任何附件。
    if not re.match(r"^C\d{3}\n", caption or ""):
        raise ForegroundWriteRefused("文字说明不符合 C+代号 换行格式，未发送任何媒体")
    with ForegroundWriteSession(main_hwnd, allow_foreground=True) as session:
        from wechatauto.guia import WeChatGUI
        from wechatauto import WeChatDB
        gui = WeChatGUI(hwnd=int(main_hwnd))
        session.gui = gui
        # 发送前硬锁目标：显式切会话，再用独立 UIA 回读当前会话名，必须精确相等；随后 who=None 只发当前会话。
        try:
            opened = bool(gui.open_chat(target))
        except Exception as ex:
            raise ForegroundWriteRefused("打开目标会话异常：%s" % str(ex)[:160])
        if not opened:
            raise ForegroundWriteRefused("打开目标会话失败：%s" % target)
        time.sleep(0.8)
        try:
            from wechatauto.uia_driver import WeChatUIA
            wu = WeChatUIA(hwnd=int(main_hwnd)); root = wu._find_main(); wu._win = root
            actual = wu.current_chat()
        except Exception as ex:
            raise ForegroundWriteRefused("目标会话回读失败：%s" % str(ex)[:160])
        if actual != target:
            raise ForegroundWriteRefused("目标会话校验不通过：当前=%r 期望=%r，未发送任何附件" % (actual, target))
        db = WeChatDB(account=account)
        results = []
        for it in items:
            session.check_still_ours()
            before = max([int(r.get("sort_seq") or 0) for r in db.get_messages(target_room, limit=6) or []] or [0])
            if it.get("kind") == "image":
                res = gui.send_image(it["path"], who=None, verify=False)
                want = "图片"
            else:
                res = gui.send_file(it["path"], who=None, verify=False)
                want = "视频" if str(it.get("kind")) == "video" else "文件"
            ok_op = getattr(res, "status", None) == "成功" or (isinstance(res, dict) and res.get("status") == "成功")
            echo = None
            if ok_op:
                deadline = time.time() + 10
                while time.time() < deadline:
                    rows = sorted(db.get_messages(target_room, limit=8) or [], key=lambda r: int(r.get("sort_seq") or 0))
                    new = [r for r in rows if int(r.get("sort_seq") or 0) > before and (str(r.get("type") or "").startswith(want) or (want == "文件" and "文件" in str(r.get("type") or "")) or (want == "视频" and str(r.get("type") or "") == "视频"))]
                    if new:
                        echo = {"local_id": new[-1].get("local_id"), "seq": int(new[-1].get("sort_seq") or 0), "type": new[-1].get("type")}
                        break
                    time.sleep(0.3)
            results.append({"path": it["path"], "kind": it.get("kind"), "ok": bool(echo), "echo": echo, "message": getattr(res, "message", None) if not isinstance(res, dict) else res.get("message")})
            if not echo:
                break
        # 附件全部确认后，再用纯后台文字通道提交符合格式的说明。
        if len(results) == len(items) and all(x.get("ok") for x in results):
            session.release_gui()
            import subprocess
            import sys
            sent = subprocess.run([sys.executable, str(Path(__file__).with_name("send_ai_acceptance.py"))], input=str(caption).encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45)
            results.append({"kind": "caption", "ok": sent.returncode == 0, "rc": sent.returncode, "stdout": sent.stdout.decode("utf-8", "replace").strip()[:500]})
        return results
