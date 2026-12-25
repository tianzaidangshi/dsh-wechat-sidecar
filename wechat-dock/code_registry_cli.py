# -*- coding: utf-8 -*-
"""统一编号登记表命令行。默认路径在工作区主表 + DSH 用户目录副本。

用法（由插件/安装 AI 调用，不是给普通用户记的）:
  python code_registry_cli.py status
  python code_registry_cli.py register-dialog --session <id> --title <title> [--kind fork|normal]
  python code_registry_cli.py mark-title --session <id> --code 110 --rendered <title> | --pending
  python code_registry_cli.py import-dialog --session <id> --code 110 --title <title>
  python code_registry_cli.py rename-dialog --from 110 --to 210
  python code_registry_cli.py archive-dialog --code 110 | unarchive-dialog --code 110 | delete-dialog --code 110
  python code_registry_cli.py purge-tombstones
  python code_registry_cli.py upsert-account --id main --wxid .. --db-account .. --label {{MAIN_DISPLAY_NAME}}
  python code_registry_cli.py register-conversation --account main --username .. --name .. --kind group
  python code_registry_cli.py recover
  python code_registry_cli.py init
"""
from __future__ import annotations
import argparse, json, os, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path: sys.path.insert(0, str(HERE))
from code_registry import CodeRegistry, display_title, base_title, InvalidState

def default_registry():
    ws = Path(os.environ["WECHAT_REGISTRY_WORKSPACE"]) if os.environ.get("WECHAT_REGISTRY_WORKSPACE") else HERE.parent
    dsh_home = Path(os.environ["WECHAT_REGISTRY_DSH_HOME"]) if os.environ.get("WECHAT_REGISTRY_DSH_HOME") else Path(os.environ.get("DSH_HOME") or (Path.home() / ".dsh"))
    return CodeRegistry(ws / "state" / "registry" / "dialog-registry.json", dsh_home / "wechat-secretary" / "dialog-registry.json")


def bridge_block_reason(code):
    """删除冷却释放前，查桥的持久状态：有待处理入站、活动回合或未确认出站就不释放。"""
    plugin_state = HERE.parent / "bridge" / "state" / "plugin"
    if not plugin_state.is_dir():
        return None
    for p in [plugin_state / "state.json", *plugin_state.glob("dialog-*.json")]:
        try:
            st = json.loads(p.read_text(encoding="utf-8"))
            for e in st.get("outbox", []):
                rc = e.get("routeCode")
                if rc is None and p.name == "state.json":
                    rc = "100"
                if e.get("state") in ("pending", "sending") and str(rc) == str(code):
                    return "outbox-%s" % e.get("state")
            for q in st.get("queue", []):
                if str(q.get("code")) == str(code) or str(q.get("routeCode")) == str(code):
                    return "inbound-queued"
            for t in (st.get("activeTurns") or {}).values():
                if str(t.get("replyCode")) == str(code):
                    return "active-turn"
        except FileNotFoundError:
            continue
        except Exception:
            return "bridge-state-unreadable"
    return None

