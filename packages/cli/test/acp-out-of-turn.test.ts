import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "pathe"
import { afterEach, expect, test } from "vitest"
import { AcpBackend } from "../src/acp/backend.ts"

const SETTLE_MS = 60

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
    const respond = () => send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
    if (text.includes("@slow")) {
      setTimeout(respond, ${SETTLE_MS * 4})
      return
    }
    respond()
    if (!text.includes("@compact") && !text.includes("@hang")) return
    setTimeout(() => {
      update(sid, { sessionUpdate: "tool_call", toolCallId: "compact-1", title: "Compacting", kind: "other", status: "in_progress" })
      if (text.includes("@hang")) return
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "compact-1", status: "completed" })
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted" } })
    }, 20)
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, result: {} })
  }
})
`
  )
  return script
}

async function connect(): Promise<{ backend: AcpBackend; statePath: string; statuses: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "zaly-acp-out-of-turn-"))
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }))
  const statePath = join(dir, "live.json")
  const backend = await AcpBackend.connect({
    agent: { command: [process.execPath, writeFakeAgent(dir)], id: "fake", label: "fake" },
    cwd: dir,
    outOfTurnSettleMs: SETTLE_MS,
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
