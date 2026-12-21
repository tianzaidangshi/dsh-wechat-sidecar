/**
 * 微信小窗（Wechat Dock）浏览器半边。
 * 挂在 DSH 的 shell.overlay 插槽：右下角一块可收起的半透明浮窗，不碰全局样式，
 * 所以 wallpaper-engine 的壁纸/玻璃效果仍留在后面。通信只走同源 /wechat-dock/*。
 */
window.__ModuleLoader__.load({
  id: "dsh-wechat-dock",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const h = React.createElement;
    const { useEffect, useRef, useState, useCallback } = React;
    let ReactDOM = null;
    try { ReactDOM = require("react-dom"); } catch { /* 省略 portal 仍能挂到 shell.overlay */ }

    const OPEN_KEY = "dsh.wechatDock.open.v1";
    const SEEN_KEY = "dsh.wechatDock.seenSeq.v1";
    const API = "/wechat-dock";

    const CSS = `
      .wxdock-layer {
        position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
        pointer-events: none; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        color: #eef5f0; -webkit-font-smoothing: antialiased;
      }
      .wxdock-layer *, .wxdock-layer *::before, .wxdock-layer *::after { box-sizing: border-box; }
      .wxdock-panel {
        width: min(356px, calc(100vw - 24px)); height: min(548px, calc(100vh - 30px));
        display: flex; flex-direction: column; overflow: hidden; pointer-events: auto;
        border-radius: 22px; border: 1px solid rgba(255,255,255,.17);
        background: linear-gradient(155deg, rgba(22,35,30,.94) 0%, rgba(12,21,18,.93) 55%, rgba(10,18,16,.95) 100%);
        box-shadow: 0 26px 70px rgba(0,0,0,.48), 0 1px 0 rgba(255,255,255,.13) inset, 0 0 0 1px rgba(0,0,0,.2);
        backdrop-filter: blur(22px) saturate(1.25); -webkit-backdrop-filter: blur(22px) saturate(1.25);
      }
      .wxdock-head {
        display: flex; align-items: center; gap: 9px; padding: 13px 12px 9px 15px;
        background: linear-gradient(180deg, rgba(255,255,255,.07), rgba(255,255,255,0));
        border-bottom: 1px solid rgba(255,255,255,.09); flex: 0 0 auto;
      }
      .wxdock-logo {
        width: 28px; height: 28px; border-radius: 9px; flex: 0 0 auto; display: grid; place-items: center;
        background: linear-gradient(145deg, #34d47a, #08a650); color: #062515;
        box-shadow: 0 4px 14px rgba(6,190,95,.28), 0 1px 0 rgba(255,255,255,.3) inset;
      }
      .wxdock-title { font-size: 13px; font-weight: 660; letter-spacing: .02em; white-space: nowrap; }
      .wxdock-pill {
        font-size: 10px; line-height: 1; padding: 4px 7px; border-radius: 99px; color: #c8f7da;
        background: rgba(20,185,97,.18); border: 1px solid rgba(58,220,133,.28); white-space: nowrap;
      }
      .wxdock-grow { flex: 1 1 auto; min-width: 0; }
      .wxdock-iconbtn {
        width: 26px; height: 26px; border: 0; border-radius: 8px; color: #b7c8bd; background: transparent;
        display: grid; place-items: center; cursor: pointer; font-size: 17px; line-height: 1; padding: 0;
        transition: background .15s, color .15s, transform .15s; flex: 0 0 auto;
      }
      .wxdock-iconbtn:hover { background: rgba(255,255,255,.11); color: #fff; }
      .wxdock-iconbtn:active { transform: scale(.92); }
      .wxdock-status {
        display: flex; align-items: center; gap: 6px; padding: 5px 15px 6px; font-size: 10px;
        color: rgba(222,240,230,.54); flex: 0 0 auto; min-height: 24px; letter-spacing: .01em;
      }
      .wxdock-dot { width: 6px; height: 6px; border-radius: 50%; background: #e0a63a; flex: 0 0 auto; }
      .wxdock-dot.ok { background: #21d574; box-shadow: 0 0 8px rgba(33,213,116,.65); }
      .wxdock-dot.err { background: #ff7d6b; }
      .wxdock-msgs {
        flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 5px 12px 12px;
        display: flex; flex-direction: column; gap: 9px; scroll-behavior: smooth; overscroll-behavior: contain;
      }
      .wxdock-msgs::-webkit-scrollbar { width: 5px; }
      .wxdock-msgs::-webkit-scrollbar-thumb { background: rgba(255,255,255,.17); border-radius: 99px; }
      .wxdock-msgs::-webkit-scrollbar-track { background: transparent; }
      .wxdock-empty { margin: auto; text-align: center; padding: 24px 10px; color: rgba(227,243,234,.48); font-size: 12px; line-height: 1.8; }
      .wxdock-row { display: flex; flex-direction: column; max-width: 88%; flex: 0 0 auto; }
      .wxdock-row.mine { align-self: flex-end; align-items: flex-end; }
      .wxdock-row.them { align-self: flex-start; align-items: flex-start; }
      .wxdock-sender { font-size: 10px; color: rgba(205,230,215,.6); margin: 0 4px 3px; }
      .wxdock-bubble {
        font-size: 13px; line-height: 1.55; padding: 8px 11px; white-space: pre-wrap; overflow-wrap: anywhere;
        user-select: text; -webkit-user-select: text; cursor: text;
      }
      .wxdock-row.mine .wxdock-bubble {
        color: #f6fff9; background: linear-gradient(135deg, #0db15d, #07944b);
        border-bottom-right-radius: 4px; box-shadow: 0 3px 12px rgba(2,110,55,.2);
      }
      .wxdock-row.them .wxdock-bubble {
        color: #eef5f0; background: rgba(255,255,255,.115); border: 1px solid rgba(255,255,255,.1);
        border-bottom-left-radius: 4px;
      }
      .wxdock-time { font-size: 9.5px; margin: 3px 4px 0; color: rgba(227,243,234,.38); letter-spacing: .02em; }
      .wxdock-sys { align-self: center; font-size: 10px; color: rgba(226,240,232,.5); text-align: center; padding: 1px 7px; line-height: 1.6; }
      .wxdock-errbar {
        margin: 0 10px 7px; padding: 7px 9px; font-size: 11px; line-height: 1.55; border-radius: 9px;
        color: #ffd4cd; background: rgba(164,44,31,.27); border: 1px solid rgba(255,133,112,.25); flex: 0 0 auto;
      }
      .wxdock-compose {
        flex: 0 0 auto; padding: 9px 10px 9px; border-top: 1px solid rgba(255,255,255,.1);
        background: rgba(4,11,9,.24);
      }
      .wxdock-textarea {
        display: block; width: 100%; height: 54px; min-height: 54px; max-height: 120px; resize: none;
        border-radius: 12px; border: 1px solid rgba(255,255,255,.14); padding: 8px 10px;
        background: rgba(255,255,255,.085); color: #f2faf5; font: inherit; font-size: 13px; line-height: 1.5;
        outline: none; transition: border-color .15s, background .15s; caret-color: #57e298;
      }
      .wxdock-textarea::placeholder { color: rgba(227,243,234,.35); }
      .wxdock-textarea:focus { border-color: rgba(51,218,130,.65); background: rgba(255,255,255,.11); }
      .wxdock-bottombar { display: flex; align-items: center; gap: 8px; margin-top: 7px; }
      .wxdock-hint { font-size: 9.5px; color: rgba(227,243,234,.35); flex: 1 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .wxdock-send {
        flex: 0 0 auto; border: 0; border-radius: 10px; padding: 6px 13px 6px; font-size: 12px; font-weight: 620;
        color: #062515; background: linear-gradient(145deg, #42dd87, #0eb35e); cursor: pointer;
        box-shadow: 0 4px 14px rgba(4,175,91,.2); transition: filter .15s, transform .15s, opacity .15s;
      }
      .wxdock-send:hover:not(:disabled) { filter: brightness(1.08); }
      .wxdock-send:active:not(:disabled) { transform: translateY(1px); }
      .wxdock-send:disabled { opacity: .38; cursor: default; box-shadow: none; }
      .wxdock-toast { color: #a7ecc2; font-size: 10px; margin-right: 2px; white-space: nowrap; }
      .wxdock-launcher {
        position: relative; width: 58px; height: 58px; border-radius: 50%; border: 1px solid rgba(255,255,255,.25);
        background: linear-gradient(145deg, #23c66e 0%, #078848 100%); color: white; cursor: pointer;
        pointer-events: auto; display: grid; place-items: center; padding: 0;
        box-shadow: 0 14px 36px rgba(0,0,0,.36), 0 0 0 1px rgba(0,0,0,.15), 0 2px 0 rgba(255,255,255,.22) inset;
        transition: transform .17s, filter .15s;
      }
      .wxdock-launcher:hover { filter: brightness(1.08); transform: translateY(-2px); }
      .wxdock-badge {
        position: absolute; right: -4px; top: -4px; min-width: 20px; height: 20px; border-radius: 99px;
        background: #ff5d4a; border: 2px solid #0f1b17; color: white; font-size: 10px; font-weight: 700;
        display: grid; place-items: center; padding: 0 4px; box-shadow: 0 3px 10px rgba(0,0,0,.25);
      }
      @media (max-width: 540px) {
        .wxdock-layer { right: 10px; bottom: 10px; }
        .wxdock-panel { width: calc(100vw - 20px); height: min(70vh, 520px); }
      }

      /* 2026-12-18 21:10：按反馈缩小，挪开主发送键/任务区域；接入 wallpaper-engine 的真实玻璃变量。 */
      .wxdock-layer { right: 14px; bottom: 160px; z-index: 2147483647; }
      .wxdock-panel {
        width: min(300px, calc(100vw - 24px)); height: min(424px, calc(100vh - 180px));
        border-radius: 18px;
        background-color: rgba(8, 19, 15, .64);
        background-image: linear-gradient(180deg, rgba(255,255,255,.14), rgba(255,255,255,.035) 42%, rgba(255,255,255,.01));
        -webkit-backdrop-filter: blur(var(--we-floaters-blur, 24px)) saturate(var(--we-saturate, 1.8)) brightness(var(--we-glass-brightness, 1.04));
        backdrop-filter: blur(var(--we-floaters-blur, 24px)) saturate(var(--we-saturate, 1.8)) brightness(var(--we-glass-brightness, 1.04));
        border-color: var(--dsw-alias-border-l2, rgba(255,255,255,.22));
        box-shadow: 0 18px 48px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,var(--we-glass-highlight,.18));
      }
      .wxdock-head { padding: 10px 10px 7px 12px; gap: 7px; }
      .wxdock-logo { width: 24px; height: 24px; border-radius: 8px; }
      .wxdock-title { font-size: 12.5px; }
      .wxdock-pill { font-size: 9.5px; padding: 3px 6px; }
      .wxdock-status { padding: 4px 12px 5px; font-size: 9.5px; min-height: 21px; }
      .wxdock-msgs { padding: 4px 10px 10px; gap: 7px; }
      .wxdock-row { max-width: 90%; }
      .wxdock-bubble { font-size: 12.5px; line-height: 1.55; padding: 6px 9px; }
      .wxdock-time { font-size: 9px; margin-top: 2px; }
      .wxdock-sender { font-size: 9.5px; margin: 0 4px 2px; }
      .wxdock-empty { font-size: 11.5px; padding: 18px 8px; }
      .wxdock-compose { padding: 8px 9px 8px; }
      .wxdock-textarea { height: 46px; min-height: 46px; font-size: 12.5px; padding: 6px 9px; border-radius: 10px; }
      .wxdock-bottombar { margin-top: 6px; gap: 6px; }
      .wxdock-hint { font-size: 9px; }
      .wxdock-send { font-size: 11.5px; padding: 5px 11px; border-radius: 9px; }
      .wxdock-errbar { font-size: 10.5px; padding: 6px 8px; margin: 0 9px 6px; }
      .wxdock-foot { display: flex; align-items: center; gap: 5px; margin-top: 2px; padding: 0 3px; min-height: 18px; }
      .wxdock-foot .wxdock-time { margin: 0; }
      .wxdock-copy {
        display: inline-grid; place-items: center; width: 19px; height: 17px; padding: 0;
        border-radius: 5px; border: 1px solid rgba(255,255,255,.16); background: rgba(255,255,255,.055);
        color: rgba(227,243,234,.68); cursor: pointer; opacity: .72;
        transition: background .15s, color .15s, opacity .15s, transform .1s;
      }
      .wxdock-copy:hover { background: rgba(56,220,136,.22); color: #e4fbee; border-color: rgba(56,220,136,.45); opacity: 1; }
      .wxdock-copy:active { transform: scale(.92); }
      .wxdock-copy.with-label { width: auto; padding: 0 6px; display: inline-flex; align-items: center; gap: 4px; font: inherit; font-size: 10px; }
      .wxdock-modebtn { font: inherit; font-size: 10px; padding: 3px 7px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
      .wxdock-modebtn.mirror { background: rgba(255,170,60,.16); border: 1px solid rgba(255,180,80,.42); color: #ffd699; }
      .wxdock-modebtn.dedicated { background: rgba(56,220,136,.16); border: 1px solid rgba(56,220,136,.42); color: #baf5d4; }
      .wxdock-readonly { font-size: 11px; color: rgba(227,243,234,.72); text-align: center; padding: 10px 8px; }
      /* 会话面板开着时：把浮窗停靠到环境/共享任务面板正下方的空区，同宽贴齐。 */
      .wxdock-layer.docked .wxdock-panel { width: 100%; height: 100%; border-radius: 16px; }
      .wxdock-layer.docked .wxdock-head { padding-top: 10px; }
      .wxdock-pillbtn {
        cursor: pointer; display: inline-flex; align-items: center; gap: 3px; max-width: 120px;
        font-family: inherit; outline: none; transition: background .15s, border-color .15s;
      }
      .wxdock-pillbtn:hover { background: rgba(20,185,97,.28); border-color: rgba(58,220,133,.45); }
      .wxdock-pilltext { display: block; max-width: 101px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      .wxdock-caret { flex: 0 0 auto; font-size: 8px; line-height: 1; opacity: .75; }
      .wxdock-convs {
        flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 3px 5px 7px;
        display: flex; flex-direction: column; gap: 1px;
      }
      .wxdock-convs::-webkit-scrollbar { width: 4px; }
      .wxdock-convs::-webkit-scrollbar-thumb { background: rgba(255,255,255,.17); border-radius: 99px; }
      .wxdock-conv {
        display: flex; align-items: center; gap: 8px; width: 100%; border: 0; border-radius: 10px;
        padding: 5px 6px; background: transparent; color: #e9f4ed; text-align: left;
        cursor: pointer; font: inherit; transition: background .12s; flex: 0 0 auto;
      }
      .wxdock-conv:hover { background: rgba(255,255,255,.1); }
      .wxdock-conv.active { background: rgba(26,190,103,.22); box-shadow: inset 0 0 0 1px rgba(68,225,142,.25); }
      .wxdock-avatar {
        width: 28px; height: 28px; border-radius: 8px; flex: 0 0 auto; display: grid; place-items: center;
        font-size: 12px; font-weight: 650; color: #dff5e6;
        background: linear-gradient(145deg, rgba(64,127,101,.8), rgba(24,67,52,.8));
      }
      .wxdock-avatar.group { background: linear-gradient(145deg, #218d5e, #0d5b45); border-radius: 9px; }
      .wxdock-convmain { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .wxdock-convtop { display: flex; align-items: baseline; gap: 6px; }
      .wxdock-convname {
        flex: 1 1 auto; min-width: 0; font-size: 12px; font-weight: 560;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .wxdock-convtime { flex: 0 0 auto; font-size: 8.5px; color: rgba(226,243,233,.4); }
      .wxdock-convprev {
        font-size: 10px; color: rgba(226,243,233,.48); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .wxdock-conv.active .wxdock-convname { color: #b8f6d3; }
    `;

    function readLocal(key, fallback) {
      try {
        const v = window.localStorage.getItem(key);
        return v == null ? fallback : v;
      } catch { return fallback; }
    }
    function writeLocal(key, value) {
      try { window.localStorage.setItem(key, String(value)); } catch { /* ignore */ }
    }
    function initialOpen() {
      const v = readLocal(OPEN_KEY, "1");
      return v !== "0";
    }
    function initialSeen() {
      const n = Number(readLocal(SEEN_KEY, "0"));
      return Number.isFinite(n) && n > 0 ? n : 0;
    }
    function pad2(n) { return n < 10 ? "0" + n : String(n); }
    function fmtTime(sec) {
      if (!sec) return "";
      const d = new Date(sec * 1000);
      const now = new Date();
      const hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
      if (d.toDateString() === now.toDateString()) return hm;
      return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + hm;
    }
    function today() {
      const d = new Date();
      return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    }
    function measureDockLayout() {
      try {
        // 右侧文件/工具侧栏打开：让位（仍按之前的约定整块隐藏）。
        if (document.querySelector('[data-sidebar-right-open], [data-sidebar-right-opening]')) {
          return { mode: "hidden" };
        }
        const panel = document.querySelector("aside[data-session-panel]");
        if (panel) {
          const r = panel.getBoundingClientRect();
          const gap = 8;
          const top = Math.round(r.bottom + gap);
          const avail = Math.max(0, Math.round(window.innerHeight - top - 12));
          if (r.width >= 220 && avail >= 220) {
            return {
              mode: "dock", top,
              left: Math.round(r.left), width: Math.round(r.width),
              height: Math.min(424, avail),
              rightGap: Math.max(0, Math.round(window.innerWidth - r.right)),
            };
          }
          return { mode: "hidden" };
        }
        // 微信小窗跟会话面板做在一起：面板不存在就整块隐藏，不再单独悬浮。
        return { mode: "hidden" };
      } catch { return { mode: "hidden" }; }
    }
    function sameDockLayout(a, b) {
      return a.mode === b.mode && a.top === b.top && a.left === b.left
        && a.width === b.width && a.height === b.height && a.rightGap === b.rightGap;
    }
    /**
     * 把一条微信消息追加到 DSH 主输入框（Lexical contenteditable）。
     * 只入草稿，不触发发送；已有内容时先软换行；只追加不覆盖。
     */
    function appendMessageToDshComposer(text) {
      try {
        const candidates = Array.from(document.querySelectorAll('[data-composer-input]'));
        const el = candidates.find((x) => x.getAttribute('contenteditable') === 'true'
          && x.getBoundingClientRect().width > 100) || candidates[0];
        if (!el) return { ok: false, error: '找不到 DSH 主输入框，未复制' };
        const hadText = String(el.innerText || '').replace(/\u200b/g, '').trim().length > 0;
        el.focus();
        // execCommand 只改 DOM，不会被 Lexical 正式收编（实测第二条会覆盖第一条）。
        // DSH 的 bundle 里没有可 require('lexical') 的模块，因此直接用 LexicalEditor 实例的
        // 注册节点（editor._nodes）构造 TextNode / LineBreakNode，在 editor.update 里 append。
        const editor = el.__lexicalEditor;
        if (editor && typeof editor.update === "function") {
          try {
            let wrote = false;
            editor.update(() => {
              const state = editor._pendingEditorState || editor.getEditorState();
              const root = state && state._nodeMap && state._nodeMap.get("root");
              if (!root) throw new Error("没有根节点");
              let paragraph = root.getLastChild();
              if (!paragraph) {
                const paraK = editor._nodes && editor._nodes.get("paragraph") && editor._nodes.get("paragraph").klass;
                if (!paraK) throw new Error("没有段落节点类");
                paragraph = new paraK();
                root.append(paragraph);
              }
              const textK = editor._nodes && editor._nodes.get("text") && editor._nodes.get("text").klass;
              const lbK = editor._nodes && editor._nodes.get("linebreak") && editor._nodes.get("linebreak").klass;
              if (!textK) throw new Error("没有文本节点类");
              if (hadText) {
                if (!lbK) throw new Error("没有换行节点类");
                paragraph.append(new lbK());
              }
              const lines = String(text || "").split("\n");
              for (let i = 0; i < lines.length; i++) {
                if (i > 0) {
                  if (!lbK) throw new Error("没有换行节点类");
                  paragraph.append(new lbK());
                }
                if (lines[i]) paragraph.append(new textK(lines[i]));
              }
              if (typeof root.selectEnd === "function") root.selectEnd();
              wrote = true;
            }, { discrete: true });
            if (wrote) return { ok: true, via: "lexical" };
          } catch (e) {
            return { ok: false, error: 'Lexical 写入失败：' + (e && e.message ? e.message : String(e)) };
          }
        }
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        if (hadText) {
          try { document.execCommand('insertLineBreak', false, null); } catch { /* fallthrough */ }
        }
        const prefix = hadText && !String(el.innerText || '').endsWith('\n') ? '\n' : '';
        const ok = document.execCommand('insertText', false, prefix + String(text || ''));
        if (!ok) return { ok: false, error: 'DSH 主输入框没有接受这段文字' };
        return { ok: true };
      } catch (e) {
        return { ok: false, error: '复制到 DSH 输入框失败：' + (e && e.message ? e.message : String(e)) };
      }
    }

    function ChatGlyph({ size = 24 }) {
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true" },
        h("path", {
          d: "M5.2 5.3h9.6a3.2 3.2 0 0 1 3.2 3.2v4.1a3.2 3.2 0 0 1-3.2 3.2H9.7l-3.5 2.7v-2.8a3.2 3.2 0 0 1-3-3.1V8.5a3.2 3.2 0 0 1 3.2-3.2Z",
          stroke: "currentColor", strokeWidth: "1.55", strokeLinecap: "round", strokeLinejoin: "round"
        }),
        h("circle", { cx: "8", cy: "10.5", r: "1", fill: "currentColor" }),
        h("circle", { cx: "12", cy: "10.5", r: "1", fill: "currentColor" }),
        h("circle", { cx: "16", cy: "10.5", r: "1", fill: "currentColor" }),
        h("path", {
          d: "M16.6 3.1h1.6a3 3 0 0 1 3 3v3.3a3 3 0 0 1-2.6 3",
          stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", opacity: ".7"
        }));
    }

    function WeChatDock() {
      const [open, setOpen] = useState(initialOpen);
      const [snap, setSnap] = useState({
        ok: false, status: "loading", group: "{{SAMPLE_GROUP_A_NAME}}", activeId: "sample-group-a",
        conversations: [], messages: [], error: null, sendMode: "mirror",
      });
      const [text, setText] = useState("");
      const [sending, setSending] = useState(false);
      const [notice, setNotice] = useState("");
      const [fetchErr, setFetchErr] = useState("");
      const [sendErr, setSendErr] = useState("");
      const [seenSeq, setSeenSeq] = useState(initialSeen);
      const [dockLayout, setDockLayout] = useState(measureDockLayout);
      const [showConvList, setShowConvList] = useState(false);
      const [switchingMode, setSwitchingMode] = useState(false);
      const scrollRef = useRef(null);
      const sendingRef = useRef(false);
      const textRef = useRef("");
      const activeIdRef = useRef("sample-group-a");
      textRef.current = text;
      sendingRef.current = sending;
      activeIdRef.current = snap.activeId || "sample-group-a";

      const refresh = useCallback(async () => {
        try {
          const res = await fetch(API + "/state", { cache: "no-store", credentials: "same-origin" });
          const json = await res.json().catch(() => null);
          if (!res.ok || !json || !json.ok || !json.state) {
            setFetchErr((json && json.error) || ("小窗服务返回 " + res.status));
            return;
          }
          setFetchErr("");
          setSnap(json.state);
        } catch {
          setFetchErr("小窗服务暂时连不上");
        }
      }, []);

      useEffect(() => {
        refresh();
        const timer = window.setInterval(refresh, 1300);
        return () => window.clearInterval(timer);
      }, [refresh]);

      // 右侧文件栏打开时让位；会话面板打开时停靠到它下方的空区。
      // 每 180ms 重测位置/宽度，面板展开折叠、改宽、改高度时都能贴着它走。
      useEffect(() => {
        const check = () => {
          const next = measureDockLayout();
          setDockLayout((prev) => (sameDockLayout(prev, next) ? prev : next));
        };
        check();
        const timer = window.setInterval(check, 180);
        window.addEventListener("resize", check);
        return () => {
          window.clearInterval(timer);
          window.removeEventListener("resize", check);
        };
      }, []);

      const messages = Array.isArray(snap.messages) ? snap.messages : [];
      const conversations = Array.isArray(snap.conversations) ? snap.conversations : [];
      const activeId = snap.activeId || "sample-group-a";
      const activeName = snap.group || "{{SAMPLE_GROUP_A_NAME}}";
      const activeCode = (conversations.find((c) => c.id === activeId) || {}).code || "";
      const maxSeq = messages.length ? Number(messages[messages.length - 1].seq || 0) : 0;
      useEffect(() => {
        if (open && maxSeq > seenSeq) {
          setSeenSeq(maxSeq);
          writeLocal(SEEN_KEY, maxSeq);
        }
      }, [open, maxSeq, seenSeq]);

      useEffect(() => {
        if (!open || showConvList) return;
        try { window.localStorage.setItem(OPEN_KEY, "1"); } catch { /* ignore */ }
        const t = window.requestAnimationFrame(() => {
          const el = scrollRef.current;
          if (el) el.scrollTop = el.scrollHeight;
        });
        return () => window.cancelAnimationFrame(t);
      }, [open, showConvList, activeId, messages.length, maxSeq]);

      const unread = open ? 0 : messages.filter((m) => Number(m.seq || 0) > seenSeq).length;
      const connected = snap.status === "ready" && !fetchErr;
      const statusText = fetchErr
        ? fetchErr
        : snap.status === "ready"
          ? (showConvList ? ("已连接 · 已接入 " + conversations.length + " 个会话") :
             ("已连接 · 同步于 " + fmtTime(snap.updated_at || snap.server_time / 1000) + " · 最近 " + messages.length + " 条"))
          : snap.status === "offline" || snap.status === "error"
            ? ("离线：" + (snap.error || "侧车未运行"))
            : "正在连接微信…";

      const submit = useCallback(async () => {
        const value = textRef.current;
        if (!value.trim() || sendingRef.current) return;
        sendingRef.current = true;
        setSending(true);
        setNotice("");
        setSendErr("");
        try {
          const res = await fetch(API + "/send", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: value, convId: activeIdRef.current }),
          });
          const json = await res.json().catch(() => null);
          if (res.ok && json && json.ok) {
            setText("");
            setNotice(json.warning ? "已回车，等待同步…" : "已发送");
            if (json.warning) setSendErr(json.warning);
            window.setTimeout(refresh, 350);
          } else {
            setSendErr((json && (json.error || json.warning)) || ("发送失败（" + res.status + "）"));
          }
        } catch (e) {
          setSendErr("发送请求失败：" + (e && e.message ? e.message : String(e)));
        } finally {
          sendingRef.current = false;
          setSending(false);
        }
      }, [refresh]);

      function onKeyDown(e) {
        if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent && e.nativeEvent.isComposing)) {
          e.preventDefault();
          submit();
        }
      }

      function closeDock() {
        setOpen(false);
        writeLocal(OPEN_KEY, "0");
      }
      async function switchMode() {
        if (switchingMode) return;
        const cur = snap.sendMode === "dedicated" ? "dedicated" : "mirror";
        const next = cur === "mirror" ? "dedicated" : "mirror";
        setSwitchingMode(true); setSendErr(""); setNotice(next === "dedicated" ? "正在切换到独立输出窗模式…" : "正在切换到镜像自动切群模式…");
        try {
          const r = await fetch(API + "/mode", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: next }) });
          const j = await r.json().catch(() => null);
          if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ("接口 " + r.status));
          await refresh();
          setNotice(next === "dedicated" ? "已切到独立模式：小窗只读，AI 正式消息走桌面二独立窗" : "已切到镜像模式：允许自动切群，小窗可发送");
        } catch (err) { setNotice(""); setSendErr("模式切换失败：" + (err && err.message ? err.message : String(err))); }
        finally { setSwitchingMode(false); }
      }
      function openDock() { setOpen(true); }
      async function copyMessageToComposer(e, m) {
        e.preventDefault();
        e.stopPropagation();
        let src = m;
        if (m.needsMaterialize) {
          try {
            setNotice(m.kind === 'voice' ? '正在把语音落盘并转写…' : '正在把原件下载到微信小窗 inbox…');
            setSendErr('');
            const rr = await fetch(API + '/materialize', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mid: m.id }) });
            const j = await rr.json().catch(() => null);
            if (!rr.ok || !j || !j.ok) throw new Error((j && j.error) || ('下载接口 ' + rr.status));
            if (j.kind === 'voice') {
              const tr = appendMessageToDshComposer(j.text || '');
              if (!tr.ok) throw new Error(tr.error || '语音文字追加失败');
              setNotice('语音已下载到 inbox 并转写，文字已加到 DSH 输入框'); await refresh();
              return;
            }
            src = { ...m, filePath: j.filePath, fileName: j.name || String(j.filePath || '').split(/[\\/]/).pop() };
            await refresh();
          } catch (err) {
            setNotice(''); setSendErr('附件下载失败：' + (err && err.message ? err.message : String(err)));
            return;
          }
        }
        if (src.filePath) {
          try {
            setNotice('正在把文件放进 DSH 输入框…');
            const res = await fetch(API + '/attachment?mid=' + encodeURIComponent(m.id), { cache: 'no-store' });
            if (!res.ok) throw new Error('读取本地文件接口 ' + res.status);
            const blob = await res.blob();
            const fname = src.fileName || String(src.filePath).split(/[\\/]/).pop() || '微信文件';
            const file = new File([blob], fname, { type: blob.type && blob.type !== 'application/octet-stream' ? blob.type : 'application/octet-stream' });
            const dt = new DataTransfer();
            dt.items.add(file);
            const comp = document.querySelector('[data-composer-input]');
            if (!comp) throw new Error('找不到 DSH 主输入框');
            comp.focus();
            // DSH 的 file-intake 监听 document 级 paste 的文件项；这样是真正的本地 File，不是文件名文本。
            const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
            document.body.dispatchEvent(ev);
            setNotice('已把文件放进 DSH 输入框'); setSendErr('');
          } catch (err) {
            setNotice('');
            setSendErr('文件复制失败：' + (err && err.message ? err.message : String(err)));
          }
          return;
        }
        const r = appendMessageToDshComposer(m.text);
        if (r.ok) { setNotice('已加到 DSH 输入框'); setSendErr(''); }
        else setSendErr(r.error || '复制到 DSH 输入框失败');
      }

      async function chooseConversation(conv) {
        setSendErr("");
        setNotice("");
        setShowConvList(false);
        try {
          const res = await fetch(API + "/select", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ convId: conv.id }),
          });
          const json = await res.json().catch(() => null);
          if (!res.ok || !json || !json.ok) {
            setSendErr((json && json.error) || ("切换会话失败（" + res.status + "）"));
            return;
          }
          setSnap((prev) => ({ ...prev, activeId: conv.id, group: conv.name, messages: [] }));
          window.setTimeout(refresh, 250);
        } catch (e) {
          setSendErr("切换会话请求失败：" + (e && e.message ? e.message : String(e)));
        }
      }

      const style = h("style", null, CSS);
      if (dockLayout.mode === "hidden") return null;
      const isDockedOpen = dockLayout.mode === "dock" && open;
      const dockedStyle = dockLayout.mode === "dock"
        ? (open
            ? { top: dockLayout.top + "px", left: dockLayout.left + "px", width: dockLayout.width + "px", height: dockLayout.height + "px", right: "auto", bottom: "auto" }
            : { top: dockLayout.top + "px", right: dockLayout.rightGap + "px", left: "auto", bottom: "auto" })
        : undefined;
      const layerClass = "wxdock-layer" + (isDockedOpen ? " docked" : "");
      if (!open) {
        return h("div", { className: layerClass, "data-wxdock": "sample-group-a", style: dockedStyle },
          style,
          h("button", {
            className: "wxdock-launcher", type: "button", onClick: openDock,
            title: "打开微信小窗 · {{SAMPLE_GROUP_A_NAME}}", "aria-label": "打开微信小窗，{{SAMPLE_GROUP_A_NAME}}",
          },
          h(ChatGlyph, { size: 25 }),
          unread > 0 ? h("span", { className: "wxdock-badge" }, unread > 99 ? "99+" : String(unread)) : null));
      }

      const messageNodes = messages.map((m) => {
        if (m.system) {
          return h("div", { className: "wxdock-sys", key: m.id }, m.text);
        }
        return h("div", { className: "wxdock-row " + (m.mine ? "mine" : "them"), key: m.id },
          (!m.mine && m.sender) ? h("div", { className: "wxdock-sender" }, m.sender) : null,
          h("div", { className: "wxdock-bubble" }, m.text),
          h("div", { className: "wxdock-foot" },
            h("span", { className: "wxdock-time" }, fmtTime(m.time)),
            h("button", {
              className: "wxdock-copy" + (m.downloadable ? " with-label" : ""), type: "button",
              title: m.needsMaterialize ? "先下载原件到微信小窗 inbox，再复制到 DSH 输入框（不发送）" : "把这条消息追加到 DSH 输入框（不发送）",
              "aria-label": m.needsMaterialize ? "下载原件并复制到 DSH 输入框" : "把这条消息追加到 DSH 输入框",
              onClick: (e) => copyMessageToComposer(e, m),
            }, h("svg", { width: 10, height: 10, viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true" },
              h("rect", { x: 4, y: 4, width: 6.4, height: 6.4, rx: 1.1, stroke: "currentColor", strokeWidth: 1.1 }),
              h("path", { d: "M3 7.6H2.2A1.2 1.2 0 0 1 1 6.4V2.2A1.2 1.2 0 0 1 2.2 1h4.2a1.2 1.2 0 0 1 1.2 1.2V3", stroke: "currentColor", strokeWidth: 1.1, strokeLinecap: "round" })),
              m.downloadable ? h("span", null, m.needsMaterialize ? "下载并输入" : "复制输入") : null)));
      });

      const convNodes = conversations.map((c) =>
        h("button", {
          key: c.id, type: "button", "aria-current": c.id === activeId ? "true" : undefined,
          className: "wxdock-conv" + (c.id === activeId ? " active" : ""),
          onClick: () => chooseConversation(c), title: c.name,
        },
          h("span", { className: "wxdock-avatar" + (c.kind === "group" ? " group" : "") },
            (String(c.name || "?").trim().slice(0, 1) || "·")),
          h("span", { className: "wxdock-convmain" },
            h("span", { className: "wxdock-convtop" },
              h("span", { className: "wxdock-convname" }, c.code ? (c.code + " · " + c.name) : c.name),
              h("span", { className: "wxdock-convtime" }, fmtTime(c.last_time))),
            h("span", { className: "wxdock-convprev" }, c.last_text || (c.last_time ? "暂无文字预览" : "还没有消息"))
          )
        )
      );
      const listBody = h("div", { className: "wxdock-convs" },
        conversations.length > 0 ? convNodes
          : h("div", { className: "wxdock-empty" }, "正在读取接入名单…"));
      const bodyNode = h("div", { className: "wxdock-msgs", ref: scrollRef, "aria-live": "polite" },
        messageNodes.length > 0
          ? messageNodes
          : h("div", { className: "wxdock-empty" },
              snap.status === "loading" ? ("正在读取「" + activeName + "」的消息…") :
              snap.status === "ready" ? "这个会话还没有消息。\n在下面输入第一句吧。" : "微信小窗还没连上。"));

      const sendMode = snap.sendMode === "dedicated" ? "dedicated" : "mirror";
      const composeNode = showConvList ? null : sendMode === "dedicated"
        ? h("div", { className: "wxdock-compose wxdock-readonly" }, "独立模式 · 小窗只读：点消息下方按钮复制到 DSH；发送请直接到微信端。")
        : h("div", { className: "wxdock-compose" },
        h("textarea", {
          className: "wxdock-textarea", value: text, onChange: (e) => { setText(e.target.value); setNotice(""); setSendErr(""); },
          onKeyDown, placeholder: "写消息给「" + activeName + "」…", "aria-label": "消息内容", spellCheck: false,
        }),
        sendErr ? h("div", { className: "wxdock-errbar", style: { margin: "7px 0 0" } }, sendErr) : null,
        h("div", { className: "wxdock-bottombar" },
          h("span", { className: "wxdock-hint" }, "回车发送 · Shift+回车换行"),
          notice ? h("span", { className: "wxdock-toast" }, notice) : null,
          h("button", {
            className: "wxdock-send", type: "button", onClick: submit,
            disabled: sending || !text.trim(),
            title: sending ? "正在通过微信窗口发送…" : ("通过微信窗口发送到 " + activeName),
          }, sending ? "发送中…" : "发送")));

      return h("div", { className: layerClass, "data-wxdock": "sample-group-a", style: dockedStyle },
        style,
        h("section", { className: "wxdock-panel", "aria-label": "微信小窗 · " + activeName },
          h("header", { className: "wxdock-head" },
            h("div", { className: "wxdock-logo" }, h(ChatGlyph, { size: 19 })),
            h("div", { className: "wxdock-title" }, "微信小窗"),
            h("button", {
              className: "wxdock-modebtn " + sendMode, type: "button", onClick: switchMode, disabled: switchingMode,
              title: sendMode === "mirror" ? "当前：镜像模式（允许自动切群，可能抬主窗）。点击切到独立输出窗模式" : "当前：独立输出窗模式（小窗只读）。点击切回镜像自动切群模式",
            }, switchingMode ? "切换中…" : (sendMode === "mirror" ? "模式：镜像" : "模式：独立")),
            h("button", {
              className: "wxdock-pill wxdock-pillbtn", type: "button",
              onClick: () => setShowConvList((v) => !v),
              title: showConvList ? "返回当前会话" : "切换会话",
              "aria-expanded": showConvList, "aria-label": "会话列表",
            },
              h("span", { className: "wxdock-pilltext" },
                showConvList ? ("会话列表 · " + conversations.length) : (activeName + (activeCode ? " · " + activeCode : ""))),
              h("span", { className: "wxdock-caret" }, showConvList ? "▴" : "▾")),
            h("span", { className: "wxdock-grow" }),
            h("button", {
              className: "wxdock-iconbtn", type: "button", onClick: refresh, title: "立即刷新", "aria-label": "立即刷新",
            }, "↻"),
            h("button", {
              className: "wxdock-iconbtn", type: "button", onClick: closeDock, title: "收起小窗", "aria-label": "收起小窗",
            }, "–")),
          h("div", { className: "wxdock-status" },
            h("span", { className: "wxdock-dot" + (connected ? " ok" : (fetchErr || snap.status === "offline" || snap.status === "error" ? " err" : "")) }),
            h("span", null, statusText)),
          (fetchErr || snap.error)
            ? h("div", { className: "wxdock-errbar" }, fetchErr ? ("读取接口：" + fetchErr) : snap.error)
            : null,
          showConvList ? listBody : bodyNode,
          composeNode));
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== "function") return;
      const mount = () => ctx.slots.register(
        { name: "shell.overlay", id: "wechat-dock-sample-group-a", order: 80 },
        () => {
          const node = h(WeChatDock);
          try {
            if (ReactDOM && typeof ReactDOM.createPortal === "function" && document.body) {
              // portal 到 body：跳出 shell.overlay 的层叠上下文，避免壁纸插件的桌宠/浮层压住小窗底部。
              return ReactDOM.createPortal(node, document.body);
            }
          } catch { /* fall through */ }
          return node;
        },
      );
      if (typeof ctx.slots.inject === "function") ctx.slots.inject("shell.overlay", mount);
      else mount();
    }

    exports.name = "wechat-dock";
    exports.inject = ["slots"];
    exports.apply = apply;
    return module.exports;
  },
});
