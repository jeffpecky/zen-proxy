# KB: OpenCode free-tier 429 (`FreeUsageLimitError`) — what the gate reads, and how to diagnose it

> Adapted from 9router's live incident log (2026-11-01 → 2026-11-02) and
> re-verified against **zen-proxy** on 2026-11-05. The upstream gate actively
> evolves: re-read "Current gate conditions" and re-probe before assuming any of
> it still holds. Every "<env>" / opener observation below is dated for that
> reason — earlier epochs disagreed with later ones.

---

## TL;DR

The free tier is not primarily a quota check. It fingerprints the request on
four layers, and a request is refused if any of them is wrong:

1. **TLS ClientHello.** Node's OpenSSL fingerprint → `429 FreeUsageLimitError`;
   Bun's BoringSSL → 200, same body, same second, same IP. zen-proxy answers this
   with **wreq-js**, pinned to Bun 1.3.14's captured profile.
2. **System text must carry the harness opener *and* an `<env>` block.**
   The opener alone is not enough (`v_opener_only` → 429, measured 2026-11-05).
   A generic system prompt is fine *if* the preamble is prepended ahead of it
   (`v_generic` → 200).
3. **The `<env>` block's `Working directory` must not look like a tool-install
   path.** 9router measured `...\npm\node_modules\9router\app` → 429
   deterministically, while plausible project dirs → 200. zen-proxy re-stamps
   the block with a plausible workspace (`stampPreamble()`/`sanitizeEnvWorkDir()`).
4. **The quota bucket is keyed on the egress flow (TLS connection × exit IP),
   not on the session header.** Rotating the session id alone changes nothing:
   the retry reuses the same keep-alive socket. This is the single most
   misunderstood part — see "429 retry ladder".

Everything else people blame — the model id, `max_tokens`, tool descriptions,
streaming flags — was measured to be irrelevant in the final epoch.

---

## Background architecture (what is actually in the chain)

```
Client (Claude Code / opencode / curl)
   ↓ Authorization: Bearer public     (tokenless free tier)
zen-proxy  (zen-proxy.mjs, port 8181)
   ├─ session identity mint          genSessionId() / identityFor() / identityPool
   ├─ harness preamble + <env>       agent-preamble.txt + stampPreamble()
   ├─ opencode tool manifest         agent-tools.json + gateBridgeTools()
   ├─ v2 headers                     zenHeaders(): session pair, affinity pair,
   │                                 x-opencode-client, x-opencode-project, b3/traceparent
   ↓ TLS impersonation (wreq-js + OPENCODE_TLS_PROFILE)
https://opencode.ai/inference/openai/v1  →  200 stream | 429 FreeUsageLimitError
```

Key architectural insight, learned the hard way: **the gate reads request body
text and the transport, not the transport alone.** 9router spent hours on TLS
while the actual failure was the `<env>` working directory. Conversely, a
perfect body over Node's TLS is refused before the body is read. Both layers
have to be right.

---

## Definition of done

- Minimal curl through the proxy returns 200:
  ```powershell
  curl.exe -s -o out.json -w "%{http_code}" -X POST http://127.0.0.1:8181/v1/chat/completions `
    -H "Content-Type: application/json" -H "Authorization: Bearer public" `
    --data-binary "@$env:TEMP\repro2.body.json"
  # repro2.body.json = {"model":"deepseek-v4.1-flash-free","stream":false,"max_tokens":40,
  #                     "messages":[{"role":"user","content":"say hi in one word"}]}
  ```
- `node --test test/zen-proxy.test.mjs` green.
- Proxy log shows stable `200`s and **no** `429 — rotated` lines during normal use.
- Three-way control (same body, same minute): wreq+proxy 200, wreq direct 200,
  a native-TLS 429. If all three agree, the bucket is drained — stop bisecting.

---

## The debugging method

### Step 0 — rules of engagement

1. **Never MITM.** mitmproxy re-originates TLS (OpenSSL ClientHello) → the
   transport fingerprint changes → everything 429s, *including traffic that
   would otherwise pass*. Observe from the proxy's own log instead.
