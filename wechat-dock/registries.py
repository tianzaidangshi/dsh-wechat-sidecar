# -*- coding: utf-8 -*-
"""外部登记表：对话框代号路由 + 小窗会话名单。原子写、备份、校验；用法：
python registries.py dialog list
python registries.py dialog add 120 session-xxxx [--id 12号主对话]
python registries.py dialog remove 120
python registries.py conversation list
python registries.py conversation add --id mygroup --code 11 --name 群名 --username 123@chatroom --kind group|direct
python registries.py conversation remove mygroup
"""
from __future__ import annotations
import argparse, json, os, re, shutil, sys, time
from pathlib import Path
HERE = Path(__file__).resolve().parent
RUNTIME = HERE.parent / "content" / "wechat-dock"
DIALOGS = RUNTIME / "dialogue-routes.json"
CONVS = RUNTIME / "dock-conversations.json"
BUILTIN_ROUTES = {"100": {"sessionId": "{{LEGACY_DIALOG_SESSION_ID}}"}, "110": {"sessionId": "{{MAIN_DIALOG_SESSION_ID}}"}}
BUILTIN_CONVS = [
 {"id":"sample-group-a","code":"00","name":"{{SAMPLE_GROUP_A_NAME}}","username":"{{SAMPLE_GROUP_A_ROOM}}","kind":"group"},
 {"id":"sample-reply-group","code":"02","name":"{{REPLY_GROUP_NAME}}","username":"{{REPLY_ROOM_ID}}","kind":"group"},
 {"id":"sample-contact-2","code":"04","name":".","username":"{{SAMPLE_CONTACT_2_WXID}}","kind":"direct"},
 {"id":"sample-contact-1","code":"03","name":"{{SAMPLE_CONTACT_1_NAME}}","username":"{{SAMPLE_CONTACT_1_WXID}}","kind":"direct"},
 {"id":"sample-inbound-group","code":"01","name":"{{INBOUND_GROUP_NAME}}","username":"{{INBOUND_ROOM_ID}}","kind":"group"},
 {"id":"sample-contact-4","code":"07","name":"{{SAMPLE_CONTACT_4_NAME}}","username":"{{SAMPLE_CONTACT_4_WXID}}","kind":"direct"},
 {"id":"{{MAIN_DISPLAY_NAME}}","code":"08","name":"{{MAIN_DISPLAY_NAME}}","username":"{{MAIN_WXID}}","kind":"direct"},
 {"id":"sample-contact-3","code":"05","name":"{{SAMPLE_CONTACT_3_NAME}}","username":"{{SAMPLE_CONTACT_3_WXID}}","kind":"direct"},
 {"id":"sample-group-b","code":"06","name":"{{SAMPLE_GROUP_B_NAME}}","username":"{{SAMPLE_GROUP_B_ROOM}}","kind":"group"},
 {"id":"sample-group-c","code":"10","name":"{{SAMPLE_GROUP_C_NAME}}","username":"{{SAMPLE_GROUP_C_ROOM}}","kind":"group"},
 {"id":"sample-contact-5","code":"09","name":"{{SAMPLE_CONTACT_5_NAME}}","username":"{{SAMPLE_CONTACT_5_WXID}}","kind":"direct"},
]