def main(argv=None):
    ap = argparse.ArgumentParser(); sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status"); sub.add_parser("recover"); sub.add_parser("init")
    pp=sub.add_parser("purge-tombstones"); pp.add_argument("--force",action="store_true")
    p=sub.add_parser("register-dialog"); p.add_argument("--session",required=True); p.add_argument("--title"); p.add_argument("--kind",default="normal",choices=["normal","fork"])
    p=sub.add_parser("mark-title"); p.add_argument("--session",required=True); p.add_argument("--code"); p.add_argument("--rendered"); p.add_argument("--pending",action="store_true")
    p=sub.add_parser("import-dialog"); p.add_argument("--session",required=True); p.add_argument("--code",required=True); p.add_argument("--title"); p.add_argument("--archived",action="store_true")
    p=sub.add_parser("rename-dialog"); p.add_argument("--from",dest="old",required=True); p.add_argument("--to",dest="new",required=True)
    for name in ("archive-dialog","unarchive-dialog","delete-dialog"):
        p=sub.add_parser(name); p.add_argument("--code",required=True)
    for name in ("hide-conversation","unhide-conversation"):
        p=sub.add_parser(name); p.add_argument("--id",dest="ids",action="append",required=True,help="内部会话键，可重复传多个")
    p=sub.add_parser("upsert-account"); p.add_argument("--id",required=True); p.add_argument("--wxid",required=True); p.add_argument("--db-account",required=True); p.add_argument("--label"); p.add_argument("--unauthorized",action="store_true"); p.add_argument("--disabled",action="store_true"); p.add_argument("--logged",dest="logged",action="store_true",default=None); p.add_argument("--unlogged",dest="logged",action="store_false")
    p=sub.add_parser("register-conversation"); p.add_argument("--account",required=True); p.add_argument("--username",required=True); p.add_argument("--name",required=True); p.add_argument("--kind",default="group",choices=["group","direct"])
    a=ap.parse_args(argv); reg=default_registry(); oldpath=reg.primary
    try:
        if a.cmd=="status": out=reg.status()
        elif a.cmd=="recover": out=reg.recover()
        elif a.cmd=="init":
            after=reg.initialize(); out={"ok":True,"revision":after["revision"]}
        elif a.cmd=="register-dialog":
            after=reg.register_dialog(a.session,a.title,kind=a.kind); rec=next(r for r in after["dialogs"].values() if r["sessionId"]==a.session)
            out={"ok":True,"code":rec["code"],"sessionId":a.session,"status":rec.get("status"),"title":display_title(rec["titleBase"],rec["code"]),"titleStatus":rec.get("titleStatus"),"revision":after["revision"]}
        elif a.cmd=="mark-title":
            if bool(a.rendered)==bool(a.pending): raise InvalidState("必须且只能给 --rendered 或 --pending")
            after=reg.mark_title(a.session,a.code,rendered=a.rendered,synced=not a.pending); out={"ok":True,"revision":after["revision"]}
        elif a.cmd=="import-dialog": after=reg.import_existing(a.session,a.code,a.title,archived=a.archived); out={"ok":True,"revision":after["revision"]}
        elif a.cmd=="rename-dialog": after=reg.rename_dialog(a.old,a.new); out={"ok":True,"revision":after["revision"]}
        elif a.cmd=="archive-dialog": after=reg.archive_dialog(a.code); out={"ok":True,"revision":after["revision"]}
        elif a.cmd=="unarchive-dialog": after=reg.unarchive_dialog(a.code); out={"ok":True,"revision":after["revision"]}
        elif a.cmd=="delete-dialog": after=reg.delete_dialog(a.code); out={"ok":True,"revision":after["revision"]}
        elif a.cmd in ("hide-conversation","unhide-conversation"):
            after=reg.set_conversations_hidden(a.ids,hidden=a.cmd=="hide-conversation"); out={"ok":True,"revision":after["revision"],"hidden":[int(k) for k,v in after["conversations"].items() if v.get("status")=="hidden"]}
        elif a.cmd=="purge-tombstones":
            after=reg.purge_tombstones(blocked=None if a.force else bridge_block_reason); out={"ok":True,"revision":after["revision"],"tombstones":after["tombstones"]}
        elif a.cmd=="upsert-account": after=reg.upsert_account(a.id,a.wxid,a.db_account,a.label or a.id,authorized=not a.unauthorized,enabled=not a.disabled,logged=a.logged); out={"ok":True,"revision":after["revision"]}
        elif a.cmd=="register-conversation": after=reg.register_conversation(a.account,a.username,a.name,a.kind); out={"ok":True,"revision":after["revision"]}
        else: raise RuntimeError("unknown command")
    except Exception as ex:
        out={"ok":False,"error":str(ex)}
    print(json.dumps(out,ensure_ascii=False)); return 0 if out.get("ok") else 2

if __name__=="__main__":
    raise SystemExit(main())
