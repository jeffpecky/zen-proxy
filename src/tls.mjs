// Upstream TLS transport: wreq-js impersonating Bun's ClientHello, one pooled
// session per egress, and the egress round-robin the 429 ladder steps through.
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { config } from "./config.mjs"
import { ENV } from "./util.mjs"

const __dirname = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../")


// ---- upstream TLS transport ------------------------------------------------
// The free-tier gate keys on the TLS ClientHello, not on headers or bodies:
// one process, one egress IP, one body — 200 under Bun's BoringSSL fetch and
// `429 FreeUsageLimitError` under Node's OpenSSL, in the same second. So the
// proxy's own TLS stack decides the verdict before any of this file's header
// and prompt work is even read.
//
// wreq-js is that transport: BoringSSL in-process, with the profile pinned to
// what Bun 1.3.14 actually sends (captured 2026-10-27 against tls.peet.ws:
// ja4 t13d1714h1_5b57614c22b0_43ade6aba3df, ja3 d871d02cecbde59abbf8f4806134addf).
// Only the cipher-list hash is compared upstream, so the list must stay
// verbatim and in order. ALPN is http/1.1-only because Bun's fetch is; the two
// extensions below are what wreq omits by default and Bun sends. It is the one
// transport for every opencode.ai call (inference, probes, catalog) — a native
// fetch next to it would be the request the gate 429s.
//
// Loaded lazily and optionally: a checkout without the addon still boots, says
// so once, and falls back to the native fetch (which is expected to be refused
// on the free tier). Tests replace the transport through setTlsSessionOverride()
// rather than an env var, so no deployable switch can turn it off.
const OPENCODE_CIPHERS = [
  "TLS_AES_128_GCM_SHA256",
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
  "ECDHE-ECDSA-AES128-SHA",
  "ECDHE-RSA-AES128-SHA",
  "ECDHE-ECDSA-AES256-SHA",
  "ECDHE-RSA-AES256-SHA",
  "AES128-GCM-SHA256",
  "AES256-GCM-SHA384",
  "AES128-SHA",
  "AES256-SHA",
].join(":")

const OPENCODE_TLS_PROFILE = {
  cipherList: OPENCODE_CIPHERS,
  alpnProtocols: ["HTTP1"],
  curvesList: "X25519:P-256:P-384",
  enableOcspStapling: true,
  enableSignedCertTimestamps: true,
}

// The test suite replaces this hook with one that answers from the stub instead
// of dialling. That is how the transport is swapped under test WITHOUT a
// ZEN_TLS=0 escape hatch: production code always calls the real wreq session, so
// there is no native-fetch path a misconfiguration could fall into. Previously
// an env var did this, which meant a shippable switch that silently put the
// proxy on Node's TLS — the stack the gate 429s.
let sessionOverride = null

function setTlsSessionOverride(fn) {
  sessionOverride = typeof fn === "function" ? fn : null
}


let wreqPromise = null

// Resolution order: an explicit path (ZEN_PROXY_WREQ), the install dir's
// node_modules, this machine's global node_modules. Same fallback a `require`
// from a script in the install tree would get, minus the package.json games.
async function loadWreq() {
  if (!wreqPromise) {
    wreqPromise = (async () => {
      const explicit = ENV.ZEN_PROXY_WREQ
      const specs = explicit ? [path.isAbsolute(explicit) || explicit.startsWith("file:") ? pathToFileURL(explicit).href : explicit] : ["wreq-js"]
      for (const spec of specs) {
        try {
          return await import(spec)
        } catch {}
      }
      for (const base of [path.join(__dirname, "package.json"), path.join(process.cwd(), "package.json")]) {
        try {
          return await import(pathToFileURL(createRequire(base).resolve("wreq-js")).href)
        } catch {}
      }
      throw new Error(`wreq-js not found — npm i wreq-js, or set ZEN_PROXY_WREQ to the module's path`)
    })().catch((err) => {
      wreqPromise = null
      throw err
    })
  }
  return wreqPromise
}


// Sessions are keyed by proxy URL, exactly as 9router does: wreq's `proxy` is
// session-scoped, so one session per egress keeps its connection pool and TLS
// session tickets on that egress instead of thrashing them across pool members.
// "direct" is the no-proxy key. LRU-capped; eviction closes the pool slot.
const DIRECT_KEY = "direct"

const MAX_TLS_SESSIONS = 32

const tlsSessions = new Map()


function proxyKey(proxyUrl) {
  return String(proxyUrl || DIRECT_KEY)
}


// Proxy URLs may carry user:pass — never let credentials into a log line.
function maskProxyUrl(proxyUrl) {
  try {
    const u = new URL(proxyUrl)
    return `${u.protocol}//${u.hostname}${u.port ? ":" + u.port : ""}`
  } catch {
    return proxyUrl
  }
}


// The configured egress, or null for a direct connection. One value, not a
// list: the operator picks the exit they want, and a 429 either escapes it (the
// operator retyped the field) or it does not — stepping through a pool never
// bought a different bucket that the operator had not already paid for.
//
// `proxyEnabled` is the switch, so turning the tunnel off keeps the URL around
// for next time. A URL with no switch (an older config, or PROXY_URL only) is
// treated as enabled, which is what those installs already meant.
function configuredProxy() {
  if (config.proxyEnabled === false) return null
  const u = config.proxyUrl
  return typeof u === "string" && u.trim() ? u.trim() : null
}


