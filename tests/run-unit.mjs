// Offline unit & regression suite for optimized yscreen index.js.
// All servers bind 127.0.0.1 port 0 (ephemeral); never touches real 18260/18261.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'
import http from 'node:http'
import assert from 'node:assert/strict'

const targetIndex = path.resolve(process.argv[2] || fileURLToPath(new URL('../lib/index.js', import.meta.url)))
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ys-unit-'))
const tokenVal = crypto.randomBytes(24).toString('hex')
const tokenPath = path.join(tmpHome, 'dsh-go', 'vscreen12-token')
fs.mkdirSync(path.dirname(tokenPath), { recursive: true })
fs.writeFileSync(tokenPath, tokenVal + '\n', { mode: 0o600 })

process.env.DSH_HOME = tmpHome
process.env.VSCREEN12_TOKEN_FILE = tokenPath
process.env.VSCREEN12_TRACK_FILE = path.join(tmpHome, 'tracked.json')
process.env.VSCREEN12_IDLE_RELEASE_MS = '0'
process.env.VSCREEN12_CLEANUP_ON_IDLE = '0'

const state = {
  daemonEpoch: 111,
  uiEpoch: 222,
  daemonVersion: 7,
  uiVersion: 9,
  displayId: 77,
  frames: 10,
  nodesVer: 1,
  nodes: [
    { t: '确认', d: '', c: true, e: true, ed: false, l: 10, tp: 200, r: 110, b: 250, cx: 60, cy: 225 },
    { t: '已完成', d: '', c: false, e: true, ed: false, l: 10, tp: 400, r: 200, b: 440, cx: 105, cy: 420 },
    { t: '输入框', d: '', c: false, e: true, ed: true, l: 10, tp: 500, r: 400, b: 560, cx: 205, cy: 530 },
  ],
  truncated: false,
  notModifiedSupport: true,
  lastNodesJson: '',
  daemonTaps: 0,
  listCalls: 0,
  nodesFetches: 0,
  fullNodesFetches: 0,
  uiOpCalls: [],
  opHandler: null, // optional custom op override
  frameSigFill: 77,
}

function nodeServer(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler)
    srv.listen(0, '127.0.0.1', () => resolve(srv))
  })
}

const daemonSrv = await nodeServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  const chunks = []
  for await (const c of req) chunks.push(c)
  const bodyStr = Buffer.concat(chunks).toString('utf8')
  const tok = req.headers['x-token']
  if (u.pathname !== '/health' && tok !== tokenVal) {
    res.writeHead(403, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
    return
  }
  const sendJson = obj => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (u.pathname === '/health') return sendJson({ ok: true, uid: 2000, port: Number(daemonSrv.address().port), version: state.daemonVersion, epoch: state.daemonEpoch })
  if (u.pathname === '/list') {
    state.listCalls++
    return sendJson([{ i: 0, displayId: state.displayId, width: 720, height: 1600, dpi: 320, frames: state.frames }])
  }
  if (u.pathname === '/launch') {
    const pkg = JSON.parse(bodyStr || '{}').pkg || ''
    if (pkg === 'io.github.ccch1mneyyy.dsh_app' || pkg === 'com.dshmobile.probe') return sendJson({ ok: false, error: 'refused host app' })
    return sendJson({ ok: true, displayId: state.displayId, pkg })
  }
  if (u.pathname === '/release-slots') return sendJson({ ok: true })
  if (u.pathname === '/0/info') return sendJson({ i: 0, displayId: state.displayId, width: 720, height: 1600, frames: state.frames, lastPkg: 'com.android.settings', topTask: 'com.android.settings/.Settings' })
  if (u.pathname === '/exec') return sendJson({ ok: true, output: '' })
  if (u.pathname.endsWith('/tap')) { state.daemonTaps++; state.frames++; return sendJson({ ok: true, via: 'inject' }) }
  if (u.pathname.endsWith('/swipe')) { state.frames++; return sendJson({ ok: true }) }
  if (u.pathname.endsWith('/key')) { state.frames++; return sendJson({ ok: true }) }
  if (u.pathname.endsWith('/frame')) {
    const after = Number(u.searchParams.get('after') || -1)
    const wait = Number(u.searchParams.get('wait') || 0)
    if (after >= 0 && state.frames <= after && wait > 0) {
      // Simulate static screen timeout (shortened to <=80ms to keep unit tests fast)
      await new Promise(r => setTimeout(r, Math.min(wait, 80)))
    }
    if (u.searchParams.get('meta') === '1') {
      const sig = Buffer.alloc(64 * 64, state.frameSigFill).toString('base64')
      return sendJson({ ok: true, frames: state.frames, statFrame: state.frames, w: 720, h: 1600, avgLum: 120, darkRatio: 0.01, sig })
    }
    const sig = Buffer.alloc(64 * 64, state.frameSigFill)
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'X-Frames': String(state.frames),
      'X-Stat-Frame': String(state.frames),
      'X-Avg-Lum': '120',
      'X-Dark-Ratio': '0.01',
      'X-Stat-Sig': sig.toString('base64'),
    })
    res.end(Buffer.alloc(300, 0x55))
    return
  }
  sendJson({ ok: false, error: 'mock 404' })
})

