// Config: defaults, the config file, and the live `config` binding the other
// modules read. ESM imports are live bindings, so a reload is visible everywhere.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { BAKED_MODELS, loadShippedModels } from "./catalogs.mjs"
import { log } from "./log.mjs"
import { DEFAULT_UPSTREAM, ENV, envJson, envNum, normalizeUpstream } from "./util.mjs"

const __dirname = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../")

const CONFIG_PATH = process.env.ZEN_PROXY_CONFIG || path.join(__dirname, "zen-proxy.json")

const UI_PATH = path.join(__dirname, "public", "index.html")


// Request bodies get big in real sessions: Claude Code's compaction POSTs the
// whole transcript (base64 images included) and upstream itself accepted a 30MB
// probe untouched. The old 1MB ceiling turned those requests into 413s, which
// Claude Code surfaces as "request size limit reached" and abandons the session.
// The default mirrors Anthropic's own 32MB guidance; `maxBodyBytes` overrides it.
const MAX_BODY = 32 * 1024 * 1024

// The dashboard password a fresh install starts with, matching 9router's
// INITIAL_PASSWORD default. Known by anyone who reads the README, so it is a
// convenience for loopback only; a non-loopback bind replaces it at boot.
const DEFAULT_ADMIN_PASSWORD = "123456"


