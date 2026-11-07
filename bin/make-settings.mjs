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
const firstModel = models[0] ?? "mimo-v2.6-flash-free"

// Claude Code offers four model TIERS by alias ("fable", "opus", "sonnet",
// "haiku"), and each env var below maps one onto a real id. A tier left unset
// falls back to an Anthropic model this proxy cannot serve, so all four are
// always set.
//
// They get four DIFFERENT models where the catalog allows, in catalog order:
// the point of a tier is that `/model haiku` is the cheap one and `/model opus`
// the strongest, so collapsing them onto a single id would make the aliases
// meaningless. Claude Code sends haiku for background work (titles, quotas,
// summaries), which is exactly the traffic that should not land on the biggest
// model. When the catalog is shorter than four, the last id is reused.
const TIERS = ["ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]
// Which served model each tier gets, strongest first. Order is a judgement call,
// not something the catalog states: models.json is alphabetical-ish and says
// nothing about capability, so "first four in catalog order" would make
// `/model haiku` land on whatever happens to sort first — usually the biggest
// model, which is the traffic (titles, quotas, summaries) that should cost the
// least. Edit this list to retune; any id the proxy no longer serves is skipped
// and the remaining tiers fall back to catalog order.
const TIER_MODELS = ["nemotron-3.5-super-vl-free", "glm-5.3-flash-free", "deepseek-v4.1-flash-free", "mimo-v2.6-flash-free"]
const used = new Set()
const tierEnv = Object.fromEntries(
  TIERS.map((envKey, i) => {
    const pick =
      TIER_MODELS.find((m) => models.includes(m) && !used.has(m)) ??
      models.find((m) => !used.has(m)) ??
      models[i % (models.length || 1)] ??
      firstModel
    used.add(pick)
    return [envKey, pick]
  }),
)

const settings = {
  // Without this Claude Code opens its first-run wizard and ignores the env
  // below until it is dismissed. 9router writes it for the same reason.
  hasCompletedOnboarding: true,
  env: {
    // No /v1 suffix. Claude Code appends the full path itself
    // (`/v1/messages`, `/v1/messages/count_tokens`), so a base URL ending in
    // /v1 would make this proxy see /v1/v1/messages and 404. The installer's
    // "baseURL = http://127.0.0.1:<port>/v1" line is for other, generic agents.
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_MODEL: firstModel,
    ...tierEnv,
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
  },
  modelPicker: {
    // false, not true: keep Claude Code's own lineup and APPEND the Zen models
    // under it. Setting true would delete the Default/Opus/Sonnet/Haiku/Fable
    // rows, which is the opposite of what this proxy wants — those aliases are
    // what ANTHROPIC_DEFAULT_*_MODEL points at a real Zen id, so a user picks
    // "Opus" in /model and reaches a served model. 9router has no modelPicker at
    // all and relies on exactly those aliases; this only adds the full list on
    // top. Honored from --settings, which is how this file is passed.
    replaceBuiltInOptions: false,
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