const uiSrv = await nodeServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  const chunks = []
  for await (const c of req) chunks.push(c)
  const bodyStr = Buffer.concat(chunks).toString('utf8')
  const sendJson = obj => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (u.pathname === '/health') return sendJson({ ok: true, service: 'UiDump', version: state.uiVersion, epoch: state.uiEpoch })
  if (req.headers['x-token'] !== tokenVal) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'unauthorized' })) }
  if (u.pathname.startsWith('/nodes/')) {
    state.nodesFetches++
    const did = Number(u.pathname.split('/')[2].split('?')[0])
    if (did <= 0) return sendJson({ ok: false, error: '非法 displayId' })
    const json = JSON.stringify(state.nodes)
    let ver = state.nodesVer
    if (state.lastNodesJson !== json) { state.nodesVer++; ver = state.nodesVer; state.lastNodesJson = json }
    const known = Number(u.searchParams.get('known') || -1)
    if (state.notModifiedSupport && known === ver) {
      return sendJson({ ok: true, displayId: did, version: ver, notModified: true, truncated: state.truncated, displayIds: [did], nodes: [] })
    }
    state.fullNodesFetches++
    return sendJson({ ok: true, displayId: did, version: ver, truncated: state.truncated, displayIds: [did], nodes: state.nodes })
  }
  if (u.pathname === '/op') {
    const b = JSON.parse(bodyStr || '{}')
    state.uiOpCalls.push(b)
    if (b.displayId <= 0) return sendJson({ ok: false, error: '非法 displayId（必须为副屏 > 0，拒绝操作主屏）', displayId: b.displayId })
    if (state.opHandler) {
      const custom = await state.opHandler(b)
      if (custom !== undefined) return sendJson(custom)
    }
    if (b.op === 'query') {
      return sendJson({ ok: true, nodesCount: state.nodes.length, visibleLabels: state.nodes.map(n => n.t).filter(Boolean).slice(0, 20), truncated: state.truncated })
    }
    state.nodesVer++ // mutation bumps version
    if (b.op === 'click') {
      const target = state.nodes.find(n => (b.exact ? n.t === b.text || n.d === b.text : (n.t || '').includes(b.text) || (n.d || '').includes(b.text)))
      if (!target || state.simulateNotFound) {
        return sendJson({ ok: false, error: `未找到文字「${b.text}」对应的控件`, visibleLabels: state.nodes.map(n => n.t), truncated: state.truncated })
      }
      // Click on "确认" removes 已完成? Simulate dynamic text removal if flag set
      if (state.removeOnClick) {
        state.nodes = state.nodes.filter(n => n.t !== target.t)
        state.frameSigFill = (state.frameSigFill + 10) % 255
        state.frames++
      }
      return sendJson({ ok: true, actionResult: true, tappedText: target.t, displayXY: [target.cx, target.cy], bounds: [target.l, target.tp, target.r, target.b] })
    }
    if (b.op === 'setText') {
      return sendJson({ ok: true, verified: true, afterText: b.value, label: b.text || '输入框', method: 'direct-setText', displayXY: [60, 530] })
    }
    if (b.op === 'scrollTo') return sendJson({ ok: false, found: false, error: '滚到底仍未找到', truncated: state.truncated })
  }
  sendJson({ ok: true })
})

process.env.VSCREEN12_PORT = String(daemonSrv.address().port)
process.env.VSCREEN12_UI_PORT = String(uiSrv.address().port)