const DEFAULT_CONFIG = {
  host: ENV.HOST ?? "127.0.0.1",
  port: envNum("PORT", 8181),
  upstream: normalizeUpstream(ENV.ZEN_URL ?? DEFAULT_UPSTREAM),
  // The v2 CLI's own wire format (captured from the real client): channel
  // "latest", artifact "cli", plus the client/project identity headers below.
  ua: ENV.ZEN_UA ?? "opencode/latest/2.6.6/cli",
  // "cli" mirrors x-opencode-client the real CLI sends.
  clientName: ENV.ZEN_CLIENT ?? "cli",
  // Stable per-install project identity (sha1 of "directory:<cwd>"), the same
  // derivation opencode itself uses. Set to override.
  projectHash: ENV.ZEN_PROJECT_HASH ?? "",
  // W3C b3/traceparent propagation headers, as the real CLI sends.
  tracing: ENV.ZEN_TRACING === "0" ? false : true,
  autoUA: ENV.AUTO_UA !== "0",
  uaRefreshMs: envNum("UA_REFRESH_MS", 6 * 3600_000),
  injectSession: ENV.INJECT_SESSION !== "0",
  // Which credentials the auto-sync health probe uses:
  //   "auto"      — use defaultZenKey when set, otherwise anonymous `public`
  //   "key"       — always use defaultZenKey (probe fails if none is set)
  //   "anonymous" — always anonymous `public`, even when a key is configured
  probeAuth: ENV.PROBE_AUTH ?? "auto",
  // "" = auto: at request time the first *healthy* free model becomes the default
  // (see effectiveDefault), so a model that disappears upstream never bricks new
  // installs. Set an explicit model here to pin it.
  defaultModel: ENV.DEFAULT_MODEL ?? "",
  fallbackModels: envJson("FALLBACK_MODELS", loadShippedModels()),
  modelAliases: envJson("MODEL_ALIASES", {}),
  // Harness system text prepended ahead of the caller's instructions on every
  // route, because the gate refuses requests that do not carry opencode's own
  // preamble. Semantics mirror bridgePreamble(): "" / "auto" = the shipped
  // agent-preamble.txt, "off" / "none" = send nothing, anything else = verbatim.
  agentPreamble: ENV.AGENT_PREAMBLE ?? "",
  // Append opencode's own tools to Anthropic /v1/messages requests so the free
  // tier accepts them. Calls to them are renamed back to the caller's tools.
  agentTools: ENV.AGENT_TOOLS !== "0",
  // opencode Zen serves each model on a specific endpoint family
  // (chat/completions | responses | messages). Patterns may end in `*`.
  // Source of truth: https://opencode.ai/docs/zen
  responsesModels: envJson("RESPONSES_MODELS", ["gpt-5*", "gpt-6*", "grok-*", "muse-spark-*"]),
  maxBodyBytes: envNum("MAX_BODY_BYTES", MAX_BODY),
  // How many extra attempts a request gets against the *same* model when it
  // fails transiently (429/5xx/network) before the fallback chain moves on.
  retriesPerModel: envNum("RETRIES_PER_MODEL", 2),
  retryBackoffMs: envNum("RETRY_BACKOFF_MS", 500),
  rateLimitMax: envNum("RATE_LIMIT_MAX", 0),
  rateLimitWindowMs: envNum("RATE_LIMIT_WINDOW_MS", 60_000),
  // Dashboard login. NOT a client credential: `sk-…` keys in `apiKeys` are
  // for model calls only (see src/apikeys.mjs).
  //
  // Default is the same literal 9router ships (INITIAL_PASSWORD=123456), so a
  // first-time operator can log in without hunting the boot log. It is only
  // accepted on a loopback bind — a public one mints a random password instead
  // and flags this default as unset (see ensureDefaultKey), because a published
  // dashboard with a known password is not a login.
  adminPassword: ENV.ADMIN_PASSWORD ?? DEFAULT_ADMIN_PASSWORD,
  // Minted per-caller keys (see src/apikeys.mjs). Only the SHA-256 of each key
  // is stored, so a leaked config file carries no usable credential.
  apiKeys: [],
  defaultZenKey: ENV.ZEN_KEY ?? "",
  // One egress proxy. Empty = direct. Accepts http(s) and socks5:// (wreq
  // tunnels both).
  //
  // Returned UNMASKED by sanitize(): the dashboard is already behind
  // adminAuth, whoever can read this response already administers the box, and
  // a proxy URL is rotated by retyping it — hiding the host and port only made
  // it harder to tell which exit is configured. `proxyEnabled` is the switch
  // for turning the tunnel off without losing the URL.
  //
  // Deliberately not a list: a 429 can only escape its bucket on a DIFFERENT
  // exit IP, and a list was never the mechanism that delivered one — the
  // operator picks the exit they want and changes it by retyping the field.
  proxyUrl: ENV.PROXY_URL ?? "",
  // Whether traffic actually goes through proxyUrl. Separate from the URL so
  // "off for now" does not mean "erase what I typed". Defaults on when a proxy
  // is configured, so an install that only set PROXY_URL behaves as before.
  proxyEnabled: ENV.PROXY_ENABLED === "0" ? false : true,
  // IPv6 lane pool (see src/lanes.mjs). wreq-js can pick a proxy but never a
  // local address, so the pool is a local SOCKS5 listener that binds one /128
  // per connection; `lanesApiUrl` is the janitor on the tunnel box, which owns
  // creating and deleting the addresses themselves.
  //
  // Off by default, and deliberately independent of proxyUrl: the lane pool is
  // the egress when it is on, and a configured proxyUrl would otherwise tunnel
  // the lane's traffic a second time.
  lanesEnabled: ENV.LANES_ENABLED === "1",
  lanesApiUrl: ENV.LANES_API_URL ?? "",
  lanesPort: envNum("LANES_PORT", 9781),
  // Shared secret for the local listener's SOCKS auth. Empty mints one per boot.
  lanesToken: ENV.LANES_TOKEN ?? "",
  // The janitor's dashboard login, if it has one. Prefer putting it in
  // `lanesApiUrl` as `http://user:pass@host:8080` — one field, like proxyUrl;
  // these two remain for an env-only install.
  lanesApiUser: ENV.LANES_API_USER ?? "",
  lanesApiPass: ENV.LANES_API_PASS ?? "",
  // How often the address list is re-read, in ms.
  lanesPollMs: envNum("LANES_POLL_MS", 30_000),
  // Out-of-band rate-limit reporting (see src/relay.mjs). The relay is a raw
  // CONNECT pipe, so it can never read the 429 that happens inside the tunnel;
  // this report is the only way a real throttle reaches the pool. Empty = off.
  //
  // The client id is the username half of proxyUrl — any name, `runner`
  // included. That is how the relay maps this process to the lane it served.
  // There is no separate setting for it: effectiveClientId() reads it off
  // proxyUrl on every use.
  relaySignalToken: ENV.RELAY_SIGNAL_TOKEN ?? "",
  // With one proxy (or a pool that can go down) a failed tunnel would otherwise
  // silently replay the request over this machine's real IP — leaking the
  // address the proxy exists to hide, and burning its bucket. Strict means
  // refuse instead; it only bites when a proxy was actually configured.
  trustForwarded: ENV.TRUST_FORWARDED === "1",
  timeoutMs: envNum("TIMEOUT_MS", 120000),
  // The shipped values must match what the docs promise: a 30s model cache and
  // an hourly discovery pass. Both used to ship as 0, which meant /health (an
  // unauthenticated route) re-fetched the upstream catalog on every poll, and
  // auto-sync never actually re-ran after startup.
  cacheMs: envNum("CACHE_MS", 30000),
  autoSync: ENV.AUTO_SYNC !== "0",
  autoSyncIntervalMs: envNum("AUTO_SYNC_MS", 3600000),
}