async function tlsSessionGet(proxyUrl) {
  const key = proxyKey(proxyUrl)
  const cached = tlsSessions.get(key)
  if (cached) {
    // LRU touch.
    tlsSessions.delete(key)
    tlsSessions.set(key, cached)
    return cached
  }
  const wreq = await loadWreq()
  if (typeof wreq.createSession !== "function") throw new Error("wreq-js has no createSession")
  const pending = wreq.createSession({
    // alpnProtocols is copied: a mutating build must not poison the const.
    emulation: { tlsOptions: { ...OPENCODE_TLS_PROFILE, alpnProtocols: [...OPENCODE_TLS_PROFILE.alpnProtocols] } },
    ...(key === DIRECT_KEY ? {} : { proxy: key }),
  }).catch((err) => {
    // Only evict our own entry: a concurrent reset may have replaced it, and
    // deleting that one would close a pool slot someone else is using.
    if (tlsSessions.get(key) === pending) tlsSessions.delete(key)
    throw err
  })
  tlsSessions.set(key, pending)
  while (tlsSessions.size > MAX_TLS_SESSIONS) {
    const oldest = tlsSessions.keys().next().value
    const evicted = tlsSessions.get(oldest)
    tlsSessions.delete(oldest)
    evicted.then((s) => s.close?.()).catch(() => {})
  }
  return pending
}

/**
 * Close and forget cached connections. With `proxyUrl`, only that egress —
 * the one a 429 condemned. Without it, every egress (config reload, shutdown).
 */

function resetTlsSession(proxyUrl) {
  if (proxyUrl === undefined) {
    const all = [...tlsSessions.values()]
    tlsSessions.clear()
    for (const p of all) p.then((s) => s.close?.()).catch(() => {})
    return
  }
  const key = proxyKey(proxyUrl)
  const pending = tlsSessions.get(key)
  tlsSessions.delete(key)
  if (pending) pending.then((s) => s.close?.()).catch(() => {})
}

/**
 * Fetch through the impersonated-TLS session. Returns a native Response so the
 * relays' `.body.getReader()` / `for await` paths work unchanged and the body
 * stays a live stream, never buffered. `timeout: 0` for streams: the handler's
 * own walls own that deadline, and wreq's timeout spans the whole body.
 */

async function tlsFetch(url, init = {}, proxyUrl = null) {
  if (sessionOverride) return sessionOverride(url, init)
  const session = await tlsSessionGet(proxyUrl)
  return sessionFetch(session, url, init)
}

// The part of tlsFetch that can fail per request. Split out so upstreamFetch
// can tell "no session" (transport unavailable) from "this request failed".
async function sessionFetch(session, url, init = {}) {
  const { signal, timeout, ...rest } = init
  const res = await session.fetch(url, {
    ...rest,
    timeout: timeout ?? 0,
    ...(signal ? { signal } : {}),
  })
  const headers = {}
  res.headers?.forEach?.((value, key) => {
    headers[key] = value
  })
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * The single way upstream opencode.ai is reached. Every route, probe and sync
 * call goes through here — one transport, one connection model, one place to
 * rotate from. Returns the proxy the call actually used so a 429 handler knows
 * which egress to condemn.
 *
 * `lane` is the IPv6 egress selected for this request (see src/lanes.mjs). It
 * arrives as a proxy URL, so its wreq session is cached per lane by the same
 * `proxyKey()` the proxy path uses, and a 429 condemning a lane closes exactly
 * that session. A lane wins over proxyUrl: the pool is the egress when it is on.
 */

let lastProxyUrl = null

async function upstreamFetch(url, init = {}, lane = null) {
  if (sessionOverride) return sessionOverride(url, init)
  const proxyUrl = lane?.proxyUrl ?? configuredProxy()
  lastProxyUrl = proxyUrl
  // There is exactly one transport. If the addon will not load or a session
  // cannot be created, this throws — it must never fall back to Node's TLS,
  // whose ClientHello is precisely what the free tier answers with
  // 429 FreeUsageLimitError. A silent downgrade turned one slow request into a
  // permanent "the whole proxy is on the wrong TLS stack" state.
  const session = await tlsSessionGet(proxyUrl)
  return sessionFetch(session, url, init)
}

/**
 * Dial through ONE named egress, the way the real traffic would: same session
 * cache, same impersonated ClientHello. Used by the dashboard's proxy test and
 * worth doing here rather than with a plain fetch, because a proxy that answers
 * `fetch` is not necessarily one the gate accepts — the verdict depends on the
 * TLS stack, and this is the stack.
 */
async function testEgress(proxyUrl, url = "https://opencode.ai/", timeoutMs = 20000) {
  const started = Date.now()
  try {
    const session = await tlsSessionGet(proxyUrl)
    const res = await sessionFetch(session, url, {
      method: "HEAD",
      timeout: timeoutMs,
      headers: { "user-agent": config.ua },
    })
    // A HEAD is enough to prove the CONNECT tunnel opened and the origin
    // answered; 4xx from the origin still means the proxy carried it.
    try { await res.body?.cancel() } catch {}
    return { ok: res.status < 500, status: res.status, ms: Date.now() - started }
  } catch (err) {
    return { ok: false, status: 0, ms: Date.now() - started, error: err?.message ?? String(err) }
  }
}

export {
  OPENCODE_CIPHERS,
  OPENCODE_TLS_PROFILE,
  wreqPromise,
  loadWreq,
  DIRECT_KEY,
  MAX_TLS_SESSIONS,
  tlsSessions,
  proxyKey,
  maskProxyUrl,
  configuredProxy,
  tlsSessionGet,
  resetTlsSession,
  tlsFetch,
  setTlsSessionOverride,
  lastProxyUrl,
  upstreamFetch,
  testEgress,
}
