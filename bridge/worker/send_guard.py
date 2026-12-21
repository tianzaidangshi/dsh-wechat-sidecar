# -*- coding: utf-8 -*-
"""发送前置硬校验 + 安全发送（2026-12-17 越群事故后新增）。

事故：wechatauto.guia 在进程内缓存 `_current_chat='{{INBOUND_GROUP_NAME}}'` 与 `_last_input_box`。
用户手动把微信窗口切到旧群「{{SAMPLE_GROUP_A_NAME}}」后：
  - guia.send_msg 的快速路径只检查 `who == self._current_chat` + `_last_input_box` 非空，
    就直接往“当前输入框”粘贴并回车 → 消息落到了旧群。
  - guia.send_file / send_image 也只信 `who == _current_chat` + `get_input_box()` 存在。
本模块**不使用** guia 的 send_msg/send_file/send_image 与任何 `_current_chat` /
`_last_input_box` 缓存：
  1. 每次发送前清掉 guia 的快速路径缓存；
  2. 显式 `gui.open_chat(绑定群名)`；
  3. 用 UIA `current_chat()`（实时读当前聊天输入控件）回读，必须精确等于绑定群名；
  4. 文字：自己粘贴 → 回读输入框内容 → **紧贴回车前再次**回读当前会话 + 输入框内容 → 才回车；
     附件：自己粘贴 → 回车前再次回读当前会话 → 才回车；
  5. 任何一步读不到/不一致 → 抛 SendGuardError（调用方按失败处理，绝不回车）。
发送成功后仍由 worker 的 `_wait_echo` 在**绑定群 DB** 回读到回声才 confirmed。

注意：UIA 回读是当前唯一被验证可靠的当前会话来源（2026-12-17 20:44 只读实测：
UI 在「{{SAMPLE_GROUP_A_NAME}}」时 `uia.current_chat()=='{{SAMPLE_GROUP_A_NAME}}'`；显式 open_chat('{{INBOUND_GROUP_NAME}}') 后为 '{{INBOUND_GROUP_NAME}}'）。
OCR 标题会把「{{INBOUND_GROUP_NAME}}」误读成「大巴鱼」，不能作为硬门槛，只作辅助日志。
"""
from __future__ import annotations

import os
import time


class SendGuardError(RuntimeError):
    """发送前/回车前安全校验失败（没有发送或未回车）。"""


def clear_fastpath_caches(gui) -> None:
    """清掉 guia 的会话/输入框/待发文本缓存，禁用其快速路径。"""
    for attr in ("_current_chat", "_last_input_box", "_pending_text"):
        try:
            setattr(gui, attr, None)
        except Exception:
            pass


def read_current_chat(gui):
    """实时读 UIA 当前会话；读不到返回 None。"""
    try:
        uia = gui._get_uia()
    except Exception:
        return None
    if uia is None:
        return None
    try:
        cur = uia.current_chat()
    except Exception:
        return None
    if isinstance(cur, str):
        cur = cur.strip()
    return cur


def verify_current_is_target(gui, group: str, stage: str = "校验"):
    cur = read_current_chat(gui)
    if cur != group:
        raise SendGuardError("%s：当前 UI 会话=%r，不是绑定群 %r" % (stage, cur, group))
    return cur


def resolve_bound_room(db, group: str, expected_room: str):
    """用只读 DB 把绑定群名解析成 room；必须精确且唯一等于 expected_room，否则拒绝。

    这是“群名 → room id”的硬绑定校验：UIA 只能读显示名，room 以 DB 为准。
    """
    try:
        hits = db.search_contact(group) or []
    except Exception as e:
        raise SendGuardError("DB 群名解析失败：%s" % e)
    rooms = sorted({
        str(h.get("username") or "")
        for h in hits
        if str(h.get("username") or "").endswith("@chatroom")
    })
    if rooms != [expected_room]:
        raise SendGuardError(
            "群名 %r 在 DB 中解析到 chatroom=%r，与绑定 room %r 不一致/不唯一；拒绝发送"
            % (group, rooms, expected_room)
        )
    return rooms[0]