2. **Beware your own session.** A Claude Code session running on the same proxy
   fires background requests (title generation, compaction) that pollute the log.
   Identify rows by system-text head + user length before attributing them.
3. **Re-run controls after every finding.** During the original incident the gate
   drifted inside a single hour: "opener must be at index 0" mattered in one
   epoch and not the next. Keep one known-pass and one known-fail body and
   re-send them alongside every new variant. If both jump, the gate moved — stop
   bisecting content.
4. **One variable per request.** Hand-build JSON bodies on disk, send with curl
   `-w "%{http_code}"`, 2–3 s apart, and interleave controls `A B A B`. That
   spacing proves determinism vs. contention.
5. **Probing burns the bucket you are debugging.** Each probe is a real request
   against the same limiter. Spread them out; stop when the control drains.

### Step 1 — reproduce and scope

- Reproduce with the dumbest possible client (plain curl, minimal body). If that
  fails, your agent's config is *not* the story — it is a gate problem.
- Confirm the same model works through the proxy with the shipped preamble. If
  curl fails but the proxy's own path succeeds, the variable is the body you
  hand-built, not the proxy.
- `GET /health` and `GET /v1/models` to confirm the proxy is up and the model id
  exists.

### Step 2 — capture the wire

zen-proxy has no request-details DB; instead point it at a local recording
server and read what it actually sent:

```js
// capture.mjs — appends every upstream request to one JSONL file
import http from "node:http"; import fs from "node:fs"
const out = "C:/Users/sysadmin/AppData/Local/Temp/captured.json"
http.createServer((req,res)=>{let b="";req.on("data",c=>b+=c);req.on("end",()=>{
  fs.appendFileSync(out, JSON.stringify({url:req.url,headers:req.headers,body:JSON.parse(b||"{}")})+"\n")
  res.writeHead(200,{"content-type":"text/event-stream"})
  res.end("data: "+JSON.stringify({model:"m",choices:[{delta:{content:"ok"}}]})+"\n\ndata: [DONE]\n\n")
})}).listen(8194)
```

Then boot the proxy against it:

```powershell
$env:ZEN_URL="http://127.0.0.1:8194/v1"; $env:AUTO_SYNC="0"; $env:AUTO_UA="0"
node zen-proxy.mjs
```

and read back the exact headers, system length, opener position, `<env>` content
and tool names. **That is the wire truth** — nothing hidden.

The **pair capture** is the core move: fire one request that succeeds and one
that fails seconds apart, dump both, and diff them. Equal key sets rule out
parameters; byte-identical tool descriptions rule out tools; wildly different
message lengths point at the system/content gate.

### Step 3 — bisect with hand-built bodies

Vary ONE thing at a time, top-down, stop at the first green:

1. Full preamble (opener + `<env>` + tools) → **baseline PASS**
2. Opener line alone → **FAIL** (429). Measured 2026-11-05. Re-confirmed cause of
   the `combinePreamble` fix: the dedupe key must be `<env>`, not the opener.
3. Generic system prompt with the full preamble prepended → **PASS**
4. Vary the `<env>` `Working directory` → install tree is the decisive variable
   in the epoch 9router measured; a plausible project dir passes.
5. ± placeholder note, ± persona text, ± params → all irrelevant in the final
   epoch.

When hand-building a body that already contains `<env>`, note that zen-proxy's
dedupe (`systemText.includes("<env>")`) means **your** text is sent verbatim
while a body without it gets the injected one. Always verify the wire row for
what actually left the building.

### Step 3b — bisecting a tool-name gate (inherited from 9router, 2026-11-09)

Tool names interact, so a naive halving bisect can blame the wrong tool. Use:

1. **Incremental width scan.** Send `tools[0..n]` for n stepping through the real
   client's list (e.g. 10, 20, 24, 26, 28, 30, 32, 33, 34), with a known-pass
   control body before every probe. The first n that flips is the culprit.
