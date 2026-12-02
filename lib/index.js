/**
 * dsh-anyshare-drive — host half.
 *
 * Registers a same-origin HTTP proxy at /anyshare-api/* so the browser panel
 * can talk to AnyShare 5.0 without CORS problems. The RSA password encryption
 * lives here (Node crypto), so the browser never needs a crypto library.
 *
 * Endpoints (all under /anyshare-api):
 *   POST /login     {account, password}            -> {uid, token, expires}
 *   POST /search    {uid, token, keys, rows, start}-> search response
 *   POST /list      {uid, token, docid}            -> {dirs, files}
 *   POST /mkdir     {uid, token, docid, name}      -> created dir
 *   POST /upload    {uid, token, docid, name, content(base64)} -> uploaded docid
 *   POST /download  {uid, token, docid}            -> base64 file (small files)
 *   POST /preview-url {docid}                      -> web preview URL
 *
 * Only features verified working in this deployment are implemented.
 * Restricted/unavailable APIs (delete, link, entrydoc, doc, getinfo) are
 * deliberately NOT exposed.
 */

import { createPublicKey, publicEncrypt, constants } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const VENDOR = {
  '/anyshare-api/vendor/xlsx.full.min.js': 'vendor/xlsx.full.min.js',
  '/anyshare-api/vendor/mammoth.browser.min.js': 'vendor/mammoth.browser.min.js',
}

// 爱数服务器地址：默认值可用环境变量覆盖，方便在其他环境部署
const AUTH_HOST = process.env.ANYSHARE_HOST || '192.18.1.113'
const AUTH_PORT = Number(process.env.ANYSHARE_AUTH_PORT) || 9998
const API_PORT  = Number(process.env.ANYSHARE_API_PORT) || 9123
const PUB_KEY_B64 = process.env.ANYSHARE_PUB_KEY ||
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC7JL0DcaMUHumSdhxXTxqiABBCDERhRJIs' +
  'APB++zx1INgSEKPGbexDt1ojcNAc0fI+G/yTuQcgH1EW8posgUni0mcTE6CnjkVbv8ILgC' +
  'uhy+4eu+2lApDwQPD9Tr6J8k21Ruu2sWV5Z1VRuQFqGm/c5vaTOQE5VFOIXPVTaa25m' +
  'QIDAQAB'

export const name = 'dsh-anyshare-drive'

/** Cordis inject: the proxy route needs the injected WebServer service. */
export const inject = ['webServer']

/** Read a JSON body with a size cap (64 MiB: covers base64 of ~48 MiB files). */
async function readJson(req, maxBytes = 64 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > maxBytes) {
        reject(new Error('payload too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

function send(res, status, body, extra = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extra,
  })
  res.end(payload)
}

/** AnyShare download returns a MIME multipart body; extract the real file bytes. */
function unwrapMultipart(buf, contentType) {
  if (!buf || buf.length < 4 || buf.subarray(0, 2).toString('latin1') !== '--') return buf
  let boundary = null
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '')
  if (m) boundary = (m[1] || m[2] || '').trim()
  if (!boundary) {
    const nl = buf.indexOf('\r\n')
    if (nl > 2) boundary = buf.toString('latin1', 2, nl)
  }
  if (!boundary) return buf
  const startMark = Buffer.from('--' + boundary)
  const s = buf.indexOf(startMark)
  if (s < 0) return buf
  // Header/body separator: first blank line after the boundary (may contain MIME headers).
  const sep = buf.indexOf('\r\n\r\n', s)
  if (sep < 0) return buf
  const dataStart = sep + 4
  const endMark = Buffer.from('\r\n--' + boundary + '--')
  const e = buf.indexOf(endMark, dataStart)
  return buf.subarray(dataStart, e < 0 ? buf.length : e)
}

/**
 * Expand a query into the keyword variants a deep scan needs.
 *
 * Why this exists: the AnyShare search API caps EVERY response at 20 documents
 * and silently ignores `start` / `rows` for pagination (`start=20` returns the
 * same first page again, `next` cursors repeat). A single request therefore can
 * never surface more than 20 hits, no matter what `rows` asks for — which is
 * exactly the "only 20 results" symptom users see.
 *
 * The only way to reach the full result set is to run many narrower queries
 * concurrently and merge them. Chinese has no word boundaries, so every
 * substring of length >= 2 is used as an approximation of the term space;
 * Latin/digit runs are kept whole so "IATF16949" is not shredded into "IA".
 *
 * @returns {string[]} de-duplicated variants, longest (the query itself) first
 */
