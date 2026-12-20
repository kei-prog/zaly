import type { Node } from "@zaly/tui"
import type { App } from "../src/app/app.ts"

import { WidgetCollection } from "@zaly/plugin/widgets"
import { stripAnsi } from "@zaly/shared/ansi"
import { createCtx } from "@zaly/tui"
import { tmpdir } from "node:os"
import { afterEach, expect, test } from "vitest"
import { AcpBackend } from "../src/acp/backend.ts"
import { attachStream } from "../src/app/stream.ts"

let backend: AcpBackend
afterEach(async () => backend.dispose())

// Keep the first prompt open. A session/list request acts as a barrier on the
// same pipe, so a serial client can finish too, without any timing assumptions.
async function connect(supported = true, steeringAckTimeoutMs?: number) {
  const script = `
    const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
    const delta = text => console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }))
    let active, late, missing
    const finish = stopReason => {
      if (active) reply(active, { stopReason })
      active = undefined
      if (late) late()
      late = undefined
    }
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line)
      const text = params?.prompt?.[0]?.text
      if (method === "initialize") reply(id, {
        protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
        _meta: { steering: { supported: ${supported} } }
      })
      else if (method === "session/new") reply(id, { sessionId: "s" })
      else if (method === "session/prompt") {
        if (missing) {
          reply(missing, { outcome: "promptRequired" })
          missing = undefined
        }
        delta((active ? "overlap:" : "prompt:") + text)
        if (text === "first") active = id
        else reply(id, { stopReason: "end_turn" })
      } else if (method === "_session/steering") {
        if (!active || params.sessionId !== "s" || params._meta?.steering?.idleBehavior !== "promptRequired") {
          delta("invalid steering")
        }
        delta("steer:" + text)
        if (text === "late") late = () => reply(id, { outcome: "promptRequired" })
        else if (text === "missing") missing = id
        else if (text === "accepted") late = () => setImmediate(() => reply(id, { outcome: "injected" }))
        else reply(id, { outcome: text === "error" ? "failed" : "injected" })
      } else if (method === "session/cancel") {
        delta("cancel")
        finish("cancelled")
      } else if (method === "session/list") {
        finish("end_turn")
        reply(id, { sessions: [] })
      } else reply(id, {})
    })
  `
  backend = await AcpBackend.connect({
    agent: { command: [process.execPath, "-e", script], id: "codex", label: "Codex" },
    cwd: tmpdir(),
    steeringAckTimeoutMs,
  })
  const output: string[] = []
  const accepted: unknown[] = []
  const discarded: unknown[] = []
  const stops: string[] = []
  backend.on("stream-event", ({ event }) => {
    if (event.type === "text-delta") output.push(event.delta)
  })
  backend.on("message", ({ message }) => accepted.push(message.content))
  backend.on("pending-discard", ({ messages, unconfirmed }) =>
    discarded.push(...messages.map((m) => [m.content, !!unconfirmed]))
  )
  backend.on("stop", ({ kind }) => stops.push(kind))
  const send = (content: string) => backend.send({ content, role: "user" })
  const finish = async () => {
    await backend.listSessions()
    await backend.waitIdle()
  }
  const started = Promise.withResolvers<void>()
  backend.once("stream-event", () => started.resolve())
  send("first")
  return { accepted, discarded, finish, output, send, started: started.promise, stops }
}

test("Codex accepts follow-ups in order without replacing the original turn or retrying uncertain delivery", async () => {
  const { accepted, discarded, finish, output, send, started, stops } = await connect()
  const nodes: Node[] = []
  const stream = attachStream({
    acp: backend,
    ctx: { widgets: new WidgetCollection() },
    renderer: { stream: { append: (create: () => Node) => nodes.push(create()) } },
    state: { mode: "preview" },
  } as unknown as App)
  await started
  const ready = Promise.withResolvers<void>()
  backend.on("message", ({ message }) => {
    if (message.content === "last") ready.resolve()
  })
  // A still-sticky reply can jump below the new input during a repaint.
  expect(nodes[0].state.sticky).toBe(true)
  send("second")
  expect(nodes[0].state.sticky).toBe(false)
  send("error")
  send("last")
  await ready.promise
  const reply = nodes.at(-1)
  stream.onDelta("text", " continued")
  expect(nodes.at(-1)).toBe(reply)
  expect(backend.status).toBe("streaming")
  expect(stops).toEqual([])
  await finish()
  expect(output).toEqual(["prompt:first", "steer:second", "steer:error", "steer:last"])
  expect(accepted).toEqual(["first", "second", "last"])
  expect(discarded).toEqual([["error", true]])
  expect(stops).toEqual(["natural"])
  const ctx = await createCtx({ width: 120 })
  const rows = await Promise.all(nodes.map((node) => node.render(ctx)))
  expect(stripAnsi(rows.flat().join("\n"))).toContain("error [delivery unconfirmed]")
  stream.reset()
})

test("a late promptRequired after turn completion falls back once, ahead of queued commands", async () => {
  const { accepted, finish, output, send } = await connect()
  send("late")
  send("/compact")
  await finish()
  expect(output).toEqual(["prompt:first", "steer:late", "prompt:late", "prompt:/compact"])
  expect(accepted).toEqual(["first", "late", "/compact"])
})

test("an injection acknowledged after the main response is not sent again", async () => {
  const { finish, output, send } = await connect()
  send("accepted")
  await finish()
  expect(output).toEqual(["prompt:first", "steer:accepted"])
})

test("only the post-turn acknowledgement expires, and a late fallback cannot resend the input", async () => {
  const { accepted, discarded, output, send, started, stops } = await connect(true, 50)
  await started
  send("missing")
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(stops).toEqual([])
  expect(discarded).toEqual([])
  await backend.listSessions()
  send("next")
  await backend.waitIdle()
  expect(output).toEqual(["prompt:first", "steer:missing", "prompt:next"])
  expect(discarded).toEqual([["missing", true]])
  expect(accepted).toEqual(["first", "next"])
  expect(backend.status).toBe("idle")
})

test("stop releases a missing acknowledgement immediately without cancelling the finished turn", async () => {
  const { accepted, discarded, output, send } = await connect(true, 60_000)
  send("missing")
  await backend.listSessions()
  send("queued")
  backend.stop()
  await backend.waitIdle()
  send("next")
  await backend.waitIdle()
  expect(discarded).toEqual([
    ["missing", true],
    ["queued", false],
  ])
  expect(output).toEqual(["prompt:first", "steer:missing", "prompt:next"])
  expect(accepted).toEqual(["first", "next"])
})

test("explicit stop discards pending steering and prevents late fallback", async () => {
  const { discarded, output, send, stops } = await connect()
  send("late")
  send("queued")
  backend.stop()
  await backend.waitIdle()
  expect(output).toEqual(["prompt:first", "steer:late", "cancel"])
  expect(discarded).toEqual([
    ["late", true],
    ["queued", false],
  ])
  expect(stops).toEqual(["aborted"])
})

test("slash commands run as prompts and preserve the order of subsequent input", async () => {
  const { finish, output, send } = await connect()
  send("/compact")
  send("after")
  await finish()
  expect(output).toEqual(["prompt:first", "prompt:/compact", "prompt:after"])
})

test("Codex without advertised steering keeps serial prompts", async () => {
  const { finish, output, send } = await connect(false)
  send("second")
  await finish()
  expect(output).toEqual(["prompt:first", "prompt:second"])
})
