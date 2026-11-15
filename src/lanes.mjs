// IPv6 lane pool: one source address per egress flow, chosen here and retired
// on a 429.
//
// The addresses themselves are created by the janitor on the tunnel box — it
// holds CAP_NET_ADMIN, this process does not. What this module owns is
// everything above that: a local SOCKS5 listener that binds one of those
// addresses as the source of each connection, the lane a caller is held to,
// and the report that retires the lane which produced a 429.
//
// Why a local listener at all: wreq-js can choose a *proxy*, never a
// `localAddress`. So the choice is expressed in the proxy URL's userinfo —
// `socks5h://l7:<token>@127.0.0.1:9781` — and tls.mjs's session cache keys on
// that URL, which gives every lane its own pooled TLS connection for free.
//
// A lane id is not a list index: ids are minted once per address and never
// reused, so a retire + refill cannot make `l7` mean a different address
// halfway through a run. The mapping lives only here.
//
// This module imports config and log, nothing else: tls.mjs and the routes sit
// above it, and the bucket key a lane is held to is passed in by the caller
// (which already has the request), so no import cycle is created.
import dns from "node:dns/promises"
import net from "node:net"
import { config } from "./config.mjs"
import { log } from "./log.mjs"

// A lane that keeps failing to bind is not a lane. Two strikes is enough:
// EADDRNOTAVAIL means the janitor removed the address under us (a fresh sync
// fixes that), and anything else repeated is a broken tunnel.
const MAX_LANE_FAILS = 2

const DEFAULT_PORT = 9781
const DEFAULT_POLL_MS = 30_000

const lanes = new Map() // id -> { id, address, coolUntil, fails, usedAt, retired }
const byAddress = new Map() // address -> id
const sticky = new Map() // bucket key -> id

let seq = 0
let cursor = 0
let syncAt = 0
let syncing = null
let lastError = ""
let retiredCount = 0

let server = null
let serverPort = 0
let token = ""


function lanesEnabled() {
  return config.lanesEnabled === true
}


function apiBase() {
  return String(config.lanesApiUrl ?? "").trim().replace(/\/+$/, "")
}


// The panel URL carries its own Basic auth, like the egress proxy field does:
// `http://user:pass@host:8080`. One field, one value to copy between boxes, and
// no second place for a credential to go stale. The separate lanesApiUser/Pass
// keys still work for an install that set them directly.
function apiCredentials() {
  try {
    const u = new URL(apiBase())
    const user = decodeURIComponent(u.username || "")
    const pass = decodeURIComponent(u.password || "")
    if (user) return { user, pass }
  } catch {}
  return { user: String(config.lanesApiUser ?? ""), pass: String(config.lanesApiPass ?? "") }
}


function laneProxyUrl(id) {
  // Percent-encoded: nothing in a token can change how the URL parses, and wreq
  // hands the decoded bytes to SOCKS.
  return `socks5h://${encodeURIComponent(id)}:${encodeURIComponent(token)}@127.0.0.1:${serverPort}`
}


// ---- pool state ------------------------------------------------------------

function usable(lane, now = Date.now()) {
  return !!lane && !lane.retired && now >= lane.coolUntil
}


function healthyCount(now = Date.now()) {
  let n = 0
  for (const lane of lanes.values()) if (usable(lane, now)) n++
  return n
}