def open_and_verify_target(gui, group: str, log=None):
    """清缓存 → 显式 open_chat → UIA 回读必须等于 group → 再清缓存并复核。"""
    clear_fastpath_caches(gui)
    if log:
        log("guard: 清缓存并显式 open_chat(%r)" % group)
    try:
        ok = gui.open_chat(group)
    except Exception as e:
        raise SendGuardError("open_chat(%r) 异常：%s" % (group, e))
    if not ok:
        raise SendGuardError("open_chat(%r) 返回 False，无法确认已切到绑定群" % group)
    cur = None
    deadline = time.time() + 3.0
    while time.time() < deadline:
        cur = read_current_chat(gui)
        if cur == group:
            break
        time.sleep(0.15)
    if cur != group:
        raise SendGuardError("open_chat 后 UIA 回读当前会话=%r，不是 %r" % (cur, group))
    clear_fastpath_caches(gui)
    cur2 = read_current_chat(gui)
    if cur2 != group:
        raise SendGuardError("清缓存后 UIA 回读当前会话=%r，不是 %r" % (cur2, group))
    return cur2


def clear_chat_input(gui, group=None) -> bool:
    """尽力清空**目标群**聊天输入框（不按回车）。用于放弃发送后清理残留文字/草稿。

    给了 group 时，先实时确认 UIA 当前会话仍是该群才清空；若用户已切到别的群，
    绝不清输入框（不能误删用户在旧群/别的会话里正在写的草稿）。切群后遗留在目标群
    输入框里的草稿会保留，下次发送的 `_paste_into(..., clear=True)` 会先清再粘。
    """
    try:
        uia = gui._get_uia()
        if uia is None:
            return False
        if group is not None:
            try:
                cur = uia.current_chat()
            except Exception:
                return False
            cur = cur.strip() if isinstance(cur, str) else cur
            if cur != group:
                return False
        e = uia._chat_input()
        if e is None:
            return False
        try:
            vp = e.GetValuePattern()
            if vp is not None:
                vp.SetValue("")
                return True
        except Exception:
            pass
        try:
            e.SendKeys("{Ctrl}a{Delete}", waitTime=0.05)
            return True
        except Exception:
            pass
    except Exception:
        pass
    return False


def _uia_and_input(gui, group: str, stage: str):
    uia = gui._get_uia()
    if uia is None:
        raise SendGuardError("%s：UIA 不可用，无法识别当前会话；拒绝发送" % stage)
    try:
        cur = uia.current_chat()
        cur = cur.strip() if isinstance(cur, str) else cur
    except Exception as e:
        raise SendGuardError("%s：UIA.current_chat 读取异常：%s" % (stage, e))
    if cur != group:
        raise SendGuardError("%s：UIA 当前会话=%r，不是绑定群 %r" % (stage, cur, group))
    try:
        e = uia._chat_input()
    except Exception as e:
        raise SendGuardError("%s：读取聊天输入框异常：%s" % (stage, e))
    if e is None:
        raise SendGuardError("%s：找不到聊天输入框" % stage)
    return uia, e, cur


