# -*- coding: utf-8 -*-
"""按账号隔离的后台文字输出入口（第二账号先使用桌面二自己的独立 NOACTIVATE 窗）。

账号只能来自已登记且 authorized+enabled+logged 的记录；运行进程必须用主窗显示名匹配到唯一 PID，
绝不取“同名标题的第一个窗口”。第二账号只允许配置白名单里的目标群，不代理主号的输出。
白名单来自 content/wechat-dock/account-output-targets.json；缺文件/空账号 = 不允许。
"""
from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKSPACE = HERE.parents[1]
REGISTRY_FILE = WORKSPACE / "state" / "registry" / "dialog-registry.json"
STATUS_DIR = WORKSPACE / "bridge" / "state" / "worker"

ALLOWED_TARGETS_FILE = WORKSPACE / "content" / "wechat-dock" / "account-output-targets.json"


def load_allowed_targets():
    """读取按账号分组的正式输出白名单；每次调用重新读盘，改完不用重启。

    唯一合法形状：{"accounts": {"账号ID": [{"name": "群名", "room": "NNN@chatroom"}, ...]}}
    缺文件/损坏/空列表都按「不允许输出」处理，绝不回退成通配。
    """
    try:
        doc = json.loads(ALLOWED_TARGETS_FILE.read_text(encoding="utf-8-sig"))
    except Exception:
        return {}
    accounts = doc.get("accounts") if isinstance(doc, dict) else None
    if not isinstance(accounts, dict):
        return {}
    out = {}
    for aid, items in accounts.items():
        pairs = set()
        if isinstance(items, list):
            for it in items:
                if isinstance(it, dict) and isinstance(it.get("name"), str) and isinstance(it.get("room"), str):
                    if it["name"].strip() and it["room"].strip():
                        pairs.add((it["name"].strip(), it["room"].strip()))
        out[str(aid)] = pairs
    return out


def account_record(account_id: str) -> dict:
    d = json.loads(REGISTRY_FILE.read_text(encoding="utf-8"))
    rec = (d.get("accounts") or {}).get(account_id)
    if not isinstance(rec, dict):
        raise RuntimeError("账号 %s 未登记" % account_id)
    if not rec.get("authorized") or not rec.get("enabled") or rec.get("logged") is False:
        raise RuntimeError("账号「%s」尚未授权、启用或登录" % rec.get("label", account_id))
    if not rec.get("wxid") or not rec.get("dbAccount") or not rec.get("label"):
        raise RuntimeError("账号 %s 绑定不完整" % account_id)
    return rec


def send_account_text(account_id: str, text: str, target: str, room: str, echo_timeout: float = 8.0) -> dict:
    account_id = str(account_id or "")
    if account_id == "main":
        from bg_output import send_text_background
        return send_text_background(text, target=target, room=room, echo_timeout=echo_timeout)
    allowed = load_allowed_targets().get(account_id)
    if not allowed:
        return {"ok": False, "retryable": False, "code": "account_send_not_allowed", "error": "账号 %s 尚未开放输出" % account_id}
    if (target, room) not in allowed:
        return {"ok": False, "retryable": False, "code": "target_not_allowed", "error": "账号 %s 未授权向该会话输出" % account_id}
    try:
        rec = account_record(account_id)
        import output_window as ow
        from dedicated_output import send_dedicated_text
        ident = ow.find_account_main_window(str(rec["label"]))
        status_path = STATUS_DIR / ("output-window-status-%s.json" % account_id)
        return send_dedicated_text(text, target=target, room=room, account=str(rec["dbAccount"]), echo_timeout=echo_timeout,
                                   account_id=account_id, pid=ident["pid"], status_path=status_path)
    except Exception as e:
        return {"ok": False, "retryable": True, "code": "account_output_unavailable", "error": str(e)[:300]}