def _atomic(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        try: shutil.copy2(path, path.with_suffix(path.suffix + ".bak"))
        except Exception: pass
    tmp = path.with_name(path.name + ".tmp-%d" % os.getpid())
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def _load(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8-sig")), None
    except Exception as e:
        return default, str(e) if path.exists() else None


def load_routes():
    obj, err = _load(DIALOGS, None)
    warnings = []
    if err: warnings.append("对话框路由配置损坏，使用内置默认：" + err[:120])
    valid = {}
    for code, item in BUILTIN_ROUTES.items(): valid[code] = dict(item)
    if isinstance(obj, dict) and isinstance(obj.get("routes"), dict):
        for code, item in obj["routes"].items():
            if not re.match(r"^\d{3}$", str(code)) or not isinstance(item, dict) or not isinstance(item.get("sessionId"), str) or not re.match(r"^session-[A-Za-z0-9-]{8,}$", item["sessionId"]):
                warnings.append("忽略无效对话框路由：%r" % (code,)); continue
            if item.get("enabled", True): valid[str(code)] = {"sessionId": item["sessionId"]}
    return valid, warnings


def load_conversations():
    obj, err = _load(CONVS, None)
    warnings = []
    if err: warnings.append("小窗会话配置损坏，使用内置默认：" + err[:120])
    src = obj.get("conversations") if isinstance(obj, dict) and isinstance(obj.get("conversations"), list) else BUILTIN_CONVS
    out = []; seen_id = set(); seen_code = set()
    for c in src:
        try:
            if not all(isinstance(c.get(k), str) and c.get(k).strip() for k in ("id","code","name","username","kind")): raise ValueError("缺字段")
            if not re.match(r"^\d{2}$", c["code"]) or c["code"] in seen_code or c["id"] in seen_id or c["kind"] not in ("group","direct"): raise ValueError("代号/类型/重复冲突")
            out.append({k:c[k] for k in ("id","code","name","username","kind")}); seen_id.add(c["id"]); seen_code.add(c["code"])
        except Exception as e:
            warnings.append("忽略无效会话项 %r：%s" % (getattr(c,"get",lambda k:None)("id") if isinstance(c,dict) else c, e))
    return (out if out else list(BUILTIN_CONVS)), warnings


def save_routes(routes):
    return _atomic(DIALOGS, {"version":1,"updatedAt":int(time.time()),"routes":routes})


def save_convs(convs):
    return _atomic(CONVS, {"version":1,"updatedAt":int(time.time()),"conversations":convs})


def init_files():
    # 只在文件不存在时创建，不覆盖用户以后修改。
    if not DIALOGS.exists(): save_routes(BUILTIN_ROUTES)
    if not CONVS.exists(): save_convs(BUILTIN_CONVS)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    init_files()
    ap=argparse.ArgumentParser(); sub=ap.add_subparsers(dest="kind",required=True)
    for kind in ("dialog","conversation"):
        k=sub.add_parser(kind); s=k.add_subparsers(dest="cmd",required=True); s.add_parser("list")
        if kind=="dialog":
            a=s.add_parser("add"); a.add_argument("code"); a.add_argument("sessionId"); a.add_argument("--disabled",action="store_true"); r=s.add_parser("remove"); r.add_argument("code")
        else:
            a=s.add_parser("add"); a.add_argument("--id",required=True); a.add_argument("--code",required=True); a.add_argument("--name",required=True); a.add_argument("--username",required=True); a.add_argument("--kind",choices=["group","direct"],required=True); r=s.add_parser("remove"); r.add_argument("id")
    a=ap.parse_args()
    if a.kind=="dialog":
        routes,_=load_routes()
        if a.cmd=="list": print(json.dumps(routes,ensure_ascii=False,indent=1))
        elif a.cmd=="add":
            if not re.match(r"^\d{3}$",a.code) or not re.match(r"^session-[A-Za-z0-9-]{8,}$",a.sessionId): raise SystemExit("无效代号或 sessionId")
            routes[a.code]={"sessionId":a.sessionId,"enabled":not a.disabled}; save_routes(routes); print(json.dumps({"ok":True,"routes":routes},ensure_ascii=False))
        else:
            routes.pop(a.code,None); save_routes(routes); print(json.dumps({"ok":True,"routes":routes},ensure_ascii=False))
    else:
        convs,_=load_conversations()
        if a.cmd=="list": print(json.dumps(convs,ensure_ascii=False,indent=1))
        elif a.cmd=="add":
            if any(c["id"]==a.id or c["code"]==a.code for c in convs): raise SystemExit("id 或 code 已存在")
            convs.append({"id":a.id,"code":a.code,"name":a.name,"username":a.username,"kind":a.kind}); save_convs(convs); print(json.dumps({"ok":True,"count":len(convs)},ensure_ascii=False))
        else:
            convs=[c for c in convs if c["id"]!=a.id]; save_convs(convs); print(json.dumps({"ok":True,"count":len(convs)},ensure_ascii=False))
