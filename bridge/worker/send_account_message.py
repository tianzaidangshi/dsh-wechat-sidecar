# -*- coding: utf-8 -*-
"""按账号发一条已授权的后台测试文字。stdout 仅输出一行 JSON；不代表主号自动回复通道。"""
from __future__ import annotations
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from account_output import send_account_text  # noqa: E402


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    account_id = sys.argv[1] if len(sys.argv) > 1 else "{{SECOND_ACCOUNT_ID}}"
    target = sys.argv[2] if len(sys.argv) > 2 else "{{REPLY_GROUP_NAME}}"
    room = sys.argv[3] if len(sys.argv) > 3 else "{{REPLY_ROOM_ID}}"
    text = sys.stdin.buffer.read().decode("utf-8").strip()
    if not text:
        print(json.dumps({"ok": False, "error": "empty text"}, ensure_ascii=False)); return 2
    res = send_account_text(account_id, text, target, room)
    print(json.dumps(res, ensure_ascii=False))
    return 0 if res.get("ok") else 3


if __name__ == "__main__":
    raise SystemExit(main())