// True when the user's own config carries an explicit model list. While it is
// false the list comes from models.json, so catalog refreshes reach installs that
// never touched the setting. It flips to true the moment someone edits the list
// in the dashboard (or sets FALLBACK_MODELS), and "Restore defaults" flips it
// back.
//
// Exposed as a setter because an ESM imported binding is read-only: the admin
// route used to assign this directly, which throws TypeError at runtime. In the
// monolith that was one module and it worked; across a module boundary it has
// to go through a function.
let fallbackModelsPinned = false

function setFallbackModelsPinned(value) {
  fallbackModelsPinned = !!value
  return fallbackModelsPinned
}


// Same test apikeys.mjs uses to decide whether the shipped password is safe to
// keep. Duplicated here rather than imported: apikeys already imports this
// module, so importing it back would close a cycle.
function loopbackHost(host) {
  const name = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "")
  return name === "127.0.0.1" || name === "localhost" || name === "::1"
}


// A corrupt config file must not look like a missing one. The old catch-all
// said nothing and silently ran on defaults, so a typo in zen-proxy.json
// (a trailing comma, a hand-edited key) looked exactly like "my settings are
// being ignored" with no clue why. Say what is wrong, loudly, and keep serving
// on defaults rather than exiting.
function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config file must hold a JSON object")
    // clientId was a stored setting that had to match proxyUrl's userinfo. It
    // is derived from that URL now, so a leftover key is dead weight — and a
    // value typed there would silently outrank the URL. Drop it here, before any
    // migration below copies the file back to disk.
    const hadClientId = Object.hasOwn(raw, "clientId")
    delete raw.clientId
    const merged = { ...DEFAULT_CONFIG, ...raw }
    if (hadClientId) {
      try {
        writeConfigFile(raw)
      } catch {}
    }
    // A config file that predates the models.json catalog still holds a list
    // written by an older build. Those are only ever subsets of what we shipped
    // (the runtime sync used to prune dead entries and save the result), so
    // treat them as "never edited" and go back to following models.json —
    // otherwise an existing install would be pinned to a frozen list forever and
    // never see a catalog refresh. Anyone who really wants their own list can
    // re-pin it from the dashboard, which re-adds the key.
    const pinnedList = Array.isArray(raw.fallbackModels) ? raw.fallbackModels.filter((m) => typeof m === "string") : null
    const looksShipped = pinnedList != null && pinnedList.length > 0 && pinnedList.every((m) => BAKED_MODELS.includes(m))
    if (looksShipped) {
      merged.fallbackModels = loadShippedModels()
      fallbackModelsPinned = false
      try {
        // Written straight to disk rather than through saveConfig: loadConfig
        // runs while `config` is still being initialised, so saveConfig cannot
        // read it yet.
        writeConfigFile({ ...raw, fallbackModels: undefined })
        log("model list now follows models.json (was a default list from an older build)")
      } catch {}
    } else {
      fallbackModelsPinned = pinnedList != null && pinnedList.length > 0
      if (!fallbackModelsPinned) merged.fallbackModels = loadShippedModels()
    }
    // Installs made before the shipped default existed wrote `adminPassword: ""`
    // — "no login" under the old rules, where the empty string was the normal
    // state. Under the current rules "" still means "no login", so those installs
    // would never pick up the `123456` default and would show "not set — the
    // dashboard is open" forever. Adopt the default on a loopback bind; leave a
    // deliberate "" on a public bind alone, because there it may be a decision
    // this cannot distinguish from the legacy state.
    if (raw.adminPassword === "" && loopbackHost(merged.host)) {
      merged.adminPassword = DEFAULT_ADMIN_PASSWORD
      try {
        writeConfigFile({ ...raw, adminPassword: DEFAULT_ADMIN_PASSWORD })
        log(`dashboard password set to the default (${DEFAULT_ADMIN_PASSWORD}) — it was empty from an older install`)
      } catch {}
    }
    // proxyUrls was an array with a round-robin cursor; it is one proxyUrl now.
    // Carry the first entry over (the one the operator was actually using) and
    // drop the dead key, so an upgrade does not silently stop using a proxy.
    if (raw.proxyUrls !== undefined) {
      const first = Array.isArray(raw.proxyUrls) ? raw.proxyUrls.find((u) => typeof u === "string" && u.trim()) : undefined
      merged.proxyUrl = merged.proxyUrl || first || ""
      const { proxyUrls, ...rest } = raw
      try {
        writeConfigFile({ ...rest, proxyUrl: merged.proxyUrl })
        if (first && !raw.proxyUrl) log(`egress proxy: kept ${maskProxyUrl(first)} from proxyUrls (the list is gone; there is one proxy now)`)
      } catch {}
    }
    // Older installs (and the shipped zen-proxy.json) still name the legacy
    // `/zen/v1` base, which upstream now gates. Upgrade it in place so an
    // existing config file keeps working after an update.
    const upstream = normalizeUpstream(merged.upstream)
    if (upstream !== merged.upstream) {
      merged.upstream = upstream
      try {
        writeConfigFile({ ...raw, upstream })
        log(`upstream migrated to ${upstream} (the legacy /zen/v1 base is no longer served)`)
      } catch {}
    }
    return merged
  } catch (err) {
    fallbackModelsPinned = false
    if (err?.code !== "ENOENT") {
      console.error(`zen-proxy: cannot read ${CONFIG_PATH}: ${err.message}`)
      console.error("zen-proxy: running on defaults; fix or delete the file to silence this")
    }
    return { ...DEFAULT_CONFIG, fallbackModels: loadShippedModels() }
  }
}


