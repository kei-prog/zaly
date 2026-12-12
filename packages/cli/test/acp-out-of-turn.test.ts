import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "pathe"
import { afterEach, expect, test } from "vitest"
import { AcpBackend } from "../src/acp/backend.ts"

const SETTLE_MS = 60
const QUIET_GAP_MS = SETTLE_MS * 4

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** `vi.waitFor` is missing under `bun test`. */
async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await sleep(5)
  }
}

/**
 * Fake agent whose prompt text picks what it sends after the prompt response,
 * the way claude-agent-acp reports its own idle `/compact`:
 * - `@compact`: a tool call that completes, then the command's output as text
 * - `@hang`: a tool call that never reports its end
 * - `@slow`: nothing afterwards, but a long quiet gap inside the turn
 * - `@auto`: a model turn of its own, the way it answers a finished background
 *   task: two tool calls and a closing text with long quiet gaps between
 *   them, then the turn's result
 * - `@noresult`: such a turn whose result never arrives, unless cancelled
 *   (`@deaf`: not even then)
 *
 * `@marks` makes it mark the end of every model turn with a cost-bearing
 * `usage_update`, as claude-agent-acp does.
 */
function writeFakeAgent(dir: string): string {
  const script = join(dir, "out-of-turn-acp.mjs")
  writeFileSync(
    script,
    `
import { createInterface } from "node:readline"
const rl = createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")
const update = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })
let nextSid = 1
let cost = 0
let onCancel
rl.on("line", (line) => {
  const msg = JSON.parse(line)
  const { id, method, params } = msg
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (method === "session/new") {
    send({ jsonrpc: "2.0", id, result: { sessionId: "sess-" + nextSid++ } })
  } else if (method === "session/prompt") {
    const sid = params.sessionId
    const text = params.prompt.map((b) => b.text ?? "").join("")
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } })
    const result = () => update(sid, { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: ++cost, currency: "USD" } })
    const tool = (toolCallId) => {
      update(sid, { sessionUpdate: "tool_call", toolCallId, title: "Terminal", kind: "execute", status: "in_progress" })
      update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" })
    }
    const respond = () => {
      if (text.includes("@marks")) result()
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
    }
    if (text.includes("@slow")) {
      setTimeout(respond, ${QUIET_GAP_MS})
      return
    }
    respond()
    if (text.includes("@auto")) {
      setTimeout(() => tool("auto-1"), 20)
      setTimeout(() => tool("auto-2"), 20 + ${QUIET_GAP_MS})
      setTimeout(() => {
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } })
        result()
      }, 20 + ${QUIET_GAP_MS * 2})
      return
    }
    if (text.includes("@noresult")) {
      setTimeout(() => {
        tool("auto-1")
        if (!text.includes("@deaf")) onCancel = result
      }, 20)
      return
    }
    if (!text.includes("@compact") && !text.includes("@hang")) return
    setTimeout(() => {
      update(sid, { sessionUpdate: "tool_call", toolCallId: "compact-1", title: "Compact conversation", kind: "think", status: "in_progress", _meta: { claudeCode: { toolName: "compact" } } })
      if (text.includes("@hang")) return
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "compact-1", status: "completed" })
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted" } })
    }, 20)
  } else if (method === "session/cancel") {
    onCancel?.()
    onCancel = undefined
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, result: {} })
  }
})
`
  )
  return script
}

async function connect(
  opts: { turnCapMs?: number } = {}
): Promise<{ backend: AcpBackend; statePath: string; statuses: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "zaly-acp-out-of-turn-"))
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }))
  const statePath = join(dir, "live.json")
  const backend = await AcpBackend.connect({
    agent: { command: [process.execPath, writeFakeAgent(dir)], id: "fake", label: "fake" },
    cwd: dir,
    outOfTurnSettleMs: SETTLE_MS,
    outOfTurnTurnCapMs: opts.turnCapMs,
    stateFile: statePath,
    triggerQuotaResume: false,
  })
  cleanups.push(() => backend.dispose())
  const statuses: string[] = []
  backend.on("status", ({ status }) => statuses.push(status))
  return { backend, statePath, statuses }
}

test("AcpBackend returns to idle after work the agent ran outside any prompt", async () => {
  const { backend, statePath, statuses } = await connect()
  let stepEnds = 0
  backend.on("step-end", () => stepEnds++)

  backend.send({ content: "@compact", role: "user" })
  await backend.waitIdle()
  expect(backend.status).toBe("idle")
  const stepEndsAfterTurn = stepEnds

  // The agent's own compaction shows as busy while its updates arrive...
  await until(() => statuses.includes("running-tools"))
  await until(() => statuses.at(-1) === "streaming")
  // ...and settles on its own: no prompt response is coming to end it.
  await until(() => backend.status === "idle")
  expect(statuses).toEqual(["streaming", "idle", "running-tools", "streaming", "idle"])
  expect(stepEnds).toBe(stepEndsAfterTurn + 1)
  expect(JSON.parse(readFileSync(statePath, "utf8")).status).toBe("idle")
})

