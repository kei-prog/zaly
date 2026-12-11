import type { AgentContextEvents, AgentEvents } from "@zaly/agent"
import type { SessionEvents } from "@zaly/agent/session"
import type { Message, StreamEvent, ToolCallPart, ToolResult } from "@zaly/ai"
import type { Node } from "@zaly/tui"
import type { App } from "../src/app/app.ts"

import { WidgetCollection } from "@zaly/plugin/widgets"
import { Emitter } from "@zaly/shared"
import { stripAnsi } from "@zaly/shared/ansi"
import { createCtx } from "@zaly/tui"
import { afterEach, expect, test, vi } from "vitest"
import { appActions } from "../src/app/actions.ts"
import { messageWidgets } from "../src/app/message.ts"
import { attachStream } from "../src/app/stream.ts"
import { ToolHistory } from "../src/app/tool-history.ts"
import {
  createAutoCollapseTools,
  shouldAutoCollapseTools,
  summarizeToolGroup,
} from "../src/app/widgets/tool-group.ts"
import { findVisibleToolHints } from "../src/app/widgets/tool-hints.ts"
import { ToolView } from "../src/app/widgets/tool.ts"

const streams: ReturnType<typeof attachStream>[] = []
afterEach(() => {
  for (const stream of streams.splice(0)) stream.reset()
  vi.restoreAllMocks()
})

const makeCall = (
  id: string,
  name: string,
  params: Record<string, unknown> = {}
): ToolCallPart => ({
  id,
  name,
  params,
  type: "tool-call",
})

test("summarizeToolGroup aggregates counts, overflow, errors, and hint ranges", () => {
  const views = [
    new ToolView({ call: makeCall("1", "read"), cwd: "/tmp", hint: 1 }),
    new ToolView({ call: makeCall("2", "read"), cwd: "/tmp", hint: 2 }),
    new ToolView({
      call: makeCall("3", "bash"),
      cwd: "/tmp",
      hint: 3,
      result: { content: "boom", error: { code: "ERR", message: "boom" }, isError: true },
    }),
    new ToolView({ call: makeCall("4", "edit"), cwd: "/tmp", hint: 4 }),
    new ToolView({ call: makeCall("5", "grep"), cwd: "/tmp", hint: 5 }),
    new ToolView({ call: makeCall("6", "find"), cwd: "/tmp", hint: 6 }),
  ]

  expect(summarizeToolGroup(views)).toEqual({
    count: 6,
    errors: 1,
    hintRange: "#1 – #6",
    names: "read×2, bash, edit, grep, +1 more",
  })

  expect(summarizeToolGroup([views[2]!])).toEqual({
    count: 1,
    errors: 1,
    hintRange: "#3",
    names: "bash",
  })
})

test("shouldAutoCollapseTools and createAutoCollapseTools preserve session overrides across unrelated refreshes", async () => {
  expect(shouldAutoCollapseTools({})).toBe(false)
  expect(shouldAutoCollapseTools({ $: { ui: { autoCollapseTools: true } } })).toBe(true)
  expect(
    shouldAutoCollapseTools({ $: { ui: { autoCollapseTools: true } }, autoCollapseTools: false })
  ).toBe(false)

  const emitter = new Emitter<{ refresh: Record<string, never>; update: Record<string, never> }>()
  const state = { ui: { autoCollapseTools: false } }
  const toggle = createAutoCollapseTools({
    get $() {
      return state
    },
    on: emitter.on.bind(emitter),
  })
  expect(toggle.get()).toBe(false)

  // Save `/tool-collapse on -s` (emits `update`).
  toggle.set(true)
  state.ui.autoCollapseTools = true
  await emitter.emit("update", {})
  expect(toggle.get()).toBe(true)

  // Session override `/tool-collapse off`, then unrelated `/config` refresh preserves override.
  toggle.set(false)
  await emitter.emit("refresh", {})
  expect(toggle.get()).toBe(false)

  // Explicit change to ui.autoCollapseTools on refresh syncs again.
  state.ui.autoCollapseTools = false
  await emitter.emit("refresh", {})
  expect(toggle.get()).toBe(false)
  state.ui.autoCollapseTools = true
  await emitter.emit("refresh", {})
  expect(toggle.get()).toBe(true)
})