function expandKeywords(input, max = 24) {
  const s = String(input || '').trim()
  if (!s) return []
  const out = []
  const seen = new Set()
  const push = (t) => {
    const v = String(t || '').trim()
    if (v.length < 2 || seen.has(v) || out.length >= max) return
    seen.add(v)
    out.push(v)
  }
  push(s)

  // Tokenise by code point: CJK ideographs form runs, ASCII word chars form
  // runs. Done by hand (not a regex) so the source stays free of escape
  // sequences that are fragile when this file is copied between machines.
  const isCjk = (cp) => cp >= 0x4e00 && cp <= 0x9fff
  const isWord = (cp) =>
    (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f || cp === 0x2e || cp === 0x2d
  const runs = []
  let buf = ''
  let kind = 0 // 0 none, 1 cjk, 2 word
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    const k = isCjk(cp) ? 1 : isWord(cp) ? 2 : 0
    if (k === 0) {
      if (buf) runs.push(buf)
      buf = ''
      kind = 0
      continue
    }
    if (kind && k !== kind) {
      runs.push(buf)
      buf = ''
    }
    kind = k
    buf += ch
  }
  if (buf) runs.push(buf)

  for (const run of runs) {
    // Latin/digit run: keep whole ("IATF16949" must not become "IA").
    if (!isCjk(run.codePointAt(0))) { push(run); continue }
    // CJK run: every substring of length >= 2, longest first.
    for (let len = run.length; len >= 2; len--) {
      for (let i = 0; i + len <= run.length; i++) push(run.slice(i, i + len))
    }
  }
  return out
}

/** Run `worker` over `items` with at most `limit` in flight at a time. */
async function pooled(items, limit, worker) {
  let cursor = 0
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++
      await worker(items[i], i)
    }
  })
  await Promise.all(runners)
}

/** Encrypt a password with the AnyShare RSA public key (PKCS1 v1.5). */
function encryptPassword(password) {
  const key = createPublicKey({ key: Buffer.from(PUB_KEY_B64, 'base64'), format: 'der', type: 'spki' })
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(password, 'utf8')).toString('base64')
}

