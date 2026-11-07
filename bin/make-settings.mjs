#!/usr/bin/env node
// Generate a Claude Code settings file that points at a local zen-proxy and
// fills the /model picker with every free Zen model the proxy currently serves.
//
//   node make-settings.mjs <port> <outPath> [configPath]
//
// Claude Code keeps its own model catalog, so `zen-claude` would otherwise start
// with a model the proxy cannot serve and no way to see the ones it can. Each
// free model becomes a picker row; `behavesAs` names a model this Claude Code
// version already knows, so it treats the row with sensible defaults. The model
// id actually sent is still ours — the row never lies about it.
import fs from "node:fs"

const port = Number(process.argv[2] || 8181)
const outPath = process.argv[3]
let configPath = process.argv[4] || process.env.ZEN_PROXY_CONFIG || ""
if (!outPath) {
  console.error("usage: make-settings.mjs <port> <outPath> [configPath]")
  process.exit(2)
}
// The launcher may not have found a config; the proxy creates one beside
// itself, so look there before giving up on the client key.
if (!configPath) {
  const guess = new URL("../zen-proxy.json", import.meta.url)
  if (fs.existsSync(guess)) configPath = guess.pathname.replace(/^\/([A-Za-z]:)/, "$1")
}

// The caller's credential. A client key is required on every call, so `public`
// would be a 401. Read it from the config file the launcher already resolved —
// the plaintext is there so the dashboard can show and copy it.
function loadToken() {
  if (!configPath) {
    console.error("make-settings: no config path — the proxy mints its key at boot; pass its zen-proxy.json")
    return "public"
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
    const key = cfg.apiKeys?.[0]?.key
    if (typeof key === "string" && key.startsWith("sk-")) return key
    console.error(`make-settings: no client key in ${configPath} — start zen-proxy once so it mints one`)
    return "public"
  } catch (err) {
    console.error(`make-settings: cannot read ${configPath}: ${err.message}`)
    return "public"
  }
}
const token = loadToken()

const BEHAVES_AS = "claude-sonnet-4-5"

// Prefer what the proxy is actually serving right now; fall back to the shipped
// catalog so a slow or unreachable /models does not leave the picker empty.
async function loadModels() {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    })
    if (res.ok) {
      const ids = (await res.json()).data?.map((m) => m?.id).filter(Boolean)
      if (ids?.length) return ids
    }
  } catch {}
  try {
    const here = new URL("../models.json", import.meta.url)
    const models = JSON.parse(fs.readFileSync(here, "utf8"))?.models
    if (Array.isArray(models) && models.length) return models
  } catch {}
  return []
}

const models = await loadModels()
const firstModel = models[0] ?? "space-bunny-free"

// Claude Code picks a model per TIER, not per id: "opus", "sonnet", "haiku" and
// "fable" are aliases its own UI offers (see its cliTools constants), and a
// tier left unset falls back to an Anthropic model id this proxy cannot serve.
// Map every tier onto a real Zen model so `/model opus` asks for something that
// exists here. One free model does every tier; picking four different ones would
// imply quality tiers this endpoint does not have.
const TIERS = ["ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]

const settings = {
  env: {
    // No /v1 suffix. Claude Code appends the full path itself
    // (`/v1/messages`, `/v1/messages/count_tokens`), so 9router strips a user
    // typed /v1 at write time instead of adding one — see
    // claude-settings/route.js. A base URL ending in /v1 makes this proxy see
    // /v1/v1/messages and 404.
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_MODEL: firstModel,
    // Haiku does the background work (titles, quotas, summaries). Left unset,
    // those requests name a model this proxy cannot serve and it has to answer
    // with its default silently — pinning keeps every request naming a real one.
    ...Object.fromEntries(TIERS.map((k) => [k, firstModel])),
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
  },
  modelPicker: {
    // Only the Default row and the free Zen models — the built-in lineup would
    // all fail against this proxy. Honored from --settings, which is how this
    // file is passed.
    replaceBuiltInOptions: true,
    options: models.map((id) => ({
      model: id,
      label: id,
      description: "free Zen model via zen-proxy",
      behavesAs: BEHAVES_AS,
    })),
  },
}

fs.writeFileSync(outPath, JSON.stringify(settings, null, 2))
console.log(models.length)