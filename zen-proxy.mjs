#!/usr/bin/env node
// zen-proxy — entry point.
//
// Everything of substance lives in src/. This file only wires the process up:
// the boot log, the config/UA/sync timers, the listener, and the two paths that
// exist for `zen-proxy --help` and `--version`.
//
//   src/util.mjs       helpers shared by everything
//   src/config.mjs     defaults, the config file, the live `config` binding
//   src/log.mjs        the log buffer the dashboard tails
//   src/catalogs.mjs   models.json, agent-tools.json, agent-preamble.txt
//   src/preamble.mjs   harness preamble assembly
//   src/tls.mjs        wreq-js transport + egress pool
//   src/net.mjs        body reader, JSON replies, credentials
//   src/session.mjs    session minting / translation / identity pool
//   src/headers.mjs    the v2 wire headers
//   src/bridge.mjs     opencode tool manifest <-> caller tools
//   src/model.mjs      model resolution + endpoint family
//   src/retry.mjs      upstream error classification
//   src/stats.mjs      counters and per-request logging
//   src/wire/          Anthropic and Responses translation
//   src/stream.mjs     the streaming relays
//   src/sync.mjs       catalog sync, probes, auto-UA
//   src/routes/        request handlers
//   src/router.mjs     URL -> handler
//   src/server.mjs     the HTTP server and shutdown
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureDefaultKey } from "./src/apikeys.mjs"
import { CONFIG_PATH, config, writeConfigFile } from "./src/config.mjs"
import { lanesEnabled, laneStatus, startLanes, stopLanes } from "./src/lanes.mjs"
import { log } from "./src/log.mjs"
import { relayWiringIssue } from "./src/relay.mjs"
import { server, startConfigWatch } from "./src/server.mjs"
import { scheduleSync, scheduleUA, syncModels, refreshUA } from "./src/sync.mjs"
import { loadWreq, maskProxyUrl } from "./src/tls.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

let VERSION = "unknown"
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version
} catch {}

// `--version` / `-v` and `--help` / `-h`. A daemon that has to be asked for its
// version by grepping package.json is annoying in bug reports; this is two
// lines and it lets the installers and issue template both name a build.
const arg = process.argv[2]
if (arg === "--version" || arg === "-v") {
  console.log(VERSION)
  process.exit(0)
}
if (arg === "--help" || arg === "-h") {
  console.log(`zen-proxy — use OpenCode Zen's free models from any coding agent

Usage:
  zen-proxy                 start the proxy (dashboard at http://<host>:<port>/)
  zen-proxy --version       print the version
  zen-proxy --help          this text

Configuration comes from the environment and zen-proxy.json; a full list is in
README.md. The dashboard at / edits it live.`)
  process.exit(0)
}