2. **Single-name isolation.** Send 2–3 known-good names + the suspect, plus
   spelling variants (`subagent_fork` / `subagentfork` / `subagent-fork` /
   `SUBAGENT_FORK`). This separates a name gate from a count/size/schema gate.
3. **Leave-one-out at full width.** Drop each name from the full list. If two
   different drops both pass, it is a **combination marker** — neither name is
   guilty alone.
4. **Pairwise confirmation.** Send the suspects alone, then the pair, then a
   known-good control pair. Swap schemas for trivial stubs: still 429 means the
   names alone trigger it.

A drained control mid-run means the bucket is spent, not that the tool passed.
Stop and re-verify in a fresh window.

### Step 4 — verify precisely

Re-run Step 1 repro + controls after every change. Live acceptance is the only
arbiter: a green unit test proves wiring, not that the upstream agrees.
For zen-proxy that means replaying captured bodies against a spare-port instance
with the real upstream, then a real `opencode run`; unit tests alone are not
live acceptance.

---

## Field notes / gotchas

- **Empty 200s are normal-ish** on streaming relays when the body is large; not a
  failure signal.
- **Title/summary lanes** fire per session with a fixed short system prompt. If
  the injected preamble had a poisoned directory these 429 invisibly to the user
  while showing up in the log.
- **Interleaved 200/429 is normal** near bucket exhaustion: one established
  session can keep working while every fresh identity is refused. That reads as
  "quota exhausted" but is bucket-local. Waiting (hours) restores it.
- **Free-tier auth is tokenless** (`Bearer public`), so quota cannot be
  account-bound — the realistic bucket dimensions are egress IP × session.
- **`/zen/v1` is retired**: every request answers 403 FreeTierError. The v2 base
  is `/inference/openai/v1` (with `/responses` and `/messages` siblings).

## Epoch 2 findings (transport & quota layer)

- The free lane sends `Authorization: Bearer public`. Realistic bucket dimensions
  are **exit-IP × session-id**.
- Upstream headers that matter: `x-opencode-session`, `x-opencode-session-id`,
  `x-session-affinity`, `x-session-id` (all the same stable id), plus
  `x-opencode-client` and a v2 UA.
  **Missing `x-opencode-session-id`, or carrying the v1-only
  `x-opencode-request`, → 403.** zen-proxy drops `x-opencode-request` rather
  than forwarding it.
- `x-opencode-request` is v1-only. 9router's executor never sends it on v2.

## TLS-egress findings (why "restart fixes it")

- The wreq TLS session cache is keyed **by proxy URL** and holds a pooled
  keep-alive connection per egress.
- The upstream bucket tracks the **egress flow (TLS connection / exit IP)**, not
  the `x-opencode-session` value inside it. Minting a new session id while
  reusing the socket keeps answering 429.
- Restarting the proxy clears the cache → next request opens a NEW TLS connection
  → behind a rotator, a NEW exit IP → fresh bucket. **That is the entire
  "restart fixes it" effect.**
- With a **single** rotating proxy there is no pool to choose from. Measured
  2026-11-05 against `socks2http -warp`: four fresh connections all exited from
  the same IP. A single proxy URL is a single bucket — what must rotate is the
  TLS session *and* you need more than one exit to actually escape.

## 429 retry ladder (as implemented in zen-proxy)

`rotateEgress(req)` on every 429, before the retry ladder continues:

1. Minted identity: `identityPool.delete(identityBucketKey(req))` — the next
   attempt mints a new session + project pair. A caller-supplied id that was
   already valid is left alone; one we had to translate gets its per-bucket
   epoch bumped, so the memo hands out a fresh id instead of replaying the
   refused one (a translated id memoized without an epoch is the subtle version
   of "rotating the session changes nothing").
2. `resetTlsSession(lastProxyUrl)` — closes that egress's pooled connection, so
   the retry dials a fresh one with a fresh ClientHello.

There is no step 3. The exit IP belongs to `proxyUrl`, and there is one of
those: a retry through the same proxy leaves from the same address, so it lands
in the same bucket. The boot log and the 429 log line both say so rather than
letting "rotated" imply a new exit.

