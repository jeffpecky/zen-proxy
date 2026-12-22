<p align="center">
  <img src="assets/logo.png" width="96" alt="zen-proxy" />
</p>

<p align="center"><b>zen-proxy</b></p>
<p align="center">Use OpenCode Zen's free models from any AI coding agent.</p>
<p align="center"><sub>No account. No API key. OpenAI&nbsp;and&nbsp;Anthropic&nbsp;compatible. Runs on your machine.</sub></p>

<p align="center">
  <a href="https://discord.gg/Dw5Ctrtuw">
    <img src="https://img.shields.io/badge/Discord-Join%20the%20server-5865F2?style=flat-square&labelColor=1a1612&logo=discord&logoColor=white" alt="Join the Discord server">
  </a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-ccf73a?style=flat-square&labelColor=1a1612" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/bun-1.2%2B%20(or%20node%2018%2B%20BYOK)-8b8b8b?style=flat-square&labelColor=1a1612" alt="Bun 1.2+">
  <img src="https://img.shields.io/badge/dependencies-0-8b8b8b?style=flat-square&labelColor=1a1612" alt="Zero dependencies">
  <a href="#any-openai-compatible-agent">
    <img src="https://img.shields.io/badge/OpenAI_compatible-8b8b8b?style=flat-square&labelColor=1a1612&logo=openai" alt="OpenAI compatible">
  </a>
  <a href="#claude-code">
    <img src="https://img.shields.io/badge/Claude_Code-compatible-8b8b8b?style=flat-square&labelColor=1a1612&logo=anthropic" alt="Claude Code compatible">
  </a>
</p>

<p align="center">
  <img src="assets/brag-demo.gif" alt="zen-proxy in 25 seconds: install → run the proxy → zen-claude → point any OpenAI-compatible agent at it" width="860" />
  <br />
  <sub>
    <a href="assets/brag-demo.mp4">▶ full video with sound</a>
  </sub>
</p>

---

## Start here

### Install

```bash
curl -fsSL https://raw.githubusercontent.com/jeffpecky/zen-proxy/main/install.sh | bash
```

```powershell
irm https://raw.githubusercontent.com/jeffpecky/zen-proxy/main/install.ps1 | iex
```

<sub>That is the entire installation — no account, no API key, no `npm install`. Now pick your agent below.</sub>

---

### Claude Code

```bash
zen-claude
```

<sub>Identical on Linux, macOS and Windows.</sub>

It starts the proxy if it is not already running, maps Claude Code's model tiers onto Zen models, runs Claude Code, and stops the proxy again when you exit. Your existing Claude Code config is never touched.

---

### Any OpenAI-compatible agent

<sub>Cline, Roo Code, Continue, Aider, mimo, opencode forks — anything with a `baseURL` setting.</sub>

| Setting | Value |
|---|---|
| Base URL | `http://127.0.0.1:8181/v1` |
| API key | the client key — printed at first boot, or Settings → **API key** (Copy key) |
| Model | anything from `GET /v1/models` |

Confirm the proxy is up:

```bash
curl -s http://127.0.0.1:8181/health
# {"ok":true,"upstream":"https://opencode.ai/inference/openai/v1"}
```

<details>
<summary>Run the proxy yourself</summary>

```bash
zen-proxy     # http://127.0.0.1:8181 — dashboard at /
```

It stays up until you stop it, so you point your agent at it once and keep using it. `zen-claude` does this for you and cleans up after.
</details>

---

## What you get

| | |
|---|---|
| `POST /v1/chat/completions` | OpenAI, streaming and not |
| `POST /v1/responses` | OpenAI Responses API, translated both ways — a body that speaks Responses gets Responses back, a chat body keeps its chat reply |
| `POST /v1/messages` | Anthropic Messages API — **this is the Claude Code one** |
| `POST /v1/messages/count_tokens` | Anthropic token estimate |
| `GET /v1/models` | What's live right now |
| Automatic fallback | Retries the next free model on `429` / `5xx` / unavailable |
| Model aliases | Call it `gpt-4o`, get a free model back |
| Auth | A minted `sk-…` client key on every model call (no anonymous path); the admin password for the dashboard |
| Dashboard | `http://127.0.0.1:8181/` |

The free-model catalog in [`models.json`](models.json) is refreshed from OpenCode's public catalog by a GitHub Action every 6 hours.

---

## Why a proxy is needed

OpenCode's free models are served only to the OpenCode CLI itself. Everyone else gets one of:

```
403 FreeTierError: OpenCode's free tier can only be used from within OpenCode
429 FreeUsageLimitError: Free usage limit reached …   ← what you get instead now
```

