# -*- coding: utf-8 -*-
"""小窗账号目录的纯逻辑（不导入 wechatauto、不接触界面）。

只读取已授权账号的联系人/会话元数据，列出群聊与该账号的好友；公众号、服务号、系统号、
自己、仅在某群里出现但并非好友的联系人不进入目录。是否注入 DSH/自动回复由桥另行逐群授权，
本模块只服务小窗的只读目录与用户显式操作。
"""
from __future__ import annotations


def _text(v):
    if v is None:
        return ""
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    return str(v)


def build_directory(contact_rows, session_rows, self_wxid, filters=None):
    """contact_rows 来自当前授权账号 contact 表；session_rows 来自 get_sessions(摘要元数据)。"""
    f = {"groups": True, "direct": True}
    f.update(filters or {})
    sessions = {}
    for s in session_rows or []:
        u = _text(s.get("username"))
        if u:
            sessions[u] = s
    out = []
    seen = set()
    for c in contact_rows or []:
        try:
            def field(key, index):
                return c.get(key) if hasattr(c, "get") else c[index]
            u = _text(field("username", 0))
            nick = _text(field("nick_name", 1))
            remark = _text(field("remark", 2))
            ltype = int(field("local_type", 3))
            deleted = int(field("delete_flag", 4) or 0)
        except Exception:
            continue
        if not u or u in seen or u == self_wxid or deleted:
            continue
        is_group = u.endswith("@chatroom")
        if is_group:
            # WeChat 4 的群联系人 local_type=2；群名用昵称，改名后下一轮目录跟着更新。
            if not f["groups"] or ltype != 2:
                continue
            name = (nick or remark).strip()
            kind = "group"
            if not name or name == u:
                continue
        else:
            # 已是该账号好友的单聊 local_type=1；local_type=3 是仅在群里出现过的联系人。
            if not f["direct"] or ltype != 1 or not u.startswith("wxid_") or not (remark or nick).strip():
                continue
            name = (remark or nick).strip()
            kind = "direct"
        seen.add(u)
        s = sessions.get(u) or {}
        try:
            last = int(s.get("last_time") or 0)
        except Exception:
            last = 0
        try:
            unread = max(0, int(s.get("unread") or 0))
        except Exception:
            unread = 0
        out.append({"username": u, "name": name, "kind": kind, "last_time": last,
                    "last_text": _text(s.get("summary"))[:240], "unread": unread})
    out.sort(key=lambda x: (-int(x["last_time"]), x["name"].casefold()))
    return out


def read_contact_rows(db):
    """从 wechatauto 已有只读连接取元数据；不读取消息正文，不写微信库。"""
    conn = db._contact_conn()
    if conn is None:
        raise RuntimeError("contact.db 不可读")
    try:
        rows = conn.execute("SELECT username, nick_name, remark, local_type, delete_flag FROM contact").fetchall()
        return [dict(r) for r in rows]
    finally:
        try:
            conn.close()
        except Exception:
            pass