def safe_send_text(gui, text: str, group: str, log=None) -> bool:
    """安全发送文字：显式打开并校验目标群 → 粘贴回读 → 回车前再校验 → 回车。"""
    open_and_verify_target(gui, group, log)
    verify_current_is_target(gui, group, "输入前")
    uia, e, _ = _uia_and_input(gui, group, "输入前")
    try:
        uia._paste_into(e, text, clear=True)
    except Exception as ex:
        clear_chat_input(gui, group)
        raise SendGuardError("粘贴文字异常：%s" % ex)
    time.sleep(0.25)
    try:
        ok, got, score = uia._paste_landed(e, text)
    except Exception as ex:
        clear_chat_input(gui, group)
        raise SendGuardError("读取输入框内容异常：%s" % ex)
    if not ok:
        clear_chat_input(gui, group)
        raise SendGuardError("输入框回读与待发文字不符（相似度 %.2f）；未回车并清空输入框" % score)

    # —— 紧贴回车前：重新读 UIA 当前会话 + 重新取输入框 + 再次回读文字 ——
    try:
        cur2 = verify_current_is_target(gui, group, "回车前")
        uia2, e2, cur3 = _uia_and_input(gui, group, "回车前")
        ok2, got2, score2 = uia2._paste_landed(e2, text)
        if not ok2:
            raise SendGuardError("回车前文字回读不符（相似度 %.2f）；未回车" % score2)
    except SendGuardError:
        clear_chat_input(gui, group)
        raise
    except Exception as ex:
        clear_chat_input(gui, group)
        raise SendGuardError("回车前复核异常：%s；未回车" % ex)

    if log:
        log("guard: 回车前确认 target=%r（UIA 两次回读一致，文字回读通过）" % cur3)
    try:
        e2.SendKeys("{Enter}", waitTime=0.05)
    except Exception as ex:
        # 回车可能已投递：不再清空/不重发，交给 DB echo 对账；调用方按“结果不确定”处理
        raise SendGuardError("回车投递异常（结果不确定，不重发）：%s" % ex)
    time.sleep(0.25)
    return True


def safe_send_attachment(gui, path: str, group: str, is_image: bool, log=None) -> bool:
    """安全发送图片/文件：显式打开并校验目标群 → 自行粘贴草稿 → 回车前再校验 → 回车。

    不复用 guia._paste_attachment_and_send（其在粘贴与回车之间不校验会话）。
    """
    if not os.path.isfile(path):
        raise SendGuardError("文件不存在：%s" % path)
    try:
        from wechatauto.guia import VK_A, VK_DELETE, VK_V, VK_RETURN
    except Exception as ex:
        raise SendGuardError("无法加载按键常量：%s" % ex)

    open_and_verify_target(gui, group, log)
    verify_current_is_target(gui, group, "附件粘贴前")
    try:
        box = gui.get_input_box()
    except Exception as ex:
        raise SendGuardError("读取输入框位置异常：%s" % ex)
    if not box:
        raise SendGuardError("找不到输入框位置，拒绝粘贴")

    draft_ok = False
    pasted = False
    try:
        for attempt in range(3):
            verify_current_is_target(gui, group, "附件粘贴 attempt %d" % (attempt + 1))
            try:
                if not gui.focus_input(box):
                    raise SendGuardError("focus_input 失败")
                if not gui.copy_files_to_clipboard([path]):
                    raise SendGuardError("copy_files_to_clipboard 失败")
            except SendGuardError:
                raise
            except Exception as ex:
                raise SendGuardError("准备粘贴附件异常：%s" % ex)
            time.sleep(0.3)
            gui._input.key(VK_A, ctrl=True)
            gui._input.key(VK_DELETE)
            gui._input.key(VK_V, ctrl=True)
            pasted = True
            if is_image:
                try:
                    draft_ok = bool(gui._input_box_has_color_draft(box, wait=6.0))
                except Exception:
                    draft_ok = False
                if draft_ok:
                    break
            else:
                time.sleep(2.0)
                draft_ok = True
                break
    except SendGuardError:
        if pasted:
            clear_chat_input(gui, group)
        raise

    if is_image and not draft_ok:
        clear_chat_input(gui, group)
        raise SendGuardError("图片草稿未出现（可能粘贴失败）；未回车并清理输入框")
    if not is_image and not draft_ok:
        clear_chat_input(gui, group)
        raise SendGuardError("附件粘贴未确认；未回车并清理输入框")

    # —— 回车前再次硬校验：当前会话 + 输入框仍属于目标群 ——
    try:
        cur = verify_current_is_target(gui, group, "回车前")
        _uia, _e, _cur = _uia_and_input(gui, group, "回车前")
    except SendGuardError:
        clear_chat_input(gui, group)
        raise

    if log:
        log("guard: 附件回车前确认 target=%r（UIA 回读一致，is_image=%s）" % (cur, is_image))
    try:
        gui._input.key(VK_RETURN)
    except Exception as ex:
        raise SendGuardError("附件回车投递异常（结果不确定，不重发）：%s" % ex)
    time.sleep(1.5)
    return True