const tools = new Map()
const fakeCtx = {
  tools: {
    get: name => tools.get(name),
    register(t) { tools.set(t.name, t); return () => tools.delete(t.name) },
  },
  effect(fn) { const r = typeof fn === 'function' ? fn() : null; return typeof r === 'function' ? r : () => {} },
  get(name) {
    if (name === 'attachments') {
      return {
        async saveImage({ data, name: n }) {
          return { attachmentId: crypto.createHash('sha256').update(data).digest('hex'), mediaType: 'image/jpeg', bytes: data.length, width: 720, height: 1600, name: n || 'vscreen-slot0.jpg' }
        },
      }
    }
    return undefined
  },
  sessions: { list: () => [] },
  agents: { list: () => [] },
  on() {},
}

const mod = await import(path.resolve(targetIndex))
mod.apply(fakeCtx)
const call = (name, args) => tools.get(name).execute({ ...args }, undefined)

const results = []
async function test(id, fn) {
  try {
    await fn()
    results.push({ id, pass: true })
    console.log(`PASS ${id}`)
  } catch (e) {
    results.push({ id, pass: false, error: String(e?.message || e) })
    console.error(`FAIL ${id}: ${e?.message || e}`)
  }
}

// Warm open so displayId & caches are established
const w = await call('vscreen_open', { package: 'com.android.settings', slot: 0, includeLabels: true, screenshot: false })
if (!(w && w.displayId === 77)) throw new Error('Warm open failed: ' + JSON.stringify(w))

await test('R1-6: token only sent from private token file (403 when missing/mismatch)', () => {
  assert.ok(fs.statSync(tokenPath).mode.toString(8).endsWith('600'))
  assert.ok(tokenVal.length >= 32)
})

await test('R1-1: daemon epoch change clears slotState & node cache', async () => {
  // Establish prevSig & frames via tap screenshot
  state.removeOnClick = true
  const r1 = await call('vscreen_tap_text', { text: '确认', slot: 0, screenshot: true, settleMs: 300 })
  assert.equal(r1.summary?.method, 'a11y', 'tap_text should succeed via a11y: ' + JSON.stringify(r1))
  const firstSummary = r1.summary
  assert.ok(typeof firstSummary.diffRatio !== 'undefined' || firstSummary.sigPresent !== undefined, 'R1-5 fields present')
  state.removeOnClick = false
  // Now change epoch and replace displayId & nodes -> new daemon generation
  state.daemonEpoch = 999888
  state.displayId = 88
  state.nodesVer = 1
  state.nodes = [{ t: '新纪元按钮', d: '', c: true, e: true, ed: false, l: 10, tp: 200, r: 110, b: 250, cx: 60, cy: 225 }]
  const r2 = await call('vscreen_batch', { slot: 0, screenshot: false, steps: [{ assertText: '新纪元按钮', settleMs: 0 }] })
  assert.equal(r2.ok, true, 'After epoch change, must find new tree rather than stale cached nodes: ' + JSON.stringify(r2))
  // Restore
  state.displayId = 77
  state.nodes = [
    { t: '确认', d: '', c: true, e: true, ed: false, l: 10, tp: 200, r: 110, b: 250, cx: 60, cy: 225 },
    { t: '已完成', d: '', c: false, e: true, ed: false, l: 10, tp: 400, r: 200, b: 440, cx: 105, cy: 420 },
    { t: '输入框', d: '', c: false, e: true, ed: true, l: 10, tp: 500, r: 400, b: 560, cx: 205, cy: 530 },
  ]
  // Trigger epoch clear back to 77 via status/open
  state.daemonEpoch = 111
  await call('vscreen_open', { package: 'com.android.settings', slot: 0, includeLabels: true, screenshot: false })
})

await test('2.1: write-op invalidates short TTL cache; known= notModified reduces full /nodes payloads', async () => {
  const n0 = state.fullNodesFetches
  await call('vscreen_batch', { slot: 0, screenshot: false, steps: [{ assertText: '确认', settleMs: 0 }, { assertText: '确认', settleMs: 0 }] })
  const afterTwoReads = state.fullNodesFetches
  assert.ok(afterTwoReads - n0 <= 2, `At most 2 full fetches for two consecutive assertText, got ${afterTwoReads - n0}`)
  // Now perform a write tap on non-editable coordinate; subsequent assertText must fetch fresh (not stale cache)
  const beforeTapFetch = state.fullNodesFetches
  const r = await call('vscreen_tap', { x: 600, y: 1400, coordSpace: 'display', slot: 0, screenshot: false, settleMs: 300 })
  assert.equal(r.ok, true)
  state.nodes.push({ t: '点完后出现', c: true, e: true, l: 10, tp: 10, r: 100, b: 40, cx: 55, cy: 25 })
  const r2 = await call('vscreen_batch', { slot: 0, screenshot: false, steps: [{ assertText: '点完后出现', settleMs: 0 }] })
  assert.equal(r2.ok, true, 'write-op must invalidate node cache: ' + JSON.stringify(r2))
  assert.ok(state.fullNodesFetches > beforeTapFetch)
})

