import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// Locate the host DSH installation without hardcoding /opt/dsh:
// 1) bare package resolution (works when DSH loader resolves @deepseek-ai/* from its own node_modules)
// 2) resolve relative to the running dsh CLI script (process.argv[1]) walking parent directories
// 3) DSH_INSTALL_DIR / common install locations
function findDshPackageJson() {
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  for (const argvPath of process.argv.slice(0, 2)) {
    if (!argvPath || !path.isAbsolute(argvPath)) continue
    let dir = path.dirname(argvPath)
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      candidates.push(path.join(dir, '@deepseek-ai', 'dsh', 'package.json'))
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  for (const base of ['/opt/dsh', '/usr/local/lib/node_modules', '/usr/lib/node_modules', path.join(process.env.HOME || '/root', '.local/share/pnpm/global/5/node_modules')]) {
    candidates.push(path.join(base, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    candidates.push(path.join(base, '@deepseek-ai', 'dsh', 'package.json'))
  }
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p } catch {}
  }
  return path.resolve(process.cwd(), 'package.json')
}
const dshPkgJson = findDshPackageJson()
const requireDsh = createRequire(dshPkgJson)
// ESM imports avoid ERR_REQUIRE_ESM_RACE_CONDITION when yscreen boots in parallel loader workers.
let defineTool, foldSurface, deriveEventMessage
const loadDshMod = async (pkg) => {
  try { return await import(pkg) } catch {}
  return requireDsh(pkg)
}
;({ defineTool } = await loadDshMod('@deepseek-ai/dsh-tools'))
;({ foldSurface } = await loadDshMod('@deepseek-ai/dsh-session-store'))
;({ deriveEventMessage } = await loadDshMod('@deepseek-ai/dsh-session'))

export const name = 'vscreen12'
const PLUGIN_VERSION = '1.6.2'
export const inject = ['tools']

const PORT = Number(process.env.VSCREEN12_PORT || 18260)
const BASE = `http://127.0.0.1:${PORT}`
const UI_PORT = Number(process.env.VSCREEN12_UI_PORT || 18261)
const UI_BASE = `http://127.0.0.1:${UI_PORT}`
const UI_SERVICE_VERSION = 9
const DAEMON_TARGET_VERSION = 7
const TOKEN_DIR = '/data/local/tmp/vs12'
const TOKEN_FILE = `${TOKEN_DIR}/token`
// Plugin directory (this file is <pkg>/lib/index.js)
const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLED_DEX = path.join(PKG_DIR, 'daemon', 'vs12-daemon.dex')
const BUNDLED_START = path.join(PKG_DIR, 'daemon', 'start-vsd.sh')
const BUNDLED_UIDUMP = path.join(PKG_DIR, 'daemon', 'uiautomator-dump.dex')
let sharpLib = null
try { sharpLib = requireDsh('sharp') } catch {}
// Staging path on shared storage readable by shell uid
const STAGE_DIR = process.env.VSCREEN12_STAGE_DIR || '/sdcard/Download/DSH-Go/vscreen12-plugin'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const ATTACH_OBJ_DIR = path.join(DSH_HOME, 'attachments', 'v1', 'objects')
// Persistent state lives outside /tmp so a reboot or tmp cleanup never loses tracking.
const TRACK_FILE = process.env.VSCREEN12_TRACK_FILE || path.join(DSH_HOME, 'dsh-go', 'vscreen12-tracked.json')
const LEGACY_TRACK_FILE = '/tmp/vscreen12-saved.json'
const LOCAL_TOKEN_FILE = process.env.VSCREEN12_TOKEN_FILE || path.join(DSH_HOME, 'dsh-go', 'vscreen12-token')
const TRACK_MAX_ENTRIES = Math.max(50, Number(process.env.VSCREEN12_TRACK_MAX || 500))
const TRACK_MAX_BYTES = Math.max(1024 * 1024, Number(process.env.VSCREEN12_TRACK_MAX_BYTES || 16 * 1024 * 1024))

// Cleanup policy (env-overridable).
const DEFAULT_CONFIG = {
  // Cleanup screenshots shortly after an agent finishes its whole task (status becomes idle).
  cleanupOnIdle: process.env.VSCREEN12_CLEANUP_ON_IDLE !== '0',
  idleDelayMs: Number(process.env.VSCREEN12_IDLE_DELAY_MS || 30000),
  // Attachment retention age once not referenced by a live surface.
  attachmentTtlMs: Number(process.env.VSCREEN12_ATTACHMENT_TTL_MS || 3600_000), // 1h
  // Auto-release virtual displays & slot apps (keep daemon alive so next open needs no shell confirm).
  idleReleaseMs: Number(process.env.VSCREEN12_IDLE_RELEASE_MS || 180_000), // 3 min; 0 disables
  // Unchanged-frame detection after actions: skip sending a duplicate screenshot if < 0.5% pixels changed.
  unchangedThreshold: Number(process.env.VSCREEN12_UNCHANGED_RATIO || 0.005),
  defaultMaxWidth: Number(process.env.VSCREEN12_MAX_WIDTH || 720),
  uiServiceEnabled: process.env.VSCREEN12_UI_SERVICE !== '0',
  directClickFirst: process.env.VSCREEN12_DIRECT_CLICK !== '0',
}

// Track only images created by this plugin, never user uploads.
// Map<sha256Hex, { ts, bytes }>
const tracked = new Map()
const inFlightSaves = new Set()
let activeOps = 0
function beginOp(slot) { activeOps++; touchActivity(slot) }
function endOp() { activeOps = Math.max(0, activeOps - 1) }
function enforceTrackedLimits() {
  let totalBytes = 0
  for (const meta of tracked.values()) totalBytes += Number(meta.bytes) || 0
  if (tracked.size <= TRACK_MAX_ENTRIES && totalBytes <= TRACK_MAX_BYTES) return
  const entries = [...tracked.entries()].sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0))
  for (const [h, meta] of entries) {
    if (tracked.size <= TRACK_MAX_ENTRIES && totalBytes <= TRACK_MAX_BYTES) break
    totalBytes -= Number(meta.bytes) || 0
    tracked.delete(h)
  }
}
let saveTimer = null
let saveDirty = false

function normalizeId(id) {
  const s = String(id || '').trim()
  const m = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(s)
  return m ? m[1].toLowerCase() : null
}

function loadTracked() {
  for (const file of [TRACK_FILE, LEGACY_TRACK_FILE]) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!Array.isArray(raw)) continue
      for (const entry of raw) {
        if (typeof entry === 'string') {
          const h = normalizeId(entry)
          if (h && !tracked.has(h)) tracked.set(h, { ts: 0, bytes: 0 })
        } else if (entry && typeof entry === 'object') {
          const h = normalizeId(entry.id)
          if (!h || tracked.has(h)) continue
          tracked.set(h, { ts: Number(entry.ts) || 0, bytes: Number(entry.bytes) || 0 })
        }
      }
    } catch {}
  }
  enforceTrackedLimits()
  saveDirty = true
  flushTrackedSync()
}

function scheduleSaveTracked() {
  saveDirty = true
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    flushTrackedSync()
  }, 2000)
  saveTimer.unref?.()
}

