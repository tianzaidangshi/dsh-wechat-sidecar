# -*- coding: utf-8 -*-
"""回声匹配纯逻辑（不依赖 wechatauto / GUI / worker 全局状态）。

worker、迁移脚本与单测共用本模块；只做判断，不发任何消息、不读写 state。

关键背景（2026-12-17 实测）：
- 桥发出的文本/图片/普通文件在 DB 里分别是 文本 / 图片 / 文件/链接/卡片；
  但发 .mp4 会被微信当 **视频** 消息落库，且视频 XML 会被异步改写：
    刚出现：  <videomsg length="<本地文件字节数>" playlength="30" offset="0" compress="3" ...>
    下载/转码后：<videomsg length="4887947" playlength="30" offset="4887947" compress="2"
                       rawlength="23925581" rawmd5="..." ...>
  rawlength 与本地文件大小可差几百字节，rawmd5/md5 也不等于整个本地文件的 md5。
  因此视频回声必须用「发送前水位 + 类型=视频 + sender_id=2 + 尺寸接近(length 或 rawlength)
  + playlength≈本地时长」联合判断；不能只看 type=文件/链接/卡片，也不能只信哈希。
- 本模块的 `match_echo` 只回答“这条 DB 行像不像这个 outbound 项的回声”；
  “这条行是否在发送水位之后、是否已被占用、是否在认领 TTL 内”由调用方检查。
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import struct
import subprocess
import time
from datetime import datetime

# 会被微信当“视频”消息发送的扩展名（按经验集合；未列出的仍走原有 文件/链接/卡片 匹配）
VIDEO_EXTS = {
    ".mp4", ".m4v", ".mov", ".3gp", ".3g2", ".avi", ".mkv",
    ".webm", ".wmv", ".flv", ".mpg", ".mpeg",
}

# 发送后等待回读到回声的最长时间（秒）；视频可能转码/延迟落库，比普通文件给得更宽
VIDEO_WAIT_ECHO_SECONDS = 30.0
# 超时后仍允许“迟到认领”的窗口（秒，从发送开始算）。过期后不再把新视频当回声。
# 取 1 小时：视频（尤其大文件）上传/转码可能很慢；同时要让下一次 worker 启动时
# 能自动对账 2026-12-17 的 103（16:01:50 发出，部署重启时已过约 17 分钟）。
ECHO_CLAIM_TTL_SECONDS = 3600.0

# 视频尺寸容差：本样本初始 length 与文件完全相同；更新后 rawlength 差 526B。
# 用 max(4KB, 0.2%)：23.9MB → 约 47.8KB 容差，足够覆盖封装差异，又不会宽到乱认。
_VIDEO_SIZE_TOLERANCE_ABS = 4096
_VIDEO_SIZE_TOLERANCE_REL = 0.002
# playlength 是整数秒（微信可能取整/截断）；本地 ffprobe 30.1 vs playlength 30。
_PLAY_TOLERANCE_SECONDS = 1.5

_ATTR_RE = re.compile(r'([A-Za-z0-9_]+)="([^"]*)"')
_VIDEOMSG_RE = re.compile(r"<videomsg\b([^>]*)>", re.S)


def norm_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray)):
        value = bytes(value).decode("utf-8", "replace")
    return str(value).replace("\r\n", "\n").replace("\r", "\n").strip()


def is_video_path(path) -> bool:
    return os.path.splitext(str(path or ""))[1].lower() in VIDEO_EXTS


def is_video_entry(entry: dict) -> bool:
    """该 outbound 项是否是一个“视频类文件”发送（kind=file + 视频扩展名）。"""
    return entry.get("kind") == "file" and is_video_path(entry.get("path") or "")


def parse_video_attrs(content) -> dict:
    """从 <videomsg ...> 标签解析属性；解析不到返回 {}。"""
    if isinstance(content, (bytes, bytearray)):
        content = bytes(content).decode("utf-8", "replace")
    s = str(content or "")
    m = _VIDEOMSG_RE.search(s)
    if not m:
        return {}
    return dict(_ATTR_RE.findall(m.group(1)))


def _to_int(value):
    if value is None:
        return None
    try:
        return int(str(value).strip())
    except Exception:
        return None


def _size_close(db_size: int, local_size: int) -> bool:
    tol = max(_VIDEO_SIZE_TOLERANCE_ABS, int(local_size * _VIDEO_SIZE_TOLERANCE_REL))
    return abs(db_size - local_size) <= tol


def _md5_file(path: str) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _mp4_duration_seconds(path: str):
    """纯 Python 读 mp4/mov 的 moov/mvhd（不依赖 ffprobe 的兜底）。"""
    with open(path, "rb") as f:
        data = f.read()

    def boxes(start: int, end: int):
        pos = start
        while pos + 8 <= end:
            size = struct.unpack(">I", data[pos:pos + 4])[0]
            typ = data[pos + 4:pos + 8]
            hdr = 8
            if size == 1:
                if pos + 16 > end:
                    break
                size = struct.unpack(">Q", data[pos + 8:pos + 16])[0]
                hdr = 16
            elif size == 0:
                size = end - pos
            if size < hdr or pos + size > end:
                break
            yield typ, pos + hdr, pos + size
            pos += size

    for typ, s, e in boxes(0, len(data)):
        if typ != b"moov":
            continue
        for ctyp, cs, ce in boxes(s, e):
            if ctyp != b"mvhd":
                continue
            if ce - cs < 20:
                return None
            ver = data[cs]
            if ver == 1:
                if ce - cs < 32:
                    return None
                timescale = struct.unpack(">I", data[cs + 20:cs + 24])[0]
                duration = struct.unpack(">Q", data[cs + 24:cs + 32])[0]
            else:
                timescale = struct.unpack(">I", data[cs + 12:cs + 16])[0]
                duration = struct.unpack(">I", data[cs + 16:cs + 20])[0]
            if not timescale:
                return None
            return duration / float(timescale)
    return None


def _find_ffprobe():
    env = os.environ.get("WECHAT_BRIDGE_FFPROBE")
    if env and os.path.isfile(env):
        return env
    found = shutil.which("ffprobe")
    if found:
        return found
    home = os.path.expanduser("~")
    for cand in (
        os.path.join(home, "AppData", "Local", "Programs", "ffmpeg", "bin", "ffprobe.exe"),
        r"C:\ffmpeg\bin\ffprobe.exe",
    ):
        if os.path.isfile(cand):
            return cand
    return None


def probe_video_duration(path: str):
    """本地视频时长（秒，float）；先 ffprobe，失败则 mp4 mvhd 兜底；未知返回 None。"""
    if not path or not os.path.isfile(path):
        return None
    probe = _find_ffprobe()
    if probe:
        try:
            r = subprocess.run(
                [probe, "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=noprint_wrappers=1:nokey=1", path],
                capture_output=True, text=True, timeout=15,
            )
            if r.returncode == 0:
                txt = (r.stdout or "").strip().splitlines()
                if txt:
                    try:
                        v = float(txt[0].strip())
                        if v > 0:
                            return v
                    except Exception:
                        pass
        except Exception:
            pass
    try:
        v = _mp4_duration_seconds(path)
        if v and v > 0:
            return v
    except Exception:
        pass
    return None


def prepare_entry_facts(entry: dict) -> dict:
    """为视频类 outbound 项补齐 size / video_duration / local_md5（幂等，缓存到 entry）。

    非视频项原样返回；文件不存在或探测失败不抛异常（后续匹配会因缺 facts 更保守）。
    """
    if not is_video_entry(entry):
        return entry
    if entry.get("facts_ready"):
        return entry
    path = entry.get("path") or ""
    if path and os.path.isfile(path):
        try:
            entry["size"] = int(entry.get("size") or os.path.getsize(path))
        except Exception:
            pass
        if entry.get("video_duration") is None:
            try:
                entry["video_duration"] = probe_video_duration(path)
            except Exception:
                entry["video_duration"] = None
        if not entry.get("local_md5"):
            try:
                entry["local_md5"] = _md5_file(path)
            except Exception:
                pass
    entry["facts_ready"] = True
    return entry


def entry_age_seconds(entry: dict, now=None):
    """outbound 项自发送开始起经过的秒数；未知返回一个很大的数（视为过期）。"""
    now = time.time() if now is None else float(now)
    ts = entry.get("created_ts")
    if isinstance(ts, (int, float)):
        return max(0.0, now - float(ts))
    s = entry.get("created_at")
    if s:
        try:
            dt = datetime.fromisoformat(str(s).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.astimezone()
            return max(0.0, now - dt.timestamp())
        except Exception:
            pass
    return 1e12


def match_video_echo(entry: dict, content) -> bool:
    """视频类 outbound 与一条 type=视频 的 DB 消息是否指纹吻合（不检查水位/占用/TTL）。"""
    attrs = parse_video_attrs(content)
    if not attrs:
        return False

    # 极强匹配：DB 里的 md5/rawmd5 与本地整文件 md5 相等（本样本不满足，但其他文件可能）
    local_md5 = str(entry.get("local_md5") or "").lower()
    if local_md5:
        for field in ("rawmd5", "md5"):
            if str(attrs.get(field) or "").lower() == local_md5:
                return True

    size = _to_int(entry.get("size"))
    if not size or size <= 0:
        p = entry.get("path") or ""
        if os.path.isfile(p):
            try:
                size = os.path.getsize(p)
            except Exception:
                size = None
    if not size or size <= 0:
        return False

    length = _to_int(attrs.get("length"))
    rawlength = _to_int(attrs.get("rawlength"))
    if not any(v is not None and v > 0 and _size_close(v, size) for v in (length, rawlength)):
        return False

    play = _to_int(attrs.get("playlength"))
    dur = entry.get("video_duration")
    if play is not None and play > 0 and dur is not None and float(dur) > 0:
        if abs(float(play) - float(dur)) > _PLAY_TOLERANCE_SECONDS:
            return False
    return True


def match_echo(entry: dict, m: dict) -> bool:
    """一条 DB 行 m 是否匹配 outbound 项 entry 的回声（纯判断）。

    文本：精确/去零宽字符后相等；图片：type=图片；
    文件：type=文件/链接/卡片 + 文件名/主干出现在 content；视频类文件：type=视频 + 指纹。
    调用方负责：sender_id==2 已在此检查；before_keys/echo_keys/水位/TTL 由调用方检查。
    """
    if not isinstance(m, dict):
        return False
    try:
        if int(m.get("sender_id")) != 2:
            return False
    except Exception:
        return False
    typ = m.get("type") or ""
    content = m.get("content") or ""
    if isinstance(content, (bytes, bytearray)):
        content = bytes(content).decode("utf-8", "replace")
    kind = entry.get("kind")

    if kind == "text":
        if typ != "文本":
            return False
        exp = norm_text(entry.get("text"))
        act = norm_text(content)
        if act == exp:
            return True
        def _clean(s):
            return s.replace("\u200b", "").replace("\ufeff", "").strip()
        return _clean(act) == _clean(exp)

    if kind == "image":
        return typ == "图片"

    if kind == "file":
        if typ == "文件/链接/卡片":
            fname = os.path.basename(entry.get("path") or "")
            stem = os.path.splitext(fname)[0]
            c = norm_text(content).lower()
            return bool((fname and fname.lower() in c) or (stem and stem.lower() in c))
        if typ == "视频" and is_video_entry(entry):
            return match_video_echo(entry, content)
        return False

    return False