// The proxy username is this process's identity to the relay — any name works,
// `runner` included. Only what the relay itself refuses is excluded: `lane-N`
// (its probe pin, not an identity) and anything that would carry whitespace or
// a control character. Kept byte-identical to the relay's own check so a URL
// this accepts is never a report the relay silently drops.
const LANE_PIN_SHAPE = /^lane-\d+$/
const CLIENT_ID_SHAPE = /^[^\s:\u0000-\u001f\u007f]{1,64}$/

// The client id the relay knows this process by: the username half of proxyUrl.
// The password half is the relay's own credential, checked there. Read from the
// URL on every use rather than stored: a copy would go stale the moment the
// proxy URL is retyped in the dashboard, and a stale id means every 429 report
// is silently dropped.
function effectiveClientId(cfg = config) {
  try {
    // URL.username is percent-encoded; the relay sees the decoded userinfo.
    const user = decodeURIComponent(new URL(String(cfg.proxyUrl)).username)
    return CLIENT_ID_SHAPE.test(user) && !LANE_PIN_SHAPE.test(user) ? user : ""
  } catch {
    return ""
  }
}


let config = loadConfig()

let uiHtml = ""
try {
  uiHtml = fs.readFileSync(UI_PATH, "utf8")
} catch {}


function isFallbackModelsPinned() {
  return fallbackModelsPinned
}