server.listen(config.port, config.host, async () => {
  const base = `http://${config.host}:${config.port}`

  // One banner, printed as a block in the order a caller reads it: identity,
  // transport, then the credentials, then how to point an agent at it. The
  // installer prints the same instructions once and they scroll away, so the
  // boot banner has to stand on its own — and it has to be in one piece. That
  // means buffering it and writing it once: the TLS line is async, and anything
  // logged while it is in flight would otherwise splice into the middle.
  const lines = []
  const say = (line) => lines.push(line)

  // Created before the banner so the config line can say so on a first boot.
  let created = false
  if (!fs.existsSync(CONFIG_PATH)) {
    try {
      // fallbackModels is deliberately left out: it comes from models.json, so
      // writing it here would pin this install to today's catalog and it would
      // never see a refresh.
      const { fallbackModels, ...seed } = config
      // Through writeConfigFile, not a bare write: the seed carries the same
      // secrets (ADMIN_PASSWORD / ZEN_KEY from the environment), and a plain
      // writeFileSync here created it world-readable with umask 022.
      writeConfigFile(seed)
      created = true
    } catch {}
  }

  say("")
  say(`zen-proxy ${VERSION} listening on ${base}`)
  say(`   dashboard    ${base}/`)
  say(`   config       ${CONFIG_PATH}${created ? " (created)" : ""}`)
  say(`   upstream     ${config.upstream}`)
  say(`   UA           ${config.ua}`)
  say(`   default      ${config.defaultModel || "(auto)"}`)

  // The gate fingerprints the TLS stack, and the proxy no longer depends on
  // the runtime for it: wreq-js dials with Bun's ClientHello either way. Say
  // which transport this process actually got, once, at boot. There is no
  // second transport to fall back to, so a load failure is fatal to every
  // upstream call and must read that way rather than as a warning.
  try {
    await loadWreq()
    say("   TLS          wreq-js (Bun ClientHello profile)")
  } catch (err) {
    say(`   ✗  ${err.message}`)
    say("      no fallback transport: every upstream call fails until it loads")
  }
  if (config.proxyUrl) {
    say(`   egress       ${maskProxyUrl(config.proxyUrl)}`)
    // A relay pool rotates the egress on a reported 429; a plain proxy does
    // not, and saying nothing would let "a proxy is configured" imply a
    // rotation it cannot perform.
    say(
      lanesEnabled()
        ? "                ignored — the IPv6 lane pool is the egress (see below)"
        : config.relaySignalToken
          ? "                429s are reported to the relay, which rotates the egress"
          : "                429 retries leave from the same exit IP; change the proxy to escape a drained bucket",
    )
  }
  if (lanesEnabled()) {
    // The pool is its own egress, so it is said as such rather than as a
    // modifier on proxyUrl — and since a lane wins over proxyUrl, an install
    // with both would otherwise look like the proxy is in use.
    say(`   lanes        ${String(config.lanesApiUrl || "(no API URL)")}`)
    const lanes = laneStatus()
    say(lanes.lanes ? `                ${lanes.lanes} source addresses on 127.0.0.1:${lanes.port}` : "                no addresses yet — check the lane API")
    say("                a 429 retires that lane; the next attempt binds another address")
  } else if (config.proxyUrl) {
    say("                (IPv6 lanes are off — see Settings → IPv6 lanes)")
  }
  // Part of the same buffered block: a wiring mismatch means 429s silently
  // never reach the pool, which is exactly the failure this feature exists to
  // prevent, so it belongs in the banner rather than in a line that scrolls by.
  const relayIssue = relayWiringIssue()
  if (relayIssue) say(`   ✗  relay signal: ${relayIssue}`)

  // Every install gets a client key at boot: it is what the dashboard shows and
  // copies, and a loopback box that minted none would render an empty field.
  // The dashboard password stays at the shipped default (`123456`) on loopback;
  // a bind reachable off this machine replaces it with a random one, so a
  // published dashboard is never openable with the README's value.
  const minted = ensureDefaultKey()
  if (minted?.key) say(`   client key   ${minted.key}`)
  if (minted?.adminPassword) {
    say(`   dashboard pw ${minted.adminPassword}`)
    if (minted.replacedDefault) say("                (was the shipped default on a non-loopback bind — replaced)")
    say("                Settings → change it; this is the login only")
  }
  if (minted?.key && minted?.adminPassword) {
    say("                separate: the password never calls models, the key never logs in")
  }

  // The same instructions the installer prints: they scroll out of reach, and
  // the key above is the one an agent has to be given. Printed every boot
  // because the key and the port both live in config, which the dashboard edits.
  say("")
  say("point your agent at")
  say(`   baseURL      ${base}/v1`)
  say("   apiKey       the client key above (or Settings → API key)")
  say("   model        any model listed in the dashboard")
  say(`   Claude Code  run zen-claude (it sets ANTHROPIC_BASE_URL to ${base}, no /v1)`)
  say("")

  // One write, so the block cannot be split by anything else logging meanwhile.
  log(lines.join("\n"))

  startConfigWatch()
  await startLanes()

  if (config.autoUA) {
    log("auto-UA enabled — checking for new opencode releases…")
    refreshUA()
  }
  if (config.autoSync) {
    log(`auto-sync enabled (every ${Math.round(config.autoSyncIntervalMs / 60000)} min) — probing free models…`)
    syncModels()
  }
  scheduleSync()
  scheduleUA()
})