function apiHeaders() {
  const h = { accept: "application/json" }
  const { user, pass } = apiCredentials()
  if (user) h.authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`
  return h
}


// A panel URL with credentials in it is a SECRET, so it is masked everywhere it
// is logged or returned — the same rule the egress proxy URL used to follow
// before its credentials were typed into their own fields.
function maskUrl(u) {
  try {
    const p = new URL(String(u))
    if (!p.username && !p.password) return String(u)
    p.username = "****"
    p.password = "****"
    return String(p).replace(/\/$/, "")
  } catch {
    return String(u)
  }
}


async function callApi(path, init = {}) {
  const base = apiBase()
  if (!base) throw new Error("lane API URL is not configured")
  // Credentials ride in the header, never in the request URL: fetch() refuses a
  // URL that carries userinfo, and a URL in an error message would leak them.
  let origin
  try {
    const u = new URL(base)
    u.username = ""
    u.password = ""
    origin = String(u).replace(/\/+$/, "")
  } catch {
    throw new Error(`lane API URL is not a valid URL: ${maskUrl(base)}`)
  }
  const res = await fetch(`${origin}${path}`, {
    ...init,
    headers: { ...apiHeaders(), ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new Error(`${path} answered ${res.status}`)
  return res.json()
}


// Pull the current address list. An address that disappeared gets forgotten;
// one that comes back is a NEW lane, because the old id named a binding that
// may still be in flight somewhere.
function adopt(list) {
  const seen = new Set()
  let added = 0
  for (const entry of Array.isArray(list) ? list : []) {
    const address = String(entry?.address ?? entry ?? "").trim()
    if (!net.isIPv6(address) || seen.has(address)) continue
    seen.add(address)
    if (byAddress.has(address)) continue
    const id = `l${++seq}`
    lanes.set(id, { id, address, coolUntil: 0, fails: 0, usedAt: 0, retired: false })
    byAddress.set(address, id)
    added++
  }
  for (const [address, id] of byAddress) {
    if (seen.has(address)) continue
    lanes.delete(id)
    byAddress.delete(address)
    for (const [key, held] of sticky) if (held === id) sticky.delete(key)
  }
  if (added) log(`lanes: ${lanes.size} source addresses available (${added} new)`)
}


// Concurrent callers share one refresh. A refresh failure is remembered, not
// thrown: the caller decides what a pool it cannot read means.
function syncLanes({ force = false } = {}) {
  if (!lanesEnabled() || !serverPort) return Promise.resolve(false)
  const pollMs = Math.max(1000, Number(config.lanesPollMs) || DEFAULT_POLL_MS)
  if (!force && lanes.size && Date.now() - syncAt < pollMs) return Promise.resolve(true)
  if (syncing) return syncing
  syncing = callApi("/api/lanes")
    .then((body) => {
      adopt(body?.lanes)
      syncAt = Date.now()
      lastError = ""
      return true
    })
    .catch((err) => {
      syncAt = Date.now()
      lastError = err?.message ?? String(err)
      return false
    })
    .finally(() => {
      syncing = null
    })
  return syncing
}


// Sticky per caller bucket, the same behaviour the relay ships: one CLI
// conversation keeps one exit until that exit is refused, so a long agent run
// does not change source address between turns.
function pickLane(bucketKey) {
  const key = String(bucketKey || "server")
  const now = Date.now()
  const held = sticky.get(key)
  if (held) {
    const lane = lanes.get(held)
    if (usable(lane, now)) {
      lane.usedAt = now
      return lane
    }
    sticky.delete(key)
  }
  const ids = [...lanes.keys()]
  if (!ids.length) return null
  for (let i = 0; i < ids.length; i++) {
    cursor = (cursor + 1) % ids.length
    const lane = lanes.get(ids[cursor])
    if (!usable(lane, now)) continue
    lane.usedAt = now
    sticky.set(key, lane.id)
    return lane
  }
  // Nothing usable: hand back the lane that recovers first rather than none.
  // A 429 cools an exit; it does not make it unable to carry a packet.
  let best = null
  for (const lane of lanes.values()) {
    if (lane.retired) continue
    if (!best || lane.coolUntil < best.coolUntil) best = lane
  }
  if (best) sticky.set(key, best.id)
  return best
}


/**
 * The egress a request should use, or null when the lane pool is off.
 * Throws when it is on but no address can be had — falling back to a direct
 * connection would send the request out of this machine's own address, which is
 * the one thing the pool exists to prevent.
 */
async function laneFor(bucketKey) {
  if (!lanesEnabled()) return null
  await syncLanes()
  const lane = pickLane(bucketKey)
  if (lane) return { id: lane.id, address: lane.address, proxyUrl: laneProxyUrl(lane.id) }
  throw new Error(lastError ? `lane API: ${lastError}` : "no IPv6 lane is available")
}


/**
 * A 429 is a verdict on one exit, so retire that lane: the janitor deletes the
 * /128, the pool refills, and no caller is handed it again. Fire-and-forget by
 * contract — the retry must not wait on the control plane.
 */
function retireLane(lane, reason = "429") {
  if (!lane || !lanes.has(lane.id)) return
  const held = lanes.get(lane.id)
  if (held.retired) return
  held.retired = true
  held.fails = MAX_LANE_FAILS
  retiredCount++
  for (const [key, id] of sticky) if (id === lane.id) sticky.delete(key)
  log(`lanes: retiring ${lane.id} (${lane.address}) — ${reason}`)
  if (!apiBase()) {
    log("lanes: retired locally only — lane API URL is not configured, so the address stays in the pool")
    return
  }
  callApi("/api/retire", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: lane.address }),
  })
    .then(() => syncLanes({ force: true }))
    .catch((err) => log(`lanes: retire of ${lane.id} failed (${err?.message ?? err}) — the janitor keeps it`))
}


// Another way to lose a lane: it stopped binding (the janitor rotated the pool
// under us, or the tunnel is down). Different from retire — the address is not
// on trial, so the pool is re-read instead of the /128 deleted.
function laneFailed(lane, err) {
  if (!lane) return
  const held = lanes.get(lane.id)
  if (!held) return
  held.fails++
  log(`lanes: ${lane.id} could not bind (${err?.code ?? err?.message ?? err}) — fail ${held.fails}/${MAX_LANE_FAILS}`)
  if (held.fails >= MAX_LANE_FAILS) {
    held.retired = true
    for (const [key, id] of sticky) if (id === lane.id) sticky.delete(key)
  }
  syncLanes({ force: true })
}


function laneStatus() {
  const now = Date.now()
  let cooling = 0
  for (const lane of lanes.values()) if (!lane.retired && lane.coolUntil > now) cooling++
  return {
    enabled: lanesEnabled(),
    api: maskUrl(apiBase()),
    port: serverPort,
    lanes: [...lanes.values()].filter((l) => !l.retired).length,
    healthy: healthyCount(now),
    cooling,
    retired: retiredCount,
    syncAt: syncAt || null,
    error: lastError || "",
  }
}


// ---- the local SOCKS5 listener --------------------------------------------
// Only what wreq needs: user/pass auth, CONNECT to a domain or an IP, and a
// reply carrying the address actually bound. No BIND, no UDP, no SOCKS4.

function makeReader(sock) {
  let buf = Buffer.alloc(0)
  let wake = null
  let ended = false
  let failed = null
  const ping = () => {
    if (!wake) return
    const fn = wake
    wake = null
    fn()
  }
  const onData = (d) => {
    buf = Buffer.concat([buf, d])
    ping()
  }
  const onEnd = () => {
    ended = true
    ping()
  }
  const onError = (err) => {
    failed = err
    ended = true
    ping()
  }
  sock.on("data", onData)
  sock.on("end", onEnd)
  sock.on("error", onError)
  return {
    async take(n) {
      while (buf.length < n) {
        if (failed) throw failed
        if (ended) throw new Error("socket closed mid-handshake")
        await new Promise((r) => {
          wake = r
        })
      }
      const out = buf.subarray(0, n)
      buf = buf.subarray(n)
      return out
    },
    rest() {
      return buf
    },
    detach() {
      sock.off("data", onData)
      sock.off("end", onEnd)
      sock.off("error", onError)
    },
  }
}


function addressToBytes(address) {
  const out = Buffer.alloc(16)
  const [left, right = ""] = address.split("::")
  const head = left ? left.split(":") : []
  const tail = right ? right.split(":") : []
  const groups = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
  groups.slice(0, 8).forEach((g, i) => out.writeUInt16BE(parseInt(g || "0", 16), i * 2))
  return out
}


function bytesToAddress(bytes) {
  const groups = []
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16))
  // Compress the longest run of zero groups, the way an address is written.
  let best = -1
  let bestLen = 0
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") {
      i++
      continue
    }
    let j = i
    while (j < 8 && groups[j] === "0") j++
    if (j - i > bestLen) {
      bestLen = j - i
      best = i
    }
    i = j
  }
  if (bestLen < 2) return groups.join(":")
  return `${groups.slice(0, best).join(":")}::${groups.slice(best + bestLen).join(":")}`
}


function connectReply(sock, code, address = null, port = 0) {
  let head
  if (code === 0 && address && net.isIPv6(address)) {
    head = Buffer.alloc(4 + 16 + 2)
    head[3] = 4
    addressToBytes(address).copy(head, 4)
    head.writeUInt16BE(port || 0, 20)
  } else {
    head = Buffer.alloc(4 + 4 + 2)
    head[3] = 1
  }
  head[0] = 5
  head[1] = code
  sock.write(head)
}


function connectTo(address, port, lane) {
  return net.connect({
    host: address,
    port,
    // A v4 target keeps its own family: a v6 source cannot reach it.
    ...(net.isIPv6(address) ? { localAddress: lane.address, family: 6 } : {}),
    timeout: 15_000,
  })
}


async function dial(host, port, lane) {
  if (net.isIP(host)) return connectTo(host, port, lane)
  // A hostname is resolved HERE, not at the janitor: the point of the path is
  // the IPv6 route, and a v4 answer cannot be bound to a v6 source. v6 first,
  // v4 only when the target has no AAAA at all.
  try {
    const v6 = await dns.lookup(host, { family: 6 })
    if (v6?.address) return connectTo(v6.address, port, lane)
  } catch {}
  const v4 = await dns.lookup(host, { family: 4 })
  return connectTo(v4.address, port, lane)
}


async function handleClient(sock) {
  sock.setNoDelay(true)
  const reader = makeReader(sock)
  try {
    const greeting = await reader.take(2)
    if (greeting[0] !== 5) return sock.destroy()
    const methods = await reader.take(greeting[1])
    if (!methods.includes(2)) {
      sock.write(Buffer.from([5, 0xff]))
      return sock.destroy()
    }
    sock.write(Buffer.from([5, 2]))
    const auth = await reader.take(2)
    if (auth[0] !== 1) return sock.destroy()
    const user = (await reader.take(auth[1])).toString("utf8")
    const passLen = (await reader.take(1))[0]
    const pass = (await reader.take(passLen)).toString("utf8")
    // Loopback-only, and still authenticated: another local process must not be
    // able to borrow the pool and burn addresses.
    if (pass !== token) {
      sock.write(Buffer.from([1, 1]))
      return sock.destroy()
    }
    const lane = lanes.get(user)
    if (!lane || lane.retired) {
      sock.write(Buffer.from([1, 7]))
      return sock.destroy()
    }
    // Auth succeeds only for a live lane. wreq waits for this byte before it
    // sends the CONNECT request, so omitting it hangs the request, not the
    // handshake.
    sock.write(Buffer.from([1, 0]))
    const head = await reader.take(4)
    if (head[1] !== 1) {
      connectReply(sock, 7)
      return sock.destroy()
    }
    let host = ""
    if (head[3] === 1) {
      host = [...(await reader.take(4))].join(".")
    } else if (head[3] === 3) {
      const len = (await reader.take(1))[0]
      host = (await reader.take(len)).toString("utf8")
    } else if (head[3] === 4) {
      host = bytesToAddress(await reader.take(16))
    } else {
      connectReply(sock, 8)
      return sock.destroy()
    }
    const port = (await reader.take(2)).readUInt16BE(0)
    reader.detach()
    sock.pause()

    let upstream
    try {
      upstream = await dial(host, port, lane)
    } catch (err) {
      laneFailed(lane, err)
      connectReply(sock, 4)
      return sock.destroy()
    }
    lane.usedAt = Date.now()
    connectReply(sock, 0, lane.address, port)
    const pending = reader.rest()
    // Each side's death must close the other: `pipe` alone leaves the peer
    // socket open when a client disconnects mid-stream, which kept a tunnel
    // (and its bound /128) alive for the whole 1000 s idle window.
    upstream.on("error", () => sock.destroy())
    upstream.on("close", () => sock.destroy())
    sock.on("error", () => upstream.destroy())
    sock.on("close", () => upstream.destroy())
    upstream.pipe(sock)
    sock.pipe(upstream)
    // The socket was paused for the handshake, and a paused readable never
    // flows — without this the tunnel opens and then carries nothing.
    sock.resume()
    if (pending.length) upstream.write(pending)
  } catch {
    sock.destroy()
  }
}


// ---- lifecycle -------------------------------------------------------------

async function startLanes() {
  stopLanes()
  if (!lanesEnabled()) return null
  token = String(config.lanesToken ?? "").trim()
  if (!token) {
    // Without a token any local process could spend the pool. Mint one per boot
    // and say so, rather than serving an unauthenticated listener.
    token = `t${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
    log("lanes: lanesToken is empty — using a per-boot secret (pin it to keep lane URLs stable)")
  }
  const port = Number(config.lanesPort) || DEFAULT_PORT
  const srv = net.createServer((sock) => {
    handleClient(sock).catch(() => sock.destroy())
  })
  server = srv
  await new Promise((resolve) => {
    srv.once("error", (err) => {
      log(`lanes: cannot listen on 127.0.0.1:${port} — ${err.message}`)
      server = null
      resolve()
    })
    srv.listen(port, "127.0.0.1", () => {
      serverPort = port
      // The one-shot error handler above is replaced now that the port is
      // bound: a later error must not be swallowed by a resolved promise.
      srv.on("error", (err) => log(`lanes: listener error — ${err.message}`))
      log(`lanes: SOCKS5 egress on 127.0.0.1:${port}`)
      syncLanes({ force: true })
      resolve()
    })
  })
  return server
}


function stopLanes() {
  if (!server) return
  try {
    server.close()
  } catch {}
  server = null
  serverPort = 0
}


// A settings change: drop the listener and the sticky bindings, keep nothing.
// Lane ids are re-minted from the janitor's list, which is the only truth.
async function restartLanes() {
  stopLanes()
  lanes.clear()
  byAddress.clear()
  sticky.clear()
  seq = 0
  cursor = 0
  syncAt = 0
  retiredCount = 0
  lastError = ""
  return startLanes()
}


export {
  lanesEnabled,
  laneFor,
  retireLane,
  laneFailed,
  laneStatus,
  syncLanes,
  startLanes,
  stopLanes,
  restartLanes,
  lanes,
  byAddress,
  sticky,
  addressToBytes,
  bytesToAddress,
  maskUrl,
}