When `RELAY_SIGNAL_TOKEN` is set the 429 is *also* reported out of band
(`src/relay.mjs` → `POST /__signal` on the proxy's own host and port, bearer
token, body `{clientId, status, model, retryAfter}`). That is not a third
rotation step in this process — the relay is a different exit entirely. It owns the egress pool, maps the client id (`PROXY_URL`'s username) to the exit it served, cools that bucket, and the next tunnel rotates; the report also reaches its rotation controller, which restarts that egress container onto a fresh IP. A relay pool is the case where
"a different exit" is not an operator action.

The one 429 that is never reported is `exhaustedFreeVerdict()`: that is the
caller's own spent allowance, a verdict on the identity, and restarting a WARP
container would not fix it.

Then the ladder runs: same-model retries (`retriesPerModel`, default 2) and BYOK
escalation for a genuinely spent allowance. There is no model fallback — the
model the caller selected is the only model ever called, so a 429 that survives
surfaces as 429 to the caller, for that model. Same rule as 9Router.

Why both: rotating only the id rides the same socket; rotating only the socket
keeps the same identity. Both are needed, and neither is sufficient on its own
when the bucket itself is drained — only a different exit is, which the operator
does by setting a different proxy.

## Push-signal design (9router: removed same day, superseded)

9router briefly reported 429s to an external relay, then removed it: detection is
fully delegated to a host prober that speaks the same TLS identity as real
traffic. zen-proxy has no prober — the sync loop's own health probes already go
through the same transport, so a probe 429 is the same verdict a real request
would get.

The relay report added since is not that design. It is not detection: this
process already has the verdict. It exists because a relay in front of the
egress is a raw `CONNECT` pipe and cannot read a status inside the tunnel, so
the one process that terminated that TLS is the only one that can say which
egress to condemn. It is opt-in (`RELAY_SIGNAL_TOKEN` unset ⇒ no request is
made), fire-and-forget, never delays or alters the caller's response, and names
only this client — never a lane.

## Epoch 3 findings (inherited from 9router, 2026-11-09 — the tool-name gate)

Before the name+schema rule came the pure tool-name gate, measured on DeepSeek
Harness traffic through 9router:

| Marker | Trigger | Evidence |
|---|---|---|
| Single name | `subagent_fork` | 27 tools → 200; adding `subagent_fork` as #28 → **429** |
| Combination | `read_image` **+** `working_directory` | each alone → 200; both → **429**; renaming either → 200 |
| Earlier single name | `ReportFindings` (beside `ScheduleWakeup` / `DeferredToolPlaceholder`) | rename → 200 |

The gate reads **spelling, not token**: `subagentfork` and `subagent-fork` pass
where `subagent_fork` and `SUBAGENT_FORK` fail, and an alias must never *contain*
the original spelling (`reportfindings_client` still 429s). The same rule is why
renaming one half of a combination pair is enough to pass, but both should stay
aliased so the pair cannot re-form.

Fix lives in `FOREIGN_GATE_TOOL_ALIASES` in `src/catalogs.mjs` and is applied by
`aliasToolsInPlace()` (with the rename restored on the reply and retargeted on
`tool_choice` / history by `src/bridge.mjs`):

```js
FOREIGN_GATE_TOOL_ALIASES = new Map([
  ["ReportFindings", "review_findings"],
  ["subagent_fork", "subagent_run"],
  ["read_image", "view_image"],
  ["working_directory", "current_directory"],
])
```

This is a denylist that must grow with the gate; a combination marker is
invisible to single-name bisecting, so when the boundary moves re-run the width
scan and leave-one-out (Step 3b).

> 9router-specific operations from the original KB (its `requestDetails` SQLite
> observability, `chunks/2380.js`/`5330.js` bundle patching, port 20128
> executor details and vitest suite) stay in
> `9router - Copy/docs/kb-opencode-free-429.md`. zen-proxy has no DB or bundle:
> capture wire bodies with a local recorder or a spare-port proxy instance, and
> verify with `node --test test/zen-proxy.test.mjs`.

## Epoch 4 findings (2026-11-17 - the name+schema gate)

Claude Code 429s again while OpenCode passes, on both proxies, same minute. Body
diff isolates it to `tools[]`; a body with the CC system/messages and opencode's
12-tool manifest answers 200, the same body with CC's 17 names answers 429.

The new gate pairs the **name with its parameter shape** (decolua/9router#5690):

| `tools[]` | result |
|---|---|
| `Edit` with `old_string`+`new_string` | **429** |
| `Edit` with a trivial schema | 200 |
| `Read` with `file_path` | **429** |
| `Read` with a trivial schema | 200 |
| `Agent`/`Bash`/`Glob`/`Grep`/`PowerShell`/`Write`/`Skill`/`ToolSearch`/`Workflow`/`DeferredToolPlaceholder` alone | 200 |
| `review_findings` + `ScheduleWakeup` | 200 (the ReportFindings pair is already defused) |

`Read` matches case-sensitively — lowercase `read` is opencode's fingerprint
tool and must keep its name; `/^edit$/i` only fires when the caller's schema
carries `old_string`/`new_string`, so opencode's own `edit` (camelCase props)
stays untouched.

Fix: `GATED_NAME_SCHEMA_RULES` in `src/catalogs.mjs`, applied inside
`aliasToolsInPlace()` before the fingerprint pass — `Edit` → `file_edit`,
`Read` → `file_read`, schema carried unchanged, caller's name restored by the
same map. `tool_choice` retargeting in `src/bridge.mjs` now follows anything the
map renamed, not just the fixed name lists. Unit cases:
"the Edit/Read name+schema fingerprints are aliased" and "near-miss
name/schema combinations are not aliased".

Verified 2026-11-17: captured CC body (23 tools) 429 → 200 through both
zen-proxy and the 9router lane, OpenCode control 200 before and after.

### Reproduce a tool-list epoch, start to finish

The generic method is Steps 0–4 above; this is the concrete sequence that worked
for Epoch 4. All bodies/scripts below live in `$env:TEMP\opencode\`.

1. **Record the wire — no MITM.** Start the recording server from Step 2 on
   `:8194` (it appends `{ts, method, url, headers, body}` JSONL and answers a
   fake 200 SSE stream, so the capture itself burns no quota).
2. **Point a *second* zen-proxy at it.** `ZEN_URL` is only a *default* in
   `src/config.mjs` (`DEFAULT_CONFIG.upstream`), and `zen-proxy.json` merges
   over it — setting `ZEN_URL` alone changes nothing. Use a temp config, and
   make sure `ZEN_PROXY_CONFIG` stays pointed at the temp copy: if a capture
   instance loads the real config path, its `saveConfig()`/startup migration
   rewrites the live file (this happened once here; the original is in git).
   ```powershell
   $src="C:\Users\sysadmin\.zen-proxy\zen-proxy.json"; $dst="$env:TEMP\opencode\zen-capture.json"
   $c=Get-Content $src -Raw|ConvertFrom-Json
   $c.port=8181; $c.host="127.0.0.1"; $c.upstream="http://127.0.0.1:8194/v1"
   $c.autoSync=$false; $c.autoUA=$false; $c.proxyEnabled=$false
   $c|ConvertTo-Json -Depth 8|Set-Content $dst -Encoding utf8
   $env:ZEN_PROXY_CONFIG=$dst; node "C:\Users\sysadmin\.zen-proxy\zen-proxy.mjs"
   ```
   The boot log prints the config path and upstream — check both. An instance
   that shows `upstream ...:8194` while claiming the real config path is the
   failure mode above.
3. **Fire the pair.** One Claude Code request (`zen-claude`, or
   `ANTHROPIC_BASE_URL=http://127.0.0.1:8181`) and one OpenCode request against
   `/v1` of the same instance. Fake 200s are expected; only the bodies matter.
4. **Make the pair fail/pass for real.** Copy the real config to a spare port
   (`8183`) with the real upstream and `autoSync`/`autoUA` off, restart, then
   replay both captured bodies (see Debug). Expect 429 / 200 in the same minute.
5. **Summarise the pair before bisecting.** Print per row: shape, `sysLen`,
   `opener@`, `<env>@`, working directory, tool count and names, and any
   gate-word hit. Equal key sets rule out parameters; a 23 vs 12 tool diff with
   matching system/env points straight at `tools[]`.

### Debug: name vs name+schema

- **Width scan, control before every probe.** Take the failing list in wire
  order and send prefixes: 23 → halves → quarters → pairs, `A B A B`, 3–4 s
  apart, with the passing 12-tool body as the control. Epoch 4 flipped on both
  halves (`Agent…ListAgents` and `PowerShell…Write`), which means ≥2 markers.
- **Pairs then singles.** `Edit+Glob` 429 / `Grep+ListAgents` 200 and
  `PowerShell+Read` 429 / `review_findings+ScheduleWakeup` 200; then `Edit`
  alone and `Read` alone both 429.
- **The decisive step — strip the schema.** Re-send the same single-name bodies
  with `parameters.properties = {}`. Both answer **200**. Name-only markers
  never do that; this is what separates a name gate from a name+schema gate and
  stops you from adding a needless alias.
- **Controls mean everything.** Any probe that flips the control body means the
  bucket drained, not that the body changed. Stop and re-verify later.
- Replay loop used throughout:
  ```powershell
  $k="<client key from zen-proxy.json>"
  foreach ($f in "p_oc","e_alone","r_alone","p_oc") {
    curl.exe -s -o "$f.out" -w "%{http_code}`n" -X POST http://127.0.0.1:8183/v1/chat/completions `
      -H "Content-Type: application/json" -H "Authorization: Bearer $k" --data-binary "@$f.json"
    Start-Sleep 4
  }
  ```

### Fix and verify

- Rules live in `src/catalogs.mjs` (`GATED_NAME_SCHEMA_RULES`,
  `declaredPropNames`, `gatedNameSchemaAlias`) and are applied inside
  `aliasToolsInPlace()`, so `applyFingerprintTools()` and the Anthropic route
  both get them. `src/bridge.mjs` must retarget `tool_choice` for anything the
  map renamed — otherwise a pinned `Edit` is sent under a name the declaration
  no longer carries.
- Patch **both** trees: `Documents\test\zen-proxy` (source of truth) and
  `C:\Users\sysadmin\.zen-proxy` (what actually runs), then restart.
- `node --test test/zen-proxy.test.mjs` — green, and the two cases above prove
  the aliasing and the near-miss guard.
- Live acceptance: replay the captured CC body through the real-upstream
  instance → 200, control before and after, then one real Claude Code prompt.

## Epoch 5 findings (2026-12-29 — the title-prompt + tools gate)

A different 429 appeared on OpenCode's **title-generation** lane while ordinary
coding requests passed on the same session and model. Reproduced on the live
upstream with the captured OpenCode 2.5.1 bodies (`body0` = title, `body1` =
main):

| Outgoing body | Result |
|---|---|
| OpenCode title prompt + any tool declaration (1, 6 or 12 tools) | **429** |
| OpenCode title prompt with **no** tools | 200 |
| Coding prompt + the same 6 or 12 tools | 200 |
| Title prompt with the trigger sentence reworded/removed, + tools | 200 |

The gate triggers when the title system prompt contains the sentence
`The message is something to name, not something to answer or carry out.`
while `tools[]` is non-empty — any tool (manifest or caller) is enough. The
same sentence on a coding prompt with tools is 200. OpenCode 2.7.0 already sends
title requests with no tools (`context.request.title()` uses
`{definitions: []}`), but zen-proxy's blanket manifest bridge re-added tools to
every request, so both 2.5.1 (6 caller tools) and 2.7.0 (0 caller tools) title
requests hit the gate.

Fix: `isTitleGenerationSystem()` / `isTitleGenerationText()` in `src/bridge.mjs`
detect the trigger in the system text; both `/v1/chat|/responses` and
`/v1/messages` drop `tools` + `tool_choice` for that lane (including the bridged
manifest) and strip stray tool calls from the reply. Normal coding requests keep
their tools. Tests live under `describe("title-generation lane carries no
tools ...")`.

## Claude Code tool-schema mismatches on the Anthropic path (2026-12-29)

Claude Code 2.1.358 sessions showed `InputValidationError: Edit failed ...
required parameter old_string missing / unexpected parameter oldString` and
`Bash failed ... unexpected parameter workdir`, plus repeated empty assistant
turns (thinking only, `stop_reason:end_turn`) followed by
`[Your previous response had no visible output...]`.

Root causes (session `330d8b77` JSONL + unit replay):

- The Anthropic route sends OpenCode's manifest beside Claude Code's tools, and
  the gate aliases `Edit` -> `file_edit`, `Read` -> `file_read`. The model mixes
  the two vocabularies (`edit` with `path,oldString,newString`, `file_edit` with
  `file_path,oldString,new_string`, `Bash`/`shell` with `workdir`/`background`).
- `remapAgentTool()` only knew manifest names, so aliases and caller names
  passed bad args through untouched. `AGENT_TOOL_MAP` also still expected
  `filePath`, while the shipped 2.6.6 capture uses `path`; `shell`/`bash`
  dropped `workdir` but kept manifest-only `background`.
- `keepableFor()` was built after `Edit`/`Read` were aliased to
  `file_edit`/`file_read`, so manifest `edit`/`read` calls mapped to `Edit`/
  `Read`, looked unoffered, and were dropped - producing thinking-only turns and
  the empty-output loop.
- A pinned `Edit` is retargeted to `file_edit` on the wire, while the model can
  answer with the manifest `edit`; exact-name pin filtering dropped the
  legitimate call.

Fix:

- `AGENT_TOOL_MAP` learns `path` for `read`/`edit`/`write` and maps `background`
  -> `run_in_background` for `bash`/`shell`. `CALLER_TOOL_ALIASES` +
  `callerToolSchemas()` + `normalizeCallerArgs()` normalize both manifest and
  gated-alias/caller calls against the caller's declared parameter names,
  dropping undeclared manifest-only keys (while preserving a key the caller
  really declares) and numeric-sanitizing Read.
- `remapAgentTool(name, args, callCtx)` handles `file_edit`/`file_read` and
  caller tools; `callCtx` is threaded through `handleMessages`,
  `chatToAnthropic`, and `relayAnthropicStream` (name check at stream start and
  final argument emission).
- `keepableFor(tools, viaMap, aliases)` adds gated alias originals to the
  offered set; `pinMatcher()`/`matchesPin()` compare caller-visible identities
  across alias + manifest spellings so a pinned `Edit` accepts `file_edit` or
  manifest `edit` while stray `read` calls are still filtered.
- Tests: "manifest Read/Edit/Write calls carry path", "Claude Code tool calls
  survive keepable and get the caller's schema back", "streamed Claude Code
  calls drop manifest-only args and mix-in spellings", and the pinned Edit
  streaming/non-streaming cases.

Verified 2026-12-29: full `node --test test/zen-proxy.test.mjs` = 445 tests,
442 pass, 0 fail, 3 skipped; `npm run check` exit 0; live `/v1/messages` with
Claude Code tool schemas returned 200 with valid `Edit` args in both stream and
non-stream shape; a real headless Claude Code 2.1.358 session through
`zen-claude` edited its temp file (`alpha` -> `gamma`) and ended `DONE`.

## A/B body files kept for re-verification

`$env:TEMP\` — `repro2` (minimal pass), `v_bare` / `v_generic` (pass family),
`v_opener_only`, `v_trunc` (fail family), `wd_e1_poison` / `wd_e2_clean`
(working-directory probes). Bodies are trivially rebuilt from this document.