test("/tool-collapse toggles session state and persists only with --save", async () => {
  let enabled = false
  const notify = vi.fn()
  const update = vi.fn(async (patch: { ui?: { autoCollapseTools?: boolean } }) => {
    if (patch.ui?.autoCollapseTools !== undefined)
      app.$.ui.autoCollapseTools = patch.ui.autoCollapseTools
  })
  const app = {
    $: { ui: { autoCollapseTools: false } },
    get autoCollapseTools() {
      return enabled
    },
    ctx: { config: { update } },
    notify,
    renderer: { terminal: { mouse: false } },
    setAutoCollapseTools(next: boolean) {
      enabled = next
    },
  } as unknown as App

  const fn = appActions({ app })["app.tool-collapse"].fn!

  await fn({ args: {}, id: "app.tool-collapse", source: "input" } as never)
  expect(enabled).toBe(true)
  expect(update).not.toHaveBeenCalled()
  expect(notify).toHaveBeenLastCalledWith("Auto-collapse tools **ON** (this session).", {
    level: "info",
  })

  await fn({ args: { mode: "off" }, id: "app.tool-collapse", source: "input" } as never)
  expect(enabled).toBe(false)
  expect(update).not.toHaveBeenCalled()

  await fn({
    args: { mode: "on", save: true },
    id: "app.tool-collapse",
    source: "input",
  } as never)
  expect(enabled).toBe(true)
  expect(update).toHaveBeenCalledWith({ ui: { autoCollapseTools: true } }, "user")
  expect(notify).toHaveBeenLastCalledWith("Auto-collapse tools **ON** (saved as default).", {
    level: "info",
  })

  await fn({ args: { mode: "invalid" }, id: "app.tool-collapse", source: "input" } as never)
  expect(enabled).toBe(true)
  expect(notify).toHaveBeenLastCalledWith(
    "Unknown tool-collapse option `invalid`. Use `toggle`, `on`, or `off`.",
    { level: "warn" }
  )
})

test("native AgentStream groups multi-step tools live and collapses into one summary line on reply", async () => {
  const nodes: Node[] = []
  const ctx = await createCtx({ width: 120 })
  const toolHistory = new ToolHistory()
  const agent = Object.assign(new Emitter<AgentEvents>(), {
    ctx: Object.assign(new Emitter<AgentContextEvents>(), { cwd: process.cwd() }),
    session: new Emitter<SessionEvents>(),
  })
  const app = {
    $: { ui: { autoCollapseTools: true, collapsedTools: ["read", "bash"], reasoning: false } },
    agent,
    ctx: { widgets: new WidgetCollection() },
    renderer: {
      stream: {
        append: (create: () => Node) => {
          const node = create()
          nodes.push(node)
          return node
        },
      },
    },
    toolHistory,
  } as unknown as App

  const stream = attachStream(app)
  streams.push(stream)

  // Step 1: read #1 + read #2
  const c1 = makeCall("c1", "read", { path: "a.ts" })
  const c2 = makeCall("c2", "read", { path: "b.ts" })
  await agent.emit("tool-calls", { calls: [c1, c2] })
  await agent.emit("tool-result", { call: c1, result: { content: "A" } })
  await agent.emit("tool-result", { call: c2, result: { content: "B" } })
  await agent.emit("step-end", { outcome: "tool-calls", step: 0 })

  // Hidden reasoning between tool steps must not collapse or split the group.
  await agent.emit("stream-event", { event: { delta: "hidden thought", type: "reasoning-delta" } })

  // Step 2: bash #3 (with error)
  const c3 = makeCall("c3", "bash", { command: "false" })
  await agent.emit("tool-calls", { calls: [c3] })
  await agent.emit("tool-result", {
    call: c3,
    result: { content: "failed", error: { code: "EXIT", message: "exit 1" }, isError: true },
  })
  await agent.emit("step-end", { outcome: "tool-calls", step: 1 })

  // Still one sticky group showing live tools before reply arrives.
  expect(nodes).toHaveLength(1)
  expect(nodes[0]!.state.sticky).toBe(true)
  const liveRows = await nodes[0]!.render(ctx)
  const liveText = stripAnsi(liveRows.join("\n"))
  expect(liveText).toContain("a.ts")
  expect(liveText).toContain("b.ts")
  expect(liveText).toContain("false")

  // Reply arrives -> collapses the group to 1 line and releases sticky!
  await agent.emit("stream-event", { event: { delta: "All done!", type: "text-delta" } })
  expect(nodes).toHaveLength(2)
  expect(nodes[0]!.state.sticky).toBe(false)
  expect(nodes[1]!.state.sticky).toBe(true)

  const collapsedRows = await nodes[0]!.render(ctx)
  const collapsedText = stripAnsi(collapsedRows.join("\n"))
  expect(collapsedText).toContain("▸ 3 tools (read×2, bash) · 1 error · #1 – #3")
  expect(collapsedText).not.toContain("a.ts")

  // Ctrl+O hint detection still finds #1 and #3 on the collapsed line and all 3 stay in ToolHistory.
  const hints = findVisibleToolHints(collapsedRows, 20, toolHistory)
  expect(hints.map((h) => h.entry.hint).toSorted((a, b) => a - b)).toEqual([1, 3])
  expect(toolHistory.size).toBe(3)
})