Since OpenCode 2, the second one is what a non-CLI client sees — with a `retry-after` window and zero personal usage. It is not your quota: it is the gate's verdict on the request.

zen-proxy sits in front of that gateway and makes your agent's traffic indistinguishable from the CLI's, on three layers — all measured from a byte-capture of a real OpenCode 2.6.6 request.

<details>
<summary>What it actually changes</summary>

| Gateway requirement | What zen-proxy does |
|---|---|
| **TLS/HTTP stack.** The gate fingerprints the ClientHello — the same bytes that stream `200` under Bun's fetch get `429 FreeUsageLimitError` from Node's (same second, same session) | Every upstream call goes through **wreq-js** (BoringSSL, in-process) pinned to Bun 1.3.14's captured profile: its cipher list in wire order, ALPN `http/1.1` only, groups X25519/P-256/P-384, OCSP + SCT extensions. Runtime-agnostic — node and bun both pass. It is the only transport: if wreq-js cannot load, requests fail rather than falling back to Node's TLS (which the gate 429s). There is no switch to disable it. |
| The v2 endpoint `https://opencode.ai/inference/openai/v1` | Uses it, and migrates old configs pointing at `/inference/v1` or `/zen/v1` |
| The v2 wire identity: `x-opencode-client`, `x-opencode-project` (sha1, one half of the caller's minted pair), `b3`/`traceparent`, affinity pair | Sends all of it, in the CLI's own formats |
| The **OpenCode harness system text** — requests whose system prompt is not the CLI's harness preamble are refused however agent-shaped the rest is (a generic prompt, the opening line, or a ~1.8 KB cut of it are all refused) | Prepends the captured harness preamble (`agent-preamble.txt`) ahead of your agent's own instructions, on every route, idempotently |
| OpenCode's own tool manifest (the gate refuses a bare `read` stub now) | Attaches the captured v2 manifest (`agent-tools.json`: read/edit/glob/grep/shell/write are the ones whose name your agent maps to) ahead of your tools, renames the mapped calls back to your agent's names, and drops the rest |
| Streams with `stream_options` and a real `max_completion_tokens` | Mirrors the CLI's shape on health probes, and forwards yours untouched |

**On a `429`, the egress flow rotates — not just the model.** The gate buckets usage by TLS connection × exit IP, so minting a new session id inside the same pooled connection answers `429` forever. zen-proxy drops both halves on the first 429 that arrives: it forgets the minted identity pair and closes the wreq session (`resetTlsSession()`), so the retry dials a fresh connection with a fresh ClientHello. This is the "restarting fixes it" effect, done per request. What it does not change is the exit IP — that belongs to the configured proxy, so with the same proxy configured the retry still leaves from the same address.

**Run it with bun if you have it** (`bun zen-proxy.mjs`, or through `zen-proxy`/`zen-claude`, which pick bun when present). It is no longer required — wreq-js supplies the ClientHello under node too — but bun keeps the proxy's own HTTP server on the same BoringSSL stack as the outbound leg.

For replies, one rule: a reply may only carry calls your agent can actually run. An agent turn with its own tools keeps its calls (mapped manifest calls come back renamed) and loses everything else — manifest names it has no counterpart for, and tool names the provider invents; a `tool_choice`-pinned turn keeps only the pinned call; a reply with no tools attached at all (title generators, plain pings) is stripped of every `tool_call`. Health probes send the same harness preamble + manifest + a real ask (serially, spaced out — the gate blanket-403s a rapid model-hop burst from one identity), so a model in the dashboard's `ok` row genuinely answered; the old `rate-limited` parking behaviour is gone (a `FreeUsageLimitError` bucket no longer removes or dead-labels a model).
</details>

<details>
<summary>Gotchas worth knowing before you file a bug</summary>

- **This rides an anonymous free tier.** Per-IP quotas, shared pool, sometimes saturated. Bring a key if you need reliability.
- **A bare `curl` gets 429/403.** The gateway only answers genuine *agent* traffic (harness preamble, manifest, plausible wire) — every agent above does this; a hand-rolled chat client won't.
- **Health probes are agent-shaped.** Sync sends each model the same thing a real v2 client sends — harness preamble, OpenCode's manifest, `stream_options`, a real token budget — serially, with a beat between hops (a rapid burst from one identity is blanket-refused), so `ok` means the model actually streamed. A `FreeUsageLimitError` probe never marks a model dead or drops it from your list.
- **The model you select is the model served.** A failure is returned as that model's own error — the proxy never substitutes another model, same as 9Router.
- **`agent-tools.json` and `agent-preamble.txt` are captures of OpenCode v2.6.6's request.** If OpenCode changes its harness text or tool schemas, re-capture both from any real request (the gate fingerprints the preamble; the first 139 characters are not enough). The preamble file is plain text; the tools file accepts a bare array or `{"tools":[...]}`.
</details>

---

## Configuration

`zen-proxy.json`, created on first run, hot-reloaded, and editable from the dashboard. Environment variables override at startup.

<details>
<summary>Keys</summary>

| Key | Default | Description |
|---|---|---|
| `host` / `port` | `127.0.0.1` / `8181` | Bind address (restart required) |
| `upstream` | `https://opencode.ai/inference/openai/v1` | Zen gateway base (v2; discovery stays on `/inference/v1`) |
| `ua` / `autoUA` | `opencode/latest/2.6.6/cli` / `true` | The v2 CLI's UA format; auto-tracking follows `@opencode/cli` for v2 UAs and `opencode-ai` for 1.x |
| `clientName` / `projectHash` / `tracing` | `cli` / auto / `true` | The v2 identity headers: `x-opencode-client`, `x-opencode-project` (sha1 hex — the install directory's, or the minted pair's project for anonymous callers), `b3`/`traceparent` |
| `injectSession` | `true` | Mint the session + project pair per caller and rotate both halves together every 30 minutes; a caller's own session/project is forwarded untouched |
| `agentPreamble` | `""` (= auto) | `""`/`auto` → shipped harness preamble; `off`/`none` → none; other text → used verbatim |
| `agentTools` | `true` | Attach OpenCode's v2 manifest to every request, ahead of your agent's tools; replies keep only the calls your agent can run — mapped ones renamed back, the rest dropped |
| `defaultModel` | `""` | Empty = auto-pick the first working free model |
| `fallbackModels` | *(from [`models.json`](models.json))* | Tried in order on failure. Omit to follow the catalog; save once to pin your own list |
| `modelAliases` | `{}` | e.g. `{"gpt-4o": "space-bunny-free"}` |
| `responsesModels` | `["gpt-5*","gpt-6*","grok-*","muse-spark-*"]` | Models served on `/v1/responses`; patterns may end in `*` |
| `defaultZenKey` | `""` | Your own Zen key instead of anonymous `public`; a 429 that says the *identity's* free allowance is spent ("Free usage limit reached") retries that same attempt once under this key before walking the chain — the shared-bucket cooldown never escalates |
| `adminPassword` | `"123456"` | Dashboard login only (`ADMIN_PASSWORD`). Opens `/` and `/api/*`; **does not** authenticate model calls. Same default as 9router's `INITIAL_PASSWORD`. On a non-loopback bind it is replaced at boot with a random password and printed once — a published dashboard must not be openable with a value this file prints. Clear it in Settings to turn the login off (loopback only) |
| `apiKeys` | *(minted at first boot)* | Client keys (`sk-…`) that authenticate **model calls**. Shown in Settings under the User-agent as a masked field with Show / Copy. Exactly one key exists at a time — `POST /api/keys` regenerates it and invalidates the previous one immediately. **Required**: there is no anonymous path. **Not** a dashboard login |
| `rateLimitMax` / `rateLimitWindowMs` | `0` (off) / `60000` | Per-client rate limiting; local callers are split by user-agent family so several agents behind the same address do not share one budget |
| `timeoutMs` / `cacheMs` | `120000` / `30000` | Upstream *silence* timeout (re-armed on every chunk, so long replies are not cut), `/v1/models` cache TTL |
| `autoSync` / `autoSyncIntervalMs` | `true` / `3600000` | Runtime discovery of newly-offered free models |
| `trustForwarded` | `false` | Honour `x-forwarded-for` behind a reverse proxy |

**Caller identity.** Upstream ties free usage to a session+project pair, not to a key: one pair reads as one CLI conversation in one project. The proxy keeps that story coherent instead of stretching a single anonymous session for everyone — each caller bucket (source IP + user-agent family, versions normalized away) gets its own pair, minted together and rotated together on a 30-minute schedule, so two agents on one machine read as two CLI conversations rather than one marathon session. A client that sends its own `x-opencode-session` / `x-opencode-project` keeps them untouched, and `projectHash` pins the project half for anonymous callers. Every forwarded request leaves one `/api/logs` line carrying the session id's head and tail and its injected/client origin, so rotation is observable. On a `429` the pair is re-minted and the pooled TLS connection closed together (see above), so a drained bucket is not inherited by the retry. This redistributes identical total usage across more honest identities — and it deliberately stops there: caller IPs are never rotated (the free tier is per-IP; `trustForwarded` alone governs how real IPs travel), so per-IP usage accounting is left exactly as opencode counts it.

`HOST` `PORT` `ADMIN_PASSWORD` `ZEN_URL` `ZEN_UA` `ZEN_CLIENT` `ZEN_PROJECT_HASH` `ZEN_TRACING=0` `INJECT_SESSION=0` `AUTO_UA=0` `UA_REFRESH_MS` `AGENT_TOOLS=0` `AGENT_PREAMBLE=off` `ZEN_PROXY_AGENT_TOOLS` `ZEN_PROXY_AGENT_PREAMBLE` `ZEN_PROXY_WREQ` `PROBE_AUTH` `DEFAULT_MODEL` `FALLBACK_MODELS` `MODEL_ALIASES` `RESPONSES_MODELS` `ZEN_KEY` `TRUST_FORWARDED=1` `TIMEOUT_MS` `CACHE_MS` `RATE_LIMIT_MAX` `RATE_LIMIT_WINDOW_MS` `AUTO_SYNC=0` `AUTO_SYNC_MS` `ZEN_PROXY_CONFIG`

**Two credentials, two jobs — as in 9router, OpenRouter and Zen itself.**

| | What it does | Where it lives |
|---|---|---|
| **Admin password** (`adminPassword`) | Logs into the dashboard and `/api/*`. Nothing else | `zen-proxy.json`, masked in the UI. Env: `ADMIN_PASSWORD` |
| **Client key** (`sk-…` in `apiKeys`) | Authenticates model calls on `/v1/*`. Nothing else — it does **not** log into the dashboard | Config (so Settings can show and copy it); auth compares the SHA-256 in constant time |

A client key starts with `sk-` + 43 base64url chars (256 bits from the CSPRNG) and is minted at first boot (any bind), or via `POST /api/keys`. Modelled on 9router's lifecycle — its "Default Key" — with two deliberate differences: 9router mints lazily when the dashboard first loads, and this mints at boot so `zen-claude` can authenticate immediately; and 9router stores the key in plaintext, while this authenticates against the SHA-256 in constant time, keeping a plaintext copy only so the dashboard can show and copy it. Revoke with `DELETE /api/keys?id=…` (holders get `401` immediately). 

On first boot a client key is **always** generated and printed once (the dashboard shows it under User-agent). The dashboard password starts at `123456` (as 9router ships it) — fine on loopback, and replaced with a random one at boot on any other bind, printed once. Use the key in `ANTHROPIC_AUTH_TOKEN` / `OPENAI_API_KEY`; use the password to log in.



Upstream still calls the anonymous `public` tier by default, which shares a per-IP quota that is sometimes saturated. Set `defaultZenKey`, or send `x-zen-key` per request, for steadier service.
</details>

<details>
<summary>Egress proxy</summary>

Set one proxy in Settings → *Egress proxy* (or `PROXY_URL` / `proxyUrl`) and every upstream call tunnels through it instead of going out of this machine. `Test proxy` dials `opencode.ai` through it with the same wreq-js session real traffic uses, and reports the status and round-trip time — a proxy that answers a plain `fetch` is not necessarily one the free-tier gate accepts, because the verdict depends on the TLS stack.

```
http://user:pass@host:8080
socks5://host:1080
```

The saved value is shown masked (`http://****:****@host:8080`); press the eye to reveal it, or clear the field and type a new one. A masked value saved back unchanged keeps the stored credential rather than writing literal asterisks. Clearing the field goes direct again.

One proxy, not a pool. A proxy is one exit IP, so a 429 retry through it lands in the same bucket however many sockets are opened — the way out of a drained bucket is a different exit, which means changing the field.

Unless that proxy is a relay pool that rotates on report. Set `RELAY_SIGNAL_TOKEN` and give the proxy URL a username (`PROXY_URL=http://<any-user>:<pass>@<relay-host>:<port>`) and every 429 is POSTed to the relay's `/__signal` control path. Any username works, `runner` and the wizard default included — it is only how the relay names this client, and there is no separate setting for it, so nothing on this side can disagree with the URL. The relay owns the lanes, maps this client to the one it served, cools it, and its next tunnel rotates; the report also reaches the relay's rotation controller, which restarts that egress container onto a fresh IP. Nothing about the pool is configured on this side. The token and URL must agree — the boot banner prints one line when they do not, because a mismatch means 429s silently never reach the pool.

**IPv6 lane pool.** Set `LANES_ENABLED=1` and `LANES_API_URL=http://<tunnel-box>:8080` and the egress becomes a pool of IPv6 source addresses instead: one `/128` per request, chosen here, bound as the local address of a loopback SOCKS5 listener this process runs (`LANES_PORT`, default 9781). The addresses are created and deleted by the tunnel box, which is the only part that needs `CAP_NET_ADMIN`; this process binds them unprivileged. A 429 retires just the lane that produced it (`POST /api/retire`), the pool refills, and the retry leaves from a different address — so a long agent run does not surface the throttle to the agent.

Sticky per caller: one conversation keeps one address until that address is refused, and the whole pool is never churned for one bad exit. The lane wins over `proxyUrl` while it is on, and relay reporting is disabled in that mode — there is nothing for a relay to rotate. A pool that cannot produce an address fails the request rather than quietly going direct, because going direct would leak this machine's own address. `LANES_TOKEN` is the listener's own secret (a per-boot one is minted when empty).
</details>

<details>
<summary>Dashboard</summary>

`http://127.0.0.1:8181/` — upstream health and uptime, a live request feed, one-click model testing, instant config editing, and a log tail.

![zen-proxy dashboard](assets/dashboard.png)
</details>

<details>
<summary>HTTP API</summary>

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions |
| `POST` | `/v1/responses` | OpenAI Responses API |
| `POST` | `/v1/messages` | Anthropic Messages API |
| `POST` | `/v1/messages/count_tokens` | Anthropic token estimate (needs a client key when auth is on) |
| `GET` | `/v1/models` | Available models (client key only — the admin password is refused) |
| `GET` | `/health` | Health check (never calls upstream; reports the last known catalog state) |
| `GET` | `/` | Dashboard |
| `GET`/`PUT` | `/api/config` | Read / update configuration |
| `GET`/`POST`/`DELETE` | `/api/keys` | List / mint / revoke client keys for model calls (`DELETE /api/keys?id=…`) |
| `GET` | `/api/status` | Stats and upstream health |
| `POST` | `/api/test` | Test one model — `{"model":"..."}` |
| `POST` | `/api/proxy-test` | Dial a candidate egress proxy — `{"proxyUrl":"http://user:pass@host:8080"}` |
| `GET` | `/api/logs` | Log tail |
| `POST` | `/api/sync` | Re-run model discovery |
| `POST` | `/api/reset` | Reset request statistics |

Mutating `/api/*` routes must be same-origin (loopback `Host`, matching `Origin`)
and send `content-type: application/json`, so a web page you happen to visit cannot
rewrite the config and redirect every forwarded key to its own server.
</details>

<details>
<summary>Running as a service (Linux)</summary>

`install.sh` offers to install a systemd unit, or:

```bash
sudo systemctl enable --now zen-proxy
```
</details>

<details>
<summary>Doing it by hand instead of using <code>zen-claude</code></summary>

Both launchers pass `--settings` rather than exported env vars — **Claude Code reads env from `~/.claude/settings.json`, and that wins over your shell**, so an `export` is silently ignored if that file already sets `ANTHROPIC_BASE_URL`. Your existing config is left alone; a plain `claude` still uses it.

```bash
claude --settings ./claude/zen-proxy.settings.json
```

`bin/make-settings.mjs` generates the settings: it reads the live model list from the proxy (falling back to `models.json`) only to pick which models the four tier aliases (`ANTHROPIC_DEFAULT_FABLE_MODEL`, `…_OPUS_…`, `…_SONNET_…`, `…_HAIKU_…`) point at. No `/model` rows are added — Claude Code's own lineup stays, and picking "Opus" sends the mapped Zen id. That is the same shape 9router uses.

If `zen-claude` says `command not found`, check `ls -l ~/.local/bin/zen-claude` first — if the symlink is missing, re-run the installer. Only if it exists is it a stale `PATH`:

```bash
export PATH="$HOME/.local/bin:$PATH"                          # this terminal
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc      # permanent
```
</details>

---

<p align="center">
  <sub>💬 <a href="https://discord.gg/Dw5Ctrtuw">Join the Discord</a> — install help, troubleshooting, and which free model is fast right now.</sub>
  <br />
  <sub>The demo video up top was built using the brag skill.</sub>
</p>

<p align="center">
  <sub>Machine-readable: <a href="llms.txt">llms.txt</a> &nbsp;·&nbsp; <a href="llms-full.txt">llms-full.txt</a></sub>
</p>

<p align="center">
  <a href="https://github.com/jeffpecky/zen-proxy/issues">
    <img src="https://img.shields.io/github/issues/jeffpecky/zen-proxy?style=flat-square&labelColor=1a1612&color=8b8b8b" alt="Open issues">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-8b8b8b?style=flat-square&labelColor=1a1612" alt="MIT License">
  </a>
</p>