function writeConfigFile(obj) {
  // The file holds the Zen key and the proxy key, so it must not inherit the
  // process umask (022 makes it world-readable). Written to a temp file already
  // at 0600 and renamed, so the secret is never readable at the final path.
  const body = JSON.stringify(obj, null, 2)
  const tmp = CONFIG_PATH + ".tmp"
  fs.writeFileSync(tmp, body, { mode: 0o600 })
  try {
    fs.chmodSync(tmp, 0o600)
  } catch {}
  fs.renameSync(tmp, CONFIG_PATH)
}


function saveConfig(next) {
  const merged = { ...config, ...next }
  // Passing `fallbackModels: undefined` means "drop the pinned list and follow
  // models.json again". JSON.stringify omits undefined values, so the key is
  // removed from the file while memory keeps the shipped list in use.
  const unpin = next && "fallbackModels" in next && next.fallbackModels === undefined
  if (unpin) {
    merged.fallbackModels = loadShippedModels()
    fallbackModelsPinned = false
  }
  // While the list is following models.json it must stay out of the config file:
  // any unrelated save (an auto-UA refresh, a key change) would otherwise merge
  // the in-memory list back to disk and silently pin this install to whatever
  // the catalog said today.
  const forDisk = unpin || !fallbackModelsPinned ? { ...merged, fallbackModels: undefined } : merged
  writeConfigFile(forDisk)
  config = merged
  return merged
}


function maskKey(k) {
  if (!k) return ""
  if (k.length <= 12) return "••••••••"
  return k.slice(0, 6) + "••••••" + k.slice(-4)
}


// `http://user:pass@host:8080` -> `http://****:****@host:8080`.
//
// No longer applied by sanitize(): the dashboard shows the proxy URL as typed,
// because it already sits behind adminAuth and the operator rotates an exit by
// retyping it. Kept for log lines, where a credential in a shared log is a
// different risk from one in an authenticated response.
function maskProxyUrl(u) {
  try {
    const p = new URL(String(u))
    if (!p.username && !p.password) return String(u)
    p.username = "****"
    p.password = "****"
    // The URL serialiser appends "/" to an origin; the stored value never had
    // one.
    return String(p).replace(/\/$/, "")
  } catch {
    return String(u)
  }
}


function sanitize(cfg) {
  const out = { ...cfg }
  // adminPassword is NOT masked. Masking it only hid the one copy the operator
  // needs — a boot-generated password was printed once and then unreadable
  // forever — and it protects nothing: /api/config already sits behind
  // adminAuth, so whoever can read this response already knows the password.
  // The Zen key stays masked: it is a THIRD-PARTY secret, not one of ours.
  if (out.defaultZenKey) out.defaultZenKey = maskKey(out.defaultZenKey)
  // The relay signal token is a bearer credential for the relay's control path.
  // Masked like the Zen key for the same reason: it is a third-party secret.
  if (out.relaySignalToken) out.relaySignalToken = maskKey(out.relaySignalToken)
  // proxyUrl is NOT masked either. It is shown as typed so the operator can see
  // which exit is configured and rotate it by retyping; hiding host and port
  // only made two proxies look identical. The dashboard is behind adminAuth.
  // The hashes are internal: returning them lets a leaked dashboard response be
  // attacked offline, and nothing in the UI needs them. Ids and names suffice.
  if (Array.isArray(out.apiKeys)) out.apiKeys = out.apiKeys.map(({ hash, ...rest }) => rest)
  return out
}

// Reload from disk. A function, not a reassignment at the call site: an ESM
// imported binding is read-only to importers, so the live binding only updates
// when this module reassigns its own variable.
function reloadConfig() {
  config = loadConfig()
  return config
}

export {
  CONFIG_PATH,
  UI_PATH,
  MAX_BODY,
  DEFAULT_ADMIN_PASSWORD,
  DEFAULT_CONFIG,
  fallbackModelsPinned,
  setFallbackModelsPinned,
  loadConfig,
  config,
  uiHtml,
  isFallbackModelsPinned,
  writeConfigFile,
  saveConfig,
  maskKey,
  maskProxyUrl,
  effectiveClientId,
  sanitize,
  reloadConfig,
}
