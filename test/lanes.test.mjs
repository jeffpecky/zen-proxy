// The IPv6 lane pool: address handling, the sticky pick, retire, and the local
// SOCKS5 listener that turns a lane id into a bound source address.
//
// The janitor is stubbed at `fetch`, the same seam the rest of the suite uses,
// so these tests exercise the real pool code — sync, adopt, pick, retire — and
// the real SOCKS handshake over a loopback listener bound to ::1.
import { test, describe, after, before, beforeEach } from "node:test"
import assert from "node:assert/strict"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"

// Config is computed at import, so the file has to exist first.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zen-proxy-lanes-"))
process.env.ZEN_PROXY_CONFIG = path.join(tmpDir, "zen-proxy.json")
process.env.LANES_ENABLED = "1"
process.env.LANES_TOKEN = "test-token"
process.env.LANES_API_URL = "http://janitor.test:8080"
const LANE_PORT = 19700 + Math.floor(Math.random() * 500)
process.env.LANES_PORT = String(LANE_PORT)

const lanes = await import("../src/lanes.mjs")
const { saveConfig } = await import("../src/config.mjs")

const originalFetch = globalThis.fetch

after(() => {
  globalThis.fetch = originalFetch
  lanes.stopLanes()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})


// A janitor that answers with the addresses it is told to, and records what was
// retired. `fail` makes every call reject, the way an unreachable tunnel box
// would.
let janitorState = { addresses: [], retired: [], calls: 0 }

function janitor(addresses, { fail = false } = {}) {
  janitorState = { addresses: [...addresses], retired: [], calls: 0, fail }
  const state = janitorState
  globalThis.fetch = async (url, init = {}) => {
    state.calls++
    if (state.fail) throw new Error("connect ECONNREFUSED 10.0.0.1:8080")
    const u = new URL(String(url))
    if (u.pathname === "/api/lanes") {
      return new Response(JSON.stringify({ lanes: state.addresses.map((address) => ({ address })) }), { status: 200 })
    }
    if (u.pathname === "/api/retire") {
      const body = JSON.parse(init.body ?? "{}")
      state.retired.push(body.address)
      state.addresses = state.addresses.filter((a) => a !== body.address)
      return new Response(JSON.stringify({ retired: true }), { status: 200 })
    }
    return new Response("not found", { status: 404 })
  }
  // A fresh pool view for the new janitor; the server stays up.
  lanes.lanes.clear()
  lanes.byAddress.clear()
  lanes.sticky.clear()
  return state
}


before(async () => {
  await saveConfig({ lanesEnabled: true, lanesToken: "test-token", lanesPort: LANE_PORT, lanesApiUrl: "http://janitor.test:8080" })
  janitor(["2001:db8::1"])
  await lanes.startLanes()
})


describe("address bytes", () => {
  test("a /128 round-trips through the SOCKS wire form", () => {
    const address = "2001:470:5:559:74ee:5eb5:9ba8:a877"
    assert.equal(lanes.bytesToAddress(lanes.addressToBytes(address)), address)
  })

  test("zero groups are compressed, and only the longest run", () => {
    assert.equal(lanes.bytesToAddress(lanes.addressToBytes("2001:470:5:559::1")), "2001:470:5:559::1")
    assert.equal(lanes.bytesToAddress(lanes.addressToBytes("2001:470:5:0:0:0:5:1")), "2001:470:5::5:1")
    // A single zero group stays written out: "::" for one group is longer.
    assert.equal(lanes.bytesToAddress(lanes.addressToBytes("2001:470:5:0:559:1:2:3")), "2001:470:5:0:559:1:2:3")
  })

  test("the encoded buffer is exactly 16 bytes", () => {
    assert.equal(lanes.addressToBytes("2001:db8::1").length, 16)
  })
})


describe("pool state", () => {
  test("laneFor returns a proxy URL a wreq session can key on", async () => {
    janitor(["2001:db8::1", "2001:db8::2"])
    const lane = await lanes.laneFor("bucket-a")
    assert.match(lane.proxyUrl, new RegExp(`^socks5h://l\\d+:test-token@127\\.0\\.0\\.1:${LANE_PORT}$`))
    assert.match(lane.address, /^2001:db8::[12]$/)
  })

  test("one bucket keeps one lane until that lane is retired", async () => {
    janitor(["2001:db8::1", "2001:db8::2", "2001:db8::3"])
    const first = await lanes.laneFor("bucket-a")
    const again = await lanes.laneFor("bucket-a")
    assert.equal(again.id, first.id, "the same conversation must keep its exit")
    const other = await lanes.laneFor("bucket-b")
    assert.notEqual(other.id, first.id, "a second client must not be parked on the first's lane")
  })

  test("a retired lane is not handed out again, and the janitor is told", async () => {
    const state = janitor(["2001:db8::1", "2001:db8::2"])
    const lane = await lanes.laneFor("bucket-a")
    lanes.retireLane(lane, "429")
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(state.retired, [lane.address])
    const next = await lanes.laneFor("bucket-a")
    assert.notEqual(next.id, lane.id)
  })

  test("a 429 on a lane does not retire the pool", async () => {
    const state = janitor(["2001:db8::1", "2001:db8::2", "2001:db8::3"])
    lanes.retireLane(await lanes.laneFor("a"), "429")
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(state.retired.length, 1, "exactly one address, not the whole pool")
    assert.equal(state.addresses.length, 2)
  })

  test("an unreachable janitor throws rather than going direct", async () => {
    janitor([], { fail: true })
    await lanes.syncLanes({ force: true })
    await assert.rejects(() => lanes.laneFor("bucket-a"), /lane API|no IPv6 lane/)
  })

  test("an empty pool is an error, not a direct connection", async () => {
    janitor([])
    await assert.rejects(() => lanes.laneFor("bucket-a"), /no IPv6 lane/)
  })

  test("disabled means null, not an error", async () => {
    await saveConfig({ lanesEnabled: false })
    assert.equal(await lanes.laneFor("bucket-a"), null)
    await saveConfig({ lanesEnabled: true })
  })
})


