# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims
for [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Multi-turn reasoning history no longer 400s** (`missing_required_parameter`).
  The gate's reasoning models require `reasoning_content` on every assistant
  turn in the history, and the reply pipeline strips it before the client sees
  it — so the echo can never come from the caller. The chat lane now injects a
  one-character placeholder on assistant turns that carry none, on the way out.
- **GLM effort is clamped to the three values z.ai serves.** `glm-5.3-flash-free`
  takes `low|high|max` only, and thinking cannot be disabled at all; forwarding
  `medium`/`minimal`/`xhigh` got `400 Invalid option`. The bucket table is
  z.ai's own (`medium`→`high`, not the generic nearest-lower clamp that would
  silently weaken the answer), and `none` maps to the cheapest level rather than
  the most expensive one.
- **Vendor reasoning aliases are read.** MiMo streams thinking as `reasoning` +
  `reasoning_details[]` rather than `reasoning_content`; reading only the
  canonical field dropped its thinking with no error. The Anthropic and
  Responses relays now use one reader that covers all three shapes.
- **`muse-spark-1.3-contributor-free` gets `tool_choice:"auto"`.** That id
  accepts nothing else, so a caller's named or `required` pin was a hard error.
- **`stream:true` is now enforced inside the body builder** rather than only at
  the two call sites that remembered to override it. The free tier answers
  `stream:false` with `429 FreeUsageLimitError` even on a healthy bucket
  (measured: 200/429/200 on identical bodies one second apart), and
  `anthropicToChatBody()` still echoed the caller's value. Its only consumer
  overrode it, so nothing was broken — this closes the trap before the next
  caller falls in.
- **The Windows launcher starts on Windows PowerShell 5.1 again.** `Start-ThreadJob`
  ships with PowerShell 7 only, and `powershell` still resolves to 5.1 on a stock
  box; with `$ErrorActionPreference = "Stop"` the call threw and killed the
  launcher before Claude Code started, leaving the proxy it had spawned running.
  It is `Start-Job` now. Separately, the script declared `param(...)` under
  `[CmdletBinding()]`, which under PowerShell 7 makes `-p` (Claude Code's print
  flag) ambiguous against the new `-ProgressAction`; arguments are read from
  `$args` instead, so every flag reaches `claude` untouched. `claude-zen.cmd`
  prefers `pwsh` when it is installed.

### Changed

- **Egress proxy is a real field in Settings, with a Test button.** It used to
  be a JSON textarea. Now it is one masked input plus `Test proxy`, which dials
  `opencode.ai` through the same wreq-js session real traffic uses and reports
  status and latency — the gate's verdict is TLS-stack shaped, so a plain fetch
  is not the answer to "does this proxy work".
- **The saved proxy comes back masked** (`http://****:****@host:8080`), the way
  the Zen key already did: a proxy URL carries a bought credential. Press the
  eye to reveal it. Saving the mask unchanged keeps the stored credential rather
  than writing literal asterisks over it — that round-trip is covered by a test.
- **`zen-claude` adds no `/model` picker rows.** It now only sets
  `ANTHROPIC_MODEL` and the four `ANTHROPIC_DEFAULT_*_MODEL` tier mappings, so
  `/model` shows Claude Code's own list with each alias resolving to a Zen id
  the proxy serves. That is 9router's shape; the ten-row `modelPicker` block is
  gone from both the generated settings and `claude/zen-proxy.settings.json`.
- **wreq-js is the only upstream transport.** The native-fetch fallback is gone:
  if the addon cannot load, upstream calls fail with its error instead of
  silently dropping to Node's TLS — which the free-tier gate answers with
  `429 FreeUsageLimitError`. Previously *any* error (a timeout included)
  triggered that downgrade and logged it as "TLS transport unavailable", so one
  slow request could leave the whole proxy on the wrong TLS stack with the real
  error hidden.
- **`proxyStrict` / `PROXY_STRICT` removed** — it only ever governed that
  fallback, so it has nothing left to control.
- **The dashboard ships the password `123456`**, matching 9router's
  `INITIAL_PASSWORD`. On any non-loopback bind it is replaced at boot with a
  random one and the log says so, because a published dashboard must not be
  openable with the value printed in the README. `ADMIN_PASSWORD` still wins.
- **A client API key is now always required on model calls.** Every install
  mints an `sk-…` key at first boot (loopback included) and prints it once;
  Settings shows it masked under User-agent with an eye toggle and **Copy key**.
  Without the key every `/v1/*` call is `401`. There is no anonymous path.
- **`REQUIRE_API_KEY` / `requireApiKey` removed** — the key is unconditional, so
  the switch had nothing left to control.
- **The dashboard password (when set) and the Zen key are masked** behind an eye
  toggle too; the key used to be plain text on screen.
- `zen-claude` now puts the minted client key in `ANTHROPIC_AUTH_TOKEN` (read
  from the config file) instead of the literal `public`.
- The caller's own bearer token is never forwarded upstream any more; it only
  ever carries the proxy's credential, so the 401-placeholder retry path is
  gone.
- **The source is split into modules.** `zen-proxy.mjs` was ~5,000 lines; it is
  now a 114-line entry point plus focused modules under `src/`. No behaviour
  change — the public surface the tests drive is re-exported from
  `src/index.mjs`. If you scripted against the old single file's internals, that
  was never a supported interface; the HTTP API is unchanged.
- Node 18 is no longer supported. The minimum is **Node 20** (18 reached
  end-of-life in April 2025, and the code uses `closeAllConnections`,
  `AbortSignal.timeout`, and `structuredClone`).
- `package-lock.json` is now committed, and the installers use `npm ci`, so
  every install resolves the same `wreq-js` native build. Previously
  `^3.2.0` floated.

### Added

- **Graceful shutdown.** `SIGTERM`/`SIGINT` now drain in-flight streams inside a
  deadline (`SHUTDOWN_GRACE_MS`, default 10s) before closing connections and the
  outbound TLS pools. Previously Node's default handler killed the process
  immediately, truncating streamed replies and leaving pooled connections open —
  which looks like a crash to the client and to a supervisor.
- `--version` and `--help`.
- `SECURITY.md`, this changelog, and a `files` allowlist so `npm pack` ships the
  proxy (~200 KB) instead of the demo video.
- `npm run check` for a fast syntax + import check without running the suite.

### Fixed

- **`install.sh` installed the TLS transport before creating the install
  directory.** `cd` into a nonexistent path failed, so `npm install` never ran
  and fresh installs started with no `wreq-js` — the exact component the
  anonymous free tier depends on. The install step now runs after the copy.
- Node version checks in both installers accepted 18; they now require 20.

## [1.0.0] — previous

The initial public shape: a single-file proxy with OpenAI and Anthropic
compatible routes, the OpenCode harness preamble and tool manifest, session
identity minting, and the Responses API translation.