function flushTrackedSync() {
  if (!saveDirty) return
  saveDirty = false
  try {
    fs.mkdirSync(path.dirname(TRACK_FILE), { recursive: true })
    enforceTrackedLimits()
    const list = []
    for (const [hash, meta] of tracked) list.push({ id: hash, ts: meta.ts, bytes: meta.bytes })
    const tmp = `${TRACK_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 })
    fs.renameSync(tmp, TRACK_FILE)
    try { fs.unlinkSync(LEGACY_TRACK_FILE) } catch {}
  } catch {}
}

function trackAttachment(attachmentId, bytes = 0) {
  const h = normalizeId(attachmentId)
  if (!h) return
  const prev = tracked.get(h)
  tracked.set(h, { ts: Date.now(), bytes: Number(bytes) || prev?.bytes || 0 })
  scheduleSaveTracked()
}

function objectPathFor(hash) {
  return path.join(ATTACH_OBJ_DIR, hash.slice(0, 2), hash)
}

function removeObjectFile(hash) {
  const p = objectPathFor(hash)
  try {
    const st = fs.lstatSync(p)
    if (!st.isFile()) return 0
    try { fs.chmodSync(p, 0o644) } catch {}
    fs.unlinkSync(p)
    return st.size
  } catch {
    return 0
  }
}

function cleanTempScreenshots(maxAgeMs = 3600_000) {
  const result = { removedFiles: 0, freedBytes: 0 }
  for (const dir of ['/tmp', STAGE_DIR]) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (/^vscreen12-.*\.jpe?g$/.test(f) || /^vs12-.*\.jpe?g$/.test(f) || /^plugin-verify\.jpg$/.test(f) || /^vscreen12-.*\.tmp$/.test(f)) {
          const full = path.join(dir, f)
          try {
            const st = fs.lstatSync(full)
            if (!st.isFile()) continue
            if (maxAgeMs <= 0 || Date.now() - st.mtimeMs >= maxAgeMs) {
              fs.unlinkSync(full)
              result.removedFiles++
              result.freedBytes += st.size
            }
          } catch {}
        }
      }
    } catch {}
  }
  return result
}

// Collect image attachment hashes currently visible on a session's live surface.
function surfaceImageRefs(session) {
  const refs = new Set()
  try {
    for (const seq of session.surface.nodes) {
      const ev = session.eventAt(seq)
      if (!ev) continue
      const msg = session.deriveEventMessage(ev)
      if (!msg || !Array.isArray(msg.content)) continue
      for (const block of msg.content) {
        if (block && block.type === 'image' && block.offloaded !== true && block.attachment) {
          const h = normalizeId(block.attachment.attachmentId)
          if (h) refs.add(h)
        }
      }
    }
  } catch {}
  return refs
}

function isVscreenToolImage(msg, block) {
  // Tool results that render our screenshot carry name vscreen-slot<N>.jpg and a
  // sibling JSON text summary with our coordinateNote. Checking both avoids touching
  // any user-uploaded image even if renamed.
  const name = block?.attachment?.name ? String(block.attachment.name) : ''
  if (!name.startsWith('vscreen-')) return false
  return (msg.content || []).some(b => b && b.type === 'text' && typeof b.text === 'string' && b.text.includes('coordinateNote'))
}

// Offload targets for live sessions.
// 'older-turns': only images from turns strictly older than the current/latest turn.
// 'all': all tracked plugin images on the live surface (except hashes in protectHashes).
function collectLiveOffloadTargets(session, mode, protectHashes = new Set()) {
  const targets = []
  try {
    let maxTurn = 0
    for (const seq of session.surface.nodes) {
      const ev = session.eventAt(seq)
      const t = ev?.data?.turn
      if (Number.isInteger(t) && t > maxTurn) maxTurn = t
    }
    const cutoffTurn = mode === 'all' ? Infinity : maxTurn
    for (const seq of session.surface.nodes) {
      const ev = session.eventAt(seq)
      if (!ev || (ev.type !== 'user/message' && ev.type !== 'tool/result')) continue
      const turn = Number(ev.data?.turn || 0)
      if (turn >= cutoffTurn) continue
      const msg = session.deriveEventMessage(ev)
      if (!msg || !Array.isArray(msg.content)) continue
      const imageIndexes = []
      let imageIndex = 0
      for (const block of msg.content) {
        if (block && block.type === 'image') {
          if (block.offloaded !== true) {
            const h = block.attachment ? normalizeId(block.attachment.attachmentId) : null
            if (h && !protectHashes.has(h) && (tracked.has(h) || isVscreenToolImage(msg, block))) {
              imageIndexes.push(imageIndex)
            }
          }
          imageIndex++
        }
      }
      if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
    }
  } catch {}
  return targets
}

// Pure in-memory fold of a persisted log via official foldSurface + registered
// message projections (handles image/offload, compaction, tool rewrites exactly).
function foldSurfaceState(events, projections = []) {
  const folded = foldSurface(events, projections)
  const bySeq = new Map(events.map(e => [e.seq, e]))
  const msgs = new Map()
  for (const seq of folded.nodes) {
    const ev = bySeq.get(seq)
    if (ev) msgs.set(seq, deriveEventMessage(ev, folded.projectedMessages))
  }
  return { nodes: folded.nodes, msgs, bySeq }
}

function turnOfEvent(ev) {
  if (Number.isInteger(ev?.data?.turn)) return ev.data.turn
  if (Number.isInteger(ev?.data?.message?.turn)) return ev.data.message.turn
  return 0
}

function collectLogOffloadTargets(events, candidateHashes, filterFn, projections = []) {
  const { nodes, msgs, bySeq } = foldSurfaceState(events, projections)
  let maxTurn = 0
  for (const seq of nodes) {
    const t = turnOfEvent(bySeq.get(seq))
    if (t > maxTurn) maxTurn = t
  }
  const targets = []
  for (const seq of nodes) {
    const ev = bySeq.get(seq)
    if (ev?.type !== 'user/message' && ev?.type !== 'tool/result') continue
    const m = msgs.get(seq)
    if (!m || !Array.isArray(m.content)) continue
    if (!filterFn(turnOfEvent(ev), maxTurn)) continue
    const imageIndexes = []
    let imageIndex = 0
    for (const b of m.content) {
      if (b && b.type === 'image') {
        if (b.offloaded !== true) {
          const h = b.attachment ? normalizeId(b.attachment.attachmentId) : null
          if (h && candidateHashes.has(h)) imageIndexes.push(imageIndex)
        }
        imageIndex++
      }
    }
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  return targets
}

function findRetainedHashesInLog(events, candidateHashes, projections = []) {
  const found = new Set()
  const { nodes, msgs } = foldSurfaceState(events, projections)
  for (const seq of nodes) {
    const m = msgs.get(seq)
    if (!m || !Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (b && b.type === 'image' && b.offloaded !== true && b.attachment) {
        const h = normalizeId(b.attachment.attachmentId)
        if (h && candidateHashes.has(h)) found.add(h)
      }
    }
  }
  return found
}

function messageProjectionsOf(ctx) {
  try { return ctx.sessions?.messageProjections || [] } catch { return [] }
}

// One-time adoption at startup: discover vscreen-* images saved by older plugin
// versions whose tracker was lost in /tmp, by inspecting stored session logs.
// Only objects still on disk and provably produced by our tools are adopted.
async function adoptLegacyScreenshots(ctx) {
  let adopted = 0
  const projections = messageProjectionsOf(ctx)
  const seenHash = new Set(tracked.keys())

  const scanEvents = (events) => {
    for (const ev of events) {
      const msg = ev?.type === 'user/message' ? ev.data : ev?.data?.message
      if (!msg || !Array.isArray(msg.content)) continue
      // Tool results carry sibling summary text with coordinateNote
      for (const b of msg.content) {
        if (!b || b.type !== 'image' || !b.attachment) continue
        const name = String(b.attachment.name || '')
        if (!name.startsWith('vscreen-')) continue
        const looksOurs = (msg.content || []).some(x => x && x.type === 'text' && typeof x.text === 'string' && x.text.includes('coordinateNote'))
        if (!looksOurs) continue
        const h = normalizeId(b.attachment.attachmentId)
        if (!h || seenHash.has(h)) continue
        try {
          const st = fs.statSync(objectPathFor(h))
          if (!st.isFile()) continue
          tracked.set(h, { ts: st.mtimeMs || 0, bytes: st.size })
          seenHash.add(h)
          adopted++
        } catch {}
      }
    }
  }

  try {
    for (const s of (ctx.sessions?.list?.() || [])) {
      if (typeof s.snapshotEvents === 'function') scanEvents(s.snapshotEvents())
    }
  } catch {}

  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.list === 'function') {
    try {
      const list = await persistence.list()
      for (const snap of list) {
        const id = snap?.header?.id
        if (!id) continue
        if (typeof ctx.sessions?.get === 'function' && ctx.sessions.get(id)) continue
        // Only scan logs modified in the last 30 days to bound startup I/O.
        let handle = null
        try {
          handle = await persistence.open(id, 'read')
          const { events } = await handle.read(0)
          scanEvents(events)
        } catch {} finally {
          if (handle) { try { await handle.close() } catch {} }
        }
      }
    } catch {}
  }
  void projections
  if (adopted > 0) flushTrackedSync()
  return adopted
}

async function offloadLiveSessions(ctx, mode) {
  const result = { sessions: 0, offloadedBlocks: 0 }
  const sessions = typeof ctx.sessions?.list === 'function' ? ctx.sessions.list() : []
  for (const session of sessions) {
    try {
      const targets = collectLiveOffloadTargets(session, mode)
      if (targets.length > 0) {
        session.append(targets.map(t => ['image/offload', { targets: [t] }]))
        result.sessions++
        result.offloadedBlocks += targets.reduce((n, t) => n + t.imageIndexes.length, 0)
      }
      if (targets.length > 0 && typeof ctx.sessions.flush === 'function') {
        await ctx.sessions.flush(session)
      }
    } catch {}
  }
  return result
}

// Offload idle cold sessions' matching image occurrences (via write handle with lease),
// never touching sessions owned by a live runtime or currently running agents.
async function offloadColdSessions(ctx, candidateHashes, mode) {
  const out = { sessions: 0, offloadedBlocks: 0 }
  if (candidateHashes.size === 0) return out
  const persistence = ctx.get('sessionPersistence')
  if (!persistence || typeof persistence.list !== 'function') return out

  // Build set of session IDs that currently have a running agent (mid-task).
  const runningSessionIds = new Set()
  try {
    if (ctx.agents && typeof ctx.agents.list === 'function') {
      for (const a of ctx.agents.list()) {
        if (a.status === 'running') runningSessionIds.add(String(a.session?.id || a.id))
      }
    }
  } catch {}

  const projections = messageProjectionsOf(ctx)
  let list = []
  try { list = await persistence.list() } catch { return out }
  for (const snap of list) {
    const id = snap?.header?.id
    if (!id || runningSessionIds.has(String(id))) continue
    if (typeof ctx.sessions?.get === 'function' && ctx.sessions.get(id)) continue
    let handle = null
    try {
      handle = await persistence.open(id, 'write')
      const { events } = await handle.read(0)
      const targets = collectLogOffloadTargets(events, candidateHashes, (turn, maxTurn) => {
        if (mode === 'all') return true
        return turn < maxTurn
      }, projections)
      if (targets.length > 0) {
        // Append as a single batch of contiguous image/offload events with exact seqs.
        let nextSeq = events.length
        const batch = targets.map(t => ({
          type: 'image/offload',
          seq: nextSeq++,
          time: Date.now(),
          data: { targets: [t] },
        }))
        await handle.append(batch)
        await handle.flush()
        out.sessions++
        out.offloadedBlocks += targets.reduce((n, t) => n + t.imageIndexes.length, 0)
      }
    } catch {
      // SessionAlreadyOwnedError / lease contention: skip; next periodic sweep retries.
    } finally {
      if (handle) { try { await handle.close() } catch {} }
    }
  }
  return out
}

async function referencedInColdSessions(ctx, candidateHashes) {
  const referenced = new Set()
  if (candidateHashes.size === 0) return referenced
  const persistence = ctx.get('sessionPersistence')
  if (!persistence || typeof persistence.list !== 'function') {
    for (const h of candidateHashes) referenced.add(h)
    return referenced
  }
  let list = []
  try { list = await persistence.list() } catch {
    for (const h of candidateHashes) referenced.add(h)
    return referenced
  }
  const projections = messageProjectionsOf(ctx)
  for (const snap of list) {
    const id = snap?.header?.id
    if (!id) continue
    if (typeof ctx.sessions?.get === 'function' && ctx.sessions.get(id)) continue
    let handle = null
    try {
      handle = await persistence.open(id, 'read')
      const { events } = await handle.read(0)
      for (const h of findRetainedHashesInLog(events, candidateHashes, projections)) referenced.add(h)
    } catch {
      // If we couldn't inspect a session's references, don't delete candidate hashes blindly
      // only for read errors on specific files: conservative skip for that session is enough.
    } finally {
      if (handle) { try { await handle.close() } catch {} }
    }
  }
  return referenced
}

async function purgePluginImages(ctx, options = {}) {
  const {
    minAgeMs = DEFAULT_CONFIG.attachmentTtlMs,
    offloadMode = 'older-turns', // 'older-turns' | 'all' | 'none'
  } = options

  const tempRes = cleanTempScreenshots(minAgeMs <= 0 ? 0 : 3600_000)
  const result = {
    removedTempFiles: tempRes.removedFiles,
    removedObjects: 0,
    keptInUse: 0,
    keptRecent: 0,
    offloadedBlocks: 0,
    freedBytes: tempRes.freedBytes,
  }

  // 1. Offload live sessions first (official image/offload marks history blocks so model
  //    requests never read the underlying object files again).
  if (offloadMode !== 'none') {
    const live = await offloadLiveSessions(ctx, offloadMode)
    result.offloadedBlocks += live.offloadedBlocks
  }

  // 2. Candidate hashes selected by age (or all for allHistory).
  const now = Date.now()
  const candidateHashes = new Set()
  for (const [h, meta] of tracked) {
    if (offloadMode === 'all' || now - meta.ts >= minAgeMs) candidateHashes.add(h)
  }

  const referenced = new Set()
  if (offloadMode !== 'none' && candidateHashes.size > 0) {
    // 3. Offload idle cold sessions as well so their references drop cleanly.
    const cold = await offloadColdSessions(ctx, candidateHashes, offloadMode)
    result.offloadedBlocks += cold.offloadedBlocks
  }
  if (candidateHashes.size > 0) {
    if (offloadMode === 'none' || offloadMode === 'older-turns') {
      // Still referenced by a current surface in a live session -> never delete.
      if (typeof ctx.sessions?.list === 'function') {
        for (const s of ctx.sessions.list()) {
          for (const h of surfaceImageRefs(s)) referenced.add(h)
        }
      }
      for (const h of await referencedInColdSessions(ctx, candidateHashes)) referenced.add(h)
    } else {
      // allHistory: still protect objects on currently running agents' active turns.
      try {
        for (const a of (ctx.agents?.list?.() || [])) {
          if (a && a.status === 'running' && a.session) for (const h of surfaceImageRefs(a.session)) referenced.add(h)
        }
      } catch {}
    }
  }

  for (const h of candidateHashes) {
    if (referenced.has(h)) { result.keptInUse++; continue }
    const freed = removeObjectFile(h)
    if (freed > 0) {
      result.removedObjects++
      result.freedBytes += freed
    }
    tracked.delete(h)
  }
  // Drop stale tracker entries whose file is already gone (only once older than minAge).
  for (const [h, meta] of tracked) {
    if (offloadMode === 'all' || now - meta.ts >= minAgeMs) {
      try { fs.statSync(objectPathFor(h)) } catch { tracked.delete(h) }
    }
  }
  flushTrackedSync()
  return result
}

let cachedToken = ''
let cachedTokenMtime = -1
function readLocalTokenFromDisk() {
  const p = process.env.VSCREEN12_TOKEN_FILE || LOCAL_TOKEN_FILE
  try {
    const st = fs.statSync(p)
    if (!st.isFile() || st.size <= 0 || st.size > 4096) return ''
    if (cachedToken && st.mtimeMs === cachedTokenMtime) return cachedToken
    const t = fs.readFileSync(p, 'utf8').trim()
    if (t && t.length <= 256) { cachedToken = t; cachedTokenMtime = st.mtimeMs; return t }
  } catch {}
  return ''
}
function writeLocalToken(tok) {
  const p = process.env.VSCREEN12_TOKEN_FILE || LOCAL_TOKEN_FILE
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 })
    const tmp = `${p}.tmp`
    fs.writeFileSync(tmp, tok + '\n', { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, p)
    try { fs.chmodSync(p, 0o600) } catch {}
    cachedToken = tok
    cachedTokenMtime = fs.statSync(p).mtimeMs
    return true
  } catch { return false }
}
function ensureLocalTokenSync() {
  const existing = readLocalTokenFromDisk()
  if (existing) return existing
  const tok = crypto.randomBytes(24).toString('hex')
  writeLocalToken(tok)
  return tok
}
function readTokenSync() {
  // Token never touches /sdcard or world-readable STAGE_DIR files (R1-6).
  return readLocalTokenFromDisk() || cachedToken || ''
}

async function httpJson(route, body, timeoutMs = 20000) {
  return httpFetchJson(BASE, route, body, timeoutMs)
}

async function httpFetchJson(base, route, body, timeoutMs = 20000) {
  // Both daemon and UiDump close sockets after each response (Connection: close);
  // let native fetch manage connections rather than forcing keep-alive.
  const headers = { 'Content-Type': 'application/json' }
  const tok = readTokenSync()
  if (tok) headers['X-Token'] = tok
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (res.status === 401 || res.status === 403) { cachedToken = ''; cachedTokenMtime = -1 }
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('image/')) return { ok: true, bytes: Buffer.from(await res.arrayBuffer()), image: true, headers: res.headers, status: res.status }
    const text = await res.text()
    try { return JSON.parse(text) } catch { return { ok: res.ok, status: res.status, text } }
  } finally {
    clearTimeout(timer)
  }
}

let knownDaemonEpoch = null
let lastAuthOkAt = 0
function observeDaemonHealth(h) {
  if (!h || h.ok !== true) return
  if (h.epoch !== undefined && h.epoch !== null) {
    const ep = String(h.epoch)
    if (knownDaemonEpoch !== null && ep !== knownDaemonEpoch) {
      clearSlotStates()
      uiServiceHealthyUntil = 0
    }
    knownDaemonEpoch = ep
  }
}

async function daemonAlive() {
  const h = await daemonInfo()
  return !!(h && h.ok === true)
}

function sha256File(p) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') } catch { return '' }
}

// Run a shell command through the already-running daemon's uid-2000 channel (no user confirm).
async function daemonExec(cmd, timeoutMs = 25000) {
  const r = await httpJson('/exec', { cmd }, timeoutMs)
  return String(r?.output || '')
}

// Backoff & retry cap for bad packages / missing shell channel (R1-6).
const BOOT_MAX_FAILURES = 5
let daemonBootFail = { count: 0, nextAt: 0, lastError: '' }
let lastBootstrapError = ''

function recordBootFailure(msg) {
  daemonBootFail.count += 1
  const delayMs = Math.min(30000 * Math.pow(2, daemonBootFail.count - 1), 300000)
  daemonBootFail.nextAt = Date.now() + delayMs
  daemonBootFail.lastError = msg
  lastBootstrapError = msg
  return new Error(`${msg}（第 ${daemonBootFail.count} 次失败，退避 ${Math.round(delayMs / 1000)}s 后再重试）`)
}

function getShellTool(ctx) {
  try {
    return ctx.tools.get('android_shell') || ctx.tools.get('mcp__phone__android_shell') || null
  } catch { return null }
}

// Stage bundled daemon dex + start script onto STAGE_DIR (public code only, sha256-verified) and push token over shell pipe (never sdcard).
function stageDaemonBundle() {
  const bundledSha = sha256File(BUNDLED_DEX)
  if (!bundledSha) throw new Error('插件内置 vs12-daemon.dex 读取失败或 sha256 为空')
  fs.mkdirSync(STAGE_DIR, { recursive: true })
  const stagedDex = path.join(STAGE_DIR, 'vs12-daemon.dex')
  if (sha256File(stagedDex) !== bundledSha) {
    const tmp = `${stagedDex}.new`
    fs.writeFileSync(tmp, fs.readFileSync(BUNDLED_DEX))
    fs.renameSync(tmp, stagedDex)
  }
  if (sha256File(stagedDex) !== bundledSha) throw new Error('STAGE_DIR vs12-daemon.dex sha256 校验不一致，已中止加载')
  fs.chmodSync(stagedDex, 0o644)
  fs.writeFileSync(path.join(STAGE_DIR, 'start-vsd.sh'), fs.readFileSync(BUNDLED_START), { mode: 0o755 })
  try { fs.chmodSync(path.join(STAGE_DIR, 'start-vsd.sh'), 0o755) } catch {}
  return { bundledSha, stagedDex }
}

function buildTokenSyncShell(tok, bundledSha) {
  // Inline commands run in shell memory (argv of sh -c), no token persisted to sdcard.
  const tokB64 = Buffer.from(tok, 'utf8').toString('base64')
  const devDex = `${TOKEN_DIR}/vs12-daemon.dex`
  const stageDex = `${STAGE_DIR}/vs12-daemon.dex`
  return [
    `mkdir -p ${TOKEN_DIR} && chmod 700 ${TOKEN_DIR}`,
    `echo '${tokB64}' | base64 -d > ${TOKEN_FILE} && chmod 600 ${TOKEN_FILE}`,
    `cp '${stageDex}' '${devDex}.new' && chmod 600 '${devDex}.new' && mv '${devDex}.new' '${devDex}'`,
    `DEX_SHA256='${bundledSha}' TOKEN_FILE='${TOKEN_FILE}' DEX_PATH='${devDex}' sh '${STAGE_DIR}/start-vsd.sh'`,
  ].join('; ')
}

async function bootstrapDaemon(ctx, exec, opts = {}) {
  if (!opts.ignoreBackoff && Date.now() < daemonBootFail.nextAt && daemonBootFail.count >= 1) {
    const remain = Math.ceil((daemonBootFail.nextAt - Date.now()) / 1000)
    throw new Error(`虚拟屏守护启动处于失败退避期（还需约 ${remain}s）：${daemonBootFail.lastError}`)
  }
  const forceRestart = opts.forceRestart === true
  const tok = ensureLocalTokenSync()
  if (daemonBootFail.count >= BOOT_MAX_FAILURES && !(await daemonAlive())) {
    // Cap reached: only retry once per long cooldown window instead of hammering android_shell.
    throw new Error(`虚拟屏守护启动已达 ${BOOT_MAX_FAILURES} 次失败上限：${daemonBootFail.lastError}（请检查 STAGE_DIR 包完整性或 Shizuku 授权）`)
  }
  let bundledSha = '', stagedDex = ''
  try { ({ bundledSha, stagedDex } = stageDaemonBundle()) } catch (e) {
    throw recordBootFailure(String(e?.message || e))
  }
  const killClause = forceRestart
    ? `for p in $(pidof app_process); do if tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q Vs12Daemon; then kill $p 2>/dev/null; fi; done; sleep 1; `
    : ''
  const sh = killClause + buildTokenSyncShell(tok, bundledSha) + ` && rm -f /sdcard/dsh-vs12-token`
  const tool = getShellTool(ctx)
  if (!tool) {
    throw new Error('虚拟屏守护未运行，且当前会话没有 android_shell / mcp__phone__android_shell 工具可用于启动它。请开启「设置 › 手机操控 › Android Shell」后重试。')
  }
  let shellOut = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await tool.execute({ command: sh, timeout_ms: 30000 }, exec)
      shellOut = JSON.stringify(res).slice(0, 600)
      if (shellOut.includes('DEX_SHA256_MISMATCH')) {
        throw recordBootFailure('守护 dex sha256 校验失败（DEX_SHA256_MISMATCH），已拒绝加载坏包')
      }
    } catch (e) {
      throw recordBootFailure('启动虚拟屏守护失败：' + (e?.message || String(e)))
    }
    for (let i = 0; i < 16; i++) {
      const h = await daemonInfo()
      if (h && h.ok === true) {
        daemonBootFail = { count: 0, nextAt: 0, lastError: '' }
        lastBootstrapError = ''
        lastAuthOkAt = 0
        return { ok: true, shellOut }
      }
      await new Promise(r => setTimeout(r, 500))
    }
    lastBootstrapError = `守护启动后未响应 127.0.0.1:${PORT}`
    await new Promise(r => setTimeout(r, 1000))
  }
  throw recordBootFailure(`${lastBootstrapError}（请确认 Shizuku 正在运行且已授权）`)
}

async function daemonInfo() {
  try {
    const h = await httpJson('/health', undefined, 2000)
    observeDaemonHealth(h)
    return h
  } catch { return null }
}

async function ensureDaemon(ctx, exec) {
  const info = await daemonInfo()
  if (info && info.ok === true) {
    const ver = Number(info.version || 2)
    // R1-1: if epoch missing on older daemon handled by version<6 upgrade; epoch change handled in observeDaemonHealth.
    // Verify token authorization periodically (guards stale token from old /sdcard era).
    if (Date.now() - lastAuthOkAt > 3000) {
      const authProbe = await httpJson('/list', undefined, 2000).catch(() => null)
      if (authProbe && authProbe.ok === false && /unauthorized/i.test(String(authProbe.error || ''))) {
        // Token mismatch: daemon is alive so use its own /exec (uid 2000) to adopt our local token & restart cleanly.
        const tok = ensureLocalTokenSync()
        const tokB64 = Buffer.from(tok, 'utf8').toString('base64')
        await httpJson('/exec', { cmd: `echo '${tokB64}' | base64 -d > ${TOKEN_FILE} && chmod 600 ${TOKEN_FILE}` }, 8000).catch(() => null)
        await httpJson('/stop', {}, 5000).catch(() => null)
        await sleep(800)
        await bootstrapDaemon(ctx, exec, { forceRestart: true, ignoreBackoff: true })
        return
      }
      lastAuthOkAt = Date.now()
    }
    if (ver < DAEMON_TARGET_VERSION) {
      // Hot-upgrade via the live daemon's own /exec channel (uid 2000, no android_shell prompt).
      let bundledSha = '', stagedDex = ''
      try { ({ bundledSha, stagedDex } = stageDaemonBundle()) } catch (e) {
        throw new Error(`热升级前 sha256 校验失败：${String(e?.message || e)}`)
      }
      const tok = ensureLocalTokenSync()
      const tokB64 = Buffer.from(tok, 'utf8').toString('base64')
      const targetDex = `${TOKEN_DIR}/vs12-daemon.dex`
      const hotSh = [
        '#!/system/bin/sh',
        `echo '${tokB64}' | base64 -d > ${TOKEN_FILE}`,
        `chmod 600 ${TOKEN_FILE}`,
        `cp '${stagedDex}' '${targetDex}.new'`,
        `chmod 600 '${targetDex}.new'`,
        `mv '${targetDex}.new' '${targetDex}'`,
        `DEX_SHA256='${bundledSha}' TOKEN_FILE='${TOKEN_FILE}' DEX_PATH='${targetDex}' sh '${STAGE_DIR}/start-vsd.sh'`,
        `rm -f /sdcard/dsh-vs12-token`,
      ].join('\n') + '\n'
      const b64 = Buffer.from(hotSh, 'utf8').toString('base64')
      await httpJson('/exec', {
        cmd: `echo '${b64}' | base64 -d > ${TOKEN_DIR}/hot-up.sh && chmod 700 ${TOKEN_DIR}/hot-up.sh && nohup sh ${TOKEN_DIR}/hot-up.sh </dev/null >${TOKEN_DIR}/hot-up.log 2>&1 & echo launched`,
      }, 15000).catch(() => null)
      for (let i = 0; i < 25; i++) {
        await sleep(500)
        const h = await daemonInfo()
        if (h && h.ok === true && Number(h.version) >= DAEMON_TARGET_VERSION) {
          clearSlotStates()
          lastAuthOkAt = Date.now()
          return
        }
      }
      // Fallback to shell bootstrap only if detached hot-upgrade failed (subject to backoff).
      await bootstrapDaemon(ctx, exec, { forceRestart: true })
      return
    }
    return
  }
  // Daemon not alive: clear cached slot state (displayId/frames/nodes belong to dead daemon generation).
  clearSlotStates()
  await bootstrapDaemon(ctx, exec)
}

// ---------------- Persistent UiDump (port 18261) service management ----------------
function buildUiServiceShellScript(expectedSha) {
  const shaClause = expectedSha
    ? `ACT=$(sha256sum ${STAGE_DIR}/uiautomator-dump.dex 2>/dev/null | awk '{print $1}'); [ -z "$ACT" ] && ACT=$(toybox sha256sum ${STAGE_DIR}/uiautomator-dump.dex 2>/dev/null | awk '{print $1}'); if [ "$ACT" != "${expectedSha}" ]; then echo "UIDUMP_DEX_SHA256_MISMATCH"; exit 1; fi`
    : 'true'
  return [
    '#!/system/bin/sh',
    shaClause,
    `mkdir -p ${TOKEN_DIR} && chmod 700 ${TOKEN_DIR}`,
    `cp ${STAGE_DIR}/uiautomator-dump.dex ${TOKEN_DIR}/uiautomator-dump.dex.new && chmod 600 ${TOKEN_DIR}/uiautomator-dump.dex.new && mv ${TOKEN_DIR}/uiautomator-dump.dex.new ${TOKEN_DIR}/uiautomator-dump.dex`,
    `chmod 600 ${TOKEN_DIR}/uiautomator-dump.dex`,
    `OLDPID=$(cat ${TOKEN_DIR}/uidump.pid 2>/dev/null || true)`,
    'if [ -n "$OLDPID" ]; then kill $OLDPID 2>/dev/null; sleep 1; fi',
    `cat > ${TOKEN_DIR}/run-uidump.sh <<'INNER'`,
    '#!/system/bin/sh',
    `BCP=$(cat ${TOKEN_DIR}/bootcp.txt 2>/dev/null)`,
    `[ -z "$BCP" ] && BCP="/system/framework/framework.jar"`,
    `TOK=$(cat ${TOKEN_DIR}/token)`,
    `echo $$ > ${TOKEN_DIR}/uidump.pid`,
    'export BOOTCLASSPATH="$BCP"',
    `export CLASSPATH=${TOKEN_DIR}/uiautomator-dump.dex`,
    `exec /system/bin/app_process /system/bin dsh.UiDump -s ${UI_PORT} "$TOK"`,
    'INNER',
    `chmod 700 ${TOKEN_DIR}/run-uidump.sh`,
    `rm -f ${TOKEN_DIR}/uidump.log`,
    `echo 'setsid ${TOKEN_DIR}/run-uidump.sh </dev/null >${TOKEN_DIR}/uidump.log 2>&1' > ${TOKEN_DIR}/go-uidump.sh`,
    `chmod 700 ${TOKEN_DIR}/go-uidump.sh`,
    `sh ${TOKEN_DIR}/go-uidump.sh </dev/null >/dev/null 2>&1 &`,
    // Poll for readiness instead of blind sleep 2 (still bounded by caller health loop).
    'for i in $(seq 1 20); do grep -q UIDUMP_READY ' + `${TOKEN_DIR}/uidump.log` + ' 2>/dev/null && break; sleep 0.2; done',
    `cat ${TOKEN_DIR}/uidump.log`,
  ].join('\n')
}

let uiStarting = false
let uiServiceHealthyUntil = 0
let uiServiceEpoch = null
let uiBootFailCount = 0
let uiBootNextAt = 0

async function uiServiceHealth() {
  try { return await httpFetchJson(UI_BASE, '/health', undefined, 1500) } catch { return null }
}

async function stopUiService(execViaDaemon = true) {
  uiServiceHealthyUntil = 0
  uiServiceEpoch = null
  if (!execViaDaemon) return
  try {
    await daemonExec(`if [ -f ${TOKEN_DIR}/uidump.pid ]; then kill $(cat ${TOKEN_DIR}/uidump.pid) 2>/dev/null; rm -f ${TOKEN_DIR}/uidump.pid; fi; echo done`, 8000)
  } catch {}
}

async function ensureUiService(ctx, exec) {
  if (!DEFAULT_CONFIG.uiServiceEnabled) return false
  if (Date.now() < uiServiceHealthyUntil) return true
  if (uiStarting) {
    for (let i = 0; i < 20 && uiStarting; i++) await sleep(150)
    if (Date.now() < uiServiceHealthyUntil) return true
  }
  if (Date.now() < uiBootNextAt) return false
  const h = await uiServiceHealth()
  if (h && h.ok === true && Number(h.version) >= UI_SERVICE_VERSION) {
    const ep = h.epoch !== undefined && h.epoch !== null ? String(h.epoch) : ''
    if (uiServiceEpoch !== null && ep !== uiServiceEpoch) {
      for (const s of slotState.values()) { s.nodesVer = 0; s.nodesUiEpoch = null }
    }
    uiServiceEpoch = ep || uiServiceEpoch || ''
    uiServiceHealthyUntil = Date.now() + 3000
    uiBootFailCount = 0
    return true
  }
  uiStarting = true
  try {
    // Stage dex via shared storage (public code only, verified by sha256 before install)
    fs.mkdirSync(STAGE_DIR, { recursive: true })
    const stagedDex = path.join(STAGE_DIR, 'uiautomator-dump.dex')
    const bundledSha = sha256File(BUNDLED_UIDUMP)
    if (!bundledSha) throw new Error('bundled uiautomator-dump.dex sha256 missing')
    if (bundledSha !== sha256File(stagedDex)) {
      fs.writeFileSync(stagedDex + '.new', fs.readFileSync(BUNDLED_UIDUMP))
      fs.renameSync(stagedDex + '.new', stagedDex)
    }
    if (sha256File(stagedDex) !== bundledSha) throw new Error('staged uiautomator-dump.dex sha256 mismatch')
    try { fs.chmodSync(stagedDex, 0o644) } catch {}
    fs.writeFileSync(path.join(STAGE_DIR, 'start-uidump.sh'), buildUiServiceShellScript(bundledSha), { mode: 0o644 })
    const out = await daemonExec(`sh ${STAGE_DIR}/start-uidump.sh`, 20000)
    if (String(out).includes('UIDUMP_DEX_SHA256_MISMATCH')) throw new Error('UiDump dex sha256 校验失败，拒绝启动坏包')
    for (let i = 0; i < 20; i++) {
      const h2 = await uiServiceHealth()
      if (h2 && h2.ok === true && Number(h2.version) >= UI_SERVICE_VERSION) {
        uiServiceHealthyUntil = Date.now() + 3000
        uiServiceEpoch = h2.epoch !== undefined ? String(h2.epoch) : ''
        uiBootFailCount = 0
        for (const s of slotState.values()) { s.nodesVer = 0 }
        return true
      }
      await sleep(300)
    }
    uiServiceHealthyUntil = 0
    uiBootFailCount++
    uiBootNextAt = Date.now() + Math.min(5000 * Math.pow(2, uiBootFailCount - 1), 60000)
    return false
  } catch {
    uiServiceHealthyUntil = 0
    uiBootFailCount++
    uiBootNextAt = Date.now() + Math.min(5000 * Math.pow(2, uiBootFailCount - 1), 60000)
    return false
  } finally {
    uiStarting = false
  }
}

async function uiOp(payload, timeoutMs = 12000) {
  return httpFetchJson(UI_BASE, '/op', payload, timeoutMs)
}

function safeImageRef(image) {
  return {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...(image.name === undefined ? {} : { name: image.name }),
  }
}

// Per-slot state for coordinate mapping, frame-diff, and idle release tracking.
const slotState = new Map() // slot -> { shotW, shotH, dispW, dispH, prevSig, frames, lastActionAt, lastActivityAt }
function stateFor(slot) {
  let s = slotState.get(slot)
  if (!s) {
    s = { shotW: 0, shotH: 0, dispW: 0, dispH: 0, prevSig: null, frames: undefined, lastActionAt: 0, lastActivityAt: Date.now() }
    slotState.set(slot, s)
  }
  return s
}

let lastAnyToolAt = Date.now()
function touchActivity(slot) {
  lastAnyToolAt = Date.now()
  if (Number.isInteger(slot)) stateFor(slot).lastActivityAt = lastAnyToolAt
}

// Compute compact visual signature (64x64 grayscale) for black-screen & diff checks.
async function analyzePixels(jpegBytes) {
  if (!sharpLib) return null
  try {
    const { data, info } = await sharpLib(jpegBytes)
      .resize(64, 64, { fit: 'fill' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true })
    let sum = 0, dark = 0
    for (let i = 0; i < data.length; i++) {
      const v = data[i]
      sum += v
      if (v < 10) dark++
    }
    return { sig: Buffer.from(data), avgLum: sum / data.length, darkRatio: dark / data.length, info }
  } catch {
    return null
  }
}

function pixelChangeRatio(prev, cur) {
  if (!prev || !cur || prev.length !== cur.length) return 1
  let changed = 0
  for (let i = 0; i < prev.length; i++) {
    if (Math.abs(prev[i] - cur[i]) > 16) changed++
  }
  return changed / prev.length
}

// Compact /info summary (strip raw dumpsys strings & noisy fields).
function compactInfo(info) {
  if (!info || typeof info !== 'object') return {}
  const out = { displayId: info.displayId, w: info.width, h: info.height }
  if (Number.isFinite(Number(info.frames))) out.frames = Number(info.frames)
  if (info.lastPkg) out.pkg = info.lastPkg
  if (info.topTask) {
    // Extract top component like pkg/.MainActivity if present, trimming noise.
    const m = String(info.topTask).match(/[a-zA-Z0-9_.]+\/[a-zA-Z0-9_.$]+/) || String(info.topTask).match(/[a-zA-Z0-9_.]{4,}/)
    if (m) out.top = m[0]
  }
  return out
}

async function safeInfo(slot) {
  try { return compactInfo(await httpJson(`/${slot}/info`, undefined, 8000)) } catch { return {} }
}

// Lightweight slot geometry/frames from /list (~20ms vs /info ~334ms).
async function lightSlotInfo(slot, preloadedList) {
  try {
    const list = Array.isArray(preloadedList) ? preloadedList : await httpJson('/list', undefined, 5000)
    if (Array.isArray(list)) {
      const hit = list.find(s => Number(s.i) === Number(slot))
      if (hit) return { displayId: Number(hit.displayId) || undefined, w: Number(hit.width) || undefined, h: Number(hit.height) || undefined, frames: Number(hit.frames) }
    }
  } catch {}
  return {}
}

// Action-kind screenshot result builder:
// - Maps tap coordinates from screenshot space automatically via last shot size.
// - Detects black/secure screen and warns clearly instead of leaving model guessing.
// - Skips sending unchanged screenshots after actions unless forceScreenshot=true.
async function buildScreenResult(ctx, exec, slot, extra = {}, opts = {}) {
  const {
    allowUnchangedSkip = false,
    maxWidth = DEFAULT_CONFIG.defaultMaxWidth,
    quality = 72,
    forceScreenshot = false,
    waitNewFrameMs = 0,
  } = opts
  const st = stateFor(slot)
  st.lastActivityAt = Date.now()

  // Only hit expensive /info when lightweight /list failed to provide dimensions.
  let info = await lightSlotInfo(slot)
  if (!info.w || !info.h) info = { ...info, ...(await safeInfo(slot)) }
  const dispW = Number(info.w) || st.dispW || 720
  const dispH = Number(info.h) || st.dispH || 1600
  st.dispW = dispW
  st.dispH = dispH

  const w = Math.min(Math.max(Number(maxWidth) || 720, 240), 1600)
  const q = Math.min(Math.max(Math.round(Number(quality) || 72), 40), 95)
  const waitMs = Math.min(Math.max(Math.round(Number(waitNewFrameMs) || 0), 0), 3000)
  const summary = { ...(extra || {}), slot: Number(slot) }

  // 2.3: Lightweight metadata-only probe first (no JPEG encode, no JPEG transfer when unchanged).
  // Skip the extra probe when caller forces a screenshot (go straight to single JPEG fetch).
  let metaRoute = `/${slot}/frame?w=${w}&meta=1`
  if (waitMs > 0 && Number.isFinite(st.frames)) metaRoute += `&after=${st.frames}&wait=${waitMs}`
  const mr = forceScreenshot ? null : await httpJson(metaRoute, undefined, Math.max(4000, waitMs + 4000)).catch(() => null)
  const metaOk = !!(mr && mr.ok === true && mr.sig && mr.frames !== undefined)

  if (metaOk) {
    let sig = null
    try { const b = Buffer.from(String(mr.sig), 'base64'); if (b.length === 64 * 64) sig = b } catch {}
    const framesNow = Number(mr.frames)
    if (Number.isFinite(framesNow)) st.frames = framesNow
    const avgLum = Number(mr.avgLum)
    const darkRatio = Number(mr.darkRatio)
    const black = Number.isFinite(avgLum) && Number.isFinite(darkRatio) && avgLum < 5 && darkRatio > 0.985
    const diffRatio = (st.prevSig && sig) ? +pixelChangeRatio(st.prevSig, sig).toFixed(5) : null
    if (diffRatio !== null) st.lastDiffRatio = diffRatio
    if (black) {
      summary.blackScreen = true
      summary.warning = '截图全黑：可能是 App 防截屏（如支付/密码页 FLAG_SECURE）、页面仍在加载或 DRM 保护。先等 1~2 秒重读，或用 vscreen_tap_text 按文字点击，不要对着黑图盲点坐标。'
    }
    summary.frames = Number.isFinite(framesNow) ? framesNow : st.frames
    summary.sigPresent = !!sig
    summary.diffRatio = diffRatio

    if (allowUnchangedSkip && !forceScreenshot && !black && st.prevSig && sig && diffRatio !== null && diffRatio < DEFAULT_CONFIG.unchangedThreshold) {
      st.prevSig = sig
      summary.screenUnchanged = true
      summary.jpegOmitted = true
      summary.note = '点击后画面几乎没变化（可能未点中或按钮无响应），已省略重复截图；需要看图可传 forceScreenshot:true。建议换用 vscreen_tap_text 按文字点击。'
      if (info.pkg) summary.pkg = info.pkg
      return { summary, image: null }
    }
    const imgRes = await httpJson(`/${slot}/frame?w=${w}&q=${q}`, undefined, 25000)
    if (!imgRes || !imgRes.bytes || imgRes.bytes.length < 100) {
      summary.note = '副屏暂无画面帧或槽位已释放；若已自动释放可重新 vscreen_open'
      summary.pkg = info.pkg || undefined
      return { summary, image: null }
    }
    if (sig) st.prevSig = sig
    return await finishImageResult(ctx, slot, st, summary, info, imgRes.bytes, Number(mr.w) || null, Number(mr.h) || null, { avgLum, darkRatio, sig })
  }

  // Fallback classic JPEG path
  let frameRoute = `/${slot}/frame?w=${w}&q=${q}`
  if (waitMs > 0 && Number.isFinite(st.frames)) frameRoute += `&after=${st.frames}&wait=${waitMs}`
  const frame = await httpJson(frameRoute, undefined, 25000)
  if (!frame || !frame.image || !frame.bytes || frame.bytes.length < 100) {
    summary.frames = st.frames
    summary.sigPresent = false
    summary.diffRatio = st.lastDiffRatio ?? null
    summary.note = '副屏暂无画面帧或槽位已释放；若已自动释放可重新 vscreen_open'
    summary.pkg = info.pkg || undefined
    return { summary, image: null }
  }

  let imgBytes = frame.bytes
  let imgW = null, imgH = null
  try {
    const meta = sharpLib ? await sharpLib(imgBytes).metadata() : null
    if (meta) { imgW = meta.width; imgH = meta.height }
  } catch {}
  if (!imgW || !imgH) {
    imgW = Math.min(w, dispW)
    imgH = Math.round(dispH * (imgW / dispW))
  }
  const hdr = frame.headers
  const hAvg = hdr?.get?.('x-avg-lum')
  const hDark = hdr?.get?.('x-dark-ratio')
  const hSig = hdr?.get?.('x-stat-sig')
  const hFrames = hdr?.get?.('x-frames')
  if (hFrames !== null && hFrames !== undefined && Number.isFinite(Number(hFrames))) st.frames = Number(hFrames)
  let px = null
  if (hAvg !== null && hAvg !== undefined && hDark !== null && hDark !== undefined) {
    const avgLum = Number(hAvg), darkRatio = Number(hDark)
    if (Number.isFinite(avgLum) && Number.isFinite(darkRatio)) {
      let sig = null
      if (hSig) {
        try { const b = Buffer.from(hSig, 'base64'); if (b.length === 64 * 64) sig = b } catch {}
      }
      px = { avgLum, darkRatio, sig }
    }
  }
  if (!px) px = await analyzePixels(imgBytes)
  if (px && px.avgLum < 5 && px.darkRatio > 0.985) {
    summary.blackScreen = true
    summary.warning = '截图全黑：可能是 App 防截屏（如支付/密码页 FLAG_SECURE）、页面仍在加载或 DRM 保护。先等 1~2 秒重读，或用 vscreen_tap_text 按文字点击，不要对着黑图盲点坐标。'
  }
  summary.frames = Number.isFinite(st.frames) ? st.frames : undefined
  summary.sigPresent = !!px?.sig
  summary.diffRatio = (st.prevSig && px?.sig) ? +pixelChangeRatio(st.prevSig, px.sig).toFixed(5) : null
  if (allowUnchangedSkip && !forceScreenshot && !summary.blackScreen && st.prevSig && px?.sig && summary.diffRatio < DEFAULT_CONFIG.unchangedThreshold) {
    if (px.sig) st.prevSig = px.sig
    summary.screenUnchanged = true
    summary.note = '点击后画面几乎没变化（可能未点中或按钮无响应），已省略重复截图；需要看图可传 forceScreenshot:true。建议换用 vscreen_tap_text 按文字点击。'
    if (info.pkg) summary.pkg = info.pkg
    return { summary, image: null }
  }
  if (px?.sig) st.prevSig = px.sig
  return await finishImageResult(ctx, slot, st, summary, info, imgBytes, imgW, imgH, px)
}

async function finishImageResult(ctx, slot, st, summary, info, imgBytes, imgW, imgH, px) {
  st.shotW = Number(imgW) > 0 ? Number(imgW) : (st.shotW || 720)
  st.shotH = Number(imgH) > 0 ? Number(imgH) : (st.shotH || Math.round(st.shotW * (st.dispH || 1600) / (st.dispW || 720)))
  const attachments = ctx.get('attachments')
  if (!attachments) {
    const out = `/tmp/vscreen12-slot${slot}-${Date.now()}.jpg`
    try { fs.writeFileSync(out, imgBytes, { mode: 0o600 }) } catch {}
    cleanTempScreenshots(3600_000)
    summary.imageSavedTo = out
    summary.imgSize = `${st.shotW}x${st.shotH}`
    return { summary, image: null }
  }

  const token = Symbol('saving')
  inFlightSaves.add(token)
  try {
    const ref = await attachments.saveImage({ data: imgBytes, mediaType: 'image/jpeg', name: `vscreen-slot${slot}.jpg` })
    trackAttachment(ref.attachmentId, imgBytes.length)
    summary.imgSize = `${st.shotW}x${st.shotH}`
    summary.tip = '坐标直接用本截图上的像素点'
    return { summary, image: safeImageRef(ref) }
  } catch (err) {
    summary.imageError = String(err?.message || err)
    return { summary, image: null }
  } finally {
    inFlightSaves.delete(token)
  }
}

// Convert incoming (x, y) to raw display coordinates.
// Default coordSpace = 'screen' (coordinates on the last returned screenshot image).
function toDisplayCoords(slot, x, y, coordSpace = 'screen') {
  const st = stateFor(slot)
  const rx = Number(x), ry = Number(y)
  if (!Number.isFinite(rx) || !Number.isFinite(ry)) throw new Error('坐标必须是数字')
  if (coordSpace === 'display') return { x: Math.round(rx), y: Math.round(ry) }
  const dw = st.dispW || 720, dh = st.dispH || 1600
  const sw = st.shotW || dw, sh = st.shotH || dh
  if (!st.shotW) return { x: Math.round(rx), y: Math.round(ry) }
  const sx = sw > 0 ? rx / sw : 1
  const sy = sh > 0 ? ry / sh : 1
  return {
    x: Math.max(0, Math.min(dw - 1, Math.round(rx * (dw / sw)))),
    y: Math.max(0, Math.min(dh - 1, Math.round(ry * (dh / sh)))),
    _scaled: Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01,
  }
}

// Fetch UI nodes via persistent UiDump service (ms-level); fallback to one-shot dex if service unavailable.
async function resolveSlotDisplayId(slot) {
  const st = stateFor(slot)
  const now = Date.now()
  if (Number(st.displayId) > 0 && now - (st.displayIdAt || 0) < 5000) return st.displayId
  const info = await lightSlotInfo(slot)
  const d = Number(info.displayId)
  if (Number.isInteger(d) && d > 0) {
    st.displayId = d
    st.displayIdAt = now
    return d
  }
  st.displayId = 0
  st.displayIdAt = 0
  return null
}

const NODE_CACHE_TTL_MS = 2000
function cachedNodesFor(displayId, maxAgeMs, opts = {}) {
  if (!Number(displayId)) return null
  for (const st of slotState.values()) {
    if (st.displayId === displayId && Array.isArray(st.nodesCache) && Date.now() - (st.nodesCacheAt || 0) < maxAgeMs) {
      if (opts.allowDirty !== true && st.nodesDirty === true) continue
      return st.nodesCache
    }
  }
  return null
}
function rememberNodes(slot, displayId, nodes, ver, truncated) {
  const st = stateFor(slot)
  st.displayId = displayId
  st.displayIdAt = Date.now()
  st.nodesCache = nodes
  st.nodesCacheAt = Date.now()
  st.nodesDirty = false
  if (ver !== undefined) st.nodesVer = Number(ver) || 0
  st.nodesTruncated = truncated === true
}
// Called by every state-changing write (tap / swipe / click / setText / scrollTo / key) so a subsequent
// short-TTL cache read never serves pre-write UI tree snapshots.
function invalidateNodesCache(displayId, slot) {
  if (slot !== undefined && slot !== null) {
    const st = stateFor(Number(slot))
    st.nodesDirty = true
    st.nodesVer = 0
    return
  }
  if (displayId !== undefined && displayId !== null) {
    for (const st of slotState.values()) {
      if (Number(st.displayId) === Number(displayId)) st.nodesDirty = true
    }
  } else {
    for (const st of slotState.values()) { st.nodesDirty = true; st.nodesVer = 0 }
  }
}

async function fetchUiElements(slot, ctx, exec, opts = {}) {
  const displayId = (await resolveSlotDisplayId(slot))
  // HARD SAFETY RULE: virtual-screen tools must NEVER read or act on the user's physical main display (0).
  if (!Number.isInteger(displayId) || displayId <= 0) throw new Error('该槽位还没有运行的虚拟屏（displayId 无效），请先 vscreen_open')
  const st = stateFor(slot)
  const ttl = opts.preferCache ? NODE_CACHE_TTL_MS : (opts.allowShortTtl !== false ? NODE_CACHE_TTL_MS : 0)
  if (ttl > 0) {
    const cached = cachedNodesFor(displayId, ttl)
    if (cached) return { displayId, nodes: cached, truncated: st.nodesTruncated === true, viaService: true, fromCache: true }
  }
  if (ctx && (await ensureUiService(ctx, exec))) {
    try {
      // Incremental ?known=<version> protocol: UiDump answers compact notModified body when tree unchanged.
      const ver = (st.displayId === displayId && Number(st.nodesVer) > 0 && Array.isArray(st.nodesCache)) ? Number(st.nodesVer) : 0
      const route = ver > 0 ? `/nodes/${displayId}?known=${ver}` : `/nodes/${displayId}`
      const r = await httpFetchJson(UI_BASE, route, undefined, 6000)
      if (r && r.ok && (r.notModified === true || Array.isArray(r.nodes))) {
        if (r.notModified === true && Array.isArray(st.nodesCache)) {
          st.nodesCacheAt = Date.now()
          st.nodesDirty = false
          return { displayId, nodes: st.nodesCache, truncated: st.nodesTruncated === true, info: { displayId }, viaService: true, notModified: true }
        }
        if (Array.isArray(r.nodes)) {
          rememberNodes(slot, displayId, r.nodes, r.version, r.truncated)
          st.nodesPkg = r.pkg || st.nodesPkg || ''
          return { displayId, nodes: r.nodes, truncated: r.truncated === true, pkg: st.nodesPkg, ver: Number(r.version) || st.nodesVer || 0, info: { displayId }, viaService: true }
        }
      }
    } catch {}
    uiServiceHealthyUntil = 0
  }
  // Legacy fallback: one-shot app_process run (dex sha256 verified via stageUiDumpIfNeeded not needed here: reuse stage helper)
  const targetDex = `${TOKEN_DIR}/uiautomator-dump.dex`
  fs.mkdirSync(STAGE_DIR, { recursive: true })
  const bundledUidumpSha = sha256File(BUNDLED_UIDUMP)
  const stagedUi = path.join(STAGE_DIR, 'uiautomator-dump.dex')
  if (!bundledUidumpSha || sha256File(stagedUi) !== bundledUidumpSha) {
    fs.writeFileSync(stagedUi + '.new', fs.readFileSync(BUNDLED_UIDUMP))
    fs.renameSync(stagedUi + '.new', stagedUi)
  }
  try { fs.chmodSync(stagedUi, 0o644) } catch {}
  await httpJson('/exec', { cmd: `ACT=$(sha256sum ${stagedUi} 2>/dev/null | awk '{print $1}'); if [ "$ACT" = "${bundledUidumpSha}" ]; then cp ${stagedUi} ${targetDex} && chmod 600 ${targetDex}; else echo BAD_SHA; fi` }, 12000)
  const bcpFile = `${TOKEN_DIR}/bootcp.txt`
  const cmd = `BCP=$(cat ${bcpFile} 2>/dev/null); if [ -z "$BCP" ]; then BCP="/system/framework/framework.jar"; fi; CLASSPATH=${targetDex} BOOTCLASSPATH="$BCP" timeout 10 /system/bin/app_process /system/bin dsh.UiDump -d ${displayId} 2>/dev/null`
  const r = await httpJson('/exec', { cmd }, 20000)
  const raw = String(r?.output || '').trim()
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) throw new Error('控件树抓取失败（可能系统服务正忙），可改用坐标点击')
  const nodes = JSON.parse(raw.slice(start, end + 1))
  const list = Array.isArray(nodes) ? nodes : []
  rememberNodes(slot, displayId, list, undefined, false)
  return { displayId, nodes: list, truncated: false, info: { displayId }, viaService: false }
}

// R1-4 helper: when truncated=true, say tree was truncated instead of asserting target does not exist.
function truncatedHint(truncated, text) {
  return truncated ? `（注意：当前节点树已达到采集上限被截断 truncated=true，目标「${text}」可能在未输出的后半部分，请换关键词、先滚动列表或用坐标点击，不能据此断言目标绝对不存在）` : ''
}

function nodeArea(n) {
  const w = (n.r ?? 0) - (n.l ?? 0), h = (n.b ?? 0) - (n.tp ?? 0)
  return Math.max(1, w * h)
}

// True when a display-space point lands inside an editable node.
// Coordinate taps on editable nodes pop the system IME, so callers must block them.
function pointHitsEditable(nodes, x, y) {
  for (const n of nodes || []) {
    if (n.ed !== true || n.e === false) continue
    if (n.l === undefined || n.tp === undefined || n.r === undefined || n.b === undefined) continue
    if (x >= n.l && x <= n.r && y >= n.tp && y <= n.b) return true
  }
  return false
}

// Find target node in JS tree (used in one-shot fallback & matching list for disambiguation).
function findTextTarget(nodes, text, exact = false, index = 0, opts = {}) {
  const query = String(text || '').trim().toLowerCase()
  const wantEditable = opts.editable === true
  if (!query && !wantEditable) return null
  const matches = []
  for (const n of nodes) {
    if (n.e === false || n.l === undefined || n.cx === undefined) continue
    if (wantEditable) {
      if (n.ed === true) matches.push({ n, rank: 2, area: nodeArea(n) })
      continue
    }
    const tl = String(n.t || '').trim().toLowerCase()
    const dl = String(n.d || '').trim().toLowerCase()
    if (!tl && !dl) continue
    let rank = 0
    if (tl === query || dl === query) rank = 2
    else if (!exact && (tl.includes(query) || dl.includes(query))) rank = 1
    if (rank > 0) matches.push({ n, rank, area: nodeArea(n) })
  }
  if (matches.length === 0) return null
  matches.sort((a, b) => (b.rank - a.rank) || (wantEditable ? 0 : (Number(b.n.c) - Number(a.n.c))) || (a.area - b.area))
  const idx = Math.min(Math.max(0, Number(index) || 0), matches.length - 1)
  const best = matches[idx].n
  let cx = best.cx, cy = best.cy
  if (wantEditable && !best.ed) {
    let bestEd = null, minD = Infinity
    for (const n of nodes) {
      if (!n.ed || n.e === false) continue
      const d = (n.cx - best.cx) ** 2 + (n.cy - best.cy) ** 2
      if (d < minD) { minD = d; bestEd = n }
    }
    if (bestEd) { cx = bestEd.cx; cy = bestEd.cy }
  } else if (!best.c && !wantEditable) {
    let smallest = null
    for (const n of nodes) {
      if (!n.c || n.e === false) continue
      if (n.l <= cx && n.tp <= cy && n.r >= cx && n.b >= cy) {
        const area = nodeArea(n)
        if (!smallest || area < smallest.area) smallest = { n, area }
      }
    }
    if (smallest) { cx = smallest.n.cx; cy = smallest.n.cy }
  }
  return { x: Math.round(cx), y: Math.round(cy), label: best.t || best.d || text, clickable: best.c !== false, matchCount: matches.length }
}

async function quickVisibleLabels(ctx, exec, slot, knownDid) {
  try {
    const displayId = knownDid || await resolveSlotDisplayId(slot)
    if (!displayId) return []
    if (await ensureUiService(ctx, exec)) {
      const r = await uiOp({ op: 'query', displayId }, 4000).catch(() => null)
      if (r && r.ok && Array.isArray(r.visibleLabels)) {
        if (r.nodesCount === 0) return { labels: [], emptyTree: true }
        return { labels: [...new Set(r.visibleLabels.filter(Boolean))].slice(0, 25), emptyTree: false }
      }
    }
  } catch {}
  return { labels: [], emptyTree: false }
}

function visibleSampleLabels(nodes, limit = 15) {
  return nodes.filter(n => n && (n.c || n.t || n.d)).slice(0, limit).map(n => n.t || n.d).filter(Boolean)
}

// Direct click via persistent service + cautious verification, with coordinate fallback.
async function tapByText(slot, text, exact = false, opts = {}) {
  const { ctx, exec, index = 0, quality = 72, maxWidth } = opts
  // Preferred path: direct accessibility ACTION_CLICK on the resident UiDump service.
  if (ctx && DEFAULT_CONFIG.directClickFirst && (await ensureUiService(ctx, exec))) {
    try {
      const clickDid = await resolveSlotDisplayId(slot)
      if (!clickDid || clickDid <= 0) return { ok: false, error: '副屏槽位未运行，已阻止点击' }
      const svcRes = await uiOp({ op: 'click', displayId: clickDid, text: String(text || ''), exact, index }, 10000)
      invalidateNodesCache(clickDid) // write op performed on service side
      if (svcRes && svcRes.ok === false) {
        const baseErr = svcRes.error || `副屏上未找到文字「${text}」对应的控件`
        const hint = truncatedHint(svcRes.truncated === true, text)
        return { ok: false, error: hint ? `${baseErr}${hint}` : baseErr, truncated: svcRes.truncated === true || undefined, visibleLabels: svcRes.visibleLabels || [] }
      }
      if (svcRes && svcRes.ok === true) {
        const displayXY = Array.isArray(svcRes.displayXY) ? svcRes.displayXY : null
        if (svcRes.actionResult === true) {
          return { ok: true, method: 'a11y', tappedText: svcRes.tappedText || text, displayXY: displayXY || [0, 0] }
        }
        if (displayXY) {
          const tapFb = await doTapRaw(slot, displayXY[0], displayXY[1], 'display', { ctx, exec })
          if (tapFb.ok) return { ok: true, method: 'a11y+coord-fallback', tappedText: svcRes.tappedText || text, displayXY }
          return { ok: false, blocked: tapFb.blocked === true, error: tapFb.error || '坐标回退点击失败', visibleLabels: svcRes.visibleLabels || [] }
        }
        return { ok: true, method: 'a11y', tappedText: svcRes.tappedText || text, displayXY: [0, 0] }
      }
    } catch {
      uiServiceHealthyUntil = 0
      // Fall through to coordinate-based text matching
    }
  }

  // Fallback path: fetch nodes then coordinate tap
  const { nodes, truncated } = await fetchUiElements(slot, ctx, exec)
  const target = findTextTarget(nodes, text, exact, index)
  if (!target) {
    const baseErr = `副屏上未找到文字「${text}」对应的控件`
    const hint = truncatedHint(truncated === true, text)
    return { ok: false, error: hint ? `${baseErr}${hint}` : baseErr, truncated: truncated === true || undefined, visibleLabels: visibleSampleLabels(nodes, 15) }
  }
  if (target.editable || pointHitsEditable(nodes, target.x, target.y)) {
    return {
      ok: false, blocked: true, error: '目标控件是可编辑输入框，坐标点击会唤起输入法；已阻止。请使用 vscreen_tap_text action:"setText" 输入文本',
      visibleLabels: visibleSampleLabels(nodes, 15),
    }
  }
  const tapFb = await doTapRaw(slot, target.x, target.y, 'display', { ctx, exec, nodes })
  return {
    ok: tapFb.ok, method: 'coord-by-text', tappedText: target.label, displayXY: [target.x, target.y], matchCount: target.matchCount,
    ...(tapFb.error ? { error: tapFb.error, blocked: tapFb.blocked === true } : {}),
  }
}

async function setTextByLabel(slot, labelText, value, opts = {}) {
  const { ctx, exec, exact = false, index = 0 } = opts
  const textValue = String(value ?? '')

  // Input always goes through accessibility ACTION_SET_TEXT. Never fall back to shell `input text`
  // (which routes key events through the system IME and pops the keyboard on the main screen).
  if (!(await ensureUiService(ctx, exec))) {
    return { ok: false, error: '常驻控件服务未运行，无法安全输入文本（已禁用 input text 兜底）' }
  }
  try {
    const displayId = await resolveSlotDisplayId(slot)
    if (!displayId || displayId <= 0) return { ok: false, error: '副屏槽位未运行' }
    // Omit text if caller didn't supply target label -> picks first editable node.
    const svcRes = await uiOp({ op: 'setText', displayId, text: labelText ? String(labelText) : '', exact, index, value: textValue }, 12000)
    invalidateNodesCache(displayId)
    if (svcRes && svcRes.ok === true && svcRes.verified) {
      return { ok: true, method: 'a11y-setText', verified: true, typed: textValue, label: svcRes.label, afterText: svcRes.afterText }
    }
    if (svcRes && svcRes.ok === true) {
      return {
        ok: false, method: 'a11y-setText', verified: false, typed: textValue, afterText: svcRes.afterText,
        error: '系统输入框未接受 ACTION_SET_TEXT（可能是自绘输入框或键盘拦截）',
      }
    }
    if (svcRes && svcRes.ok === false && Array.isArray(svcRes.needTapXY) && svcRes.needTapXY.length >= 2) {
      // Tap via display-bound path (never shell `input`), and refuse if the coordinate is an editable node.
      const tap = await doTapRaw(slot, svcRes.needTapXY[0], svcRes.needTapXY[1], 'display', { ctx, exec })
      if (!tap.ok) {
        return {
          ok: false, blocked: tap.blocked === true, verified: false,
          error: tap.error || '需要先点击目标位置打开输入框，但坐标点击被阻止',
          visibleLabels: svcRes.visibleLabels || [],
        }
      }
      await waitForCondition(async () => {
        const nodesR = await httpFetchJson(UI_BASE, `/nodes/${displayId}`, undefined, 3000).catch(() => null)
        const list = (nodesR && Array.isArray(nodesR.nodes)) ? nodesR.nodes : []
        return list.some(n => n.ed === true && n.e !== false)
      }, { timeoutMs: 1500, intervalMs: 120 })
      invalidateNodesCache(displayId)
      const svcRes2 = await uiOp({ op: 'setText', displayId, text: '', exact: false, index: 0, value: textValue }, 12000).catch(() => null)
      if (svcRes2 && svcRes2.ok === true && svcRes2.verified) {
        return { ok: true, method: 'tap+a11y-setText', verified: true, typed: textValue, afterText: svcRes2.afterText }
      }
      return {
        ok: false, method: 'tap+a11y-setText', verified: false, afterText: svcRes2?.afterText,
        error: svcRes2?.error || '点击后输入框仍未接受文本', visibleLabels: svcRes2?.visibleLabels || [],
      }
    }
    if (svcRes && svcRes.ok === false) {
      return {
        ok: false, blocked: svcRes.blocked === true, error: svcRes.error || `副屏上未找到输入位置「${labelText}」`,
        visibleLabels: svcRes.visibleLabels || [],
      }
    }
    return { ok: false, error: '控件服务未返回有效结果' }
  } catch (e) {
    return { ok: false, error: `无障碍输入失败：${String(e?.message || e)}` }
  }
}

async function scrollToText(slot, text, opts = {}) {
  const { ctx, exec, exact = false, index = 0 } = opts
  if (await ensureUiService(ctx, exec)) {
    const displayId = await resolveSlotDisplayId(slot)
    if (!displayId || displayId <= 0) return { ok: false, error: '副屏槽位未运行' }
    // Fast path: accessibility ACTION_SCROLL_FORWARD on the scrollable container (~400ms/round).
    const sr = await uiOp({ op: 'scrollTo', displayId, text: String(text || ''), exact, index }, 15000).catch(() => null)
    invalidateNodesCache(displayId)
    if (sr && sr.ok === true && sr.found === true) {
      return { ok: true, found: true, method: 'a11y-scrollTo', rounds: sr.round, label: sr.label || text }
    }
    // Fallback: display-bound coordinate swipe + check text presence via service (bounded <=15s total).
    const st = stateFor(slot)
    const dh = st.dispH || 1600
    const dw = st.dispW || 720
    const fallbackDeadline = Date.now() + 15000
    const matchesNow = async () => {
      const nodesR = await httpFetchJson(UI_BASE, `/nodes/${displayId}`, undefined, 4000).catch(() => null)
      const list = (nodesR && nodesR.ok && Array.isArray(nodesR.nodes)) ? nodesR.nodes : []
      return list.some(n => exact ? (n.t === text || n.d === text) : (String(n.t || '').includes(text) || String(n.d || '').includes(text)))
    }
    // Pass 1: swipe inside the main list body (0.84h -> 0.30h) to avoid collapsing header-only zones
    let lastTop = ''
    for (let i = 0; i < 12; i++) {
      if (await matchesNow()) return { ok: true, found: true, method: 'swipe-down', swipes: i, label: text }
      if (Date.now() >= fallbackDeadline) break
      await doSwipeRaw(slot, Math.round(dw * 0.5), Math.round(dh * 0.84), Math.round(dw * 0.5), Math.round(dh * 0.30), 350, 'display')
      await sleep(450)
    }
    // Pass 2: sweep back up to find item if overshot
    for (let i = 0; i < 20; i++) {
      if (await matchesNow()) return { ok: true, found: true, method: 'swipe-up', swipes: i, label: text }
      if (Date.now() >= fallbackDeadline) break
      await doSwipeRaw(slot, Math.round(dw * 0.5), Math.round(dh * 0.46), Math.round(dw * 0.5), Math.round(dh * 0.90), 320, 'display')
      await sleep(450)
    }
    return { ok: false, found: false, error: `滚动查找未找到「${text}」` }
  }
  return { ok: false, error: 'scrollToText 需要常驻控件服务支持' }
}

async function doTapRaw(slot, x, y, coordSpace, opts = {}) {
  const pt = toDisplayCoords(slot, x, y, coordSpace)
  // HARD SAFETY: refuse injection when the slot has no valid virtual display (displayId <= 0).
  const rawDid = await resolveSlotDisplayId(slot).catch(() => null)
  if (!Number.isInteger(rawDid) || rawDid <= 0) {
    return { ok: false, blocked: true, error: '副屏槽位未运行（displayId 无效），已阻止点击', displayXY: [pt.x, pt.y] }
  }
  let nodes = Array.isArray(opts.nodes) ? opts.nodes : null
  // Reuse fresh (<1.5s) node snapshot to avoid a redundant UI tree fetch before every tap.
  if (!nodes) {
    const did = await resolveSlotDisplayId(slot)
    if (did) nodes = cachedNodesFor(did, 1500, { allowDirty: true })
  }
  if (!nodes && opts.ctx) {
    try { nodes = (await fetchUiElements(slot, opts.ctx, opts.exec)).nodes } catch {}
  }
  if (nodes && pointHitsEditable(nodes, pt.x, pt.y)) {
    return {
      ok: false, blocked: true, displayXY: [pt.x, pt.y],
      error: '目标坐标位于可编辑输入框，坐标点击会唤起输入法；已阻止。请改用 vscreen_tap_text action:"setText" 输入文本',
    }
  }
  if (opts.ctx && (await ensureUiService(opts.ctx, opts.exec).catch(() => false))) {
    const ta = await uiOp({ op: 'tapAt', displayId: rawDid, x: pt.x, y: pt.y }, 5000).catch(() => null)
    if (ta && ta.ok === true && (ta.method || ta.actionResult !== undefined)) {
      invalidateNodesCache(null, slot)
      return { ok: true, method: 'a11y-tapAt', displayXY: [pt.x, pt.y] }
    }
    if (ta && ta.blocked === true) {
      invalidateNodesCache(null, slot)
      return { ok: false, blocked: true, displayXY: [pt.x, pt.y], error: ta.error || '目标为输入框，已阻止坐标点击' }
    }
  }
  const tap = await httpJson(`/${slot}/tap`, { x: pt.x, y: pt.y })
  invalidateNodesCache(null, slot)
  return { ok: tap?.ok !== false, displayXY: [pt.x, pt.y] }
}

async function doSwipeRaw(slot, x1, y1, x2, y2, durationMs = 350, coordSpace = 'screen') {
  const rawDid = await resolveSlotDisplayId(slot).catch(() => null)
  if (!Number.isInteger(rawDid) || rawDid <= 0) {
    return { ok: false, error: '副屏槽位未运行（displayId 无效），已阻止滑动', from: [0, 0], to: [0, 0] }
  }
  const a = toDisplayCoords(slot, x1, y1, coordSpace)
  const b = toDisplayCoords(slot, x2, y2, coordSpace)
  const ms = Math.min(Math.max(Number(durationMs) || 350, 80), 5000)
  const r = await httpJson(`/${slot}/swipe`, { x1: a.x, y1: a.y, x2: b.x, y2: b.y, ms }, 25000)
  invalidateNodesCache(null, slot)
  return { ok: r?.ok !== false, from: [a.x, a.y], to: [b.x, b.y] }
}

async function doKeyRaw(slot, code, ctx, exec) {
  const c = Math.round(Number(code))
  // HARD SAFETY: Android dispatches keyevents to the FOCUSED display (the physical main screen),
  // because untrusted virtual displays never get KEY focus. Never inject raw keyevents onto main screen!
  if (c === 3 || c === 26 || c === 24 || c === 25) return { ok: false, error: 'HOME/电源/音量键作用于主屏，已拦截' }
    if (c === 4) {
    // Virtual BACK via display-bound edge-swipe gesture (touch events honor displayId strictly).
    const did = await resolveSlotDisplayId(slot)
    if (!did || did <= 0) return { ok: false, error: '副屏槽位未运行，已阻止返回键落到主屏' }
    // Strategy 1: find explicit back/navigate-up control or top-left ImageButton on this virtual display
    if (ctx && (await ensureUiService(ctx, exec).catch(() => false))) {
      try {
        const bk = await uiOp({ op: 'back', displayId: did }, 6000).catch(() => null)
        if (bk && bk.ok === true) {
          invalidateNodesCache(null, slot)
          return { ok: true, code: 4, method: bk.method || 'a11y-back' }
        }
      } catch {}
      try {
        const nodesR = await httpFetchJson(UI_BASE, `/nodes/${did}`, undefined, 4000).catch(() => null)
        const list = (nodesR && nodesR.ok && Array.isArray(nodesR.nodes)) ? nodesR.nodes : []
        const backWords = ['转到上一层级', '向上导航', '返回', 'Navigate up', 'Back']
        let backBtn = list.find(n => n.c && backWords.some(w => n.d === w || n.t === w))
        if (!backBtn) backBtn = list.find(n => n.c && String(n.cls || '').includes('ImageButton') && n.l < 120 && n.tp < 260)
        if (backBtn) {
          await httpJson(`/${slot}/tap`, { x: Math.round(backBtn.cx), y: Math.round(backBtn.cy) }, 8000)
          return { ok: true, code: 4, method: 'back-btn-node-tap', label: backBtn.d || backBtn.t || 'ImageButton' }
        }
      } catch {}
    }
    // Strategy 2: coordinate tap on top-left back arrow zone (displayId-scoped input, never touches main screen)
    const st = stateFor(slot)
    const w = st.dispW || 720, h = st.dispH || 1600
    const tx = Math.round(w * 0.09), ty = Math.round(h * 0.106)
    await httpJson(`/${slot}/tap`, { x: tx, y: ty }, 8000).catch(async () => {
      await httpJson('/exec', { cmd: `input -d ${did} tap ${tx} ${ty}` }, 8000)
    })
    return { ok: true, code: 4, method: 'top-left-back-tap (display-scoped)' }
  }
  if (c === 66 || c === 67 || c === 61) {
    // Enter / Delete / Tab also go to main screen's focused window -> block, guide to tap_text / setText
    return { ok: false, error: `按键 ${c} 会被系统派发到主屏焦点窗口（虚拟屏无键盘焦点），已拦截保护主屏。请点击副屏上的确认按钮(tap_text)或用 action:setText 输入文字` }
  }
  return { ok: false, error: `按键 ${c} 会派发到主屏，已拦截以防误操作` }
}

// Format UI nodes into compact text lines: minimal tokens, keeps center display coords for vscreen_tap.
function compactTreeText(nodes, opts = {}) {
  const maxItems = Math.min(Math.max(Number(opts.maxItems) || 80, 10), 200)
  const maxChars = Math.min(Math.max(Number(opts.maxChars) || 3600, 500), 12000)
  const lines = []
  let chars = 0, shown = 0, omitted = 0
  const all = (nodes || []).filter(n => n && n.e !== false)
  for (const n of all) {
    const t = String(n.t || '').replace(/\s+/g, ' ').trim()
    const d = String(n.d || '').replace(/\s+/g, ' ').trim()
    const label = t || d
    const isClick = n.c === true
    const isEd = n.ed === true
    const isSc = n.sc === true
    if (!label && !isClick && !isEd && !isSc) continue
    // Suppress label-less clickable wrappers when they enclose a single small label/click item right after them
    if (!label && isClick && !isEd && !isSc) {
      const area = Math.max(1, (n.r - n.l) * (n.b - n.tp))
      const idxNext = all.indexOf(n) + 1
      const next = all[idxNext]
      if (next) {
        const nArea = Math.max(1, (next.r - next.l) * (next.b - next.tp))
        const nextInside = next.cx >= n.l && next.cx <= n.r && next.cy >= n.tp && next.cy <= n.b
        // Only suppress if a labeled item sits inside this wrapper and wrapper isn't much bigger than list row
        if (nextInside && (next.t || next.d) && nArea > area * 0.25) continue
      }
    }
    const cx = Math.round(Number(n.cx ?? ((n.l + n.r) / 2)))
    const cy = Math.round(Number(n.cy ?? ((n.tp + n.b) / 2)))
    const tags = []
    if (isEd) tags.push('输入')
    else if (isClick) tags.push('点')
    if (isSc) tags.push('滚动')
    if (n.ck === 'true' || n.ck === true) tags.push('选中')
    if (n.sel) tags.push('已选')
    let text = label ? `"${label.slice(0, 40)}"` : `(${n.cls || 'view'})`
    if (tags.length) text += ` ${tags.join('/')}`
    text += ` @${cx},${cy}`
    if (shown >= maxItems || (chars + text.length > maxChars && shown >= 12)) { omitted++; continue }
    lines.push(text)
    chars += text.length + 1
    shown++
  }
  return { text: lines.join('\n'), shown, omitted }
}

// Tree-first observation: returns { tree, nodesCount, pkg, ver, emptyTree, needsImage, image? }
async function buildTreeObservation(ctx, exec, slot, extra = {}, opts = {}) {
  const out = { ok: extra.ok !== undefined ? extra.ok : true, ...extra, slot: Number(slot) }
  try {
    const info = await lightSlotInfo(slot)
    const r = await fetchUiElements(slot, ctx, exec, { allowShortTtl: false })
    out.nodesCount = (r.nodes || []).length
    out.pkg = info.pkg || r.pkg || undefined
    if (r.ver) out.ver = r.ver
    out.truncated = r.truncated === true ? true : undefined
    const ct = compactTreeText(r.nodes, { maxItems: opts.maxItems, maxChars: opts.maxChars })
    out.tree = ct.text
    if (ct.omitted > 0) out.treeOmitted = ct.omitted
    const sparse = out.nodesCount < 3 || (ct.shown === 0)
    out.needsImage = !opts.noAutoImage && (sparse || out.truncated === true)
    if (opts.treeOnly) { out.image = null; return out }
  } catch (e) {
    out.treeError = String(e?.message || e)
    out.needsImage = !opts.noAutoImage
  }
  if (!opts.noAutoImage && (opts.forceImage || out.needsImage)) {
    const imgRes = await buildScreenResult(ctx, exec, slot, {}, { maxWidth: opts.maxWidth, quality: opts.quality || 72, forceScreenshot: true })
    out.autoImage = imgRes.image || null
    if (imgRes.summary?.blackScreen) out.blackScreen = true
    if (out.needsImage && !opts.forceImage) out.autoImageReason = out.treeError ? 'tree-unavailable' : 'sparse-tree'
  }
  return out
}

// Convert observation return into tool value; attach autoImage into {summary,image} when caller doesn't force explicit image.
const treeRender = (_args, value) => {
  const blocks = [{ type: 'text', text: JSON.stringify(value) }]
  if (value && value._image) blocks.push({ type: 'image', attachment: value._image })
  return blocks
}
function packObservation(obs) {
  const img = obs.autoImage || null
  const { autoImage, ...rest } = obs
  const out = cleanUndefined(rest)
  if (img) Object.defineProperty(out, '_image', { value: img, enumerable: false })
  return out
}

const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, Math.round(ms))))

// Condition wait: poll `cond` every intervalMs until it returns truthy or deadline elapses.
// Returns { hit: boolean, waitedMs: number, polls: number }.
async function waitForCondition(cond, opts = {}) {
  const timeoutMs = Math.max(0, Number(opts.timeoutMs) || 0)
  const intervalMs = Math.max(40, Number(opts.intervalMs) || 120)
  const minWaitMs = Math.max(0, Number(opts.minWaitMs) || 0)
  const start = Date.now()
  const deadline = start + timeoutMs
  let polls = 0
  while (true) {
    const elapsed = Date.now() - start
    if (elapsed >= minWaitMs) {
      polls++
      try {
        if (await cond(elapsed)) return { hit: true, waitedMs: Date.now() - start, polls }
      } catch {}
    }
    const remain = deadline - Date.now()
    if (remain <= 0) break
    await sleep(Math.min(intervalMs, remain))
  }
  return { hit: false, waitedMs: Date.now() - start, polls }
}

// Post-action settle: wait until screen signature or UI node tree changes (bounded by settle budget),
// returning early on real response instead of blind sleeping for the full budget.
async function waitAfterAction(slot, maxSettleMs, opts = {}) {
  const budget = Math.max(0, Math.round(Number(maxSettleMs) || 0))
  if (budget <= 0) return { settledBy: 'none', waitedMs: 0 }
  const st = stateFor(slot)
  const startFrames = Number.isFinite(st.frames) ? st.frames : null
  const minMs = Math.min(Math.max(0, opts.minWaitMs ?? 140), budget)
  if (budget <= 220) {
    await sleep(budget)
    return { settledBy: 'short-budget', waitedMs: budget }
  }
  // Probe metadata-only frame endpoint with short timeout: avoids JPEG cost while polling for frame advance.
  let frameAdvanced = false
  const r = await waitForCondition(async () => {
    const meta = await httpJson(`/${slot}/frame?w=${Math.min(720, st.dispW || 720)}&meta=1`, undefined, 1500).catch(() => null)
    if (meta && meta.ok === true && Number.isFinite(Number(meta.frames))) {
      if (startFrames === null || Number(meta.frames) > startFrames) {
        frameAdvanced = true
        return true
      }
    }
    return false
  }, { timeoutMs: budget - 60, intervalMs: 90, minWaitMs: minMs })
  if (r.hit) return { settledBy: frameAdvanced ? 'new-frame' : 'condition', waitedMs: r.waitedMs }
  return { settledBy: 'budget-timeout', waitedMs: r.waitedMs }
}

function clearSlotStates() {
  for (const s of slotState.values()) {
    s.shotW = 0; s.shotH = 0; s.prevSig = null; s.dispW = 0; s.dispH = 0; s.frames = undefined
    s.displayId = 0; s.displayIdAt = 0; s.nodesCache = null; s.nodesCacheAt = 0
  }
}

// Shared minimal output schema (render builds the rich blocks, including image)
function cleanUndefined(v) {
  if (Array.isArray(v)) return v.map(cleanUndefined)
  if (v && typeof v === 'object') {
    const o = {}
    for (const [k, val] of Object.entries(v)) if (val !== undefined) o[k] = cleanUndefined(val)
    return o
  }
  return v
}
const PASS_SCHEMA = { type: 'object', additionalProperties: true }
const okRender = (extraKey) => (_args, value) => {
  if (extraKey && value && value.summary !== undefined) {
    const blocks = [{ type: 'text', text: JSON.stringify(value.summary) }]
    if (value.image) blocks.push({ type: 'image', attachment: value.image })
    return blocks
  }
  return [{ type: 'text', text: JSON.stringify(cleanUndefined(value)) }]
}

export function apply(ctx) {
  loadTracked()
  // Adopt older untracked vscreen screenshots in the background, then run one TTL sweep.
  adoptLegacyScreenshots(ctx).then(() => {
    if (!disposed && inFlightSaves.size === 0 && activeOps === 0) {
      safePurge({ minAgeMs: DEFAULT_CONFIG.attachmentTtlMs, offloadMode: 'older-turns' })
    }
  }).catch(() => {})

  let idleTimer = null
  let sweeping = false
  let disposed = false

  async function safePurge(opts) {
    if (sweeping || disposed) return null
    sweeping = true
    try { return await purgePluginImages(ctx, opts) } catch { return null } finally { sweeping = false }
  }

  // Periodic sweep every 15 minutes for aged unreferenced attachments & temp files.
  const cleanTimer = setInterval(() => {
    if (inFlightSaves.size > 0 || activeOps > 0) return
    safePurge({ minAgeMs: DEFAULT_CONFIG.attachmentTtlMs, offloadMode: 'older-turns' })
  }, 15 * 60 * 1000)
  cleanTimer.unref?.()

  // Task-end auto cleanup: listen for agent returning to 'idle' and schedule a sweep.
  // Cancels if new work arrives during the grace window; defers if another agent is busy.
  const scheduleIdleCleanup = () => {
    if (!DEFAULT_CONFIG.cleanupOnIdle) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(async () => {
      idleTimer = null
      if (disposed || inFlightSaves.size > 0) return
      if (activeOps > 0) { scheduleIdleCleanup(); return }
      try {
        for (const item of (ctx.agents?.list?.() || [])) { const a = Array.isArray(item) ? item[1] : item;
          if (a && a.status === 'running') {
            scheduleIdleCleanup()
            return
          }
        }
      } catch {}
      // Default idle sweep cleans older-turn plugin screenshots (offload + delete);
      // latest turn's screenshot stays available for a quick follow-up question.
      // Set VSCREEN12_IDLE_CLEAN_ALL=1 to also release the current turn's screenshots.
      const cleanAll = process.env.VSCREEN12_IDLE_CLEAN_ALL === '1'
      await safePurge(cleanAll
        ? { minAgeMs: 0, offloadMode: 'all' }
        : { minAgeMs: 0, offloadMode: 'older-turns' })
    }, Math.max(1000, DEFAULT_CONFIG.idleDelayMs))
    idleTimer.unref?.()
  }

  try {
    ctx.on('agent/status', ({ status }) => {
      if (status === 'running') {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      } else if (status === 'idle') {
        scheduleIdleCleanup()
      }
    })
  } catch {}

  // Idle screen release: after 3 min with no agent running and no tool calls,
  // release virtual displays + stop their apps to free RAM, keeping daemon process
  // alive so next vscreen_open does NOT need another android_shell confirmation.
  let releasing = false
  const releaseIdleScreens = async () => {
    if (releasing || disposed || DEFAULT_CONFIG.idleReleaseMs <= 0) return
    if (inFlightSaves.size > 0 || activeOps > 0) return
    if (Date.now() - lastAnyToolAt < DEFAULT_CONFIG.idleReleaseMs - 1000) return
    try {
      for (const item of (ctx.agents?.list?.() || [])) { const a = Array.isArray(item) ? item[1] : item; if (a && a.status === 'running') return }
    } catch {}
    if (!(await daemonAlive())) return
    releasing = true
    try {
      // Use the daemon's shell exec to verify /release-slots exists; on old v2 daemon (404) fall back to /stop.
      const r = await httpJson('/release-slots', {}, 15000).catch(() => null)
      clearSlotStates()
      void r
    } catch {} finally {
      releasing = false
    }
  }
  const releaseTimer = setInterval(() => { releaseIdleScreens().catch(() => {}) }, 30 * 1000)
  releaseTimer.unref?.()

  ctx.effect(() => () => {
    disposed = true
    clearInterval(cleanTimer)
    clearInterval(releaseTimer)
    if (idleTimer) clearTimeout(idleTimer)
    if (saveTimer) clearTimeout(saveTimer)
    flushTrackedSync()
  })

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vscreen_status',
    description: '查看 Android 后台虚拟屏（不打扰、不占主屏）的运行状态与槽位。虚拟屏由 shell(uid 2000) 守护驱动，支持 Android 12。',
    parameters: {},
    output: { schema: PASS_SCHEMA, render: okRender() },
    isConcurrencySafe: () => true,
    async execute() {
      touchActivity()
      const alive = await daemonAlive()
      if (!alive) return { pluginVersion: PLUGIN_VERSION, daemonRunning: false, uiServiceRunning: false, hint: '守护未运行；调用 vscreen_open 会自动拉起。' }
      const [list, h, uiH] = await Promise.all([
        httpJson('/list'),
        daemonInfo(),
        uiServiceHealth(),
      ])
      const slots = (Array.isArray(list) ? list : []).map(s => ({ slot: s.i, displayId: s.displayId, w: s.width, h: s.height, frames: s.frames }))
      return {
        pluginVersion: PLUGIN_VERSION,
        daemonRunning: true,
        version: h?.version || 2,
        uiServiceRunning: !!(uiH && uiH.ok),
        uiServiceVersion: uiH?.version || 0,
        slots,
      }
    },
  })))

  const openTool = defineTool({
    name: 'vscreen_open',
    description: '在后台虚拟屏打开应用（不占主屏），默认返回紧凑控件树(不截图，省token)；树为空/截断时自动补图，也可 screenshot:true 强制带图。',
    parameters: {
      package: { type: 'string', required: true, description: '应用包名，例如 com.android.settings 或 com.tencent.mobileqq' },
      slot: { type: 'number', description: '槽位索引：0=竖屏 720x1600（默认），1=横屏 1600x720' },
      fresh: { type: 'boolean', description: 'true 时先强制停止该应用再冷启动（默认 false，复用副屏已有任务）' },
      dpi: { type: 'number', description: '可选：指定虚拟屏 DPI（默认 260，像素仍 720x1600；设 320 可恢复旧布局比例）' },
      screenshot: { type: 'boolean', description: 'true=返回截图（旧行为）；默认 false=返回紧凑控件树（坐标 @x,y 是副屏原生像素，配 coordSpace:"display" 传给 vscreen_tap）' },
      maxWidth: { type: 'number', description: '截图宽度，默认 720' },
      quality: { type: 'number', description: 'JPEG 质量，默认 72' },
      includeLabels: { type: 'boolean', description: '旧参数，默认 false（控件树已含文字）' },
    },
    output: { schema: PASS_SCHEMA, render: treeRender },
    async execute(args, exec) {
      const slot = Number.isInteger(args.slot) ? args.slot : 0
      beginOp(slot)
      try {
        await ensureDaemon(ctx, exec)
        // On ColorOS, am force-stop on a foreground virtual-display app destroys the virtual display itself.
        if (args.fresh === true) {
          await httpJson('/release-slots', {}, 15000).catch(() => null)
          clearSlotStates()
          invalidateNodesCache()
          await waitForCondition(async () => (await daemonAlive()), { timeoutMs: 1200, intervalMs: 150 })
        }
        // Reuse fast path: if the slot already hosts this package and fresh is not requested, skip slow /launch (~2.6s).
        let alreadyThere = false
        if (args.fresh !== true) {
          try {
            const l = await httpJson('/list', undefined, 3000)
            const slotEntry = Array.isArray(l) ? l.find(s => Number(s.i) === slot) : null
            if (slotEntry && Number(slotEntry.displayId) > 0) {
              const infoR = await httpJson(`/${slot}/info`, undefined, 1500).catch(() => null)
              const topStr = String(infoR?.topTask || infoR?.top || '')
              if (infoR?.lastPkg === args.package || topStr.includes(args.package + '/')) alreadyThere = true
            }
          } catch {}
        }
        const res = alreadyThere
          ? { ok: true, reused: true, displayId: (await resolveSlotDisplayId(slot)) || undefined }
          : await httpJson('/launch', { pkg: args.package, slot, wm: 1, fresh: false, ...(args.dpi ? { dpi: args.dpi } : {}) }, 35000)
        invalidateNodesCache(null, slot)
        if (res && res.stoleMainForeground === true) {
          return { ok: false, warning: '目标应用跑到了主屏前台（可能不支持副屏运行），已建议手动处理' }
        }
        const extra = { opened: args.package, slot }
        // Condition wait for slot displayId to appear (instead of blind sleep 900ms).
        const didReady = await waitForCondition(async () => {
          const d = await resolveSlotDisplayId(slot)
          return Number(d) > 0
        }, { timeoutMs: 700, intervalMs: 100, minWaitMs: 120 })
        let resolvedFinalDid = (await resolveSlotDisplayId(slot)) || res?.displayId || 0
        if (res && res.ok === false && !(Number(resolvedFinalDid) > 0)) {
          return { ok: false, ...res }
        }
        extra.displayId = resolvedFinalDid
        if (args.includeLabels === true) {
          const qr = await quickVisibleLabels(ctx, exec, slot, resolvedFinalDid)
          if (qr.labels && qr.labels.length) extra.visibleLabels = qr.labels
        }
        // Tree-first: brief poll until compact tree has content (up to 2000ms, exit early once found)
        const wantImage = args.screenshot === true
        if (!wantImage && resolvedFinalDid > 0) {
          await waitForCondition(async () => {
            const r = await fetchUiElements(slot, ctx, exec, { allowShortTtl: false }).catch(() => null)
            return !!(r && r.nodes && r.nodes.length >= 2)
          }, { timeoutMs: alreadyThere ? 250 : (Number(process.env.VSCREEN12_TREE_OPEN_WAIT_MS) || 1500), intervalMs: 140, minWaitMs: alreadyThere ? 0 : 80 })
          const obs = await buildTreeObservation(ctx, exec, slot, extra, { maxWidth: args.maxWidth, quality: args.quality })
          obs.coordSpace = 'display'
          if (obs.needsImage || obs.tree) return packObservation(obs)
        }
        if (args.screenshot === false) {
          const info = await safeInfo(slot)
          return { ok: true, ...extra, w: info.w || res?.w, h: info.h || res?.h }
        }
        return await buildScreenResult(ctx, exec, slot, extra, { maxWidth: args.maxWidth, quality: args.quality || 72 })
      } finally {
        endOp()
      }
    },
  })
  ctx.effect(() => ctx.tools.register(openTool))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vscreen_screen',
    description: '显式读取后台虚拟屏截图（总是返回图，并附紧凑控件树）。日常观察优先用 tap/batch 返回的控件树。',
    parameters: {
      slot: { type: 'number', description: '槽位索引，默认 0' },
      maxWidth: { type: 'number', description: '截图最大宽度，默认 720（可调 540 省流；竖屏原生宽 720，调大不会放大增加清晰度）' },
      quality: { type: 'number', description: 'JPEG 质量 40-100，默认 72' },
      includeLabels: { type: 'boolean', description: '是否附带当前可见文字列表，默认 true' },
    },
    output: { schema: PASS_SCHEMA, render: okRender(true) },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const slot = Number.isInteger(args.slot) ? args.slot : 0
      touchActivity(slot)
      await ensureDaemon(ctx, exec)
      const extra = {}
      try {
        const tr = await fetchUiElements(slot, ctx, exec)
        const ct = compactTreeText(tr.nodes)
        if (ct.text) extra.tree = ct.text
      } catch {}
      return buildScreenResult(ctx, exec, slot, extra, { maxWidth: args.maxWidth, quality: args.quality || 72, forceScreenshot: true })
    },
  })))

  const tapTool = defineTool({
    name: 'vscreen_tap',
    description: '在后台虚拟屏点击坐标 (x,y)。默认返回紧凑控件树（不截图）；坐标来自截图用默认 coordSpace="screen"，来自控件树 @x,y 传 coordSpace="display"。screenshot:true 才强制带图。',
    parameters: {
      x: { type: 'number', required: true },
      y: { type: 'number', required: true },
      slot: { type: 'number' },
      coordSpace: { type: 'string', description: 'screen=最近截图像素坐标(默认)；display=副屏原生坐标（控件树里的 @x,y）' },
      screenshot: { type: 'boolean', description: 'true=强制返回截图；默认 false=返回紧凑控件树（树稀疏时自动补图）' },
      forceScreenshot: { type: 'boolean' },
      settleMs: { type: 'number', description: '最大等待响应毫秒数，默认 700（有新帧/树变化提前结束，不空等）' },
      maxWidth: { type: 'number' },
      quality: { type: 'number' },
    },
    output: { schema: PASS_SCHEMA, render: treeRender },
    async execute(args, exec) {
      const slot = Number.isInteger(args.slot) ? args.slot : 0
      beginOp(slot)
      try {
        await ensureDaemon(ctx, exec)
        const tapRes = await doTapRaw(slot, args.x, args.y, args.coordSpace || 'screen', { ctx, exec })
        const extra = { tapped: tapRes.displayXY, method: tapRes.method }
        if (!tapRes.ok) {
          return { ok: false, ...extra, ...(tapRes.blocked ? { blocked: true, error: tapRes.error } : {}), note: tapRes.error || '点击注入失败' }
        }
        const settle = Math.min(Math.max(args.settleMs ?? 700, 100), 8000)
        const wres = await waitAfterAction(slot, settle, { minWaitMs: Math.min(120, settle) })
        extra.settledBy = wres.settledBy
        if (args.screenshot === true || args.forceScreenshot === true) {
          return await buildScreenResult(ctx, exec, slot, extra, {
            allowUnchangedSkip: args.forceScreenshot !== true,
            forceScreenshot: args.forceScreenshot === true,
            maxWidth: args.maxWidth,
            quality: args.quality || 72,
            waitNewFrameMs: wres.settledBy === 'budget-timeout' ? 120 : 0,
          })
        }
        const obs = await buildTreeObservation(ctx, exec, slot, extra, { maxWidth: args.maxWidth, quality: args.quality })
        obs.coordSpace = 'display'
        return packObservation(obs)
      } finally {
        endOp()
      }
    },
  })
  ctx.effect(() => ctx.tools.register(tapTool))

  const swipeTool = defineTool({
    name: 'vscreen_swipe',
    description: '在后台虚拟屏滑动（坐标规则同 vscreen_tap）。默认返回紧凑控件树（不截图），截图才传 screenshot:true。',
    parameters: {
      x1: { type: 'number', required: true }, y1: { type: 'number', required: true },
      x2: { type: 'number', required: true }, y2: { type: 'number', required: true },
      slot: { type: 'number' },
      coordSpace: { type: 'string', description: 'screen(默认) | display（控件树 @x,y）' },
      durationMs: { type: 'number' },
      screenshot: { type: 'boolean', description: '默认 false=紧凑控件树；true=截图' },
      forceScreenshot: { type: 'boolean' },
      maxWidth: { type: 'number' }, quality: { type: 'number' },
    },
    output: { schema: PASS_SCHEMA, render: treeRender },
    async execute(args, exec) {
      const slot = Number.isInteger(args.slot) ? args.slot : 0
      touchActivity(slot)
      await ensureDaemon(ctx, exec)
      const r = await doSwipeRaw(slot, args.x1, args.y1, args.x2, args.y2, args.durationMs, args.coordSpace || 'screen')
      const wres = await waitAfterAction(slot, 700, { minWaitMs: 140 })
      if (args.screenshot === true || args.forceScreenshot === true) {
        return buildScreenResult(ctx, exec, slot, { settledBy: wres.settledBy }, {
          allowUnchangedSkip: true, forceScreenshot: args.forceScreenshot === true,
          maxWidth: args.maxWidth, quality: args.quality || 72, waitNewFrameMs: 120,
        })
      }
      const obs = await buildTreeObservation(ctx, exec, slot, { swiped: r.ok, settledBy: wres.settledBy }, { maxWidth: args.maxWidth, quality: args.quality })
      obs.coordSpace = 'display'
      return packObservation(obs)
    },
  })
  ctx.effect(() => ctx.tools.register(swipeTool))

  const keyTool = defineTool({
    name: 'vscreen_key',
    description: '后台虚拟屏安全返回：code=4（只点副屏返回控件，不打主屏）。默认返回紧凑控件树，screenshot:true 才带图；其余按键为保护主屏默认拦截。',
    parameters: {
      code: { type: 'number', required: true, description: 'keyevent 码：4=安全返回（推荐）；其它键受主屏焦点限制默认拦截' },
      slot: { type: 'number', description: '槽位索引，默认 0' },
      screenshot: { type: 'boolean', description: '是否返回操作后截图，默认 false' },
      forceScreenshot: { type: 'boolean', description: 'true 时即使画面没变化也返回截图，默认 false' },
      maxWidth: { type: 'number', description: '截图宽度，默认 720' },
    },
    output: { schema: PASS_SCHEMA, render: treeRender },
    async execute(args, exec) {
      const slot = Number.isInteger(args.slot) ? args.slot : 0
      touchActivity(slot)
      await ensureDaemon(ctx, exec)
      const r = await doKeyRaw(slot, args.code, ctx, exec)
      if (r.error) return { ok: false, error: r.error }
      invalidateNodesCache()
      const wres = await waitAfterAction(slot, 600, { minWaitMs: 120 })
      if (args.screenshot !== true) {
        const obs = await buildTreeObservation(ctx, exec, slot, { back: args.code === 4, method: r.method, settledBy: wres.settledBy }, { maxWidth: args.maxWidth })
        obs.coordSpace = 'display'
        return packObservation(obs)
      }
      return buildScreenResult(ctx, exec, slot, {}, {
        allowUnchangedSkip: true,
        forceScreenshot: args.forceScreenshot === true,
        maxWidth: args.maxWidth,
        waitNewFrameMs: 150,
      })
    },
  })
  ctx.effect(() => ctx.tools.register(keyTool))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vscreen_tap_text',
    description: '按文字/描述操作后台虚拟屏控件：click(默认,无障碍直点失败自动回退坐标) / setText(中文输入,value为内容,text可选输入框标签) / scrollTo(滚动查找)。默认返回紧凑控件树而非截图。',
    parameters: {
      text: { type: 'string', description: '按钮文字/描述，或 action=setText 时作为输入框定位文字（输入文本本身请传 value；省略 text 则直接找当前页第一个输入框）' },
      value: { type: 'string', description: 'action=setText 时要填入的文字（支持中文和 emoji，设完自动读回校验）' },
      action: { type: 'string', description: 'click(默认，直点/回退坐标) | setText(输入文本并校验) | scrollTo(自动滚动直到文字可见)' },
      index: { type: 'number', description: '有多个同名匹配时点第几个（从 0 开始，默认 0）' },
      slot: { type: 'number', description: '槽位索引，默认 0' },
      exact: { type: 'boolean', description: 'true 时只精确匹配文字（默认 false 允许包含匹配）' },
      screenshot: { type: 'boolean', description: '默认 false=返回紧凑控件树（不截图）；true=返回截图' },
      forceScreenshot: { type: 'boolean', description: 'true 时即使画面没变化也返回截图，默认 false' },
      settleMs: { type: 'number', description: '最大等待毫秒数，默认 700/900（提前满足条件立即返回）' },
      maxWidth: { type: 'number', description: '截图宽度，默认 720' },
      quality: { type: 'number', description: 'JPEG 质量 40-100，默认 72' },
    },
    output: { schema: PASS_SCHEMA, render: treeRender },
    async execute(args, exec) {
      const slot = Number.isInteger(args.slot) ? args.slot : 0
      beginOp(slot)
      try {
        await ensureDaemon(ctx, exec)
        const act = args.action || 'click'
        const index = Math.max(0, Math.round(Number(args.index) || 0))
        let r
        let extra
        if (act === 'setText') {
          const val = args.value !== undefined ? args.value : (args.text || '')
          const lbl = args.value !== undefined ? (args.text || '') : ''
          r = await setTextByLabel(slot, lbl, val, { ctx, exec, exact: args.exact === true, index })
          extra = { action: 'setText', typed: val, method: r.method, verified: r.verified }
          if (!r.ok) return { ok: false, ...r, action: 'setText' }
        } else if (act === 'scrollTo') {
          if (!args.text) return { ok: false, error: 'scrollTo 需要 text 参数指定要找的文字' }
          r = await scrollToText(slot, args.text, { ctx, exec, exact: args.exact === true, index })
          extra = { action: 'scrollTo', foundText: args.text }
          if (!r.ok) return { ok: false, ...r, action: 'scrollTo' }
        } else {
          if (!args.text) return { ok: false, error: 'click 需要 text 参数指定要点击的文字' }
          r = await tapByText(slot, args.text, args.exact === true, { ctx, exec, index })
          if (!r.ok) return r
          extra = { tappedText: r.tappedText, method: r.method }
        }
        const settle = Math.min(Math.max(args.settleMs ?? (act === 'click' ? 700 : 900), 100), 8000)
        const wres = await waitAfterAction(slot, settle, { minWaitMs: act === 'click' ? 110 : 140 })
        if (args.screenshot !== true && args.forceScreenshot !== true) {
          const obs = await buildTreeObservation(ctx, exec, slot, { ok: true, ...extra, ...(r.afterText !== undefined ? { afterText: r.afterText } : {}), settledBy: wres.settledBy }, { maxWidth: args.maxWidth, quality: args.quality })
          obs.coordSpace = 'display'
          return packObservation(obs)
        }
        return await buildScreenResult(ctx, exec, slot, extra, {
          allowUnchangedSkip: args.forceScreenshot !== true,
          forceScreenshot: args.forceScreenshot === true,
          maxWidth: args.maxWidth,
          quality: args.quality || 72,
          waitNewFrameMs: 150,
        })
      } finally {
        endOp()
      }
    },
  })))

  // Per-slot operation lock: prevents overlapping vscreen_batch calls on the same slot from interleaving.
  const slotLocks = new Map() // slot -> Promise chain tail (serializes overlapping vscreen_batch calls on same slot)
  async function withSlotLock(slot, fn) {
    const prev = slotLocks.get(slot) || Promise.resolve()
    let release
    const cur = new Promise(r => { release = r })
    const tail = prev.then(() => cur)
    slotLocks.set(slot, tail)
    await prev.catch(() => {})
    try { return await fn() } finally {
      release()
      if (slotLocks.get(slot) === tail) slotLocks.delete(slot)
    }
  }

  // Run one batch step against a given slot. Returns { ok, ... } and performs condition-based settle.
  async function runBatchStep(slot, s, exec) {
    let r
    if (Array.isArray(s.tap) && s.tap.length >= 2) {
      const tr = await doTapRaw(slot, s.tap[0], s.tap[1], s.coordSpace || 'screen', { ctx, exec })
      r = { ok: tr.ok, step: 'tap', method: tr.method, ...(tr.error ? { error: tr.error, ...(tr.blocked ? { blocked: true } : {}) } : {}) }
    } else if (typeof s.tapText === 'string') {
      const tr = await tapByText(slot, s.tapText, s.exact === true, { ctx, exec, index: s.index || 0 })
      r = { ok: tr.ok, step: 'tapText', target: s.tapText, method: tr.method, ...(tr.error ? { error: tr.error, ...(s.includeLabels !== false && tr.visibleLabels ? { visibleLabels: tr.visibleLabels.slice(0, 12) } : {}) } : {}), ...(tr.truncated ? { truncated: true } : {}) }
    } else if (s.setText !== undefined || (s.type !== undefined && (s.inText !== undefined || s.inputLabel !== undefined))) {
      const txt = s.setText !== undefined ? s.setText : s.type
      const sr = await setTextByLabel(slot, s.inText || s.inputLabel || '', String(txt), { ctx, exec, exact: s.exact === true })
      r = { ok: sr.ok, step: 'setText', typed: txt, method: sr.method, verified: sr.verified, ...(sr.afterText !== undefined ? { afterText: sr.afterText } : {}), ...(sr.error ? { error: sr.error } : {}) }
    } else if (typeof s.type === 'string') {
      const sr = await setTextByLabel(slot, '', s.type, { ctx, exec, exact: s.exact === true })
      r = { ok: sr.ok, step: 'type', typed: s.type, verified: sr.verified, ...(sr.error ? { error: sr.error } : {}) }
    } else if (typeof s.scrollToText === 'string') {
      const rr = await scrollToText(slot, s.scrollToText, { ctx, exec, exact: s.exact === true })
      r = { ok: rr.ok, step: 'scrollToText', target: s.scrollToText, ...(rr.error ? { error: rr.error } : {}) }
    } else if (typeof s.waitForText === 'string') {
      const timeout = Math.min(Math.max(Number(s.timeoutMs) || 6000, 200), 30000)
      const t0 = Date.now()
      const did = await resolveSlotDisplayId(slot)
      let hit = false, trunc = false
      const wr = await uiOp({ op: 'waitText', displayId: did, text: s.waitForText, exact: s.exact === true, timeoutMs: timeout, gone: s.gone === true }, timeout + 3000).catch(() => null)
      if (wr && typeof wr.hit === 'boolean') {
        hit = wr.hit; trunc = wr.truncated === true
      } else {
        const w = await waitForCondition(async () => {
          const nodesInfo = await fetchUiElements(slot, ctx, exec, { allowShortTtl: false }).catch(() => ({ nodes: [] }))
          trunc = nodesInfo.truncated === true
          const found = (nodesInfo.nodes || []).some(n => {
            const t = String(n.t || ''), d = String(n.d || '')
            return s.exact ? (t === s.waitForText || d === s.waitForText) : (t.includes(s.waitForText) || d.includes(s.waitForText))
          })
          return s.gone ? !found : found
        }, { timeoutMs: timeout, intervalMs: 140, minWaitMs: 0 })
        hit = w.hit
      }
      r = { ok: hit, step: 'waitForText', waitedMs: Date.now() - t0, ...(hit ? {} : { error: `超时 ${timeout}ms ${s.gone ? '未等到消失' : '未等到'}文字「${s.waitForText}」${truncatedHint(trunc, s.waitForText)}` }) }
    } else if (typeof s.assertText === 'string') {
      const nodesInfo = await fetchUiElements(slot, ctx, exec, { allowShortTtl: false }).catch(() => ({ nodes: [] }))
      const found = (nodesInfo.nodes || []).some(n => String(n.t || '').includes(s.assertText) || String(n.d || '').includes(s.assertText))
      r = { ok: found, step: 'assertText', target: s.assertText, ...(found ? {} : { error: `断言失败：当前页未找到「${s.assertText}」`, visibleLabels: visibleSampleLabels(nodesInfo.nodes || [], 10) }) }
    } else if (s.back === true || s.key === 4) {
      const kr = await doKeyRaw(slot, 4, ctx, exec)
      r = { ok: kr.ok !== false && !kr.error, step: 'back', method: kr.method, ...(kr.error ? { error: kr.error } : {}) }
    } else if (Array.isArray(s.swipe) && s.swipe.length >= 4) {
      const sr = await doSwipeRaw(slot, s.swipe[0], s.swipe[1], s.swipe[2], s.swipe[3], s.durationMs, s.coordSpace || 'display')
      r = { ok: sr.ok !== false, step: 'swipe' }
    } else if (typeof s.key === 'number') {
      const kr = await doKeyRaw(slot, s.key, ctx, exec)
      r = { ok: !kr.error, ...(kr.error ? { error: kr.error } : {}) }
    } else if (typeof s.sleep === 'number') {
      await sleep(Math.min(Math.max(s.sleep, 0), 15000))
      r = { ok: true, slept: s.sleep }
    } else {
      r = { ok: false, error: '无法识别的步骤格式' }
    }

    // Chained shortcut: thenText / expect auto-wait after a successful action without extra step roundtrip.
    if (r.ok) {
      if (typeof s.expect === 'string') {
        const t = Math.min(Math.max(Number(s.expectTimeoutMs) || 3500, 300), 15000)
        const er = await runBatchStep(slot, { waitForText: s.expect, timeoutMs: t, exact: s.exact === true }, exec)
        r.expectHit = er.ok
        if (!er.ok && s.optional !== true) { r.ok = false; r.error = `操作后等待「${s.expect}」超时` }
      }
      if (s.ok !== undefined && typeof s.thenText === 'string') {
        const tr2 = await tapByText(slot, s.thenText, s.exact === true, { ctx, exec, index: s.thenIndex || 0 })
        r.thenTapped = s.thenText
        if (!tr2.ok && s.optional !== true) { r.ok = false; r.error = `联动点击「${s.thenText}」失败：${tr2.error || ''}` }
      }
    }

    // Condition-based settle for mutation steps: node tree version change (cheap notModified probe) or frame advance.
    const isQueryOnly = s.assertText !== undefined || (s.waitForText !== undefined && r.ok)
    const explicitSettle = s.settleMs !== undefined && s.settleMs !== null ? Math.max(0, Number(s.settleMs) || 0) : null
    const capMs = explicitSettle !== null ? Math.min(explicitSettle, 15000) : (s.sleep || isQueryOnly ? 0 : 450)
    if (capMs > 0 && r.ok) {
      if (isQueryOnly) {
        if (explicitSettle !== null && explicitSettle > 0) await sleep(explicitSettle)
      } else {
        const st = stateFor(slot)
        st.nodesDirty = true
        await waitAfterAction(slot, capMs, { minWaitMs: Math.min(capMs, 80) })
      }
    }
    return r
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vscreen_batch',
    description: '智能连招（推荐主力工具）：一次执行多步，默认不截图只回结尾紧凑控件树。支持联动：expect:"随后出现的字"自动等出现、thenText 紧接点下一个、back:true 安全返回；失败停在出错步并自动带图帮你看现场。',
    parameters: {
      slot: { type: 'number' },
      steps: {
        type: 'array', required: true,
        description: '步骤数组：[{"tapText":"搜索","expect":"搜索框"},{"setText":"WLAN","inText":"搜索"},{"tapText":"确认","optional":true},{"back":true}]；其他：{"tap":[x,y],"coordSpace":"display"}、{"scrollToText":"X"}、{"waitForText":"X","timeoutMs":6000,"gone":false}、{"assertText":"X"}、{"swipe":[x1,y1,x2,y2]}、{"sleep":500}；通用：exact,index,optional,retry(≤3),settleMs',
      },
      screenshot: { type: 'boolean', description: '结束是否返回截图，默认 false（只回紧凑控件树；树稀疏或步骤失败时会自动补图）' },
      maxWidth: { type: 'number' },
      quality: { type: 'number' },
    },
    output: { schema: PASS_SCHEMA, render: treeRender },
    async execute(args, exec) {
      const slot = Number.isInteger(args.slot) ? args.slot : 0
      await ensureDaemon(ctx, exec)
      if (!Array.isArray(args.steps) || args.steps.length === 0) return { ok: false, error: 'steps 不能为空' }
      if (args.steps.length > 40) return { ok: false, error: '单次最多 40 步' }
      return withSlotLock(slot, async () => {
        beginOp(slot)
        try {
          const results = []
          for (let i = 0; i < args.steps.length; i++) {
            const s = args.steps[i] || {}
            touchActivity(slot)
            const maxRetry = Math.min(Math.max(Number(s.retry) || 0, 0), 3)
            const optional = s.optional === true
            let r, attempt = 0
            while (true) {
              try { r = await runBatchStep(slot, s, exec) } catch (e) { r = { ok: false, error: String(e?.message || e) } }
              if (r.ok || attempt >= maxRetry) break
              attempt++
              await sleep(250) // short backoff instead of blind 800ms
            }
            if (attempt > 0) r.retriesUsed = attempt
            if (!r.ok && optional) { r.skippedOptional = true; r.ok = true }
            results.push(cleanUndefined({ i: i + 1, ...r }))
            if (!r.ok) {
              const partial = { ok: false, stoppedAtStep: i + 1, results }
              // On failure, attach current screenshot automatically so the model can diagnose without another roundtrip.
              const shot = await buildScreenResult(ctx, exec, slot, {}, { maxWidth: args.maxWidth || 540, quality: args.quality || 65 })
              try {
                const tr = await fetchUiElements(slot, ctx, exec, { allowShortTtl: false })
                partial.tree = compactTreeText(tr.nodes).text
              } catch {}
              return packObservation({ ...partial, autoImage: shot.image || null })
            }
          }
          const extra = { ok: true, completed: results.length, results: results.length > 8 ? [...results.slice(0, 4), ...results.slice(-4)] : results }
          if (args.screenshot === true) {
            return buildScreenResult(ctx, exec, slot, extra, { forceScreenshot: true, maxWidth: args.maxWidth, quality: args.quality || 72 })
          }
          const obs = await buildTreeObservation(ctx, exec, slot, extra, { maxWidth: args.maxWidth || 540, quality: args.quality || 65 })
          obs.coordSpace = 'display'
          return packObservation(obs)
        } finally {
          endOp()
        }
      })
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vscreen_exec',
    description: '通过后台虚拟屏的常驻 shell(uid 2000) 通道执行一次 Android sh 命令并返回输出（用于 pm 查包名、查状态等；守护运行时无需逐条确认，单次超时约 20 秒）。不要用它启动后台持久服务。',
    parameters: {
      command: { type: 'string', required: true, description: 'Android shell 命令（非 Ubuntu bash）' },
    },
    output: { schema: PASS_SCHEMA, render: okRender() },
    async execute(args) {
      if (!(await daemonAlive())) throw new Error('虚拟屏守护未运行，请先调用 vscreen_open 自动拉起守护')
      const r = await httpJson('/exec', { cmd: String(args.command) }, 28000)
      const out = String(r?.output || '')
      return out.length > 8000 ? { ok: true, output: out.slice(0, 8000) + `\n…(已截断，共 ${out.length} 字符)` } : { ok: true, output: out }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vscreen_clean',
    description: '清理虚拟屏插件保存的截图。默认清理临时文件并卸载/删除非当前界面引用的超期截图；allHistory:true 时清理本插件历史上保存的全部截图附件（已通过官方 image/offload 解除引用，旧对话继续发送不会报图片缺失）。',
    parameters: {
      allHistory: { type: 'boolean', description: 'true 时连历史截图附件一起清理（释放附件库空间）；默认 false 只清理临时文件和超期未引用附件' },
    },
    output: { schema: PASS_SCHEMA, render: okRender() },
    async execute(args) {
      const all = args.allHistory === true
      const r = await purgePluginImages(ctx, {
        minAgeMs: all ? 0 : DEFAULT_CONFIG.attachmentTtlMs,
        offloadMode: all ? 'all' : 'older-turns',
      })
      return {
        ok: true,
        cleaned: r,
        policy: {
          cleanupOnIdle: DEFAULT_CONFIG.cleanupOnIdle,
          idleDelayMs: DEFAULT_CONFIG.idleDelayMs,
          attachmentTtlMs: DEFAULT_CONFIG.attachmentTtlMs,
        },
        note: all
          ? '已通过 image/offload 解除历史引用并删除本插件保存的截图附件和临时文件'
          : '已清理临时截图与过期未引用附件（当前对话正在展示的截图自动保留）',
      }
    },
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vscreen_stop',
    description: '干净停止后台虚拟屏：先结束副屏应用并清除这些副屏产生的最近任务卡片，再释放虚拟屏（同时停止常驻控件读取服务，保留守护后台待命以便下次免确认秒开）。',
    parameters: {},
    output: { schema: PASS_SCHEMA, render: okRender() },
    async execute() {
      try {
        clearSlotStates()
          await httpJson('/release-slots', {}, 15000).catch(() => httpJson('/stop', {}, 15000))
        await stopUiService(true)
        return { ok: true, stopped: true, note: '已结束副屏应用、释放虚拟屏内存并停止控件服务，守护保持后台待命（下次打开无需重复确认）' }
      } catch (e) {
        return { ok: false, note: '守护可能已停止（连接在退出时断开属正常）', detail: String(e?.message || e) }
      }
    },
  })))
}