test("AcpBackend stays busy while a tool call the agent started on its own is pending", async () => {
  const { backend, statuses } = await connect()

  backend.send({ content: "@hang", role: "user" })
  await backend.waitIdle()
  await until(() => backend.status === "running-tools")
  await sleep(SETTLE_MS * 4)
  expect(backend.status).toBe("running-tools")

  // The next turn takes over and ends the usual way.
  backend.send({ content: "plain", role: "user" })
  await backend.waitIdle()
  await sleep(SETTLE_MS * 2)
  expect(backend.status).toBe("idle")
  expect(statuses).toEqual(["streaming", "idle", "running-tools", "streaming", "idle"])
})

test("AcpBackend does not settle a quiet turn that is still waiting for its response", async () => {
  const { backend, statuses } = await connect()

  backend.send({ content: "@slow", role: "user" })
  await backend.waitIdle()
  expect(statuses).toEqual(["streaming", "idle"])
})

test("AcpBackend stays busy through the quiet gaps of a model turn the agent started on its own", async () => {
  const { backend, statuses } = await connect()
  let stepEnds = 0
  backend.on("step-end", () => stepEnds++)

  backend.send({ content: "@marks @auto", role: "user" })
  await backend.waitIdle()
  const stepEndsAfterTurn = stepEnds

  await until(() => statuses.includes("running-tools"))
  await until(() => backend.status === "idle")
  // Neither gap, each far longer than the settle delay, showed as idle: the
  // turn ended once, at its result.
  expect(statuses).toEqual(["streaming", "idle", "running-tools", "streaming", "idle"])
  expect(stepEnds).toBe(stepEndsAfterTurn + 1)
})

test("AcpBackend settles on the first quiet gap for an agent that never marks the end of a turn", async () => {
  const { backend, statuses } = await connect()

  backend.send({ content: "@auto", role: "user" })
  await backend.waitIdle()
  await until(
    () => statuses.at(-2) === "streaming" && statuses.at(-1) === "idle" && statuses.length > 2
  )
  expect(statuses).toEqual([
    "streaming",
    "idle",
    "running-tools",
    "idle",
    "running-tools",
    "idle",
    "streaming",
    "idle",
  ])
})

test("AcpBackend settles a model turn the agent started on its own when its result never arrives", async () => {
  const { backend, statuses } = await connect({ turnCapMs: QUIET_GAP_MS })

  backend.send({ content: "@marks @noresult", role: "user" })
  await backend.waitIdle()
  await until(() => backend.status === "running-tools")
  await sleep(SETTLE_MS * 2)
  expect(backend.status).toBe("running-tools")

  await until(() => backend.status === "idle")
  expect(statuses).toEqual(["streaming", "idle", "running-tools", "idle"])
})

test("AcpBackend cancels a model turn the agent started on its own", async () => {
  const { backend, statuses } = await connect()

  backend.send({ content: "@marks @noresult", role: "user" })
  await backend.waitIdle()
  await until(() => backend.status === "running-tools")
  await sleep(SETTLE_MS * 2)
  expect(backend.status).toBe("running-tools")

  // The agent answers the cancel with the turn's result, which ends it.
  backend.stop()
  await until(() => backend.status === "idle")
  expect(statuses).toEqual(["streaming", "idle", "running-tools", "idle"])
})

test("AcpBackend drops a model turn the agent started on its own when the session is left", async () => {
  const { backend, statuses } = await connect()

  backend.send({ content: "@marks @noresult @deaf", role: "user" })
  await backend.waitIdle()
  await until(() => backend.status === "running-tools")

  // The old session's result can no longer reach us, so leaving ends the turn.
  await backend.newSession()
  expect(backend.status).toBe("idle")

  // The new session starts clean: its idle compaction settles as usual.
  backend.send({ content: "@compact", role: "user" })
  await backend.waitIdle()
  await until(() => statuses.at(-1) === "streaming" && statuses.at(-2) === "running-tools")
  await until(() => backend.status === "idle")
  expect(statuses).toEqual([
    "streaming",
    "idle",
    "running-tools",
    "idle",
    "streaming",
    "idle",
    "running-tools",
    "streaming",
    "idle",
  ])
})

test("AcpBackend still settles an idle compaction of an agent that marks the end of its turns", async () => {
  const { backend, statuses } = await connect()

  backend.send({ content: "@marks @compact", role: "user" })
  await backend.waitIdle()
  await until(() => statuses.includes("running-tools"))
  await until(() => backend.status === "idle")
  expect(statuses).toEqual(["streaming", "idle", "running-tools", "streaming", "idle"])
})

test("AcpBranchSession returns to idle after work the agent ran outside any prompt", async () => {
  const { backend } = await connect()
  const branch = await backend.createBranchSession()
  const statuses: string[] = []
  branch.on("status", ({ status }) => statuses.push(status))

  await branch.prompt("@compact")
  expect(branch.busy).toBe(false)

  await until(() => statuses.includes("running-tools"))
  await until(() => !branch.busy)
  expect(statuses).toEqual(["streaming", "idle", "running-tools", "streaming", "idle"])
})