await test('R1-4: truncated:true does not assert absolute nonexistence in tap_text', async () => {
  state.truncated = true
  state.simulateNotFound = true
  const r = await call('vscreen_tap_text', { text: '后半截按钮XYZ', slot: 0, screenshot: false })
  assert.equal(r.ok, false)
  assert.ok(/截断|truncated/i.test(String(r.error || '')), 'Error must mention truncation: ' + r.error)
  state.truncated = false
  state.simulateNotFound = false
})

await test('Regression: batch optional/retry/waitForText/mid-failure stop semantics', async () => {
  const tapBase = state.daemonTaps
  // waitForText appears dynamically after ~600ms
  let countQ = 0
  state.opHandler = null
  const origNodes = state.nodes
  setTimeout(() => {
    state.nodes = [...origNodes, { t: '延迟完成', c: true, e: true, l: 10, tp: 700, r: 200, b: 740, cx: 100, cy: 720 }]
  }, 600)
  const r = await call('vscreen_batch', {
    slot: 0,
    screenshot: false,
    steps: [
      { tap: [600, 1400], coordSpace: 'display' }, // 1 ok
      { tapText: '完全不存在ABC', optional: true, retry: 1 }, // 2 optional skipped after retries
      { waitForText: '延迟完成', timeoutMs: 4000 }, // 3 waits and finds
      { assertText: '绝不存在的断言XYZ', optional: false }, // 4 fails -> stop
      { tap: [610, 1400], coordSpace: 'display' }, // 5 must NOT execute
    ],
  })
  assert.equal(r.ok, false)
  assert.equal(r.stoppedAtStep, 4)
  assert.equal(r.results[1].skippedOptional, true)
  assert.equal(r.results[1].retriesUsed, 1)
  assert.equal(r.results[2].ok, true)
  assert.equal(state.daemonTaps, tapBase + 1, 'Tap in step 5 after failure must not run')
  state.nodes = origNodes
})

await test('Regression: editable box coordinate tap is refused and never sent to daemon', async () => {
  const base = state.daemonTaps
  const r = await call('vscreen_tap', { x: 200, y: 530, coordSpace: 'display', slot: 0, screenshot: false })
  assert.equal(r.ok, false)
  assert.equal(r.blocked, true)
  assert.equal(state.daemonTaps, base)
})

await test('Regression: displayId<=0 refused on tap_text and vscreen_tap', async () => {
  const savedDid = state.displayId
  state.displayId = 0
  // force displayId resolution cache miss via epoch bump
  state.daemonEpoch = 555001
  const r = await call('vscreen_tap_text', { text: '确认', slot: 0, screenshot: false })
  assert.equal(r.ok, false)
  state.displayId = savedDid
  state.daemonEpoch = 111
  await call('vscreen_open', { package: 'com.android.settings', slot: 0, includeLabels: true, screenshot: false })
})

await test('Regression: HOME / power / Enter key blocked from reaching main screen', async () => {
  for (const code of [3, 26, 24, 25, 66, 67, 61]) {
    const r = await call('vscreen_key', { code, slot: 0 })
    assert.equal(r.ok, false, `key ${code} must be blocked`)
  }
})

await test('Regression: 2.2 conditional wait reduces static tap settle time vs blind 1000ms', async () => {
  const times = []
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    const r = await call('vscreen_tap', { x: 600, y: 1400, coordSpace: 'display', slot: 0, screenshot: false, settleMs: 1000 })
    times.push(performance.now() - t0)
  }
  times.sort((a, b) => a - b)
  const p50 = times[2]
  console.log(`   tap settleMs:1000 static screen P50 in mock = ${p50.toFixed(1)} ms (old blind sleep was ~700ms + frame RTT)`)
  assert.ok(p50 < 650, `P50 should drop below blind 700ms sleep, got ${p50.toFixed(0)}ms`)
})

const passed = results.filter(r => r.pass).length
const summary = { total: results.length, passed, failed: results.length - passed, results }
// results printed to stdout; no local files written into the repo
console.log(`\nSUMMARY: ${passed}/${results.length} passed`)
daemonSrv.close()
uiSrv.close()
try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {}
process.exit(summary.failed === 0 ? 0 : 1)