test("ACP AgentStream collapses tools on reply and on step-end, and respects mid-turn disable", async () => {
  const nodes: Node[] = []
  const ctx = await createCtx({ width: 120 })
  const toolHistory = new ToolHistory()
  let autoCollapse = true
  const acp = Object.assign(
    new Emitter<{
      "step-end": Record<string, never>
      stop: Record<string, never>
      "stream-event": { event: StreamEvent }
      "tool-calls": { calls: ToolCallPart[] }
      "tool-result": { call: ToolCallPart; result: ToolResult }
    }>(),
    { cwd: process.cwd() }
  )
  const app = {
    $: { ui: { autoCollapseTools: true, collapsedTools: ["read"], reasoning: true } },
    acp,
    get autoCollapseTools() {
      return autoCollapse
    },
    ctx: { widgets: new WidgetCollection() },
    renderer: {
      stream: {
        append: (create: () => Node) => {
          const node = create()
          nodes.push(node)
          return node
        },
        reset: vi.fn(),
      },
    },
    toolHistory,
  } as unknown as App

  const stream = attachStream(app)
  streams.push(stream)

  // Turn 1: visible reasoning after tool collapses prior tool group cleanly to keep order.
  const c1 = makeCall("a1", "read", { path: "first.ts" })
  await acp.emit("tool-calls", { calls: [c1] })
  await acp.emit("tool-result", { call: c1, result: { content: "ok" } })
  await acp.emit("stream-event", { event: { delta: "visible thought", type: "reasoning-delta" } })
  expect(nodes).toHaveLength(2)
  expect(nodes[0]!.state.sticky).toBe(false)
  const t1Rows = await nodes[0]!.render(ctx)
  const t1 = stripAnsi(t1Rows.join("\n"))
  expect(t1).toContain("▸ 1 tool (read) · #1")
  await acp.emit("step-end", {})

  // Turn 2: pure tool turn without reply collapses on ACP step-end.
  const c2 = makeCall("a2", "bash", { command: "echo hi" })
  await acp.emit("tool-calls", { calls: [c2] })
  await acp.emit("tool-result", { call: c2, result: { content: "hi" } })
  expect(nodes).toHaveLength(3)
  expect(nodes[2]!.state.sticky).toBe(true)
  await acp.emit("step-end", {})
  expect(nodes[2]!.state.sticky).toBe(false)
  const t2Rows = await nodes[2]!.render(ctx)
  const t2 = stripAnsi(t2Rows.join("\n"))
  expect(t2).toContain("▸ 1 tool (bash) · #2")

  // Turn 3: disabling autoCollapse mid-turn releases sticky without collapsing.
  const c3 = makeCall("a3", "read", { path: "keep-open.ts" })
  await acp.emit("tool-calls", { calls: [c3] })
  await acp.emit("tool-result", { call: c3, result: { content: "body" } })
  autoCollapse = false
  await acp.emit("stream-event", { event: { delta: "reply", type: "text-delta" } })
  expect(nodes[3]!.state.sticky).toBe(false)
  const t3Rows = await nodes[3]!.render(ctx)
  const t3 = stripAnsi(t3Rows.join("\n"))
  expect(t3).toContain("keep-open.ts")
  expect(t3).not.toContain("▸ 1 tool")
})

test("messageWidgets collapses consecutive replayed tool calls with unique entry IDs", async () => {
  const ctx = await createCtx({ width: 120 })
  const toolHistory = new ToolHistory()
  const app = {
    $: { ui: { autoCollapseTools: true, collapsedTools: ["read"], reasoning: false } },
    ctx: { widgets: new WidgetCollection() },
    toolHistory,
  } as unknown as App

  const messages: Message[] = [
    { content: "check repo", id: "u1", role: "user" },
    { content: [makeCall("t1", "read", { path: "x.ts" })], id: "a1", role: "assistant" },
    {
      content: [{ content: "X", id: "t1", name: "read", type: "tool-result" }],
      id: "r1",
      role: "tool",
    },
    {
      content: [makeCall("t2", "bash", { command: "ls" }), { text: "Checked both.", type: "text" }],
      id: "a2",
      role: "assistant",
    },
    {
      content: [{ content: "ok", id: "t2", name: "bash", type: "tool-result" }],
      id: "r2",
      role: "tool",
    },
    // Single message containing both tool-call and text must keep a single unique ID.
    {
      content: [makeCall("t3", "grep", { pattern: "foo" }), { text: "Found foo.", type: "text" }],
      id: "a3",
      role: "assistant",
    },
    {
      content: [{ content: "match", id: "t3", name: "grep", type: "tool-result" }],
      id: "r3",
      role: "tool",
    },
  ]

  const entries = messageWidgets(messages, app, { cwd: "/tmp" })
  // Unique IDs so replay's Map<id, entry> never drops a tool group.
  const ids = entries.map((e) => e.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toEqual(["u1", "a1", "a2", "a3"])

  const rendered: string[] = []
  for (const entry of entries) {
    for (const create of entry.widgets) {
      const rows = await create().render(ctx)
      rendered.push(stripAnsi(rows.join("\n")))
    }
  }
  const all = rendered.join("\n")
  expect(all).toContain("▸ 2 tools (read, bash) · #1 – #2")
  expect(all).toContain("Checked both.")
  expect(all).toContain("▸ 1 tool (grep) · #3")
  expect(all).toContain("Found foo.")
  expect(toolHistory.size).toBe(3)
})