/** POST JSON to an AnyShare endpoint; returns parsed JSON. */
async function apiPost(port, path, params, body, timeoutMs = 60000) {
  const qs = new URLSearchParams(params).toString()
  const sep = path.includes('?') ? '&' : '?'
  const url = `http://${AUTH_HOST}:${port}${path}${qs ? sep + qs : ''}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await r.text()
    let json
    try { json = JSON.parse(text) } catch { json = { raw: text } }
    return { status: r.status, data: json }
  } finally {
    clearTimeout(timer)
  }
}

/** PUT raw bytes to the object storage (self-signed cert -> rejectUnauthorized false). */
async function putStorage(authrequest, content) {
  const method = authrequest[0]
  const url = authrequest[1]
  const headers = {}
  for (const item of authrequest.slice(2)) {
    const idx = item.indexOf(':')
    if (idx > 0) headers[item.slice(0, idx).trim()] = item.slice(idx + 1).trim()
  }
  headers['Content-Length'] = String(content.length)
  const https = await import('node:https')
  const http = await import('node:http')
  const mod = url.startsWith('https:') ? https : http
  return await new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = mod.request(u, {
      method: method || 'PUT',
      headers,
      rejectUnauthorized: false, // storage uses a self-signed certificate
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 500) }))
    })
    req.on('error', reject)
    req.setTimeout(180000, () => req.destroy(new Error('storage PUT timeout')))
    req.end(content)
  })
}

/** The single route handler: dispatch by the segment after /anyshare-api/. */
async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204); res.end(); return
  }
  // Same-origin static assets for browser-side preview libraries.
  if (req.method === 'GET') {
    let u
    try { u = new URL(req.url || '/', 'http://localhost') } catch { return send(res, 400, { error: 'bad url' }) }
    const rel = VENDOR[u.pathname]
    if (!rel) return send(res, 404, { error: 'not found' })
    try {
      const abs = fileURLToPath(new URL('../' + rel, import.meta.url))
      let buf
      try { buf = await readFile(abs) }
      catch { buf = await readFile('/data/deepseek-harness/dsh-plugins/dsh-anyshare-drive/' + rel) }
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=86400',
      })
      res.end(buf)
      return
    } catch (e) {
      return send(res, 404, { error: 'vendor asset not found' })
    }
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'POST required' })

  let url
  try { url = new URL(req.url || '/', 'http://localhost') } catch { return send(res, 400, { error: 'bad url' }) }
  const action = url.pathname.replace(/^\/anyshare-api\/?/, '').replace(/\/$/, '')

  let body
  try { body = await readJson(req) } catch (e) { return send(res, 400, { error: 'bad json', detail: String(e.message) }) }

  try {
    switch (action) {
      case 'login': {
        const { account, password } = body
        if (!account || !password) return send(res, 400, { error: 'account and password required' })
        const enc = encryptPassword(password)
        const r = await apiPost(AUTH_PORT, '/v1/auth1?method=getnew', {}, {
          account: String(account),
          password: enc,
          deviceinfo: { name: 'DSH-Anyshare-Drive', ostype: 4, devicetype: 'desktop', udid: '' },
        }, 20000)
        const d = r.data?.response ?? r.data
        if (r.status !== 200 || !d?.tokenid) {
          return send(res, 200, { ok: false, error: d?.causemsg || d?.message || `login failed (${r.status})` })
        }
        return send(res, 200, { ok: true, uid: d.userid, token: d.tokenid, expires: d.expires })
      }

      case 'doclibs': {
        const { uid, token } = body
        if (!uid || !token) return send(res, 400, { error: 'uid and token required' })
        // doctype: 1 = personal (userdoc), 3 = custom (shared) doclibs
        const groups = await Promise.all([1, 3].map(async (dt) => {
          const r = await apiPost(AUTH_PORT, '/v1/entrydoc?method=getbytype', { userid: uid, tokenid: token }, { doctype: dt }, 20000)
          const d = r.data?.response ?? r.data
          return (Array.isArray(d?.docinfos) ? d.docinfos : []).map((x) => ({
            name: x.docname,
            docid: x.docid,
            doctype: x.doctype,
          }))
        }))
        const personal = groups[0]
        const shared = groups[1]
        return send(res, 200, { ok: true, personal, shared, all: personal.concat(shared) })
      }

      case 'sessions': {
        // Read DSH's session projection cache straight from disk. Calling our own
        // HTTP server from inside the plugin fails (the process cannot reach its own
        // listener under the sandbox), so parse the cache files directly.
        //
        // DSH_HOME 不一定被导出（Windows 桌面版通常没有），硬编码 Linux 路径会
        // 让本地机器直接 ENOENT。这里按候选列表逐个探测，取第一个存在的。
        const { homedir } = await import('node:os')
        const { existsSync } = await import('node:fs')
        const candidates = [
          process.env.DSH_HOME,
          // profile 目录的同级：<home>/.dsh/profiles/<name> → <home>/.dsh
          process.env.DSH_PROFILE_DIR && path.resolve(process.env.DSH_PROFILE_DIR, '..', '..'),
          path.join(homedir(), '.dsh'),
          '/data/dsh-users/230012/.dsh',
        ].filter(Boolean)

        let dir = null
        for (const base of candidates) {
          const p = path.join(base, 'storages', 'session_projcache', 'sessions')
          if (existsSync(p)) { dir = p; break }
        }
        if (!dir) {
          return send(res, 200, {
            ok: false,
            error: `未找到会话缓存目录，已尝试: ${candidates.join(' | ')}`,
          })
        }

        let names = []
        try {
          names = (await readdir(dir)).filter((n) => n.endsWith('.json'))
        } catch (e) {
          return send(res, 200, { ok: false, error: `读取会话目录失败: ${e?.message || e}` })
        }
        const sessions = []
        for (const n of names) {
          try {
            const raw = await readFile(`${dir}/${n}`, 'utf8')
            const j = JSON.parse(raw)
            const base = n.replace(/\.json$/, '')
            const sid = base.startsWith('session-') ? base : `session-${base}`
            const rows = j.record?.rows || {}
            const rowVal = (k) => rows[k]?.val
            const title = rowVal('title') || rowVal('sessionTitle') || ''
            const cwd = j.record?.identity?.cwd || rowVal('workingDirectory') || ''
            const updatedAt = rowVal('sessionListMetadata')?.lastPromptAt || j.record?.identity?.createdAt || 0
            sessions.push({
              sessionId: sid,
              title: title || cwd.split('/').filter(Boolean).pop() || '(未命名会话)',
              cwd,
              updatedAt,
              running: false,
              blank: !title,
            })
          } catch { /* skip unreadable entry */ }
        }
        sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        return send(res, 200, { ok: true, sessions: sessions.slice(0, 200) })
      }

      case 'search': {
        const { uid, token, keys, rows = 50, start = 0, keysfields, deep = false } = body
        if (!uid || !token || !keys) return send(res, 400, { error: 'uid, token and keys required' })
        const fields = Array.isArray(keysfields) && keysfields.length ? keysfields : ['basename', 'content']
        const q = { userid: uid, tokenid: token }

        // ---- shallow: one request, exactly what the upstream returns ----
        if (!deep) {
          const payload = {
            start: Number(start) || 0,
            // The server caps at 20 regardless; asking for more is harmless but
            // misleading, so clamp to the real ceiling.
            rows: Math.min(Number(rows) || 20, 20),
            keys: String(keys),
            keysfields: fields,
            style: 0,
          }
          const r = await apiPost(API_PORT, '/v1/search?method=search', q, payload)
          const d = r.data?.response ?? r.data
          if (r.status !== 200) return send(res, 200, { ok: false, error: d?.causemsg || `search failed (${r.status})` })
          const docs = d?.docs || []
          return send(res, 200, {
            ok: true,
            hits: d?.hits ?? docs.length,
            next: d?.next ?? null,
            docs,
            capped: true, // caller should offer "deep scan" to go past 20
            scanned: 1,
          })
        }

        // ---- deep: fan out over keyword variants x field scopes, merge ----
        const variants = expandKeywords(keys, 24)
        const scopes = fields.length > 1 ? [['basename'], ['content'], fields] : [fields]
        const tasks = []
        for (const v of variants) for (const f of scopes) tasks.push({ v, f })

        const merged = new Map()
        const highlights = {}
        let failed = 0
        // 6 concurrent requests: AnyShare starts rejecting above ~12 and the
        // whole point is to finish before the browser gives up.
        await pooled(tasks, 6, async ({ v, f }) => {
          try {
            const r = await apiPost(API_PORT, '/v1/search?method=search', q, {
              start: 0, rows: 20, keys: v, keysfields: f, style: 0,
            })
            if (r.status !== 200) { failed++; return }
            const d = r.data?.response ?? r.data
            for (const doc of d?.docs || []) {
              const id = String(doc.docid || doc.docId || '')
              if (!id) continue
              const prev = merged.get(id)
              if (prev) {
                // Track which variants reached this doc so the UI can rank.
                if (!prev._kws.includes(v)) prev._kws.push(v)
                continue
              }
              merged.set(id, Object.assign({}, doc, { _kws: [v] }))
            }
            const hl = r.data?.highlighting
            if (hl && typeof hl === 'object') Object.assign(highlights, hl)
          } catch { failed++ }
        })

        // Rank: docs matched by the most specific (longest) variant first, then
        // by how many variants hit them, then by name for a stable order.
        const score = (doc) => {
          const kw = doc._kws || []
          const longest = kw.reduce((m, k) => Math.max(m, k.length), 0)
          return longest * 1000 + kw.length
        }
        const docs = [...merged.values()]
          .map((doc) => {
            const hl = highlights[doc.docid]
            const text = Array.isArray(hl) ? hl.join(' ') : (hl || '')
            return Object.assign(doc, {
              snippet: String(text).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300),
            })
          })
          .sort((a, b) => score(b) - score(a) || String(a.basename || '').localeCompare(String(b.basename || ''), 'zh'))

        return send(res, 200, {
          ok: true,
          hits: docs.length,
          next: null,
          docs,
          capped: false,
          scanned: tasks.length,
          failed,
          variants,
        })
      }

      case 'list': {
        const { uid, token, docid } = body
        if (!uid || !token || !docid) return send(res, 400, { error: 'uid, token and docid required' })
        const r = await apiPost(API_PORT, '/v1/dir?method=list', { userid: uid, tokenid: token }, {
          docid, by: 'name', sort: 'asc',
        })
        const d = r.data?.response ?? r.data
        if (r.status !== 200) return send(res, 200, { ok: false, error: d?.causemsg || `list failed (${r.status})` })
        return send(res, 200, { ok: true, dirs: d?.dirs || [], files: d?.files || [] })
      }

      case 'mkdir': {
        const { uid, token, docid, name } = body
        if (!uid || !token || !docid || !name) return send(res, 400, { error: 'uid, token, docid and name required' })
        const r = await apiPost(API_PORT, '/v1/dir?method=create', { userid: uid, tokenid: token }, {
          docid, name: String(name), ondup: 2,
        })
        const d = r.data?.response ?? r.data
        if (r.status !== 200) return send(res, 200, { ok: false, error: d?.causemsg || `mkdir failed (${r.status})` })
        return send(res, 200, { ok: true, docid: d?.docid, name: d?.name || name })
      }

      case 'upload': {
        const { uid, token, docid, name, content } = body
        if (!uid || !token || !docid || !name || typeof content !== 'string') {
          return send(res, 400, { error: 'uid, token, docid, name and base64 content required' })
        }
        const buf = Buffer.from(content, 'base64')
        if (!buf.length) return send(res, 400, { error: 'empty file' })

        const r1 = await apiPost(API_PORT, '/v1/file?method=osbeginupload', { userid: uid, tokenid: token }, {
          docid, name: String(name), length: buf.length, ondup: 2,
        }, 30000)
        const d1 = r1.data?.response ?? r1.data
        const ar = d1?.authrequest
        if (r1.status !== 200 || !Array.isArray(ar) || ar.length < 2) {
          return send(res, 200, { ok: false, error: d1?.causemsg || `begin upload failed (${r1.status})` })
        }
        const put = await putStorage(ar, buf)
        if (put.status < 200 || put.status >= 300) {
          return send(res, 200, { ok: false, error: `storage PUT failed (${put.status}) ${put.body}` })
        }
        const r3 = await apiPost(API_PORT, '/v1/file?method=osendupload', { userid: uid, tokenid: token }, {
          docid: d1.docid, rev: d1.rev, length: buf.length,
        }, 30000)
        if (r3.status !== 200) {
          return send(res, 200, { ok: false, error: `finish upload failed (${r3.status})` })
        }
        return send(res, 200, { ok: true, docid: d1.docid, name })
      }

      case 'download': {
        const { uid, token, docid } = body
        if (!uid || !token || !docid) return send(res, 400, { error: 'uid, token and docid required' })
        const qs = new URLSearchParams({ userid: uid, tokenid: token }).toString()
        const url = `http://${AUTH_HOST}:${API_PORT}/v1/file?method=download&${qs}`
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ docid }),
        })
        if (r.status !== 200) return send(res, 200, { ok: false, error: `download failed (${r.status})` })
        const raw = Buffer.from(await r.arrayBuffer())
        const buf = unwrapMultipart(raw, r.headers.get('content-type'))
        // Hard cap 20 MB for inline preview; larger files can use the web UI.
        if (buf.length > 20 * 1024 * 1024) return send(res, 200, { ok: false, error: 'file too large for inline download (>20MB), open in AnyShare web UI' })
        const name = (() => {
          const cd = r.headers.get('content-disposition') || ''
          const m = cd.match(/filename\*?=(?:UTF-8'')?([^;]+)/i)
          return m ? decodeURIComponent(m[1].replace(/"/g, '')) : 'download'
        })()
        return send(res, 200, { ok: true, name, size: buf.length, content: buf.toString('base64') })
      }

      case 'preview-url': {
        const { docid } = body
        if (!docid) return send(res, 400, { error: 'docid required' })
        const gns = String(docid).replace(/^gns:\/\//, '')
        return send(res, 200, { ok: true, url: `http://${AUTH_HOST}/#/preview/document?gns=${encodeURIComponent(gns)}` })
      }

      default:
        return send(res, 404, { error: `unknown action: ${action}` })
    }
  } catch (e) {
    return send(res, 200, { ok: false, error: e?.message || String(e) })
  }
}

/** Host half: only the proxy route; no other services. */
export function apply(ctx) {
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: '/anyshare-api',
      handler,
    })
    ctx.logger?.info?.('[anyshare-drive] proxy registered at /anyshare-api/*')
    return dispose
  }, 'anyshare-drive: proxy')
}
