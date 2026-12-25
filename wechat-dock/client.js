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

    // 已落盘的附件在该页面内按「消息 + 原件路径」缓存 Blob，重复点击不必重新走 HTTP 和大图解密。
    // 小图可长期留缓存；大图/视频也允许，但总占用有上限，超限先淘汰最久未用的那份，绝不改原件。
    const ATT_CACHE_MAX_BYTES = 48 * 1024 * 1024;
    const ATT_CACHE_MAX_ENTRY = 32 * 1024 * 1024;
    const attBlobCache = new Map();
    let attBlobCacheBytes = 0;
    function dropCachedAttachment(key) {
      const hit = attBlobCache.get(key);
      if (!hit) return;
      attBlobCache.delete(key);
      attBlobCacheBytes = Math.max(0, attBlobCacheBytes - hit.size);
    }
    async function attachmentBlobFor(m, src) {
      const key = String(m.id) + "|" + String(src.filePath || "");
      const hit = attBlobCache.get(key);
      if (hit) { attBlobCache.delete(key); attBlobCache.set(key, hit); return { blob: hit.blob, cached: true, size: hit.size }; }
      const res = await fetch(API + '/attachment?mid=' + encodeURIComponent(m.id), { cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) {
        let detail = '';
        try { const j = await res.json(); detail = j && j.error ? '：' + j.error : ''; } catch { /* ignore */ }
        throw new Error('读取本地文件接口 ' + res.status + detail);
      }
      const buffer = await res.arrayBuffer();
      const declared = Number(res.headers.get('content-length') || 0);
      if (buffer.byteLength === 0) throw new Error('本地附件为空，未放进输入框');
      if (declared > 0 && buffer.byteLength !== declared) throw new Error('附件读取不完整（' + buffer.byteLength + '/' + declared + ' 字节），请重试');
      const declaredType = String(res.headers.get('content-type') || '').split(';')[0].trim();
      const blob = new Blob([buffer], { type: declaredType && declaredType !== 'application/octet-stream' ? declaredType : 'application/octet-stream' });
      if (blob.size <= ATT_CACHE_MAX_ENTRY) {
        for (const oldKey of attBlobCache.keys()) {
          if (attBlobCacheBytes + blob.size <= ATT_CACHE_MAX_BYTES) break;
          dropCachedAttachment(oldKey);
        }
        if (attBlobCacheBytes + blob.size <= ATT_CACHE_MAX_BYTES) {
          attBlobCache.set(key, { blob, size: blob.size });
          attBlobCacheBytes += blob.size;
        }
      }
      return { blob, cached: false, size: blob.size };
    }

    // DSH 的 fileIntake 在后台丢弃附件时不会向合成 ClipboardEvent 返回错误；必须核对输入框里真的多了一张附件卡。
    function attachmentNodesFor(name) {
      const out = [];
      for (const el of document.querySelectorAll('[data-composer-card] [title], [data-composer-card] img[alt]')) {
        if (el.tagName === 'IMG' ? el.getAttribute('alt') === name : el.getAttribute('title') === name) out.push(el);
      }
      return out;
    }
    function attachmentReceipt(name, baseline) {
      const nodes = attachmentNodesFor(name);
      if (nodes.length <= baseline) return { found: false, status: 'absent' };
      for (const el of nodes.slice(baseline)) {
        if (el.tagName === 'IMG') {
          const button = el.closest('button');
          if (!button) return { found: true, status: 'ready' };
          if (button.getAttribute('aria-busy') === 'true') return { found: true, status: 'uploading' };
          if (/fail|error/i.test(String(button.className || '')) || button.querySelector('[class*="failure"],[class*="Failed"]')) return { found: true, status: 'error' };
          return { found: true, status: 'ready' };
        }
        if (el.tagName !== 'IMG') {
          if (el.querySelector('[class*="spinner"],[class*="progressBar"],[class*="progressTrack"]')) return { found: true, status: 'uploading' };
          // 普通文件失败卡有「重试」和「移除」两个按钮；就绪时只有移除。
          if (el.querySelectorAll('button').length >= 2) return { found: true, status: 'error' };
          return { found: true, status: 'ready' };
        }
      }
      return { found: true, status: 'unknown' };
    }
    async function putAttachmentInDshComposer(file, name, progress) {
      const deadline = Date.now() + 15000;
      let attempts = 0;
      while (Date.now() < deadline) {
        const comp = document.querySelector('[data-composer-input]');
        if (!comp) throw new Error('找不到 DSH 主输入框');
        const baseline = attachmentNodesFor(name).length;
        comp.focus();
        const dt = new DataTransfer();
        dt.items.add(file);
        let notCancelled = false;
        try {
          const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
          // preventDefault 表示 DSH 的粘贴监听已接手；返回 true 表示它没接手，需要等输入区恢复后再投。
          notCancelled = document.body.dispatchEvent(ev);
        } catch (err) {
          throw new Error('浏览器拒绝构造附件粘贴：' + (err && err.message ? err.message : String(err)));
        }
        attempts += 1;
        const probeUntil = Math.min(deadline, Date.now() + (notCancelled ? 650 : 2200));
        while (Date.now() < probeUntil) {
          const rec = attachmentReceipt(name, baseline);
          if (rec.found) {
            if (rec.status === 'error') throw new Error('DSH 已显示该附件上传失败，请查看输入框里的重试按钮');
            if (progress) progress(rec.status);
            return { status: rec.status, attempts };
          }
          await new Promise((resolve) => setTimeout(resolve, 90));
        }
        // 只有完全没出现新附件卡才重投。已经出现（哪怕仍在上传）绝不重投，避免同一文件入框两次。
        await new Promise((resolve) => setTimeout(resolve, notCancelled ? 180 : 450));
      }
      throw new Error('DSH 输入框正忙或未接受该附件（已尝试 ' + attempts + ' 次）；没有把它冒充成已放进输入框，请等上一条发送结束再点复制');
    }

    const CSS = `
      .wxdock-layer {
        position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
        pointer-events: none; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        color: #eef5f0; -webkit-font-smoothing: antialiased;
      }
      .wxdock-layer *, .wxdock-layer *::before, .wxdock-layer *::after { box-sizing: border-box; }
      .wxdock-panel {
        width: min(356px, calc(100vw - 24px)); height: min(548px, calc(100vh - 30px));
        position: relative; display: flex; flex-direction: column; overflow: hidden; pointer-events: auto;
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
      .wxdock-accountwrap { position: relative; flex: 0 0 auto; display: flex; }
      .wxdock-account {
        display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 25px;
        min-width: 60px; max-width: 98px; padding: 0 8px 0 10px; font: inherit; font-size: 12.5px; font-weight: 660;
        color: #eff8f2; border-radius: 12px; cursor: pointer; outline: none;
        border: 1px solid rgba(255,255,255,.2);
        background-color: rgba(20,42,33,.52);
        background-image: linear-gradient(145deg, rgba(255,255,255,.17), rgba(255,255,255,.045) 56%, rgba(255,255,255,.02));
        box-shadow: inset 0 1px 0 rgba(255,255,255,.2), 0 4px 12px rgba(0,0,0,.18);
        -webkit-backdrop-filter: blur(16px) saturate(1.5); backdrop-filter: blur(16px) saturate(1.5);
        transition: border-color .15s, background-color .15s, box-shadow .15s;
      }
      .wxdock-account:hover:not(:disabled), .wxdock-account:focus-visible, .wxdock-account.open {
        border-color: rgba(105,235,170,.55); background-color: rgba(22,99,66,.38);
        box-shadow: inset 0 1px 0 rgba(255,255,255,.26), 0 0 0 2px rgba(64,221,140,.1), 0 5px 14px rgba(0,0,0,.22);
      }
      .wxdock-account:disabled { opacity: .58; cursor: default; }
      .wxdock-accounttext { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      .wxdock-accountcaret { flex: 0 0 auto; width: 10px; height: 10px; display: block; opacity: .8; transition: transform .16s ease; }
      .wxdock-account.open .wxdock-accountcaret { transform: rotate(180deg); }
      .wxdock-accountmenu {
        position: absolute; top: calc(100% + 9px); left: -1px; z-index: 40; width: 194px; padding: 6px;
        border-radius: 18px; border: 1px solid rgba(255,255,255,.24); overflow: hidden;
        background-color: rgba(13,29,23,.83);
        background-image: linear-gradient(150deg, rgba(255,255,255,.16), rgba(255,255,255,.055) 46%, rgba(255,255,255,.025));
        -webkit-backdrop-filter: blur(28px) saturate(1.7) brightness(1.03); backdrop-filter: blur(28px) saturate(1.7) brightness(1.03);
        box-shadow: 0 18px 42px rgba(0,0,0,.5), 0 5px 14px rgba(0,0,0,.24), inset 0 1px 0 rgba(255,255,255,.23), inset 0 -1px 0 rgba(0,0,0,.15);
        transform-origin: top left; animation: wxdockAccountIn .16s ease-out;
      }
      @keyframes wxdockAccountIn { from { opacity: 0; transform: translateY(-4px) scale(.975); } to { opacity: 1; transform: translateY(0) scale(1); } }
      .wxdock-accountcap { padding: 5px 9px 5px; font-size: 9px; font-weight: 600; letter-spacing: .12em; color: rgba(213,237,223,.48); }
      .wxdock-accountitem {
        display: flex; align-items: center; gap: 9px; width: 100%; padding: 8px 8px; margin: 1px 0; border: 1px solid transparent;
        border-radius: 12px; outline: none; font: inherit; color: #eaf5ef; text-align: left; cursor: pointer;
        background: transparent; transition: background .14s, border-color .14s, color .14s;
      }
      .wxdock-accountitem:hover:not(:disabled), .wxdock-accountitem:focus-visible { background: rgba(255,255,255,.1); border-color: rgba(255,255,255,.12); }
      .wxdock-accountitem.current {
        color: #ddffec; border-color: rgba(92,228,160,.28);
        background: linear-gradient(135deg, rgba(36,194,116,.28), rgba(13,107,68,.17));
        box-shadow: inset 0 1px 0 rgba(255,255,255,.1);
      }
      .wxdock-accountitem:disabled { opacity: .66; cursor: not-allowed; }
      .wxdock-accountdot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; background: #40dc90; box-shadow: 0 0 9px rgba(54,222,143,.55); }
      .wxdock-accountitem:disabled .wxdock-accountdot { background: #d7a15c; box-shadow: none; opacity: .85; }
      .wxdock-accountmain { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .wxdock-accountname { font-size: 12px; font-weight: 620; line-height: 1.3; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      .wxdock-accountstate { font-size: 9.5px; line-height: 1.35; color: rgba(222,242,230,.64); }
      .wxdock-accountitem.current .wxdock-accountstate { color: rgba(186,247,214,.72); }
      .wxdock-accountcheck { flex: 0 0 auto; width: 14px; text-align: center; font-size: 12px; font-weight: 700; color: #8af0ba; }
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
      .wxdock-head { padding: 10px 8px 7px 10px; gap: 5px; }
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
      .wxdock-listpane { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
      .wxdock-search {
        flex: 0 0 auto; margin: 7px 9px 3px; padding: 6px 9px; border-radius: 9px; outline: none;
        border: 1px solid rgba(255,255,255,.13); background: rgba(255,255,255,.075); color: #eef5f0;
        font: inherit; font-size: 11px; line-height: 1.4;
      }
      .wxdock-search::placeholder { color: rgba(227,243,234,.38); }
      .wxdock-search:focus { border-color: rgba(51,218,130,.55); background: rgba(255,255,255,.1); }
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
        ok: false, status: "loading", accountId: null, accountLabel: "", accounts: [], group: "", activeId: null,
        conversations: [], messages: [], error: null, sendMode: "mirror", canSend: false,
      });
      const [text, setText] = useState("");
      const [sending, setSending] = useState(false);
      const [notice, setNotice] = useState("");
      const [fetchErr, setFetchErr] = useState("");
      const [sendErr, setSendErr] = useState("");
      const [seenMap, setSeenMap] = useState({});
      const [dockLayout, setDockLayout] = useState(measureDockLayout);
      const [showConvList, setShowConvList] = useState(false);
      const [switchingMode, setSwitchingMode] = useState(false);
      const [switchingAccount, setSwitchingAccount] = useState(false);
      const [accountMenuOpen, setAccountMenuOpen] = useState(false);
      const [convQuery, setConvQuery] = useState("");
      const scrollRef = useRef(null);
      const accountMenuRef = useRef(null);
      const sendingRef = useRef(false);
      const textRef = useRef("");
      const activeIdRef = useRef(null);
      const accountIdRef = useRef(null);
      textRef.current = text;
      sendingRef.current = sending;
      activeIdRef.current = snap.activeId || null;
      accountIdRef.current = snap.accountId || null;

      useEffect(() => {
        if (!accountMenuOpen) return undefined;
        const onPointerDown = (e) => {
          if (accountMenuRef.current && !accountMenuRef.current.contains(e.target)) setAccountMenuOpen(false);
        };
        const onKey = (e) => { if (e.key === "Escape") setAccountMenuOpen(false); };
        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKey, true);
        return () => {
          document.removeEventListener("pointerdown", onPointerDown, true);
          document.removeEventListener("keydown", onKey, true);
        };
      }, [accountMenuOpen]);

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
      const accounts = Array.isArray(snap.accounts) ? snap.accounts : [];
      const activeId = snap.activeId || "";
      const activeAccountId = snap.accountId || "";
      const activeAccount = accounts.find((a) => a.id === activeAccountId);
      const accountLabel = snap.accountLabel || (activeAccount && activeAccount.label) || "微信";
      const activeName = snap.group || "";
      const seenSeq = Number((activeAccountId && seenMap[activeAccountId]) || 0);
      const maxSeq = messages.length ? Number(messages[messages.length - 1].seq || 0) : 0;
      useEffect(() => {
        if (!activeAccountId || Object.prototype.hasOwnProperty.call(seenMap, activeAccountId)) return;
        const n = Number(readLocal(SEEN_KEY + "." + activeAccountId, "0"));
        setSeenMap((prev) => ({ ...prev, [activeAccountId]: Number.isFinite(n) && n > 0 ? n : 0 }));
      }, [activeAccountId, seenMap]);
      useEffect(() => {
        if (open && activeAccountId && maxSeq > seenSeq) {
          setSeenMap((prev) => ({ ...prev, [activeAccountId]: maxSeq }));
          writeLocal(SEEN_KEY + "." + activeAccountId, maxSeq);
        }
      }, [open, maxSeq, seenSeq, activeAccountId]);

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
            body: JSON.stringify({ text: value, convId: activeIdRef.current, accountId: accountIdRef.current }),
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
        setAccountMenuOpen(false);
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
      async function chooseAccount(nextId) {
        setAccountMenuOpen(false);
        if (switchingAccount || sending || !nextId || nextId === activeAccountId) return;
        setSwitchingAccount(true); setSendErr(""); setNotice("正在切换账号…");
        try {
          const r = await fetch(API + "/account", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId: nextId }) });
          const j = await r.json().catch(() => null);
          if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ("接口 " + r.status));
          if (j.state) setSnap(j.state);
          setText(""); setShowConvList(false); setConvQuery(""); setNotice("已切换账号"); window.setTimeout(refresh, 300);
        } catch (err) { setNotice(""); setSendErr("账号切换失败：" + (err && err.message ? err.message : String(err))); }
        finally { setSwitchingAccount(false); }
      }
      function openDock() { setOpen(true); }
      async function copyMessageToComposer(e, m) {
        e.preventDefault();
        e.stopPropagation();
        let src = m;
        let compressedOnly = m.kind === 'image' && ['full', 'mid', 'mid-preview'].includes(String(m.cacheTier || ''));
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
            compressedOnly = j.kind === 'image' && ['full', 'mid', 'mid-preview'].includes(String(j.tier || ''));
            await refresh();
          } catch (err) {
            setNotice(''); setSendErr('附件下载失败：' + (err && err.message ? err.message : String(err)));
            return;
          }
        }
        if (src.filePath) {
          try {
            setNotice('正在读取本地完整缓存…');
            const got = await attachmentBlobFor(m, src);
            const blob = got.blob;
            const fname = src.fileName || String(src.filePath).split(/[\\/]/).pop() || '微信文件';
            const file = new File([blob], fname, { type: blob.type || 'application/octet-stream' });
            setNotice(got.cached ? '已从本地缓存取到原件，正在放进输入框…' : '已取到原件，正在放进输入框…');
            // DSH 监听 document 级 paste；dispatchEvent 后还要看输入框是否真的出现新附件卡，不能只凭“已触发”报成功。
            const receipt = await putAttachmentInDshComposer(file, fname, (status) => {
              if (status === 'uploading') setNotice('附件已进入 DSH 输入框，正在上传，完成后再发送…');
            });
            const qualityNote = compressedOnly ? '；注意本机只有压缩预览，完整原件尚未下载' : '';
            setNotice((receipt.status === 'uploading' ? '已把文件放进 DSH 输入框（仍在上传，等进度结束后再发送）' : '已把文件放进 DSH 输入框') + qualityNote);
            setSendErr('');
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
        setConvQuery("");
        try {
          const res = await fetch(API + "/select", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ convId: conv.id, accountId: accountIdRef.current }),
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
            title: "打开微信小窗 · " + accountLabel, "aria-label": "打开微信小窗，" + accountLabel,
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
              title: m.needsMaterialize ? "先取本机已有完整缓存（没有缩略图冒充）；再复制到 DSH 输入框（不发送）"
                : (m.kind === "image" && ["full", "mid", "mid-preview"].includes(String(m.cacheTier || "")))
                  ? "当前缓存是压缩预览，不是完整原件；点击复制这份预览到 DSH 输入框（不发送）"
                  : "把这条消息追加到 DSH 输入框（不发送）",
              "aria-label": m.needsMaterialize ? "读取附件并复制到 DSH 输入框"
                : (m.kind === "image" && ["full", "mid", "mid-preview"].includes(String(m.cacheTier || "")))
                  ? "复制缓存中的压缩图到 DSH 输入框" : "把这条消息追加到 DSH 输入框",
              onClick: (e) => copyMessageToComposer(e, m),
            }, h("svg", { width: 10, height: 10, viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true" },
              h("rect", { x: 4, y: 4, width: 6.4, height: 6.4, rx: 1.1, stroke: "currentColor", strokeWidth: 1.1 }),
              h("path", { d: "M3 7.6H2.2A1.2 1.2 0 0 1 1 6.4V2.2A1.2 1.2 0 0 1 2.2 1h4.2a1.2 1.2 0 0 1 1.2 1.2V3", stroke: "currentColor", strokeWidth: 1.1, strokeLinecap: "round" })),
              m.downloadable ? h("span", null, m.needsMaterialize ? "读取并输入"
                : (m.kind === "image" && ["full", "mid", "mid-preview"].includes(String(m.cacheTier || ""))) ? "复制压缩图" : "复制输入") : null)));
      });

      const query = convQuery.trim().toLowerCase();
      const shownConversations = query ? conversations.filter((c) => String(c.name || "").toLowerCase().includes(query)) : conversations;
      const convNodes = shownConversations.map((c) =>
        h("button", {
          key: c.id, type: "button", "aria-current": c.id === activeId ? "true" : undefined,
          className: "wxdock-conv" + (c.id === activeId ? " active" : ""),
          onClick: () => chooseConversation(c), title: c.name,
        },
          h("span", { className: "wxdock-avatar" + (c.kind === "group" ? " group" : "") },
            (String(c.name || "?").trim().slice(0, 1) || "·")),
          h("span", { className: "wxdock-convmain" },
            h("span", { className: "wxdock-convtop" },
              h("span", { className: "wxdock-convname" }, c.name),
              h("span", { className: "wxdock-convtime" }, fmtTime(c.last_time))),
            h("span", { className: "wxdock-convprev" }, c.last_text || (c.last_time ? "暂无文字预览" : "还没有消息"))
          )
        )
      );
      const listBody = h("div", { className: "wxdock-listpane" },
        h("input", {
          className: "wxdock-search", type: "search", value: convQuery, onChange: (e) => setConvQuery(e.target.value),
          placeholder: "搜索当前账号的群聊或好友", "aria-label": "搜索当前账号的会话", spellCheck: false,
        }),
        h("div", { className: "wxdock-convs" },
          conversations.length === 0
            ? h("div", { className: "wxdock-empty" }, snap.status === "error" ? "当前账号的会话暂时读不到。" : "正在读取当前账号的会话…")
            : (shownConversations.length > 0 ? convNodes : h("div", { className: "wxdock-empty" }, "没有匹配的会话"))));
      const bodyNode = h("div", { className: "wxdock-msgs", ref: scrollRef, "aria-live": "polite" },
        messageNodes.length > 0
          ? messageNodes
          : h("div", { className: "wxdock-empty" },
              snap.status === "loading" ? ("正在读取「" + activeName + "」的消息…") :
              snap.status === "ready" ? "这个会话还没有消息。\n在下面输入第一句吧。" : "微信小窗还没连上。"));

      const sendMode = snap.sendMode === "dedicated" ? "dedicated" : "mirror";
      const composeNode = showConvList ? null : (sendMode === "dedicated" || !snap.canSend)
        ? h("div", { className: "wxdock-compose wxdock-readonly" },
            sendMode === "dedicated" ? "独立模式 · 小窗只读：点消息下方按钮复制到 DSH；发送请直接到微信端。"
              : ("「" + accountLabel + "」暂未开放小窗发送：可读取与复制；发送请直接到微信端。"))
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
            h("div", { className: "wxdock-accountwrap", ref: accountMenuRef },
              h("button", {
                className: "wxdock-account" + (accountMenuOpen ? " open" : ""), type: "button",
                onClick: () => setAccountMenuOpen((v) => !v), disabled: switchingAccount || accounts.length === 0,
                title: "切换微信账号（仅已授权且已登录可用）", "aria-label": "当前微信账号：" + accountLabel + "，点击切换",
                "aria-haspopup": "listbox", "aria-expanded": accountMenuOpen,
              }, h("span", { className: "wxdock-accounttext" }, switchingAccount ? "切换中…" : accountLabel),
                h("svg", { className: "wxdock-accountcaret", width: 10, height: 10, viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true" },
                  h("path", { d: "M2.5 4.3L6 7.8l3.5-3.5", stroke: "currentColor", strokeWidth: 1.55, strokeLinecap: "round", strokeLinejoin: "round" }))),
              accountMenuOpen ? h("div", { className: "wxdock-accountmenu", role: "listbox", "aria-label": "选择微信账号" },
                h("div", { className: "wxdock-accountcap" }, "微信账号"),
                accounts.map((a) => {
                  const current = a.id === activeAccountId;
                  return h("button", {
                    key: a.id, type: "button", role: "option", "aria-selected": current,
                    className: "wxdock-accountitem" + (current ? " current" : ""),
                    onClick: () => chooseAccount(a.id), disabled: switchingAccount || !a.available,
                    title: a.available ? ("切换到 " + a.label) : (a.label + "：" + a.status),
                  },
                    h("span", { className: "wxdock-accountdot", "aria-hidden": "true" }),
                    h("span", { className: "wxdock-accountmain" },
                      h("span", { className: "wxdock-accountname" }, a.label),
                      h("span", { className: "wxdock-accountstate" }, a.available ? (current ? "当前账号 · 已授权" : "已授权 · 可切换") : (a.status || "当前不可用"))),
                    h("span", { className: "wxdock-accountcheck", "aria-hidden": "true" }, current ? "✓" : ""));
                })) : null),
            h("button", {
              className: "wxdock-modebtn " + sendMode, type: "button", onClick: switchMode, disabled: switchingMode,
              title: sendMode === "mirror" ? "当前：镜像模式（允许自动切群，可能抬主窗）。点击切到独立输出窗模式" : "当前：独立输出窗模式（小窗只读）。点击切回镜像自动切群模式",
            }, switchingMode ? "切换中…" : (sendMode === "mirror" ? "镜像" : "独立")),
            h("button", {
              className: "wxdock-pill wxdock-pillbtn", type: "button",
              onClick: () => setShowConvList((v) => !v),
              title: showConvList ? "返回当前会话" : "切换会话",
              "aria-expanded": showConvList, "aria-label": "会话列表",
            },
              h("span", { className: "wxdock-pilltext" },
                showConvList ? ("会话列表 · " + conversations.length) : (activeName || accountLabel)),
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