// ---- the listener ----------------------------------------------------------
// A promise-based reader over one socket, mirroring what the server does, so
// the handshake is asserted step by step instead of pattern-matched on chunks.

function reader(sock) {
  let buf = Buffer.alloc(0)
  let wake = null
  let ended = false
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d])
    wake?.()
    wake = null
  })
  sock.on("end", () => {
    ended = true
    wake?.()
    wake = null
  })
  return async (n) => {
    while (buf.length < n) {
      if (ended) throw new Error("closed")
      await new Promise((r) => {
        wake = r
      })
    }
    const out = buf.subarray(0, n)
    buf = buf.subarray(n)
    return out
  }
}


async function socksHandshake(port, user, pass, host, targetPort) {
  const sock = net.connect(port, "127.0.0.1")
  const take = reader(sock)
  await new Promise((r, j) => {
    sock.once("connect", r)
    sock.once("error", j)
  })
  sock.write(Buffer.from([5, 1, 2]))
  const greeting = await take(2)
  assert.deepEqual([...greeting], [5, 2], "server must pick user/pass auth")
  sock.write(Buffer.concat([Buffer.from([1, user.length]), Buffer.from(user), Buffer.from([pass.length]), Buffer.from(pass)]))
  const auth = await take(2)
  if (auth[1] !== 0) {
    sock.destroy()
    return { ok: false, code: auth[1], sock: null }
  }
  sock.write(Buffer.concat([Buffer.from([5, 1, 0, 4]), lanes.addressToBytes(host), Buffer.from([targetPort >> 8, targetPort & 0xff])]))
  const head = await take(4)
  const len = head[3] === 1 ? 4 + 6 : head[3] === 4 ? 16 + 2 : 0
  const tail = await take(len)
  return { ok: head[1] === 0, code: head[1], atyp: head[3], bound: Buffer.concat([head, tail]).subarray(4, 20), sock }
}


describe("the local SOCKS5 listener", () => {
  let echo
  let echoPort

  before(async () => {
    echo = net.createServer((s) => {
      s.on("data", () => s.write(`seen:${s.remoteAddress}`))
    })
    await new Promise((r) => echo.listen(0, "::1", r))
    echoPort = echo.address().port
  })

  after(async () => {
    await new Promise((r) => echo.close(r))
  })

  test("binds the lane address and reports it in BND.ADDR", async () => {
    janitor(["::1"])
    const lane = await lanes.laneFor("listener-bucket")
    const { ok, code, atyp, bound, sock } = await socksHandshake(LANE_PORT, lane.id, "test-token", "::1", echoPort)
    assert.equal(code, 0, "CONNECT must succeed")
    assert.equal(atyp, 4, "reply must carry an IPv6 address")
    assert.equal(lanes.bytesToAddress(bound), "::1")
    sock.destroy()
  })

  test("the tunnel carries data once open", async () => {
    janitor(["::1"])
    const lane = await lanes.laneFor("data-bucket")
    const { ok, sock } = await socksHandshake(LANE_PORT, lane.id, "test-token", "::1", echoPort)
    assert.ok(ok)
    // The echo only answers a write; the handshake alone proves nothing about
    // the pipe the client will use.
    sock.write("ping")
    const reply = await new Promise((r) => sock.once("data", (d) => r(d.toString())))
    assert.match(reply, /^seen:/)
    sock.destroy()
  })

  test("a wrong password is refused before any connection is made", async () => {
    janitor(["::1"])
    await lanes.laneFor("auth-bucket")
    const { ok, code, sock } = await socksHandshake(LANE_PORT, lanes.sticky.get("auth-bucket") ?? "l1", "wrong", "::1", echoPort)
    assert.equal(ok, false)
    assert.equal(code, 1, "auth failure is status 1")
    sock?.destroy()
  })

  test("an unknown lane id is refused, not defaulted", async () => {
    janitor(["::1"])
    await lanes.laneFor("unknown-bucket")
    const { ok, code, sock } = await socksHandshake(LANE_PORT, "l99999", "test-token", "::1", echoPort)
    assert.equal(ok, false)
    assert.equal(code, 7, "command/address not supported for an unknown lane")
    sock?.destroy()
  })
})
