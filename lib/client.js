/**
 * dsh-anyshare-drive — browser half.
 *
 * Explorer-grade UI for AnyShare 5.0 inside DSH:
 *   - Login view (account / password / remember-me)
 *   - Main view: doclib switcher + directory tree + file table + toolbar
 *   - Inline preview overlay with zoom / fit / fullscreen
 *   - Upload files AND folders (recursive directory tree)
 *
 * Only UI features backed by verified AnyShare APIs are exposed. The API
 * proxy is provided by the host half at <prefix>/anyshare-api/*.
 */
window.__ModuleLoader__.load({
  id: "dsh-anyshare-drive",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const { useState, useEffect, useRef, useMemo, useCallback } = React;
    const h = React.createElement;

    const PANEL_ID = "anyshare-drive";
    // Public DSH lives under /dsh/, internal directly under /. Derive the prefix so
    // proxy calls always stay same-origin.
    const API_BASE = (() => {
      const parts = String(window.location.pathname || "/").split("/").filter(Boolean);
      const idx = parts.indexOf("dsh");
      const prefix = idx >= 0 ? "/" + parts.slice(0, idx + 1).join("/") : "";
      return prefix + "/anyshare-api/";
    })();
    const CRED_KEY = "dsh_anyshare_drive_cred";
    const SESS_KEY = "dsh_anyshare_drive_sess";
    // 用户主动点「退出」时置位，避免下次打开又自动登回去（否则永远退不出去）
    const MANUAL_LOGOUT_KEY = "dsh_anyshare_drive_manual_logout";
    // 「添加到新会话」的哨兵值，不能和真实 sessionId 冲突
    const NEW_SESSION = "__new_session__";
    // 由 apply(ctx) 注入的 DSH 服务引用（模块级容器，组件内直接读）
    // conversation 是 Cordis Service（super(ctx, "conversation")），必须在
    // exports.inject 声明后才能按依赖顺序拿到；根 ctx 与 session scope 均可能持有。
    const DSH_REF = { ctx: null, conversation: null };

    // ---------- storage ----------
    function lsGet(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } }
    function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
    function lsDel(k) { try { localStorage.removeItem(k); } catch {} }

    // ---------- session expiry ----------
    // AnyShare 登录返回 { token, expires }，expires 是「有效期秒数」（实测 3600 = 1 小时），
    // 不是绝对时间戳。登录时把绝对到期时刻存进 sess.expireAt，之后靠它判断是否过期。
    // 另外 AnyShare 的 doclibs 接口在 token 失效时仍返回 {ok:true, personal:[],...}，
    // 无法据此判断失效 —— 所以必须靠本地时间 + 主动探活双保险。
    function expireAtOf(sess) {
      if (!sess) return 0;
      if (Number.isFinite(sess.expireAt) && sess.expireAt > 0) return sess.expireAt;
      // 兼容旧数据：只有 expires（秒）没有 expireAt 时，按登录时刻推算
      const sec = Number(sess.expires);
      if (Number.isFinite(sec) && sec > 0) return (Number(sess.loginAt) || Date.now()) + sec * 1000;
      return 0;
    }
    function isSessionExpired(sess, skewMs = 30000) {
      const at = expireAtOf(sess);
      if (!at) return false; // 无过期信息时不主动判失效，交给接口错误兜底
      return Date.now() >= at - skewMs;
    }
    // AnyShare 失效时的报错关键词（实测："TokenID 格式错误"）
    const AUTH_ERR_RE = /TokenID|token.*(失效|过期|无效|错误)|登录态|未登录|重新登录|authentication/i;

    // ---------- API ----------
    async function api(action, body) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 180000);
      try {
        const r = await fetch(API_BASE + action, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body || {}),
          signal: ctrl.signal,
        });
        const text = await r.text();
        try { return JSON.parse(text); }
        catch {
          if (text.trimStart().startsWith("<")) {
            return { ok: false, authExpired: true, error: "DSH 登录态已失效，请用最新 token 重新打开页面" };
          }
          return { ok: false, error: "服务返回非 JSON: " + text.slice(0, 120) };
        }
      } catch (e) {
        return { ok: false, error: "请求失败: " + (e?.message || String(e)) };
      } finally { clearTimeout(timer); }
    }

    // 包装：把「TokenID 失效」这类错误统一标记为 authExpired，供上层统一处理
    async function apiAuth(action, body) {
      const r = await api(action, body);
      if (r && r.ok === false && !r.authExpired && AUTH_ERR_RE.test(String(r.error || ""))) {
        return Object.assign({}, r, { authExpired: true });
      }
      return r;
    }

    // 静默探活：用最小代价的接口验证 token 是否仍有效。
    // doclibs 失效时也返回 ok:true，不可用；search 会明确报 TokenID 错误，故选它。
    async function probeSession(sess) {
      if (!sess || !sess.uid || !sess.token) return false;
      if (isSessionExpired(sess)) return false;
      const r = await apiAuth("search", {
        uid: sess.uid, token: sess.token,
        keys: "__health_probe__", rows: 1, start: 0, keysfields: ["basename"],
      });
      if (r && r.authExpired) return false;
      return true; // 其它错误（如无结果）说明 token 本身有效
    }

    // ---------- silent re-login（「永久在线」的核心）----------
    // 爱数 token 有效期硬性 3600 秒，到期必须换新的。实测多次 getnew
    // 生成的多个 token 可以同时有效（不会互相踢），所以可以用保存的密码
    // 在到期前静默换一张新 token，用户完全无感。
    // 前提：用户勾选了「记住密码」——没有密码就没法续。
    // 并发去重：多个 tick / 多个组件同时触发时只发一次请求。
    let silentLoginPromise = null;
    async function trySilentLogin() {
      if (silentLoginPromise) return silentLoginPromise;
      // 用户主动退出过：不自动登回去
      if (lsGet(MANUAL_LOGOUT_KEY)) return null;
      silentLoginPromise = (async () => {
        const cred = lsGet(CRED_KEY);
        if (!cred || !cred.account || !cred.password) return null;
        try {
          const r = await api("login", { account: cred.account, password: cred.password });
          if (!r || !r.ok || !r.token) return null;
          const ttl = Number(r.expires);
          return {
            uid: r.uid,
            token: r.token,
            expires: r.expires,
            account: cred.account,
            loginAt: Date.now(),
            expireAt: Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 1000 : 0,
          };
        } catch {
          return null;
        }
      })();
      try {
        return await silentLoginPromise;
      } finally {
        silentLoginPromise = null;
      }
    }

    // ---------- helpers ----------
    function fmtSize(n) {
      if (n === undefined || n === null || n < 0) return "—";
      if (n < 1024) return n + " B";
      if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
      if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
      return (n / 1073741824).toFixed(2) + " GB";
    }
    function fmtTime(us) {
      if (!us || us < 0) return "—";
      const ms = us > 1e12 ? us / 1000 : us;
      const d = new Date(ms);
      if (isNaN(d.getTime())) return "—";
      const p = (x) => String(x).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    function extOf(name) { return (name || "").split(".").pop().toLowerCase(); }
    function docExt(doc) {
      const e = String(doc?.ext || "").replace(/^\./, "").toLowerCase();
      return e || extOf(doc?.basename || doc?.name || "");
    }
    const IMG_EXT = ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico"];
    const TXT_EXT = ["txt", "md", "json", "xml", "log", "ini", "yaml", "yml", "sql", "py", "js", "ts",
      "java", "c", "cpp", "h", "sh", "bat", "properties", "conf", "csv", "cs", "cfg"];

    function fileMeta(name, forcedExt) {
      const ext = (forcedExt ? String(forcedExt).replace(/^\./, "").toLowerCase() : "") || extOf(name);
      if (IMG_EXT.includes(ext)) return { icon: "image", color: "#10b981", label: ext.toUpperCase() };
      if (ext === "pdf") return { icon: "pdf", color: "#ef4444", label: "PDF" };
      if (["xlsx", "xls", "xlsm", "csv"].includes(ext)) return { icon: "sheet", color: "#16a34a", label: "EXCEL" };
      if (["docx"].includes(ext)) return { icon: "word", color: "#2563eb", label: "WORD" };
      if (["doc"].includes(ext)) return { icon: "word", color: "#2563eb", label: "DOC" };
      if (["ppt", "pptx"].includes(ext)) return { icon: "ppt", color: "#ea580c", label: "PPT" };
      if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return { icon: "zip", color: "#d97706", label: "压缩" };
      if (["mp4", "avi", "mov", "mkv", "flv"].includes(ext)) return { icon: "video", color: "#8b5cf6", label: "视频" };
      if (["mp3", "wav", "flac", "aac"].includes(ext)) return { icon: "audio", color: "#ec4899", label: "音频" };
      if (TXT_EXT.includes(ext)) return { icon: "text", color: "#64748b", label: ext ? ext.toUpperCase() : "文本" };
      if (["html", "htm"].includes(ext)) return { icon: "html", color: "#f59e0b", label: "HTML" };
      return { icon: "file", color: "#94a3b8", label: ext ? ext.toUpperCase() : "文件" };
    }
    function inlineKind(name, forcedExt) {
      const ext = (forcedExt ? String(forcedExt).replace(/^\./, "").toLowerCase() : "") || extOf(name);
      if (IMG_EXT.includes(ext)) return "image";
      if (ext === "pdf") return "pdf";
      if (["xlsx", "xls", "xlsm", "csv"].includes(ext)) return "xlsx";
      if (ext === "docx") return "docx";
      if (TXT_EXT.includes(ext)) return "text";
      if (["html", "htm"].includes(ext)) return "html";
      return "download";
    }
    function mimeOf(name, forcedExt) {
      const ext = (forcedExt ? String(forcedExt).replace(/^\./, "").toLowerCase() : "") || extOf(name);
      if (ext === "pdf") return "application/pdf";
      if (ext === "png") return "image/png";
      if (["jpg", "jpeg"].includes(ext)) return "image/jpeg";
      if (ext === "gif") return "image/gif";
      if (ext === "bmp") return "image/bmp";
      if (ext === "webp") return "image/webp";
      if (ext === "svg") return "image/svg+xml";
      if (["xlsx", "xlsm"].includes(ext)) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      if (ext === "xls") return "application/vnd.ms-excel";
      if (ext === "csv") return "text/csv;charset=utf-8";
      if (ext === "docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      if (ext === "doc") return "application/msword";
      if (TXT_EXT.includes(ext)) return "text/plain;charset=utf-8";
      if (["html", "htm"].includes(ext)) return "text/html;charset=utf-8";
      return "application/octet-stream";
    }
    function b64ToBytes(b64) {
      const bin = atob(String(b64 || ""));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    // BOM -> UTF-16 byte pattern -> strict UTF-8 -> GB18030 fallback.
    function decodeText(bytes) {
      const b = bytes || new Uint8Array();
      if (!b.length) return "";
      if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return new TextDecoder("utf-8").decode(b.subarray(3));
      if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder("utf-16le").decode(b.subarray(2));
      if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder("utf-16be").decode(b.subarray(2));
      const sample = b.subarray(0, Math.min(b.length, 2048));
      let zeros = 0, odd = 0, even = 0;
      for (let i = 0; i < sample.length; i++) {
        if (sample[i] === 0) { zeros++; if (i % 2) odd++; else even++; }
      }
      if (zeros > sample.length * 0.2) {
        try { return new TextDecoder(odd >= even ? "utf-16le" : "utf-16be").decode(b); } catch (e) {}
      }
      try { return new TextDecoder("utf-8", { fatal: true }).decode(b); }
      catch (e) {
        try { return new TextDecoder("gb18030").decode(b); }
        catch (e2) { return new TextDecoder("utf-8").decode(b); }
      }
    }
    function escapeHtml(s) {
      return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    const loadedLibs = {};
    function loadScript(src) {
      if (!loadedLibs[src]) {
        loadedLibs[src] = new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.src = src;
          s.onload = () => resolve();
          s.onerror = () => { delete loadedLibs[src]; reject(new Error("预览组件加载失败")); };
          document.head.appendChild(s);
        });
      }
      return loadedLibs[src];
    }

    // ---------- design tokens ----------
    const C = {
      brand: "#2563eb",
      brandHover: "#1d4ed8",
      brandSoft: "#eff6ff",
      ink: "#0f172a",
      ink2: "#475569",
      ink3: "#94a3b8",
      line: "#e2e8f0",
      lineSoft: "#f1f5f9",
      bg: "#ffffff",
      bgSoft: "#f8fafc",
      danger: "#dc2626",
      dangerSoft: "#fef2f2",
      ok: "#16a34a",
      okSoft: "#f0fdf4",
      warn: "#d97706",
      warnSoft: "#fffbeb",
    };
    const FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
    const MONO = 'ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace';

    const S = {
      root: {
        display: "flex", flexDirection: "column", height: "100%", minHeight: 0,
        background: C.bgSoft, color: C.ink, fontFamily: FONT, fontSize: 13,
      },
      /* ---- header ---- */
      header: {
        display: "flex", alignItems: "center", gap: 10, padding: "0 16px",
        height: 52, background: C.bg, borderBottom: `1px solid ${C.line}`, flexShrink: 0,
      },
      brandMark: {
        width: 28, height: 28, borderRadius: 8, display: "grid", placeItems: "center",
        background: `linear-gradient(135deg,${C.brand},#7c3aed)`, color: "#fff", flexShrink: 0,
      },
      brandText: { fontSize: 14, fontWeight: 700, letterSpacing: 0.2 },
      chip: {
        display: "inline-flex", alignItems: "center", gap: 6, height: 26, padding: "0 10px",
        borderRadius: 999, background: C.bgSoft, border: `1px solid ${C.line}`,
        color: C.ink2, fontSize: 12, whiteSpace: "nowrap",
      },
      spacer: { flex: 1 },
      /* ---- buttons ---- */
      btn: {
        display: "inline-flex", alignItems: "center", gap: 6, height: 32, padding: "0 13px",
        border: "none", borderRadius: 8, background: C.brand, color: "#fff",
        fontSize: 12.5, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap",
        transition: "background .15s,box-shadow .15s",
      },
      btnGhost: {
        display: "inline-flex", alignItems: "center", gap: 6, height: 32, padding: "0 13px",
        border: `1px solid ${C.line}`, borderRadius: 8, background: C.bg, color: C.ink2,
        fontSize: 12.5, fontWeight: 500, cursor: "pointer", whiteSpace: "nowrap",
        transition: "background .15s,border-color .15s,color .15s",
      },
      btnSm: {
        display: "inline-flex", alignItems: "center", gap: 5, height: 26, padding: "0 9px",
        border: `1px solid ${C.line}`, borderRadius: 6, background: C.bg, color: C.brand,
        fontSize: 12, fontWeight: 500, cursor: "pointer", whiteSpace: "nowrap",
      },
      btnDangerSm: {
        display: "inline-flex", alignItems: "center", gap: 5, height: 26, padding: "0 10px",
        border: "none", borderRadius: 6, background: C.dangerSoft, color: C.danger,
        fontSize: 12, fontWeight: 500, cursor: "pointer", whiteSpace: "nowrap",
      },
      iconBtn: {
        width: 28, height: 28, display: "grid", placeItems: "center", border: `1px solid ${C.line}`,
        borderRadius: 7, background: C.bg, color: C.ink2, cursor: "pointer", padding: 0, flexShrink: 0,
        fontSize: 14, lineHeight: 1,
      },
      /* ---- inputs ---- */
      input: {
        width: "100%", boxSizing: "border-box", height: 34, padding: "0 11px",
        border: `1px solid ${C.line}`, borderRadius: 8, fontSize: 13,
        background: C.bg, color: C.ink, outline: "none", transition: "border-color .15s,box-shadow .15s",
      },
      label: { display: "block", fontSize: 12, fontWeight: 500, color: C.ink2, margin: "0 0 6px" },
      /* ---- layout ---- */
      body: { flex: 1, minHeight: 0, display: "flex", overflow: "hidden" },
      side: {
        width: 232, flexShrink: 0, background: C.bg, borderRight: `1px solid ${C.line}`,
        display: "flex", flexDirection: "column", overflow: "hidden",
      },
      sideScroll: { flex: 1, overflowY: "auto", padding: "10px 8px 16px" },
      sideHead: {
        padding: "12px 14px 6px", fontSize: 11, fontWeight: 700, color: C.ink3,
        letterSpacing: 0.6,
      },
      libItem: (active) => ({
        display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", borderRadius: 8,
        cursor: "pointer", marginBottom: 2, fontSize: 13,
        background: active ? C.brandSoft : "transparent",
        color: active ? C.brand : C.ink,
        fontWeight: active ? 600 : 400,
      }),
      main: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", overflow: "hidden" },
      /* ---- toolbar ---- */
      toolbar: {
        display: "flex", alignItems: "center", gap: 8, padding: "10px 16px",
        background: C.bg, borderBottom: `1px solid ${C.line}`, flexShrink: 0, flexWrap: "wrap",
      },
      crumb: {
        display: "flex", alignItems: "center", gap: 3, flexWrap: "wrap",
        fontSize: 12.5, color: C.ink2, minWidth: 0,
      },
      crumbLink: { color: C.ink2, cursor: "pointer", padding: "2px 5px", borderRadius: 5 },
      crumbLast: { color: C.ink, fontWeight: 600, padding: "2px 5px" },
      crumbSep: { color: C.ink3, fontSize: 11 },
      /* ---- table ---- */
      tableWrap: { flex: 1, overflow: "auto", padding: "12px 16px 24px" },
      table: { width: "100%", borderCollapse: "separate", borderSpacing: 0, background: C.bg, borderRadius: 10, overflow: "hidden", boxShadow: "0 1px 2px rgba(15,23,42,.05)" },
      th: {
        textAlign: "left", padding: "9px 14px", fontSize: 11.5, fontWeight: 600, color: C.ink3,
        background: C.bgSoft, borderBottom: `1px solid ${C.line}`, whiteSpace: "nowrap",
      },
      td: { padding: "9px 14px", borderBottom: `1px solid ${C.lineSoft}`, verticalAlign: "middle" },
      row: { cursor: "default", transition: "background .12s" },
      nameCell: { display: "flex", alignItems: "center", gap: 9, minWidth: 0 },
      nameText: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: C.ink, fontWeight: 450 },
      badge: (color) => ({
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        minWidth: 34, height: 20, padding: "0 5px", borderRadius: 4, flexShrink: 0,
        background: color + "14", color, fontSize: 9.5, fontWeight: 700, letterSpacing: 0.3,
      }),
      /* ---- states ---- */
      empty: { padding: "56px 24px", textAlign: "center", color: C.ink3 },
      emptyIcon: { fontSize: 40, marginBottom: 12, opacity: 0.55 },
      emptyTitle: { fontSize: 13.5, fontWeight: 600, color: C.ink2, marginBottom: 5 },
      emptyHint: { fontSize: 12, color: C.ink3, lineHeight: 1.7 },
      msg: (kind) => {
        const map = {
          err: { bg: C.dangerSoft, fg: "#b91c1c", bd: "#fecaca" },
          ok: { bg: C.okSoft, fg: "#15803d", bd: "#bbf7d0" },
          info: { bg: C.brandSoft, fg: "#1e40af", bd: "#bfdbfe" },
          warn: { bg: C.warnSoft, fg: "#b45309", bd: "#fde68a" },
        };
        const t = map[kind] || map.info;
        return {
          display: "flex", alignItems: "center", gap: 7, margin: "0 0 12px",
          padding: "8px 12px", borderRadius: 8, fontSize: 12,
          background: t.bg, color: t.fg, border: `1px solid ${t.bd}`, lineHeight: 1.5,
        };
      },
      spin: {
        display: "inline-block", width: 13, height: 13, border: "2px solid #cbd5e1",
        borderTopColor: C.brand, borderRadius: "50%", animation: "ad-spin .7s linear infinite",
        flexShrink: 0,
      },
      /* ---- modal ---- */
      mask: {
        position: "fixed", inset: 0, background: "rgba(15,23,42,.5)", zIndex: 2147483000,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 20,
      },
      modal: {
        width: "min(520px,96vw)", background: C.bg, borderRadius: 14, overflow: "hidden",
        boxShadow: "0 24px 64px rgba(15,23,42,.28)", display: "flex", flexDirection: "column",
      },
      modalHead: {
        display: "flex", alignItems: "center", gap: 9, padding: "15px 18px",
        borderBottom: `1px solid ${C.line}`,
      },
      modalTitle: { fontSize: 14, fontWeight: 700, flex: 1 },
      modalBody: { padding: "16px 18px" },
      modalFoot: {
        display: "flex", justifyContent: "flex-end", gap: 8, padding: "12px 18px",
        borderTop: `1px solid ${C.line}`, background: C.bgSoft,
      },
      /* ---- preview ---- */
      pvMask: {
        position: "fixed", inset: 0, background: "rgba(15,23,42,.62)", zIndex: 2147483001,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 18,
      },
      pvBox: (max, size) => Object.assign({
        width: max ? "98vw" : (size?.w ? size.w + "px" : "min(1180px,96vw)"),
        height: max ? "97vh" : (size?.h ? size.h + "px" : "min(880px,93vh)"),
        background: C.bg, borderRadius: max ? 6 : 14, display: "flex", flexDirection: "column",
        overflow: "hidden", boxShadow: "0 28px 70px rgba(15,23,42,.35)", position: "relative",
      }, max ? {} : { minWidth: 420, minHeight: 320 }),
      /* ---- resize handles ---- */
      handle: (dir) => {
        const base = { position: "absolute", zIndex: 10, userSelect: "none" };
        const t = 7;
        const map = {
          n: { top: 0, left: 0, right: 0, height: t, cursor: "ns-resize" },
          s: { bottom: 0, left: 0, right: 0, height: t, cursor: "ns-resize" },
          w: { top: 0, bottom: 0, left: 0, width: t, cursor: "ew-resize" },
          e: { top: 0, bottom: 0, right: 0, width: t, cursor: "ew-resize" },
          nw: { top: 0, left: 0, width: 15, height: 15, cursor: "nwse-resize" },
          ne: { top: 0, right: 0, width: 15, height: 15, cursor: "nesw-resize" },
          sw: { bottom: 0, left: 0, width: 15, height: 15, cursor: "nesw-resize" },
          se: { bottom: 0, right: 0, width: 15, height: 15, cursor: "nwse-resize" },
        };
        return Object.assign(base, map[dir]);
      },
      pvHead: {
        display: "flex", alignItems: "center", gap: 8, padding: "9px 14px",
        borderBottom: `1px solid ${C.line}`, background: C.bg, flexShrink: 0,
        cursor: "default",
      },
      pvTitle: { fontSize: 13, fontWeight: 600, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
      pvBody: { flex: 1, minHeight: 0, overflow: "auto", background: "#eef2f7", position: "relative" },
      zoomBar: {
        display: "flex", alignItems: "center", gap: 2, padding: "2px 4px",
        border: `1px solid ${C.line}`, borderRadius: 7, background: C.bg,
      },
      zoomBtn: {
        width: 24, height: 24, display: "grid", placeItems: "center", border: "none",
        background: "transparent", color: C.ink2, cursor: "pointer", borderRadius: 5,
        fontSize: 13, lineHeight: 1, padding: 0,
      },
      zoomVal: { minWidth: 42, textAlign: "center", fontSize: 11.5, color: C.ink2, fontVariantNumeric: "tabular-nums" },
      doc: { background: "#fff", color: C.ink, fontSize: 13, lineHeight: 1.75, padding: "28px 34px", minHeight: "100%", transformOrigin: "top left" },
    };

    function ensureStyle() {
      if (document.getElementById("ad-style")) return;
      const el = document.createElement("style");
      el.id = "ad-style";
      el.textContent = `
@keyframes ad-spin{to{transform:rotate(360deg)}}
.ad-scroll::-webkit-scrollbar{width:9px;height:9px}
.ad-scroll::-webkit-scrollbar-thumb{background:#cbd5e1;border-radius:9px;border:2px solid transparent;background-clip:content-box}
.ad-scroll::-webkit-scrollbar-thumb:hover{background:#94a3b8;background-clip:content-box}
.ad-scroll::-webkit-scrollbar-track{background:transparent}
.ad-row:hover{background:#f8fafc !important}
.ad-lib:hover{background:#f8fafc !important}
.ad-btn:hover{background:${C.brandHover} !important}
.ad-ghost:hover{background:#f8fafc !important;border-color:#cbd5e1 !important;color:${C.ink} !important}
.ad-sm:hover{background:${C.brandSoft} !important;border-color:#bfdbfe !important}
.ad-icon:hover{background:#f1f5f9 !important;color:${C.ink} !important}
.ad-zoom:hover{background:#f1f5f9 !important}
.ad-crumb:hover{background:#f1f5f9 !important}
/* ===== Word-like rich-text paper view (docx) ===== */
.ad-paper-wrap{background:#eef2f7;padding:26px 16px;min-height:100%;display:flex;justify-content:center}
.ad-paper{
  background:#fff;width:100%;max-width:860px;min-height:100%;
  padding:64px 72px 72px;box-sizing:border-box;
  box-shadow:0 1px 3px rgba(15,23,42,.08),0 8px 28px rgba(15,23,42,.08);
  border-radius:3px;color:#1f2329;
  font-family:"Times New Roman","Songti SC","SimSun",-apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif;
  font-size:15px;line-height:1.85;letter-spacing:0;word-wrap:break-word;
}
.ad-paper>*:first-child{margin-top:0}
.ad-paper h1{font-size:24px;font-weight:700;margin:30px 0 16px;line-height:1.45;color:#111827;text-align:center}
.ad-paper h2{font-size:19px;font-weight:700;margin:26px 0 13px;line-height:1.5;color:#111827}
.ad-paper h3{font-size:16px;font-weight:700;margin:22px 0 11px;line-height:1.55;color:#111827}
.ad-paper h4{font-size:15px;font-weight:700;margin:18px 0 9px;color:#111827}
.ad-paper p{margin:10px 0;text-align:justify}
.ad-paper strong,.ad-paper b{font-weight:700;color:#111827}
.ad-paper em,.ad-paper i{font-style:italic}
.ad-paper u{text-decoration:underline;text-underline-offset:2px}
.ad-paper a{color:#1a6dff;text-decoration:none;border-bottom:1px solid rgba(26,109,255,.35)}
.ad-paper a:hover{border-bottom-color:#1a6dff}
.ad-paper table{border-collapse:collapse;width:100%;margin:16px 0 22px;font-size:13.5px;line-height:1.7;table-layout:auto}
.ad-paper td,.ad-paper th{
  border:1px solid #b8c0cc;padding:7px 11px;text-align:left;vertical-align:top;
  word-break:break-word;min-width:60px;
}
.ad-paper th{background:#f2f5f9;font-weight:700;color:#1f2329}
.ad-paper tr:nth-child(even) td{background:#fafbfc}
.ad-paper img{max-width:100%;height:auto;display:block;margin:14px auto;border-radius:2px}
.ad-paper ul,.ad-paper ol{margin:10px 0;padding-left:30px}
.ad-paper li{margin:5px 0;line-height:1.85}
.ad-paper blockquote{
  margin:14px 0;padding:8px 16px;border-left:3px solid #cbd5e1;
  background:#f8fafc;color:#475569;
}
.ad-paper hr{border:none;border-top:1px solid #e2e8f0;margin:22px 0}
.ad-paper code{
  font-family:${MONO};font-size:12.5px;background:#f1f5f9;
  padding:1px 5px;border-radius:4px;color:#b91c1c;
}
.ad-paper pre{
  font-family:${MONO};font-size:12.5px;background:#f8fafc;border:1px solid #e2e8f0;
  border-radius:6px;padding:12px 14px;overflow:auto;line-height:1.65;
}
/* sheet (xlsx) titles */
.ad-sheet-title{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;color:#334155;
  margin:22px 0 10px;padding:8px 12px;background:#f1f5f9;border-radius:7px;border-left:3px solid ${C.brand}}
.ad-sheet-title:first-child{margin-top:0}
.ad-sheet-wrap{background:#fff;padding:22px 24px;min-height:100%}
.ad-sheet-wrap table{border-collapse:collapse;font-size:12px;margin-bottom:22px}
.ad-sheet-wrap td,.ad-sheet-wrap th{border:1px solid #d8dee9;padding:4px 8px;text-align:left;white-space:nowrap;vertical-align:top}
.ad-sheet-wrap th{background:#f1f5f9;font-weight:600;color:#334155}
.ad-pre{margin:0;padding:22px 26px;white-space:pre-wrap;word-break:break-word;
  font-family:${MONO};font-size:12.5px;line-height:1.72;color:#1e293b;background:#fff}
.ad-resize-hint{position:absolute;right:2px;bottom:2px;width:16px;height:16px;pointer-events:none;opacity:.45;
  background:linear-gradient(135deg,transparent 45%,#94a3b8 45%,#94a3b8 55%,transparent 55%,
  transparent 68%,#94a3b8 68%,#94a3b8 78%,transparent 78%);border-bottom-right-radius:12px}
.ad-file-hint{display:flex;flex-direction:column;align-items:center;justify-content:center;
  gap:14px;height:100%;padding:60px 24px;text-align:center;color:${C.ink2};background:#fff}
.ad-file-hint .icon{font-size:52px;opacity:.5}
.ad-file-hint .title{font-size:14px;font-weight:600;color:${C.ink}}
.ad-file-hint .desc{font-size:12.5px;color:${C.ink3};line-height:1.8;max-width:420px}
`;
      document.head.appendChild(el);
    }
    ensureStyle();

    // ---------- icons ----------
    const ICONS = {
      folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
      search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35",
      up: "M12 19V5M5 12l7-7 7 7",
      folderPlus: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v6M9 14h6",
      back: "M19 12H5M12 19l-7-7 7-7",
      home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z",
      refresh: "M21 12a9 9 0 1 1-3-6.7M21 3v6h-6",
      close: "M18 6 6 18M6 6l12 12",
      download: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3",
      minus: "M5 12h14",
      plus: "M12 5v14M5 12h14",
      fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
      maximize: "M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3",
      user: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
      users: "M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
      cloud: "M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z",
      check: "M20 6 9 17l-5-5",
      alert: "M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
      info: "M12 16v-4M12 8h.01M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z",
      upload: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12",
      logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
      file: "M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM13 2v7h7",
      chat: "M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8z",
      send: "M22 2 11 13M22 2l-7 20-4-9-9-4z",
    };
    function Icon({ name, size = 16, color }) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 24 24", fill: "none",
        stroke: color || "currentColor", strokeWidth: 1.9, strokeLinecap: "round",
        strokeLinejoin: "round", "aria-hidden": "true", style: { flexShrink: 0 },
      }, h("path", { d: ICONS[name] || ICONS.file }));
    }

    function Spinner() { return h("span", { style: S.spin }); }

    function Btn({ children, onClick, variant = "primary", disabled, title, style }) {
      const base = variant === "primary" ? S.btn : variant === "sm" ? S.btnSm : variant === "danger" ? S.btnDangerSm : S.btnGhost;
      const cls = variant === "primary" ? "ad-btn" : variant === "sm" ? "ad-sm" : "ad-ghost";
      return h("button", {
        type: "button", title, disabled, className: cls,
        style: Object.assign({}, base, disabled ? { opacity: 0.5, cursor: "not-allowed" } : {}, style || {}),
        onClick: disabled ? undefined : onClick,
      }, children);
    }

    function Msg({ kind = "info", children }) {
      const icon = kind === "err" || kind === "warn" ? "alert" : kind === "ok" ? "check" : "info";
      return h("div", { style: S.msg(kind) }, h(Icon, { name: icon, size: 13 }), h("span", { style: { flex: 1 } }, children));
    }

    // ---------- login ----------
    function LoginView({ onLogin, notice }) {
      const saved = lsGet(CRED_KEY) || {};
      const [account, setAccount] = useState(saved.account || "");
      const [password, setPassword] = useState(saved.password || "");
      const [remember, setRemember] = useState(!!saved.remember);
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState("");

      async function doLogin() {
        if (!account.trim() || !password) { setErr("请输入账号和密码"); return; }
        setBusy(true); setErr("");
        const r = await api("login", { account: account.trim(), password });
        setBusy(false);
        if (!r.ok) { setErr(r.error || "登录失败，请检查账号密码"); return; }
        // 登录成功后账号始终记住（下次自动填），避免同事反复输错；
        // 密码只在勾选「记住密码」时落盘，不勾选则只留账号。
        lsSet(CRED_KEY, {
          account: account.trim(),
          password: remember ? password : "",
          remember: !!remember,
        });
        onLogin({ uid: r.uid, token: r.token, expires: r.expires, account: account.trim() });
      }

      return h("div", {
        style: {
          display: "grid", placeItems: "center", height: "100%", padding: 20,
          background: "linear-gradient(160deg,#f8fafc,#eef2ff 55%,#f5f3ff)",
        },
      },
        h("div", { style: { width: "min(380px,100%)" } },
          h("div", { style: { textAlign: "center", marginBottom: 22 } },
            h("div", {
              style: {
                width: 52, height: 52, margin: "0 auto 13px", borderRadius: 15,
                background: `linear-gradient(135deg,${C.brand},#7c3aed)`, display: "grid",
                placeItems: "center", boxShadow: "0 10px 26px rgba(37,99,235,.34)",
              },
            }, h(Icon, { name: "cloud", size: 26, color: "#fff" })),
            h("div", { style: { fontSize: 17, fontWeight: 700, color: C.ink } }, "爱数云盘"),
            h("div", { style: { fontSize: 12, color: C.ink3, marginTop: 5 } }, "AnyShare 5.0 · 统一文档云"),
          ),
          h("div", {
            style: {
              background: C.bg, borderRadius: 14, padding: "22px 20px",
              boxShadow: "0 4px 22px rgba(15,23,42,.08)", border: `1px solid ${C.line}`,
            },
          },
            notice ? h("div", {
              style: {
                display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 15,
                padding: "10px 12px", borderRadius: 9, background: "#FFFBEB",
                border: "1px solid #FDE68A", color: "#92400E", fontSize: 12.5, lineHeight: 1.65,
              },
            },
              h("span", { style: { flexShrink: 0, marginTop: 1 } }, h(Icon, { name: "alert", size: 13 })),
              h("span", { style: { flex: 1 } }, notice),
            ) : null,
            h("label", { style: S.label }, "爱数账号"),
            h("input", {
              style: S.input, value: account, onChange: (e) => setAccount(e.target.value),
              // 关键：爱数账号 ≠ DSH 工号。写清楚，避免同事把 DSH 工号（如 120477）填进来。
              placeholder: "爱数云盘账号，如 tdh（不是 DSH 工号）", autoComplete: "username",
            }),
            h("div", {
              style: {
                marginTop: 5, fontSize: 11.5, color: C.ink3, lineHeight: 1.55,
              },
            }, "提示：请填爱数云盘登录账号，不是 DSH 工号。登录成功后会自动记住。"),
            h("label", { style: Object.assign({}, S.label, { marginTop: 13 }) }, "密码"),
            h("input", {
              style: S.input, type: "password", value: password,
              onChange: (e) => setPassword(e.target.value), placeholder: "请输入密码",
              autoComplete: "current-password", onKeyDown: (e) => { if (e.key === "Enter") doLogin(); },
            }),
            h("label", {
              style: {
                display: "flex", alignItems: "center", gap: 7, marginTop: 14,
                fontSize: 12, color: C.ink2, cursor: "pointer", userSelect: "none",
              },
            },
              h("input", { type: "checkbox", checked: remember, onChange: (e) => setRemember(e.target.checked), style: { accentColor: C.brand } }),
              "记住密码（勾选后到期自动续登，长期免登录）",
            ),
            h("button", {
              type: "button", className: "ad-btn", onClick: doLogin, disabled: busy,
              style: Object.assign({}, S.btn, { width: "100%", height: 38, marginTop: 18, justifyContent: "center", fontSize: 13.5, opacity: busy ? 0.7 : 1 }),
            }, busy ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: 7 } }, h(Spinner), "登录中…") : "登录"),
            err ? h("div", { style: Object.assign({}, S.msg("err"), { marginTop: 12, marginBottom: 0 }) },
              h(Icon, { name: "alert", size: 13 }), h("span", { style: { flex: 1 } }, err)) : null,
          ),
          h("div", { style: { fontSize: 11, color: C.ink3, lineHeight: 1.9, marginTop: 16, textAlign: "center" } },
            "账号保存在本机浏览器；密码仅在勾选后保存", h("br"),
            "密码经 RSA 加密后提交至爱数云盘",
          ),
        ),
      );
    }

    // ---------- preview overlay ----------
    function PreviewOverlay({ sess, doc, onClose }) {
      const [state, setState] = useState({ loading: true, error: "" });
      const [objectUrl, setObjectUrl] = useState("");
      const [text, setText] = useState("");
      const [html, setHtml] = useState("");
      const [zoom, setZoom] = useState(1);
      const [maxed, setMaxed] = useState(false);
      const [size, setSize] = useState(null); // {w,h} after manual resize
      const urlRef = useRef("");
      const boxRef = useRef(null);

      /* 8-direction drag resize on the preview window */
      const dragRef = useRef(null);
      const onHandleDown = useCallback((dir) => (e) => {
        e.preventDefault();
        e.stopPropagation();
        const el = boxRef.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        dragRef.current = { dir, x: e.clientX, y: e.clientY, w: r.width, h: r.height };
        document.body.style.userSelect = "none";
      }, []);

      useEffect(() => {
        function onMove(e) {
          const d = dragRef.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          let w = d.w, h = d.h;
          if (d.dir.includes("e")) w = d.w + dx * 2;   // centered modal: grow both sides
          if (d.dir.includes("w")) w = d.w - dx * 2;
          if (d.dir.includes("s")) h = d.h + dy * 2;
          if (d.dir.includes("n")) h = d.h - dy * 2;
          const maxW = window.innerWidth - 24;
          const maxH = window.innerHeight - 24;
          setSize({
            w: Math.round(Math.min(maxW, Math.max(420, w))),
            h: Math.round(Math.min(maxH, Math.max(320, h))),
          });
        }
        function onUp() {
          if (!dragRef.current) return;
          dragRef.current = null;
          document.body.style.userSelect = "";
        }
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };
      }, []);

      const name = doc?.basename || doc?.name || "文件";
      const fext = docExt(doc);
      const kind = inlineKind(name, fext);
      const meta = fileMeta(name, fext);

      useEffect(() => {
        let alive = true;
        async function load() {
          try {
            const r = await apiAuth("download", { uid: sess.uid, token: sess.token, docid: doc.docid });
            if (!alive) return;
            if (r.authExpired) { setState({ loading: false, error: "登录已失效，请重新登录" }); return; }
            if (!r.ok) { setState({ loading: false, error: r.error || "下载失败" }); return; }
            const bytes = b64ToBytes(r.content);
            const url = URL.createObjectURL(new Blob([bytes], { type: mimeOf(name, fext) }));
            urlRef.current = url;
            setObjectUrl(url);
            if (kind === "text") setText(decodeText(bytes.subarray(0, Math.min(bytes.length, 2 * 1024 * 1024))));
            else if (kind === "xlsx") {
              await loadScript(API_BASE + "vendor/xlsx.full.min.js");
              const wb = window.XLSX.read(bytes, { type: "array" });
              setHtml(wb.SheetNames.map((nm) => {
                const tbl = window.XLSX.utils.sheet_to_html(wb.Sheets[nm]);
                return `<div class="ad-sheet-title">${escapeHtml(nm)}</div>${tbl}`;
              }).join(""));
            } else if (kind === "docx") {
              await loadScript(API_BASE + "vendor/mammoth.browser.min.js");
              const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
              const conv = await window.mammoth.convertToHtml({ arrayBuffer: ab });
              setHtml(conv.value);
            }
            if (alive) setState({ loading: false, error: "" });
          } catch (e) {
            if (alive) setState({ loading: false, error: "预览失败：" + (e?.message || String(e)) });
          }
        }
        load();
        return () => { alive = false; if (urlRef.current) URL.revokeObjectURL(urlRef.current); };
      }, [doc.docid]);

      useEffect(() => {
        function onKey(e) {
          if (e.key === "Escape") onClose();
          else if (e.key === "+" || e.key === "=") setZoom((z) => Math.min(4, +(z + 0.15).toFixed(2)));
          else if (e.key === "-") setZoom((z) => Math.max(0.25, +(z - 0.15).toFixed(2)));
          else if (e.key === "0") setZoom(1);
        }
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [onClose]);

      const zoomable = kind === "pdf" || kind === "image" || kind === "xlsx" || kind === "docx" || kind === "text";

      let content = null;
      if (state.loading) {
        content = h("div", { style: { display: "flex", alignItems: "center", justifyContent: "center", gap: 9, height: "100%", color: C.ink2, fontSize: 13, background: "#fff" } },
          h(Spinner), "正在加载文件…");
      } else if (state.error) {
        content = h("div", { style: { padding: 44, textAlign: "center", background: "#fff", height: "100%" } },
          h("div", { style: { fontSize: 40, marginBottom: 12, opacity: 0.6 } }, "⚠️"),
          h("div", { style: { color: C.danger, fontSize: 13 } }, state.error));
      } else if (kind === "image") {
        content = h("div", { style: { display: "grid", placeItems: "center", minHeight: "100%", padding: 18, background: "#f1f5f9" } },
          h("img", {
            src: objectUrl, alt: name,
            style: { maxWidth: "100%", transform: `scale(${zoom})`, transformOrigin: "center", transition: "transform .12s" },
          }));
      } else if (kind === "pdf") {
        content = h("div", { style: { width: "100%", height: "100%", overflow: "auto", background: "#f1f5f9" } },
          h("iframe", { src: objectUrl + "#zoom=" + Math.round(zoom * 100), title: name, style: { width: "100%", height: "100%", border: "none", background: "#fff" } }));
      } else if (kind === "html") {
        content = h("iframe", { src: objectUrl, title: name, sandbox: "", style: { width: "100%", height: "100%", border: "none", background: "#fff" } });
      } else if (kind === "text") {
        content = h("pre", { className: "ad-pre", style: { fontSize: 12.5 * zoom, lineHeight: 1.72 } }, text);
      } else if (kind === "xlsx" || kind === "docx") {
        content = h("div", { className: kind === "docx" ? "ad-paper-wrap" : "ad-sheet-wrap" },
          h("div", {
            className: kind === "docx" ? "ad-paper" : null,
            style: { zoom: zoom },
            dangerouslySetInnerHTML: { __html: html },
          }));
      } else {
        content = h("div", { className: "ad-file-hint" },
          h("div", { className: "icon" }, "📦"),
          h("div", { className: "title" }, (meta.label || "该格式") + " 暂不支持内嵌预览"),
          h("div", { className: "desc" }, "可以点击右上角「下载」用本机程序打开，或到爱数网页端预览。"),
          objectUrl ? h("a", {
            href: objectUrl, download: name,
            style: Object.assign({}, S.btn, { textDecoration: "none", marginTop: 6 }),
          }, h(Icon, { name: "download", size: 14 }), "下载文件") : null);
      }

      return h("div", { style: S.pvMask, onClick: onClose },
        h("div", { ref: boxRef, style: S.pvBox(maxed, size), onClick: (e) => e.stopPropagation() },
          // 8 drag handles (hidden in fullscreen)
          maxed ? null : ["n", "s", "w", "e", "nw", "ne", "sw", "se"].map((dir) =>
            h("div", {
              key: "rh-" + dir,
              style: S.handle(dir),
              onMouseDown: onHandleDown(dir),
              title: "拖动调整大小",
            })),
          h("div", { style: S.pvHead },
            h("div", { style: S.badge(meta.color) }, meta.label),
            h("div", { style: S.pvTitle, title: name }, name),
            zoomable ? h("div", { style: S.zoomBar },
              h("button", { type: "button", className: "ad-zoom", style: S.zoomBtn, title: "缩小 (-)", onClick: () => setZoom((z) => Math.max(0.25, +(z - 0.15).toFixed(2))) }, h(Icon, { name: "minus", size: 13 })),
              h("span", { style: S.zoomVal }, Math.round(zoom * 100) + "%"),
              h("button", { type: "button", className: "ad-zoom", style: S.zoomBtn, title: "放大 (+)", onClick: () => setZoom((z) => Math.min(4, +(z + 0.15).toFixed(2))) }, h(Icon, { name: "plus", size: 13 })),
              h("button", { type: "button", className: "ad-zoom", style: S.zoomBtn, title: "重置 (0)", onClick: () => setZoom(1) }, h(Icon, { name: "fit", size: 13 })),
            ) : null,
            h("button", { type: "button", className: "ad-icon", style: S.iconBtn, title: maxed ? "还原" : "全屏", onClick: () => setMaxed(!maxed) }, h(Icon, { name: "maximize", size: 13 })),
            objectUrl ? h("a", {
              href: objectUrl, download: name, className: "ad-ghost",
              style: Object.assign({}, S.btnGhost, { height: 28, textDecoration: "none" }),
            }, h(Icon, { name: "download", size: 13 }), "下载") : null,
            h("button", { type: "button", className: "ad-icon", style: S.iconBtn, title: "关闭 (Esc)", onClick: onClose }, h(Icon, { name: "close", size: 14 })),
          ),
          h("div", { style: S.pvBody, className: "ad-scroll" }, content),
          maxed ? null : h("div", { className: "ad-resize-hint" }),
        ),
      );
    }

    // ---------- modal ----------
    function Modal({ title, icon, children, onClose, footer }) {
      return h("div", { style: S.mask, onClick: onClose },
        h("div", { style: S.modal, onClick: (e) => e.stopPropagation() },
          h("div", { style: S.modalHead },
            icon ? h("span", { style: { color: C.brand, display: "flex" } }, h(Icon, { name: icon, size: 16 })) : null,
            h("div", { style: S.modalTitle }, title),
            h("button", { type: "button", className: "ad-icon", style: S.iconBtn, onClick: onClose }, h(Icon, { name: "close", size: 13 }))),
          h("div", { style: S.modalBody }, children),
          footer ? h("div", { style: S.modalFoot }, footer) : null,
        ),
      );
    }

    // ---------- file table ----------
    function FileTable({ dirs, files, onEnter, onPreview, loading, emptyHint, selected, onToggle, onToggleAll, selectable = true }) {
      if (loading) {
        return h("div", { style: S.empty },
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 9, color: C.ink2 } }, h(Spinner), "加载中…"));
      }
      if ((!dirs || !dirs.length) && (!files || !files.length)) {
        return h("div", { style: S.empty },
          h("div", { style: S.emptyIcon }, "📂"),
          h("div", { style: S.emptyTitle }, "这里还没有内容"),
          h("div", { style: S.emptyHint }, emptyHint || "用上方工具栏新建文件夹，或上传文件 / 文件夹"));
      }
      const rows = [];
      // 文件夹排在文件前面（与资源管理器一致）
      (dirs || []).forEach((d, i) => rows.push({ type: "dir", data: d, key: "d" + (d.docid || i) }));
      (files || []).forEach((f, i) => rows.push({ type: "file", data: f, key: "f" + (f.docid || i) }));

      const fileKeys = rows.filter((r) => r.type === "file").map((r) => r.data.docid).filter(Boolean);
      const allChecked = selectable && fileKeys.length > 0 && fileKeys.every((k) => selected?.has(k));
      const someChecked = selectable && fileKeys.some((k) => selected?.has(k));

      return h("table", { style: S.table },
        h("thead", null, h("tr", null,
          selectable ? h("th", { style: Object.assign({}, S.th, { width: 40, textAlign: "center" }) },
            h("input", {
              type: "checkbox", checked: allChecked,
              ref: (el) => { if (el) el.indeterminate = someChecked && !allChecked; },
              onChange: () => onToggleAll && onToggleAll(fileKeys),
              style: { accentColor: C.brand, cursor: "pointer", width: 14, height: 14 },
              title: allChecked ? "取消全选" : "全选本页",
            })) : null,
          h("th", { style: Object.assign({}, S.th, { width: selectable ? "44%" : "56%" }) }, "名称"),
          h("th", { style: Object.assign({}, S.th, { width: 96 }) }, "类型"),
          h("th", { style: Object.assign({}, S.th, { width: 100, textAlign: "right" }) }, "大小"),
          h("th", { style: Object.assign({}, S.th, { width: 150 }) }, "修改时间"),
          h("th", { style: Object.assign({}, S.th, { width: 78, textAlign: "right" }) }, "操作"),
        )),
        h("tbody", null, rows.map((r) => {
          const nm = r.data.basename || r.data.name || "(未命名)";
          const isDir = r.type === "dir";
          const m = isDir
            ? { label: "文件夹", color: "#f59e0b" }
            : fileMeta(nm, docExt(r.data));
          const checked = !!selected?.has(r.data.docid);
          return h("tr", {
            key: r.key, className: "ad-row",
            style: Object.assign({}, S.row, checked ? { background: "#eff6ff" } : {}),
            onDoubleClick: () => (isDir ? onEnter(r.data) : onPreview(r.data)),
          },
            selectable ? h("td", { style: Object.assign({}, S.td, { textAlign: "center" }) },
              h("input", {
                type: "checkbox", checked,
                // 文件夹不可勾选（不能添加到会话），置灰
                disabled: isDir,
                onChange: () => onToggle && onToggle(r.data.docid),
                style: { accentColor: C.brand, cursor: isDir ? "not-allowed" : "pointer", width: 14, height: 14, opacity: isDir ? 0.35 : 1 },
                title: isDir ? "文件夹不可添加到会话，双击进入" : "",
              })) : null,
            h("td", { style: S.td },
              h("div", { style: S.nameCell },
                h("span", { style: S.badge(m.color) }, m.label),
                h("span", {
                  style: Object.assign({}, S.nameText, { cursor: "pointer", fontWeight: isDir ? 550 : 450, color: isDir ? C.ink : undefined }),
                  title: isDir ? `双击进入 ${nm}` : nm,
                  onClick: () => (isDir ? onEnter(r.data) : onPreview(r.data)),
                }, nm),
              )),
            h("td", { style: Object.assign({}, S.td, { color: C.ink2, fontSize: 12 }) }, m.label || "文件"),
            h("td", { style: Object.assign({}, S.td, { color: C.ink2, fontSize: 12, textAlign: "right", fontVariantNumeric: "tabular-nums" }) }, isDir ? "—" : fmtSize(r.data.size)),
            h("td", { style: Object.assign({}, S.td, { color: C.ink3, fontSize: 12 }) }, fmtTime(r.data.modified || r.data.create_time || r.data.created)),
            h("td", { style: Object.assign({}, S.td, { textAlign: "right" }) },
              isDir
                ? h("button", { type: "button", className: "ad-sm", style: S.btnSm, onClick: () => onEnter(r.data) }, "进入")
                : h("button", { type: "button", className: "ad-sm", style: S.btnSm, onClick: () => onPreview(r.data) }, "预览")),
          );
        })),
      );
    }

    // ---------- add-to-session modal ----------
    function AddToSessionModal({ sess, docs, onClose, onDone }) {
      const [sessions, setSessions] = useState(null);
      const [err, setErr] = useState("");
      const [busy, setBusy] = useState(false);
      const [progress, setProgress] = useState({ done: 0, total: 0, label: "" });
      const [picked, setPicked] = useState("");
      const [filter, setFilter] = useState("");

      useEffect(() => {
        let alive = true;
        (async () => {
          const r = await api("sessions", {});
          if (!alive) return;
          if (!r.ok) { setErr(r.error || "获取会话列表失败"); setSessions([]); return; }
          const list = (r.sessions || []).filter((s) => !s.blank);
          setSessions(list);
          if (list.length) setPicked(list[0].sessionId);
        })();
        return () => { alive = false; };
      }, []);

      const shown = useMemo(() => {
        const q = filter.trim().toLowerCase();
        const list = sessions || [];
        if (!q) return list;
        return list.filter((s) => (s.title || "").toLowerCase().includes(q) || (s.cwd || "").toLowerCase().includes(q));
      }, [sessions, filter]);

      // DSH 的 session/* RPC 必须走同源请求（自带登录 cookie）
      const DSH_BASE = API_BASE.replace(/anyshare-api\/$/, "");
      async function dshRpc(method, args) {
        try {
          const resp = await fetch(DSH_BASE + "api/" + method, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "anyshare-" + method.replace(/\//g, "-") + "-" + Math.random().toString(36).slice(2, 8),
              method,
              payload: { args },
            }),
          });
          const text = await resp.text();
          let j = null;
          try { j = JSON.parse(text); } catch (e) {}
          if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}: ${text.slice(0, 160)}` };
          if (!j || j.result?.ok === false) {
            return { ok: false, error: j?.result?.error?.message || text.slice(0, 160) };
          }
          return { ok: true, value: j.result?.value };
        } catch (e) {
          return { ok: false, error: String(e?.message || e) };
        }
      }

      async function doUpload() {
        if (!picked) { setErr("请选择目标会话"); return; }
        setBusy(true); setErr("");
        const total = docs.length;
        let done = 0;
        let targetId = picked;
        setProgress({ done: 0, total, label: "准备中…" });
        try {
          // 把 AnyShare 的文件下载成浏览器 File 对象列表。
          // File 是 DSH 输入框附件唯一接受的形态（createDrafts 的入参）。
          const files = [];
          for (const d of docs) {
            const nm = d.basename || d.name || "文件";
            setProgress({ done, total, label: `下载 ${nm}` });
            const dl = await api("download", { uid: sess.uid, token: sess.token, docid: d.docid });
            if (!dl.ok) throw new Error(`下载失败：${nm} - ${dl.error || ""}`);
            const bytes = b64ToBytes(dl.content);
            files.push(new File([bytes], nm, { type: mimeOf(nm) || "application/octet-stream" }));
            done++;
            setProgress({ done, total, label: nm });
          }

          // 「新会话」：先建空会话
          if (picked === NEW_SESSION) {
            setProgress({ done: total, total, label: "创建新会话…" });
            const cr = await dshRpc("session/create", { request: {} });
            if (!cr.ok || !cr.value?.sessionId) throw new Error("创建会话失败：" + (cr.error || "未知错误"));
            targetId = cr.value.sessionId;
          }

          // 核心：createDrafts 把文件挂到输入框草稿，**不发送**。
          // 用户自己写请求后点发送，Agent 才会执行。
          setProgress({ done: total, total, label: "挂载到输入框…" });

          // conversation 是 Cordis Service（super(ctx, "conversation")），
          // 可能挂在根 ctx 或 session scope。多路径探测，避免单点失败。
          const diagLog = []; // 诊断日志
          const rootCtx = DSH_REF.ctx;
          diagLog.push("rootCtx=" + (rootCtx ? "yes" : "no"));
          let conv = DSH_REF.conversation || null;
          diagLog.push("DSH_REF.conv=" + (conv ? "yes" : "no"));
          if (!conv && rootCtx && typeof rootCtx.get === "function") {
            try { conv = rootCtx.get("conversation") || null; diagLog.push("rootCtx.get(conv)=" + (conv ? "yes" : "no")); } catch (e) { diagLog.push("rootCtx.get(conv) err=" + String(e?.message || e).slice(0, 60)); }
          }
          if (!conv && rootCtx && typeof rootCtx.get === "function") {
            try {
              const sessions = rootCtx.get("sessions");
              diagLog.push("sessions=" + (sessions ? "yes" : "no"));
              const actx = sessions && (
                (typeof sessions.scope === "function" ? sessions.scope(targetId) : null)
                || (typeof sessions.binding === "function" ? sessions.binding(targetId)?.ctx : null)
              );
              diagLog.push("actx=" + (actx ? "yes" : "no"));
              if (actx && typeof actx.get === "function") { conv = actx.get("conversation") || null; diagLog.push("actx.get(conv)=" + (conv ? "yes" : "no")); }
            } catch (e) { diagLog.push("sessions-scope err=" + String(e?.message || e).slice(0, 60)); }
          }
          if (!conv || typeof conv.createDrafts !== "function") {
            const diag = diagLog.join(" | ");
            throw new Error("DSH conversation 服务不可用（" + diag + "）");
          }
          diagLog.push("createDrafts=ready");
          const drafts = conv.createDrafts(targetId, files, true);
          if (!Array.isArray(drafts) || drafts.length === 0) {
            throw new Error("附件挂载失败：未返回草稿对象（" + diagLog.join(" | ") + "）");
          }
          const ids = drafts.map((x) => x.id).filter(Boolean);
          diagLog.push("drafts=" + ids.length + " ids=" + ids.slice(0, 3).join(","));

          // 关键：input.shell(id) / input.for(actx) 都要求目标会话已有 UI binding。
          // 从历史会话列表选中的会话往往没打开 -> binding 为空 -> "resolved no binding"。
          // 先 openSession 让它成为当前视图（sessions.retain 会建立 binding），
          // 再轮询等待 binding 就绪，最后挂附件。这一步同时完成「跳转到会话」。
          // 注意：Cordis 对未 inject 的服务，直接属性访问会抛
          // "cannot get property X without inject"，必须走 try/catch 包住的 get()。
          const safeGet = (ctx, name) => {
            if (!ctx || typeof ctx.get !== "function") return null;
            try { return ctx.get(name) || null; } catch (e) { return null; }
          };
          const sessionsSvc = safeGet(rootCtx, "sessions");
          const hasBinding = () => !!(sessionsSvc && typeof sessionsSvc.binding === "function" && sessionsSvc.binding(targetId));
          if (!hasBinding()) {
            const uw = safeGet(rootCtx, "uiWorkspace");
            if (uw && typeof uw.openSession === "function") {
              try { uw.openSession(targetId); } catch (e) { /* 下面轮询会再确认 */ }
            }
            // 等待 binding 建立（openSession 内部 retain 是同步的，通常第一个 tick 即可）
            for (let i = 0; i < 40 && !hasBinding(); i++) {
              await new Promise((r) => setTimeout(r, 50));
            }
          }
          const bindingReady = hasBinding();

          // 把草稿 id 塞进输入框（附件芯片）。
          // 权威链路：conv.input.shell(sessionId) -> shell.addFiles([], ids)。
          let mounted = false;
          let mountErr = "";
          let shell = null;
          try {
            const input = conv.input || {};
            if (typeof input.shell === "function") {
              try { shell = input.shell(targetId); } catch (e) { mountErr = "shell: " + (e?.message || e); }
            }
            if (!shell && typeof input.for === "function" && rootCtx) {
              try {
                const actx = sessionsSvc && (
                  (typeof sessionsSvc.scope === "function" ? sessionsSvc.scope(targetId) : null)
                  || (typeof sessionsSvc.binding === "function" ? sessionsSvc.binding(targetId)?.ctx : null)
                );
                if (actx) shell = input.for(actx);
              } catch (e) { mountErr += " for: " + (e?.message || e); }
            }
            if (shell && typeof shell.addFiles === "function") {
              mounted = shell.addFiles([], ids) !== false;
            }
          } catch (e) { mountErr = String(e?.message || e); }
          if (!mounted && typeof conv.addAttachments === "function") {
            try { mounted = conv.addAttachments(targetId, ids) !== false; } catch (e) { /* ignore */ }
          }
          diagLog.push("bindingReady=" + bindingReady + " shell=" + (shell ? "yes" : "no") + " addFiles=" + (typeof shell?.addFiles === "function" ? "yes" : "no"));
          if (!mounted) {
            throw new Error("附件已上传但未能挂到输入框：" + (mountErr || "shell.addFiles 不可用")
              + "（" + diagLog.join(" | ") + "）");
          }

          onDone(
            picked === NEW_SESSION
              ? `已创建新会话，${done} 个附件已挂到输入框（写请求后点发送）`
              : `${done} 个附件已挂到输入框（写请求后点发送）`,
            targetId,
            picked === NEW_SESSION,
          );
          // 先关弹窗，再延迟跳转：跳转要等 React 卸载完成，
          // 否则 openSession 可能作用在还挂着遮罩的旧视图上。
          onClose();
          if (picked === NEW_SESSION && targetId) {
            setTimeout(() => {
              try {
                const api = window.__DSH_DESKTOP_NOTIFY__;
                if (api && typeof api.openSession === "function") api.openSession(targetId);
              } catch (e) { /* 跳转失败不影响附件挂载 */ }
            }, 260);
          }
        } catch (e) {
          setErr(e?.message || String(e));
        } finally {
          setBusy(false);
        }
      }

      const target = (sessions || []).find((s) => s.sessionId === picked);

      return h("div", { style: S.mask, onClick: busy ? undefined : onClose },
        h("div", { style: Object.assign({}, S.modal, { width: "min(560px,96vw)" }), onClick: (e) => e.stopPropagation() },
          h("div", { style: S.modalHead },
            h("span", { style: { color: C.brand, display: "flex" } }, h(Icon, { name: "chat", size: 16 })),
            h("div", { style: S.modalTitle }, "添加到会话"),
            h("button", { type: "button", className: "ad-icon", style: S.iconBtn, onClick: busy ? undefined : onClose }, h(Icon, { name: "close", size: 13 }))),

          h("div", { style: S.modalBody },
            // selected files summary
            h("div", { style: { display: "flex", alignItems: "center", gap: 7, padding: "9px 12px", background: C.brandSoft, border: `1px solid #bfdbfe`, borderRadius: 8, marginBottom: 14 } },
              h("span", { style: { color: C.brand, display: "flex" } }, h(Icon, { name: "check", size: 14 })),
              h("span", { style: { fontSize: 12.5, color: "#1e40af", fontWeight: 600 } }, `已选 ${docs.length} 个文件`),
              h("span", { style: { fontSize: 11.5, color: "#3b82f6", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                docs.map((d) => d.basename || d.name).join("、"))),

            h("label", { style: S.label }, "选择目标会话"),
            h("div", { style: { position: "relative", marginBottom: 8 } },
              h("span", { style: { position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: C.ink3, display: "flex" } }, h(Icon, { name: "search", size: 13 })),
              h("input", {
                style: Object.assign({}, S.input, { paddingLeft: 30, height: 32 }),
                value: filter, onChange: (e) => setFilter(e.target.value),
                placeholder: "筛选会话…",
              })),

            sessions === null
              ? h("div", { style: { padding: 30, textAlign: "center" } }, h(Spinner))
              : h("div", {
                  style: {
                    maxHeight: 260, overflowY: "auto", border: `1px solid ${C.line}`,
                    borderRadius: 9, background: C.bg,
                  },
                  className: "ad-scroll",
                },
                  shown.length === 0 && filter.trim()
                    ? h("div", { style: { padding: 24, textAlign: "center", color: C.ink3, fontSize: 12 } }, "没有匹配的会话")
                    : null,
                  // 「新会话」置顶：建一个新会话并把文件挂上去，成功后自动跳转
                  (!filter.trim() || "新会话".includes(filter.trim())) ? h("div", {
                        key: NEW_SESSION,
                        onClick: () => !busy && setPicked(NEW_SESSION),
                        style: {
                          display: "flex", alignItems: "center", gap: 10, padding: "10px 12px",
                          borderBottom: `1px solid ${C.lineSoft}`, cursor: busy ? "not-allowed" : "pointer",
                          background: picked === NEW_SESSION ? C.brandSoft : "transparent",
                        },
                      },
                        h("span", {
                          style: {
                            width: 15, height: 15, borderRadius: "50%", flexShrink: 0,
                            border: `2px solid ${picked === NEW_SESSION ? C.brand : "#cbd5e1"}`,
                            display: "grid", placeItems: "center", background: C.bg,
                          },
                        }, picked === NEW_SESSION
                          ? h("span", { style: { width: 7, height: 7, borderRadius: "50%", background: C.brand } })
                          : null),
                        h("div", { style: { flex: 1, minWidth: 0 } },
                          h("div", { style: { fontSize: 12.5, fontWeight: picked === NEW_SESSION ? 600 : 450, color: picked === NEW_SESSION ? C.brand : C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                            "＋ 新建会话"),
                          h("div", { style: { fontSize: 10.5, color: C.ink3, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                            "创建一个新会话并添加这些文件")),
                        h("span", { style: { fontSize: 10, color: C.brand, background: C.brandSoft, padding: "2px 6px", borderRadius: 4, fontWeight: 600 } }, "推荐"),
                      ) : null,
                  shown.map((s) => h("div", {
                        key: s.sessionId,
                        onClick: () => !busy && setPicked(s.sessionId),
                        style: {
                          display: "flex", alignItems: "center", gap: 10, padding: "10px 12px",
                          borderBottom: `1px solid ${C.lineSoft}`, cursor: busy ? "not-allowed" : "pointer",
                          background: picked === s.sessionId ? C.brandSoft : "transparent",
                        },
                      },
                        h("span", {
                          style: {
                            width: 15, height: 15, borderRadius: "50%", flexShrink: 0,
                            border: `2px solid ${picked === s.sessionId ? C.brand : "#cbd5e1"}`,
                            display: "grid", placeItems: "center", background: C.bg,
                          },
                        }, picked === s.sessionId
                          ? h("span", { style: { width: 7, height: 7, borderRadius: "50%", background: C.brand } })
                          : null),
                        h("div", { style: { flex: 1, minWidth: 0 } },
                          h("div", { style: { fontSize: 12.5, fontWeight: picked === s.sessionId ? 600 : 450, color: picked === s.sessionId ? C.brand : C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                            s.title || "(未命名会话)"),
                          h("div", { style: { fontSize: 10.5, color: C.ink3, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                            s.running ? "🟢 运行中 · " : "", s.cwd || "")),
                        s.running ? h("span", { style: { fontSize: 10, color: C.ok, background: C.okSoft, padding: "2px 6px", borderRadius: 4, fontWeight: 600 } }, "运行中") : null,
                      )),
                ),

            (busy || progress.total > 0) ? h("div", { style: { marginTop: 14 } },
              h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 11.5, color: C.ink2, marginBottom: 6 } },
                h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "72%" } }, progress.label || "添加中…"),
                h("span", { style: { fontVariantNumeric: "tabular-nums" } }, `${progress.done} / ${progress.total}`)),
              h("div", { style: { height: 6, borderRadius: 999, background: C.lineSoft, overflow: "hidden" } },
                h("div", {
                  style: {
                    height: "100%", borderRadius: 999,
                    background: `linear-gradient(90deg,${C.brand},#7c3aed)`,
                    width: (progress.total ? (progress.done / progress.total) * 100 : 0) + "%",
                    transition: "width .25s",
                  },
                })),
            ) : null,

            err ? h("div", { style: Object.assign({}, S.msg("err"), { marginTop: 12, marginBottom: 0 }) },
              h(Icon, { name: "alert", size: 13 }), h("span", { style: { flex: 1 } }, err)) : null,

            h("div", { style: { marginTop: 12, fontSize: 11, color: C.ink3, lineHeight: 1.8 } },
              "· 文件会作为附件添加到所选会话，可在该会话中直接让 Agent 分析", h("br"),
              "· 单个文件需小于 48MB"),
          ),

          h("div", { style: S.modalFoot },
            h(Btn, { variant: "ghost", onClick: busy ? undefined : onClose, disabled: busy }, "取消"),
            h(Btn, { onClick: doUpload, disabled: busy || !picked || sessions === null },
              busy ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6 } }, h(Spinner), "添加中…") : "添加到会话"),
          ),
        ),
      );
    }

    // ---------- browse view ----------
    function BrowseView({ sess, lib, onPreview, onAuthExpired, onGotoSession }) {
      const [trail, setTrail] = useState([]);
      const [dirs, setDirs] = useState([]);
      const [files, setFiles] = useState([]);
      const [loading, setLoading] = useState(false);
      const [msg, setMsg] = useState(null);
      const [modal, setModal] = useState(null); // 'mkdir' | 'upload' | 'addToSession'
      const [newName, setNewName] = useState("");
      const [busy, setBusy] = useState(false);
      const [progress, setProgress] = useState({ done: 0, total: 0, label: "" });
      const [selected, setSelected] = useState(() => new Set());
      const [reloadKey, setReloadKey] = useState(0);

      const fileInputRef = useRef(null);
      const folderInputRef = useRef(null);

      const current = trail.length ? trail[trail.length - 1] : lib;
      const currentIdRef = useRef(current?.docid);
      currentIdRef.current = current?.docid;

      useEffect(() => { setTrail([]); setMsg(null); }, [lib?.docid]);

      const load = useCallback(async (docid) => {
        if (!docid) return;
        setLoading(true); setMsg(null);
        const r = await apiAuth("list", { uid: sess.uid, token: sess.token, docid });
        setLoading(false);
        if (r.authExpired) { onAuthExpired && onAuthExpired("登录已失效，请重新登录"); return; }
        if (!r.ok) { setMsg({ kind: "err", text: r.error || "列目录失败" }); setDirs([]); setFiles([]); return; }
        setDirs(r.dirs || []); setFiles(r.files || []);
      }, [sess.uid, sess.token, onAuthExpired]);

      useEffect(() => { if (current?.docid) load(current.docid); }, [current?.docid, load, reloadKey]);

      async function doMkdir() {
        if (!newName.trim()) return;
        setBusy(true);
        const r = await api("mkdir", { uid: sess.uid, token: sess.token, docid: current.docid, name: newName.trim() });
        setBusy(false);
        if (!r.ok) { setMsg({ kind: "err", text: r.error || "创建失败" }); return; }
        setMsg({ kind: "ok", text: "已创建文件夹：" + newName.trim() });
        setNewName(""); setModal(null);
        setReloadKey((k) => k + 1);
      }

      function readFileB64(f) {
        return new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => { const s = String(fr.result); resolve(s.slice(s.indexOf(",") + 1)); };
          fr.onerror = () => reject(new Error("读取文件失败：" + f.name));
          fr.readAsDataURL(f);
        });
      }

      async function runUpload(items) {
        if (!items.length) return;
        setBusy(true);
        const total = items.length;
        let done = 0;
        const dirCache = {};
        setProgress({ done: 0, total, label: "准备中…" });

        async function ensureDir(relDir) {
          if (!relDir) return current.docid;
          if (dirCache[relDir]) return dirCache[relDir];
          const segs = relDir.split("/").filter(Boolean);
          let parent = current.docid;
          let acc = "";
          for (const seg of segs) {
            acc = acc ? acc + "/" + seg : seg;
            if (dirCache[acc]) { parent = dirCache[acc]; continue; }
            const r = await api("mkdir", { uid: sess.uid, token: sess.token, docid: parent, name: seg });
            if (r.ok && r.docid) { dirCache[acc] = r.docid; parent = r.docid; }
            else {
              const lr = await api("list", { uid: sess.uid, token: sess.token, docid: parent });
              const found = (lr.dirs || []).find((x) => x.name === seg);
              if (!found) throw new Error(`创建目录失败：${acc}${r.error ? " (" + r.error + ")" : ""}`);
              dirCache[acc] = found.docid; parent = found.docid;
            }
          }
          return parent;
        }

        try {
          for (const it of items) {
            setProgress({ done, total, label: it.file.name });
            const parentId = await ensureDir(it.relPath || "");
            const content = await readFileB64(it.file);
            const r = await api("upload", { uid: sess.uid, token: sess.token, docid: parentId, name: it.file.name, content });
            if (!r.ok) throw new Error(`上传失败：${it.file.name} - ${r.error || "未知错误"}`);
            done++;
            setProgress({ done, total, label: it.file.name });
          }
          setMsg({ kind: "ok", text: `上传完成，共 ${done} 个文件` });
          setModal(null);
          setReloadKey((k) => k + 1);
        } catch (e) {
          setMsg({ kind: "err", text: e.message || String(e) });
        } finally {
          setBusy(false);
          setProgress({ done: 0, total: 0, label: "" });
        }
      }

      function pickFiles(e) {
        const fs = Array.from(e.target.files || []);
        e.target.value = "";
        if (!fs.length) return;
        const tooBig = fs.find((f) => f.size > 48 * 1024 * 1024);
        if (tooBig) { setMsg({ kind: "err", text: `单文件需小于 48MB：${tooBig.name}` }); return; }
        runUpload(fs.map((f) => ({ file: f, relPath: "" })));
      }

      function pickFolder(e) {
        const fs = Array.from(e.target.files || []);
        e.target.value = "";
        if (!fs.length) return;
        const tooBig = fs.find((f) => f.size > 48 * 1024 * 1024);
        if (tooBig) { setMsg({ kind: "err", text: `单文件需小于 48MB：${tooBig.name}` }); return; }
        runUpload(fs.map((f) => {
          const rp = f.webkitRelativePath || "";
          const segs = rp.split("/");
          segs.pop();
          return { file: f, relPath: segs.join("/") };
        }));
      }

      const crumbs = [{ docid: lib.docid, name: lib.name }].concat(trail);

      return h("div", { style: S.main },
        h("div", { style: S.toolbar },
          h("button", {
            type: "button", className: "ad-ghost",
            style: Object.assign({}, S.iconBtn, { opacity: trail.length ? 1 : 0.45 }),
            title: "返回上级", disabled: !trail.length,
            onClick: () => setTrail(trail.slice(0, -1)),
          }, h(Icon, { name: "back", size: 14 })),
          h("button", {
            type: "button", className: "ad-ghost", style: S.iconBtn,
            title: "回到根目录", onClick: () => setTrail([]),
          }, h(Icon, { name: "home", size: 14 })),
          h("div", { style: S.crumb },
            crumbs.map((c, i) => h("span", { key: c.docid + ":" + i, style: { display: "inline-flex", alignItems: "center" } },
              i > 0 ? h("span", { style: S.crumbSep }, "›") : null,
              i === crumbs.length - 1
                ? h("span", { style: S.crumbLast, title: c.name }, c.name)
                : h("span", {
                    className: "ad-crumb", style: S.crumbLink, title: c.name,
                    onClick: () => setTrail(trail.slice(0, i)),
                  }, c.name.length > 20 ? c.name.slice(0, 20) + "…" : c.name),
            )),
          ),
          h("div", { style: S.spacer }),
          selected.size ? h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, height: 30, padding: "0 10px", background: C.brandSoft, border: "1px solid #bfdbfe", borderRadius: 8 } },
            h("span", { style: { fontSize: 12, color: "#1e40af", fontWeight: 600 } }, `已选 ${selected.size}`),
            h("button", { type: "button", style: { border: "none", background: "transparent", color: "#3b82f6", cursor: "pointer", fontSize: 11, padding: 0 } , onClick: () => setSelected(new Set()) }, "清空")) : null,
          selected.size ? h(Btn, { onClick: () => setModal("addToSession") }, h(Icon, { name: "chat", size: 14 }), "添加到会话") : null,
          h("button", {
            type: "button", className: "ad-icon", style: S.iconBtn, title: "刷新",
            onClick: () => load(current.docid),
          }, h(Icon, { name: "refresh", size: 14 })),
          h(Btn, { variant: "ghost", onClick: () => setModal("mkdir") }, h(Icon, { name: "folderPlus", size: 14 }), "新建文件夹"),
          h(Btn, { onClick: () => setModal("upload") }, h(Icon, { name: "upload", size: 14 }), "上传"),
        ),

        h("div", { style: Object.assign({}, S.tableWrap, { display: "flex", flexDirection: "column" }), className: "ad-scroll" },
          msg ? h(Msg, { kind: msg.kind }, msg.text) : null,
          h("div", { style: { flex: 1, minHeight: 0 } },
            h(FileTable, {
              dirs, files, loading,
              onEnter: (d) => setTrail(trail.concat([{ docid: d.docid, name: d.name || "(未命名)" }])),
              onPreview,
              selected,
              onToggle: (docid) => setSelected((prev) => {
                const nx = new Set(prev);
                if (nx.has(docid)) nx.delete(docid); else nx.add(docid);
                return nx;
              }),
              onToggleAll: (keys) => setSelected((prev) => {
                const all = keys.every((k) => prev.has(k));
                const nx = new Set(prev);
                keys.forEach((k) => all ? nx.delete(k) : nx.add(k));
                return nx;
              }),
            }),
          ),
        ),

        modal === "addToSession" ? h(AddToSessionModal, {
          sess,
          docs: files.filter((f) => selected.has(f.docid)),
          onClose: () => setModal(null),
          onDone: (text, sessionId, isNew) => {
            setMsg({ kind: "ok", text });
            setSelected(new Set());
            // 新建会话后自动跳过去，让用户立刻看到文件
            if (isNew && sessionId && onGotoSession) onGotoSession(sessionId);
          },
        }) : null,

        modal === "mkdir" ? h(Modal, {
          title: "新建文件夹", icon: "folderPlus",
          onClose: () => { setModal(null); setNewName(""); },
          footer: [
            h(Btn, { key: "c", variant: "ghost", onClick: () => { setModal(null); setNewName(""); } }, "取消"),
            h(Btn, { key: "o", onClick: doMkdir, disabled: busy || !newName.trim() }, busy ? "创建中…" : "创建"),
          ],
        },
          h("div", { style: { fontSize: 12, color: C.ink3, marginBottom: 10 } },
            "位置：", h("span", { style: { color: C.ink2, fontWeight: 500 } }, crumbs.map((c) => c.name).join(" / "))),
          h("label", { style: S.label }, "文件夹名称"),
          h("input", {
            style: S.input, value: newName, autoFocus: true,
            onChange: (e) => setNewName(e.target.value), placeholder: "请输入文件夹名称",
            onKeyDown: (e) => { if (e.key === "Enter") doMkdir(); },
          }),
        ) : null,

        modal === "upload" ? h(Modal, {
          title: "上传到当前目录", icon: "upload", onClose: () => setModal(null),
        },
          h("div", { style: { fontSize: 12, color: C.ink3, marginBottom: 14 } },
            "位置：", h("span", { style: { color: C.ink2, fontWeight: 500 } }, crumbs.map((c) => c.name).join(" / "))),
          h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 } },
            h("button", {
              type: "button", className: "ad-ghost", disabled: busy,
              style: { display: "flex", flexDirection: "column", alignItems: "center", gap: 8, padding: "22px 12px", border: `1.5px dashed ${C.line}`, borderRadius: 10, background: C.bg, cursor: "pointer" },
              onClick: () => fileInputRef.current?.click(),
            },
              h("span", { style: { color: C.brand } }, h(Icon, { name: "upload", size: 22 })),
              h("span", { style: { fontSize: 12.5, fontWeight: 600, color: C.ink } }, "上传文件"),
              h("span", { style: { fontSize: 11, color: C.ink3 } }, "可多选 · 单个 ≤48MB"),
            ),
            h("button", {
              type: "button", className: "ad-ghost", disabled: busy,
              style: { display: "flex", flexDirection: "column", alignItems: "center", gap: 8, padding: "22px 12px", border: `1.5px dashed ${C.line}`, borderRadius: 10, background: C.bg, cursor: "pointer" },
              onClick: () => folderInputRef.current?.click(),
            },
              h("span", { style: { color: "#f59e0b" } }, h(Icon, { name: "folder", size: 22 })),
              h("span", { style: { fontSize: 12.5, fontWeight: 600, color: C.ink } }, "上传文件夹"),
              h("span", { style: { fontSize: 11, color: C.ink3 } }, "保留目录结构"),
            ),
          ),
          h("input", { ref: fileInputRef, type: "file", multiple: true, style: { display: "none" }, onChange: pickFiles }),
          h("input", { ref: folderInputRef, type: "file", multiple: true, style: { display: "none" }, onChange: pickFolder, webkitdirectory: "", directory: "" }),
          (busy || progress.total > 0) ? h("div", { style: { marginTop: 16 } },
            h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 11.5, color: C.ink2, marginBottom: 6 } },
              h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "72%" } }, progress.label || "上传中…"),
              h("span", { style: { fontVariantNumeric: "tabular-nums" } }, `${progress.done} / ${progress.total}`)),
            h("div", { style: { height: 6, borderRadius: 999, background: C.lineSoft, overflow: "hidden" } },
              h("div", {
                style: {
                  height: "100%", borderRadius: 999,
                  background: `linear-gradient(90deg,${C.brand},#7c3aed)`,
                  width: (progress.total ? (progress.done / progress.total) * 100 : 0) + "%",
                  transition: "width .25s",
                },
              })),
          ) : null,
          h("div", { style: { marginTop: 14, fontSize: 11, color: C.ink3, lineHeight: 1.8 } },
            "· 上传文件夹会自动创建对应目录层级", h("br"),
            "· 同名文件将被覆盖"),
        ) : null,
      );
    }

    // ---------- search view ----------
    // 搜索状态由 MainView 持有并传入：切到「浏览」再切回来时条件与结果都保留，
    // 否则组件卸载会丢掉 keys / scope / docs，用户得重新搜一遍。
    function SearchView({ sess, onPreview, onAuthExpired, onGotoSession, search }) {
      const { keys, setKeys, scope, setScope, docs, setDocs, msg, setMsg, selected, setSelected } = search;
      const [busy, setBusy] = useState(false);
      const [searched, setSearched] = useState(false);
      const [modal, setModal] = useState(null);
      // 深度扫描：爱数 search 接口每次固定只回 20 条且 start 分页失效，
      // 单次请求永远拿不到 20 条以外的结果。开启后并发跑关键词变体后合并去重。
      const [deep, setDeep] = useState(true);

      async function doSearch() {
        if (!keys.trim()) { setMsg({ kind: "err", text: "请输入关键字" }); return; }
        setBusy(true); setMsg(null);
        const fields = scope === "name" ? ["basename"] : scope === "content" ? ["content"] : ["basename", "content"];
        const r = await apiAuth("search", { uid: sess.uid, token: sess.token, keys: keys.trim(), rows: 20, start: 0, keysfields: fields, deep });
        setBusy(false); setSearched(true);
        if (r.authExpired) { onAuthExpired && onAuthExpired("登录已失效，请重新登录"); return; }
        if (!r.ok) { setMsg({ kind: "err", text: r.error || "搜索失败" }); setDocs([]); return; }
        setDocs(r.docs || []);
        const n = (r.docs || []).length;
        if (!n) { setMsg({ kind: "warn", text: "未找到匹配文件" }); return; }
        if (r.capped) {
          setMsg({ kind: "warn", text: `命中 ${r.hits} 个，仅显示前 ${n} 个（接口单次上限 20 条，开启「深度扫描」可检索全部）` });
        } else {
          const extra = r.failed ? `，${r.failed} 个子查询失败` : "";
          setMsg({ kind: "ok", text: `共 ${n} 份（${r.scanned} 个子查询合并去重${extra}）` });
        }
      }

      const files = useMemo(() => (docs || []).map((d) => Object.assign({}, d, { name: d.basename || d.name })), [docs]);

      return h("div", { style: S.main },
        h("div", { style: S.toolbar },
          h("div", { style: { position: "relative", flex: 1, minWidth: 200, maxWidth: 520 } },
            h("span", { style: { position: "absolute", left: 11, top: "50%", transform: "translateY(-50%)", color: C.ink3, display: "flex" } }, h(Icon, { name: "search", size: 14 })),
            h("input", {
              style: Object.assign({}, S.input, { paddingLeft: 33 }),
              value: keys, onChange: (e) => setKeys(e.target.value),
              placeholder: "搜索文件名或正文内容…",
              onKeyDown: (e) => { if (e.key === "Enter") doSearch(); },
            }),
          ),
          h("div", { style: { display: "flex", gap: 2, padding: 2, background: C.bgSoft, borderRadius: 8, border: `1px solid ${C.line}` } },
            [["both", "全部"], ["name", "文件名"], ["content", "正文"]].map(([v, label]) =>
              h("button", {
                key: v, type: "button",
                style: {
                  height: 26, padding: "0 11px", border: "none", borderRadius: 6, cursor: "pointer",
                  fontSize: 12, fontWeight: 500,
                  background: scope === v ? C.bg : "transparent",
                  color: scope === v ? C.brand : C.ink2,
                  boxShadow: scope === v ? "0 1px 3px rgba(15,23,42,.1)" : "none",
                },
                onClick: () => setScope(v),
              }, label)),
          ),
          // 深度扫描开关：接口单次只回 20 条，开启后并发跑关键词变体合并去重
          h("button", {
            type: "button",
            title: deep
              ? "已开启：并发检索关键词变体后合并去重，可突破单次 20 条限制（较慢）"
              : "已关闭：仅发一次请求，最多 20 条",
            style: {
              height: 30, padding: "0 11px", display: "inline-flex", alignItems: "center", gap: 5,
              border: `1px solid ${deep ? "#bfdbfe" : C.line}`, borderRadius: 8, cursor: "pointer",
              fontSize: 12, fontWeight: 600,
              background: deep ? C.brandSoft : C.bg,
              color: deep ? "#1e40af" : C.ink3,
            },
            onClick: () => setDeep((v) => !v),
          },
            h(Icon, { name: deep ? "check" : "search", size: 13 }),
            "深度扫描",
          ),
          h(Btn, { onClick: doSearch, disabled: busy },
            busy ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6 } }, h(Spinner), deep ? "深度检索中" : "搜索中") : "搜索"),
          selected.size ? h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, height: 30, padding: "0 10px", background: C.brandSoft, border: "1px solid #bfdbfe", borderRadius: 8 } },
            h("span", { style: { fontSize: 12, color: "#1e40af", fontWeight: 600 } }, `已选 ${selected.size}`),
            h("button", { type: "button", style: { border: "none", background: "transparent", color: "#3b82f6", cursor: "pointer", fontSize: 11, padding: 0 }, onClick: () => setSelected(new Set()) }, "清空")) : null,
          selected.size ? h(Btn, { onClick: () => setModal("addToSession") }, h(Icon, { name: "chat", size: 14 }), "添加到会话") : null,
        ),
        h("div", { style: Object.assign({}, S.tableWrap, { display: "flex", flexDirection: "column" }), className: "ad-scroll" },
          msg ? h(Msg, { kind: msg.kind }, msg.text) : null,
          !searched
            ? h("div", { style: S.empty },
                h("div", { style: S.emptyIcon }, "🔍"),
                h("div", { style: S.emptyTitle }, "搜索云盘文件"),
                h("div", { style: S.emptyHint }, "支持按文件名或正文内容检索，回车即可搜索"),
                h("div", { style: { marginTop: 10, fontSize: 12, color: C.ink3, lineHeight: 1.7, maxWidth: 460, textAlign: "left" } },
                  h("div", null, "· 爱数接口单次固定只回 20 条，「深度扫描」会并发拆词后合并去重"),
                  h("div", null, "· 想找更全，可换同义说法再搜（如「产销协同」「排产」「订单驱动」）")))
            : h("div", { style: { flex: 1, minHeight: 0 } },
                h(FileTable, {
                  dirs: [], files, onEnter: () => {}, onPreview, loading: false, emptyHint: "换个关键字试试",
                  selected,
                  onToggle: (docid) => setSelected((prev) => {
                    const nx = new Set(prev);
                    if (nx.has(docid)) nx.delete(docid); else nx.add(docid);
                    return nx;
                  }),
                  onToggleAll: (ks) => setSelected((prev) => {
                    const all = ks.every((k) => prev.has(k));
                    const nx = new Set(prev);
                    ks.forEach((k) => all ? nx.delete(k) : nx.add(k));
                    return nx;
                  }),
                })),
        ),

        modal === "addToSession" ? h(AddToSessionModal, {
          sess,
          docs: files.filter((f) => selected.has(f.docid)),
          onClose: () => setModal(null),
          onDone: (text, sessionId, isNew) => {
            setMsg({ kind: "ok", text });
            setSelected(new Set());
            // 新建会话后自动跳过去，让用户立刻看到文件
            if (isNew && sessionId && onGotoSession) onGotoSession(sessionId);
          },
        }) : null,
      );
    }

    // ---------- main ----------
    function MainView({ sess, onLogout, onExpired }) {
      const [tab, setTab] = useState("browse");
      const [libs, setLibs] = useState(null);
      const [lib, setLib] = useState(null);
      const [preview, setPreview] = useState(null);
      const [err, setErr] = useState("");

      // 搜索状态提升到这里：SearchView 在切 tab 时会卸载，
      // 状态放在它内部就会丢，必须由父组件持有。
      const [searchKeys, setSearchKeys] = useState("");
      const [searchScope, setSearchScope] = useState("both");
      const [searchDocs, setSearchDocs] = useState([]);
      const [searchMsg, setSearchMsg] = useState(null);
      const [searchSelected, setSearchSelected] = useState(() => new Set());
      const search = useMemo(() => ({
        keys: searchKeys, setKeys: setSearchKeys,
        scope: searchScope, setScope: setSearchScope,
        docs: searchDocs, setDocs: setSearchDocs,
        msg: searchMsg, setMsg: setSearchMsg,
        selected: searchSelected, setSelected: setSearchSelected,
      }), [searchKeys, searchScope, searchDocs, searchMsg, searchSelected]);

      useEffect(() => {
        let alive = true;
        (async () => {
          const r = await apiAuth("doclibs", { uid: sess.uid, token: sess.token });
          if (!alive) return;
          // token 已失效：直接回登录页，不要显示空列表冒充在线
          if (r.authExpired) { onExpired("登录已失效，请重新登录"); return; }
          if (!r.ok) { setErr(r.error || "获取文档库失败"); setLibs([]); return; }
          const all = (r.all || []).filter((x) => x && x.docid);
          setLibs(all);
          if (all.length) setLib(all[0]);
        })();
        return () => { alive = false; };
      }, [sess.uid, sess.token, onExpired]);

      const personal = (libs || []).filter((x) => x.doctype === "userdoc");
      const shared = (libs || []).filter((x) => x.doctype !== "userdoc");

      // 跳转到指定会话：优先用 DSH 内置的 uiWorkspace.openSession（SPA 内导航，不刷新页面），
      // 其次用 __DSH_DESKTOP_NOTIFY__（桌面版），最后才退化到 URL 参数（会刷新页面）。
      const onGotoSession = useCallback((sessionId) => {
        if (!sessionId) return;
        // 1) 桌面版 API（最优先，跨窗口跳转）
        try {
          const api = window.__DSH_DESKTOP_NOTIFY__;
          if (api && typeof api.openSession === "function") {
            api.openSession(sessionId);
            return;
          }
        } catch (e) { /* fall through */ }
        // 2) DSH Web SPA 内导航（不刷新页面，保留已挂载的附件）
        try {
          const rootCtx = DSH_REF.ctx;
          if (rootCtx && typeof rootCtx.get === "function") {
            const uw = (() => { try { return rootCtx.get("uiWorkspace") || null; } catch (e) { return null; } })();
            if (uw && typeof uw.openSession === "function") {
              uw.openSession(sessionId);
              return;
            }
          }
        } catch (e) { /* fall through */ }
        // 3) 最后退化：URL 参数（会导致整页刷新，破坏已挂载附件，仅作最后兜底）
        try {
          const u = new URL(window.location.href);
          u.searchParams.set("session", sessionId);
          window.location.href = u.toString();
        } catch (e) { /* ignore */ }
      }, []);

      return h("div", { style: S.root },
        h("div", { style: S.header },
          h("div", { style: S.brandMark }, h(Icon, { name: "cloud", size: 16, color: "#fff" })),
          h("div", { style: S.brandText }, "爱数云盘"),
          h("div", { style: S.chip }, h(Icon, { name: "user", size: 12 }), sess.account),
          h("div", { style: S.spacer }),
          h("button", {
            type: "button", className: "ad-ghost",
            style: Object.assign({}, S.btnGhost, { height: 30 }), onClick: onLogout,
          }, h(Icon, { name: "logout", size: 13 }), "退出"),
        ),

        h("div", { style: S.body },
          // sidebar
          h("div", { style: S.side },
            h("div", { style: { padding: "10px 10px 4px" } },
              h("div", { style: { display: "flex", gap: 2, padding: 2, background: C.bgSoft, borderRadius: 8, border: `1px solid ${C.line}` } },
                [["browse", "浏览", "folder"], ["search", "搜索", "search"]].map(([v, label, icon]) =>
                  h("button", {
                    key: v, type: "button",
                    style: {
                      flex: 1, height: 28, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5,
                      border: "none", borderRadius: 6, cursor: "pointer", fontSize: 12.5, fontWeight: 500,
                      background: tab === v ? C.bg : "transparent",
                      color: tab === v ? C.brand : C.ink2,
                      boxShadow: tab === v ? "0 1px 3px rgba(15,23,42,.1)" : "none",
                    },
                    onClick: () => setTab(v),
                  }, h(Icon, { name: icon, size: 13 }), label)),
              ),
            ),
            h("div", { style: S.sideScroll, className: "ad-scroll" },
              libs === null
                ? h("div", { style: { padding: 20, textAlign: "center" } }, h(Spinner))
                : h("div", null,
                    err ? h(Msg, { kind: "err" }, err) : null,
                    personal.length ? h("div", null,
                      h("div", { style: S.sideHead }, "个人文档"),
                      personal.map((x) => h("div", {
                        key: x.docid, className: "ad-lib",
                        style: S.libItem(lib?.docid === x.docid),
                        onClick: () => { setLib(x); setTab("browse"); },
                        title: x.name,
                      },
                        h(Icon, { name: "user", size: 14 }),
                        h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, x.name),
                      )),
                    ) : null,
                    shared.length ? h("div", null,
                      h("div", { style: S.sideHead }, "共享文档"),
                      shared.map((x) => h("div", {
                        key: x.docid, className: "ad-lib",
                        style: S.libItem(lib?.docid === x.docid),
                        onClick: () => { setLib(x); setTab("browse"); },
                        title: x.name,
                      },
                        h(Icon, { name: "users", size: 14 }),
                        h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, x.name),
                      )),
                    ) : null,
                    !personal.length && !shared.length && !err
                      ? h("div", { style: { padding: "18px 12px", fontSize: 12, color: C.ink3, textAlign: "center" } }, "暂无可用文档库")
                      : null,
                  ),
            ),
          ),
          // content：两个视图都常驻，用 display 切换。
          // 卸载会丢滚动位置、选中态和已渲染的表格，切回来体验很差。
          h("div", { style: { display: tab === "browse" ? "contents" : "none" } },
            lib
              ? h(BrowseView, { key: lib.docid, sess, lib, onPreview: setPreview, onAuthExpired: onExpired, onGotoSession })
              : h("div", { style: Object.assign({}, S.main, { alignItems: "center", justifyContent: "center" }) },
                  libs === null ? h(Spinner) : h("div", { style: { color: C.ink3 } }, "请选择左侧文档库"))),
          h("div", { style: { display: tab === "search" ? "contents" : "none" } },
            h(SearchView, { sess, onPreview: setPreview, onAuthExpired: onExpired, onGotoSession, search })),
        ),

        preview ? h(PreviewOverlay, { sess, doc: preview, onClose: () => setPreview(null) }) : null,
      );
    }

    // ---------- panel root ----------
    function makePanel() {
      return function Panel() {
        // 冷启动时若已过期，把「为什么回到登录页」记下来，供登录页展示提示
        const bootNotice = useRef("");
        const [sess, setSess] = useState(() => {
          const s = lsGet(SESS_KEY);
          if (!s || !s.uid || !s.token) return null;
          // 冷启动就过期的话先不删——交给下面的 effect 试一次静默续期
          if (isSessionExpired(s)) {
            bootNotice.current = "登录已过期，正在自动恢复…";
            return null;
          }
          return s;
        });
        // 被踢下线的提示（登录态失效时展示在登录页）
        const [notice, setNotice] = useState(bootNotice.current);
        // 是否正在尝试静默恢复（决定显示加载还是登录表单，避免闪一下登录页）
        const [restoring, setRestoring] = useState(() => {
          const s = lsGet(SESS_KEY);
          const c = lsGet(CRED_KEY);
          const hasCred = !!(c && c.account && c.password);
          // 无会话或会话已过期，且有可用凭据 -> 值得先试一次
          if (!hasCred) return false;
          if (lsGet(MANUAL_LOGOUT_KEY)) return false;
          return !s || isSessionExpired(s);
        });
        // 用户主动退出后不再自动登回来
        const manualLogout = useRef(false);

        function onLogin(s) {
          const withExpiry = Object.assign({}, s, {
            loginAt: Date.now(),
            // expires 是秒数；算出绝对到期时刻，避免每次判断都要推算
            expireAt: Number.isFinite(Number(s.expires)) && Number(s.expires) > 0
              ? Date.now() + Number(s.expires) * 1000
              : 0,
          });
          lsDel(MANUAL_LOGOUT_KEY);
          manualLogout.current = false;
          lsSet(SESS_KEY, withExpiry);
          setSess(withExpiry);
          setRestoring(false);
          setNotice("");
        }
        function onLogout() {
          manualLogout.current = true;
          lsSet(MANUAL_LOGOUT_KEY, 1);
          lsDel(SESS_KEY);
          setSess(null);
          setRestoring(false);
          setNotice("");
        }

        // 冷启动静默恢复：有保存的密码就直接换新 token，用户不用再登一次
        useEffect(() => {
          if (sess || manualLogout.current) return undefined;
          let alive = true;
          (async () => {
            const s = await trySilentLogin();
            if (!alive) return;
            setRestoring(false);
            if (s) {
              lsSet(SESS_KEY, s);
              setSess(s);
              setNotice("");
            } else if (lsGet(SESS_KEY)) {
              // 恢复失败且本地还留着过期会话 -> 清掉并提示
              lsDel(SESS_KEY);
              setNotice("登录已过期，请重新登录");
            }
          })();
          return () => { alive = false; };
        }, [sess]);

        // 统一失效回调：先试静默续期，失败才清会话回登录页
        const handleExpired = useCallback(async (reason) => {
          const s = await trySilentLogin();
          if (s) {
            lsSet(SESS_KEY, s);
            setSess(s);
            setNotice("");
            return;
          }
          lsDel(SESS_KEY);
          setSess(null);
          setNotice(reason || "登录已过期，请重新登录");
        }, []);

        // 探活：挂载即校验一次（AnyShare 的 doclibs 对失效 token 仍返回 ok:true，
        // 只有 search 会明确报 TokenID 错误，所以不能靠首屏加载判断），之后每 5 分钟一次。
        // 剩余不足 15 分钟时先主动续期，避免用户操作到一半突然掉线。
        useEffect(() => {
          if (!sess) return undefined;
          let stopped = false;
          const tick = async () => {
            if (stopped) return;
            const at = expireAtOf(sess);
            const remain = at ? at - Date.now() : Infinity;
            if (remain > 0 && remain < 15 * 60 * 1000) {
              const s = await trySilentLogin();
              if (stopped) return;
              if (s) { lsSet(SESS_KEY, s); setSess(s); return; }
            }
            if (isSessionExpired(sess)) {
              await handleExpired("登录已过期，请重新登录");
              return;
            }
            const alive = await probeSession(sess);
            if (!stopped && !alive) await handleExpired("登录已失效，请重新登录");
          };
          void tick(); // 立即校验，别等 5 分钟
          const timer = setInterval(tick, 5 * 60 * 1000);
          // 切回标签页时立刻校验一次（常见失效感知场景）
          const onVisible = () => { if (document.visibilityState === "visible") void tick(); };
          document.addEventListener("visibilitychange", onVisible);
          return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
        }, [sess, handleExpired]);

        // 正在静默恢复：显示轻量加载，不要闪一下登录表单
        if (!sess && restoring) {
          return h("div", {
            style: {
              height: "100%", display: "grid", placeItems: "center",
              background: "linear-gradient(160deg,#f8fafc,#eef2ff 55%,#f5f3ff)",
            },
          }, h("div", { style: { textAlign: "center", color: C.ink3, fontSize: 13 } },
            h(Spinner),
            h("div", { style: { marginTop: 10 } }, "正在恢复登录状态…")));
        }

        return sess
          ? h(MainView, { sess, onLogout, onExpired: handleExpired })
          : h(LoginView, { onLogin, notice });
      };
    }

    function Glyph({ size = 18 }) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
        strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true",
      }, h("path", { d: ICONS.cloud }));
    }

    /** @param {any} ctx - client root Context. */
    function apply(ctx) {
      // DSH 的 conversation 服务负责「输入框草稿」：createDrafts 会把 File 上传成
      // 附件挂进输入框（不发送），这正是我们要的行为 —— 用户自己写请求再点发送。
      // 直接调 session/prompt 会立刻触发 Agent 执行，不符合预期。
      DSH_REF.ctx = ctx;
      // 只用 get()：Cordis 对未 inject 的服务，直接属性访问会抛 without inject。
      try {
        DSH_REF.conversation = (typeof ctx.get === "function" ? ctx.get("conversation") : undefined) || null;
      } catch (e) { /* 服务未就绪时留空，doUpload 会再按 session scope 取 */ }

      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: PANEL_ID, locale: PANEL_ID }, makePanel()));
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          { name: "sidebar.panellist", id: PANEL_ID, order: 5, label: () => "爱数云盘", locale: PANEL_ID },
          Glyph,
        ));
    }

    exports.apply = apply;
    // Cordis 官方文档：inject 是硬依赖，服务缺失会卸载整个插件；
    // 可选能力应 skip inject + 用 ctx.get() 在使用处探测。
    // conversation/sessions 是核心（两端必注册），保留硬依赖；
    // uiWorkspace 只用于建 binding/跳转，属可选，改由 safeGet 探测，
    // 这样旧版 DSH 即使没注册该服务，插件也能加载、功能优雅降级。
    exports.inject = ["slots", "layout", "locale", "conversation", "sessions"];
    return module.exports;
  },
});
