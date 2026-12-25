# -*- coding: utf-8 -*-
r"""微信非文字附件的唯一落盘入口（指定文件夹 = {{WORKSPACE_ROOT}}\content\wechat-dock\inbox）。

只有用户显式动作才调用 materialize：
  - 在小窗某条非文字消息上点击“下载/复制到 DSH 输入框”按钮；
  - 用户在对话里明确要求“读取/发送这条附件”时，由代码带 trigger='user-read'/'user-send' 调用。
轮询 worker、桥入站、看门狗、定时任务都不得自动下载。
所有写入路径都必须直接位于 INBOX 内；绝不把文件写到微信原目录或其他地方。
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import time
import ctypes
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass
from pathlib import Path
try:
    import attachment_registry as registry
except Exception:
    registry = None

INBOX = Path(r"{{WORKSPACE_ROOT}}\content\wechat-dock\inbox").resolve()
ACCOUNT_DIR = Path(r"{{WECHAT_FILES_DIR}}\{{MAIN_DB_ACCOUNT}}")
ACCOUNT = "{{MAIN_DB_ACCOUNT}}"
VSTT = r"{{VSTT_CLI}}"
NODE = r"{{NODE_EXE}}"
ALLOWED_TRIGGERS = {"dock_copy_click", "user-read", "user-send"}


class AttachmentError(RuntimeError):
    pass


def _inside_inbox(path: str | os.PathLike) -> Path:
    INBOX.mkdir(parents=True, exist_ok=True)
    p = Path(path).resolve()
    if p.parent != INBOX:
        raise AttachmentError("拒绝写入指定素材文件夹之外：%s" % p)
    return p


def _safe_name(name: str) -> str:
    name = os.path.basename(str(name)).replace("\x00", "").strip()
    if not name or name in (".", ".."):
        raise AttachmentError("非法文件名")
    return name


def _manifest_path():
    return INBOX / "materialized.json"


def _load_manifest():
    try:
        obj = json.loads(_manifest_path().read_text(encoding="utf-8"))
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    return {}


def _save_manifest(obj):
    p = _inside_inbox(_manifest_path())
    tmp = INBOX / (".materialized.tmp-%d" % os.getpid())
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, p)


def _record(room, local_id, kind, path, extra=None):
    p = Path(path).resolve()
    if p.parent != INBOX:
        # 去重命中时允许直接登记到已加入的只读来源；绝不把微信原件目录当作可登记来源。
        if registry is None or registry.classify_path(p) is None:
            raise AttachmentError("登记路径不在 inbox 或已登记只读来源：%s" % p)
    digest = hashlib.sha256(p.read_bytes()).hexdigest()
    obj = _load_manifest()
    obj["%s|%s" % (room, local_id)] = {"room": room, "local_id": int(local_id), "kind": kind, "filePath": str(p), "size": p.stat().st_size,
                                        "sha256": digest, "at": int(time.time()), **(extra or {})}
    _save_manifest(obj)
    if registry is not None:
        try:
            registry.index_file(p, sha256=digest)
        except Exception:
            pass
    # 新取回素材直接归入用户附件库（按类型/日期/来源命名），并同步 manifest；失败则保留 inbox 原路径不阻断。
    if p.parent == INBOX:
        try:
            import library as _library
            if _library.organize_record("%s|%s" % (room, local_id), obj["%s|%s" % (room, local_id)]):
                _save_manifest(obj)
        except Exception:
            pass
    rec = obj.get("%s|%s" % (room, local_id)) or {}
    return Path(rec.get("filePath") or str(p))


def find_materialized(room, local_id, kind=None):
    obj = _load_manifest().get("%s|%s" % (room, local_id))
    if isinstance(obj, dict) and obj.get("filePath") and Path(obj["filePath"]).is_file():
        if kind is None or obj.get("kind") == kind:
            return obj
    return None


def _reuse_duplicate(digest, exclude=None):
    """已登记来源里已有同 SHA-256 的文件则返回它，避免重复复制/下载。"""
    if registry is None:
        return None
    try:
        return registry.find_duplicate(digest, exclude=exclude)
    except Exception:
        return None


def _mp4_md5_from_xml(raw: str):
    import re
    m = re.search(r'\bmd5="([0-9a-fA-F]{32})"', raw or "")
    return m.group(1).lower() if m else None


def _file_md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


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


def _switch_desktop_to(target_no, timeout=4.0):
    """仅在显式点击触发原图获取时使用：临时切到桌面二操作，完成后切回。"""
    u = ctypes.windll.user32
    end = time.time() + timeout
    while time.time() < end:
        cur = _current_desktop_number()
        if cur == target_no:
            return True
        vk = 0x27 if target_no > cur else 0x25
        mods = [0x5B, 0x11]
        for k in mods:
            u.keybd_event(k, 0, 0, 0); time.sleep(0.05)
        u.keybd_event(vk, 0, 0, 0); time.sleep(0.09); u.keybd_event(vk, 0, 2, 0); time.sleep(0.05)
        for k in reversed(mods):
            u.keybd_event(k, 0, 2, 0); time.sleep(0.05)
        time.sleep(1.2)
    return _current_desktop_number() == target_no


def _fetch_original_on_desktop2(db, m, room, local_id, shard, chat_name, timeout=35):
    """桌面二专用原图获取：只把桌面二设为当前桌面时点击；桌面一保持不被此操作激活。"""
    import ctypes
    if not allow_ui_desktop2():
        raise AttachmentError("本机只有缩略图，未自动下载完整图；请手动点开/保存清晰版后放进 inbox 或拖入对话")
    orig = _current_desktop_number()
    u = ctypes.windll.user32
    class P(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]
    pt = P(); u.GetCursorPos(ctypes.byref(pt)); cursor = (pt.x, pt.y)
    prev_fg = u.GetForegroundWindow()
    gui = None
    try:
        if orig != 2 and not _switch_desktop_to(2):
            raise AttachmentError("无法切到桌面二进行原图获取")
        import win32gui
        main = 263504
        # 主窗句柄重启会变：只从桌面二列表找标题微信的 Qt 窗口。
        try:
            from pyvda import get_virtual_desktops
            for d in get_virtual_desktops():
                if int(d.number) == 2:
                    for a in d.apps_by_z_order(include_pinned=True):
                        h = int(a.hwnd)
                        if win32gui.GetWindowText(h) == "微信" and win32gui.GetClassName(h) == "Qt51514QWindowIcon":
                            main = h; break
        except Exception:
            pass
        if not win32gui.IsWindowVisible(main):
            raise AttachmentError("主微信当前收进托盘，桌面二无法点击图片；请先恢复窗口")
        mr = win32gui.GetWindowRect(main)
        if mr[0] < -10000 or mr[2] - mr[0] < 200:
            # 已在桌面二当前桌面内：把最小化到屏幕外的主窗恢复展开后再点击；桌面一此刻不可见。
            u.SetWindowPos(main, 0, 61, 27, 748, 947, 0x0054)
            time.sleep(0.8)
            mr2 = win32gui.GetWindowRect(main)
            if mr2[0] < -10000 or mr2[2] - mr2[0] < 200:
                raise AttachmentError("桌面二的主微信仍处于最小化/屏幕外，无法点击图片")
        from wechatauto.guia import WeChatGUI
        gui = WeChatGUI(hwnd=main)
        if chat_name and not gui.open_chat(chat_name):
            raise AttachmentError("在桌面二打开会话失败：%s" % chat_name)
        p = m.download_image_original(room, local_id, save_dir=str(INBOX), timeout=timeout, chat_name=chat_name, shard=shard)
        if not p or not os.path.isfile(p) or os.path.getsize(p) <= 0 or "_thumb" in os.path.basename(p).lower():
            raise AttachmentError("原图下载失败：微信没有返回完整图片")
        return _inside_inbox(p)
    finally:
        try:
            if gui is not None: gui.release_foreground()
        except Exception:
            pass
        try:
            # 兜底取消 WeChatGUI 留下的 HWND_TOPMOST，恢复可被其他窗口正常遮挡的 Z 序。
            u.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
            u.SetWindowPos(main, ctypes.c_void_p(-2), 0, 0, 0, 0, 0x0013)
        except Exception:
            pass
        try:
            if _current_desktop_number() != orig:
                _switch_desktop_to(orig)
            if prev_fg and u.IsWindow(prev_fg):
                u.keybd_event(0x12, 0, 0, 0); time.sleep(0.02); u.keybd_event(0x12, 0, 2, 0); time.sleep(0.07)
                u.SetForegroundWindow(prev_fg)
            u.SetCursorPos(int(cursor[0]), int(cursor[1]))
        except Exception:
            pass


def allow_ui_desktop2():
    # 2026-12-20 21:58 用户确认：切桌面/抬窗自动点击不如自己手点。默认关闭所有前台取件；
    # 只允许安全的本机已有完整档落盘。需要原图时由用户手动保存后放进 inbox/拖入对话。
    return False


def materialize(db, room: str, local_id: int, kind: str, trigger: str, *, shard: str | None = None, display_name: str | None = None,
                content: str | None = None, allow_ui_foreground: bool = True, account: str = ACCOUNT) -> dict:
    """显式下载/复制一条非文字消息到 INBOX。返回 {ok,kind,filePath,size,text?,...}。"""
    if trigger not in ALLOWED_TRIGGERS:
        raise AttachmentError("未授权的下载触发：%r；只有用户显式点击/要求才可下载" % trigger)
    kind = {"card": "file"}.get(kind, kind)
    existing = find_materialized(room, int(local_id), kind)
    # 旧记录里的 full 可能只是微信 .dat 压缩档；mid 更是明确的压缩档。
    # 它们先保留作本次兜底，但要再看一眼后来是否已有 _h.dat 原件可无感升级。
    upgradable = kind == "image" and existing and existing.get("tier") in ("full", "mid", "mid-preview")
    if existing and not upgradable:
        res = {"ok": True, "kind": kind, "filePath": existing["filePath"], "size": existing.get("size")}
        if kind == "image": res["tier"] = existing.get("tier") or "cached"
        if kind == "voice": res["text"] = existing.get("transcript", "")
        if kind == "file": res["name"] = existing.get("name") or os.path.basename(existing["filePath"])
        return res
    INBOX.mkdir(parents=True, exist_ok=True)
    shard = shard or "message__message_0.db"
    from wechatauto.media import MediaDownloader
    m = MediaDownloader(db, save_dir=str(INBOX))
    local_id = int(local_id)

    if kind == "image":
        # 先取本机非缩略完整档；没有才允许驱动界面取原图，而且只向 INBOX 保存。
        for tier in ("original", "full"):
            p = m.download_image(room, local_id, save_dir=str(INBOX), tier=tier, shard=shard)
            if p and os.path.getsize(p) > 0 and "_thumb" not in os.path.basename(p).lower():
                p = _inside_inbox(p)
                digest = registry.sha256_file(p) if registry is not None else None
                dup = _reuse_duplicate(digest, exclude=p) if digest else None
                if dup:
                    try:
                        p.unlink()
                    except Exception:
                        pass
                    saved_tier = "original" if tier == "original" else "mid-preview"
                    _record(room, local_id, "image", dup, {"tier": saved_tier, "dedupe": True, "sha256": digest})
                    return {"ok": True, "kind": "image", "filePath": dup, "size": Path(dup).stat().st_size, "tier": saved_tier, "dedupe": True}
                saved_tier = "original" if tier == "original" else "mid-preview"
                p = _record(room, local_id, "image", p, {"tier": saved_tier}); return {"ok": True, "kind": "image", "filePath": str(p), "size": p.stat().st_size, "tier": saved_tier}
        # 本机已有压缩缓存但暂时没有原件：本次先交付这份可读图，不降级成缩略图，
        # 也不触发前台点击；以后 _h.dat 落盘后再次点击会先尝试升级再命中这里。
        if existing:
            return {"ok": True, "kind": "image", "filePath": existing["filePath"], "size": existing.get("size"), "tier": existing.get("tier") or "mid-preview"}
        # 本机只有缩略图：仅在用户显式点击后，临时切到桌面二用界面点击取原图，随后立即还原桌面与鼠标。
        p = _fetch_original_on_desktop2(db, m, room, local_id, shard, display_name or room)
        _record(room, local_id, "image", p, {"tier": "original-ui-desktop2"})
        return {"ok": True, "kind": "image", "filePath": str(p), "size": p.stat().st_size, "tier": "original-ui-desktop2"}

    if kind == "video":
        p = m.download_video(room, local_id, save_dir=str(INBOX), shard=shard)
        if not p or not os.path.isfile(p):
            want = _mp4_md5_from_xml(content or "")
            found = None
            if want:
                for f in (ACCOUNT_DIR / "msg" / "video").rglob("*.mp4"):
                    try:
                        if f.is_file() and f.stat().st_size > 0 and _file_md5(f) == want:
                            found = f; break
                    except Exception:
                        continue
            if not found:
                raise AttachmentError("本机没有这条视频的完整 mp4；需要微信先完成下载")
            digest = registry.sha256_file(found) if registry is not None else None
            dup = _reuse_duplicate(digest) if digest else None
            if dup:
                _record(room, local_id, "video", dup, {"md5": want, "dedupe": True})
                return {"ok": True, "kind": "video", "filePath": dup, "size": Path(dup).stat().st_size, "md5": want, "dedupe": True}
            dst = _inside_inbox(INBOX / ("%s_%s.mp4" % (room, local_id)))
            if not dst.exists() or _file_md5(dst) != want:
                shutil.copy2(found, dst)
            actual = _file_md5(dst)
            if actual != want:
                raise AttachmentError("恢复的视频哈希与消息记录不一致")
            dst = _record(room, local_id, "video", dst, {"md5": actual}); return {"ok": True, "kind": "video", "filePath": str(dst), "size": dst.stat().st_size, "md5": actual}
        p = _inside_inbox(p)
        digest = registry.sha256_file(p) if registry is not None else None
        dup = _reuse_duplicate(digest, exclude=p) if digest else None
        if dup:
            try:
                p.unlink()
            except Exception:
                pass
            _record(room, local_id, "video", dup, {"dedupe": True})
            return {"ok": True, "kind": "video", "filePath": dup, "size": Path(dup).stat().st_size, "dedupe": True}
        p = _record(room, local_id, "video", p); return {"ok": True, "kind": "video", "filePath": str(p), "size": p.stat().st_size}

    if kind in ("file", "card"):
        title = display_name or ("%s_%s.bin" % (room, local_id))
        # 文件名带 room + local_id，避免不同群同名文件互相覆盖；前端仍以原文件名展示。
        dst = _inside_inbox(INBOX / _safe_name("%s_%s_%s" % (room, local_id, title)))
        p = None
        try:
            p = m.download_file(room, local_id, save_dir=str(INBOX), shard=shard)
        except Exception:
            p = None
        if not p or not os.path.isfile(p):
            # 微信已落盘的缓存原件只复制进 INBOX，不把微信原路径交给前端/发送器。
            p = None
            ftitle = display_name or ""
            stem, ext = os.path.splitext(ftitle)
            for f in (ACCOUNT_DIR / "msg" / "file").rglob("*"):
                if f.is_file() and (f.name == ftitle or (stem and f.stem.startswith(stem + "(") and f.suffix.lower() == ext.lower())):
                    p = str(f); break
        if not p or not os.path.isfile(p):
            raise AttachmentError("文件缓存未找到：%s" % title)
        src = Path(p).resolve()
        digest = registry.sha256_file(src) if registry is not None else None
        dup = _reuse_duplicate(digest, exclude=src) if digest else None
        if dup:
            if src.parent == INBOX and src != Path(dup).resolve():
                try:
                    src.unlink()
                except Exception:
                    pass
            _record(room, local_id, "file", dup, {"name": title or os.path.basename(dup), "dedupe": True})
            return {"ok": True, "kind": "file", "filePath": dup, "size": Path(dup).stat().st_size, "name": title or os.path.basename(dup), "dedupe": True}
        if src != dst:
            shutil.copy2(src, dst)
            if src.parent == INBOX:
                try:
                    src.unlink()
                except Exception:
                    pass
        dst = _record(room, local_id, "file", dst, {"name": title or dst.name}); return {"ok": True, "kind": "file", "filePath": str(dst), "size": dst.stat().st_size, "name": title or dst.name}

    if kind == "voice":
        p = m.download_voice(room, local_id, save_dir=str(INBOX), shard=shard)
        if not p or not os.path.isfile(p):
            raise AttachmentError("语音尚未落盘或无法解码")
        silk = _inside_inbox(p)
        wav = _inside_inbox(INBOX / (Path(silk).stem + ".wav"))
        try:
            from pilk import silk_to_wav
            silk_to_wav(str(silk), str(wav), rate=24000)
        except Exception as ex:
            raise AttachmentError("语音转码失败：%s" % str(ex)[:160])
        txt = ""
        try:
            cp = subprocess.run([NODE, VSTT, "transcribe", str(wav), "--json", "-o", str(INBOX)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
            line = [x for x in cp.stdout.decode("utf-8", "replace").splitlines() if x.strip()][-1]
            txt = str(json.loads(line).get("text") or "").strip()
        except Exception as ex:
            raise AttachmentError("语音转写失败：%s" % str(ex)[:160])
        if not txt:
            raise AttachmentError("语音转写为空")
        stt = _inside_inbox(INBOX / ("%s_%s.stt.txt" % (room, local_id)))
        stt.write_text(txt + "\n", encoding="utf-8")
        _record(room, local_id, "voice", wav, {"silk": str(silk), "transcript": txt, "stt": str(stt)})
        return {"ok": True, "kind": "voice", "filePath": str(wav), "size": wav.stat().st_size, "text": txt}
    raise AttachmentError("不支持的材料类型：%r" % kind)
