// Out-of-band rate-limit reports to the egress relay.
//
// Why this exists: the relay is a CONNECT proxy. zen-proxy terminates TLS
// itself (wreq, BoringSSL ClientHello — the one thing the free tier accepts),
// so the relay only ever sees encrypted bytes. A 429 is invisible to it. This
// process is the only one that sees the verdict, so it must say so out of band
// or the pool can never learn that an egress is throttled.
//
// The report names THIS client, never an address: the relay owns pool state
// and resolves which egress served this process. A client that could name
// an address could park one.
import { config, effectiveClientId } from "./config.mjs"
import { log } from "./log.mjs"

// One line per process per failure kind: a relay that is down would otherwise
// print a line per throttled request, which is the noisiest possible moment.
let failureLogged = false

function relayEndpoint() {
  if (!config.relaySignalToken || !config.proxyEnabled) return null
  const raw = String(config.proxyUrl ?? "").trim()
  if (!raw) return null
  let u
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (!u.hostname) return null
  // The control path is HTTP(S). A socks5 egress is some other proxy, not a
  // relay, and it has no /__signal to post to.
  if (u.protocol !== "http:" && u.protocol !== "https:") return null
  // Same host, port and scheme as the proxy itself, minus the credentials: one
  // URL carries both the tunnel and the control path, so there is no second
  // address to configure. Keeping the scheme matters — a tunnels install puts
  // the relay behind an https public URL, and forcing http there would send
  // the report to a port that speaks TLS.
  return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}/__signal`
}

// Awaited on the 429 path: the relay must condemn the old lane before the
// retry opens a new CONNECT, or the fresh TLS session lands on the same exit.
// The 2s timeout bounds the wait; failures are logged once and swallowed.
export function reportRelay({ status, model, retryAfter = null } = {}) {
  const endpoint = relayEndpoint()
  if (!endpoint) return Promise.resolve()
  const clientId = effectiveClientId()
  if (!clientId) {
    if (!failureLogged) {
      failureLogged = true
      log("relay signal: RELAY_SIGNAL_TOKEN is set but PROXY_URL carries no usable username — 429s cannot be reported")
    }
    return Promise.resolve()
  }
  const body = JSON.stringify({
    clientId,
    status,
    model: typeof model === "string" ? model : "",
    retryAfter: Number.isFinite(Number(retryAfter)) ? Number(retryAfter) : null,
  })
  return fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${config.relaySignalToken}`, "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(2000),
  })
    .then((res) => {
      // 204 is the healthy answer. Anything else means this report was lost —
      // say so once, because a silent 401 looks exactly like a pool that never
      // rotates.
      if (res.status !== 204 && !failureLogged) {
        failureLogged = true
        log(`relay signal: ${endpoint} answered ${res.status} — 429 reports are not reaching the pool`)
      }
    })
    .catch((err) => {
      if (failureLogged) return
      failureLogged = true
      log(`relay signal: cannot reach ${endpoint} (${err?.message ?? err}) — 429 reports are not reaching the pool`)
    })
}

// Boot-time wiring check. The token turns reporting on; PROXY_URL's username
// names this process to the relay. A URL with no username at all (or a
// `lane-N` pin, which the relay reserves) has no identity to report as, and
// that is worth one explicit line rather than a report that is silently
// refused. Returns the problem, or null when the wiring is complete (or off
// entirely). A return value, not a log call: the boot banner is buffered and
// written in one piece, and anything logged mid-build would splice into the
// middle.
export function relayWiringIssue() {
  if (!config.relaySignalToken) return null
  const clientId = effectiveClientId()
  if (!clientId) {
    return "RELAY_SIGNAL_TOKEN is set but PROXY_URL carries no usable username — 429s cannot be reported"
  }
  if (!config.proxyEnabled) {
    return "RELAY_SIGNAL_TOKEN is set but the egress proxy is disabled — there is no relay to report to"
  }
  if (!config.proxyUrl) {
    return "RELAY_SIGNAL_TOKEN is set but PROXY_URL is empty — there is no relay to report to"
  }
  return null
}
